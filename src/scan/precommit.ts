/**
 * The key scan before a commit exists (`zforge hook pre-commit`): the work tree against HEAD and the commit message. A
 * help and no protection, so whatever cannot be read or scanned is let through; the scan of the branch decides.
 */
import { execFile } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { toolPath } from '../cli/runner.js';
import { loadConfig } from '../config/load.js';
import { scrubSecrets } from '../evidence/scrub.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { scanText } from './keys.js';
import { parseScanRecord, type ScanRecord } from './record.js';

const MAX_FILE = 5 << 20;
const LISTED = 10;

const SHELLS = /^(sh|bash|zsh|dash|ksh|eval)(\.exe)?$/i;
/** Options of git itself that take the next word. */
const TAKES_WORD = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix']);

interface Word { text: string; quoted: boolean }

/** The words of each part of a chain. A quote that is never closed is an ordinary character. */
function segments(command: string): Word[][] {
  const out: Word[][] = [[]];
  let word: Word | null = null;
  const end = (): void => {
    if (word !== null) out[out.length - 1]!.push(word);
    word = null;
  };
  const add = (text: string, quoted = false): void => {
    word ??= { text: '', quoted: false };
    word.text += text;
    word.quoted ||= quoted;
  };
  const quote = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"/y;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === '"' || c === "'") {
      quote.lastIndex = i;
      const m = quote.exec(command);
      if (m !== null) {
        add(m[1] ?? m[2]!.replace(/\\([$`"\\])/g, '$1'), true);
        i = quote.lastIndex - 1;
        continue;
      }
    }
    // A backslash before a letter stays: it may be a Windows path.
    if (c === '\\' && /[\s;&|()<>'"`\\]/.test(command[i + 1] ?? '')) add(command[++i]!);
    else if (';&|\n\r()`<>'.includes(c)) {
      end();
      out.push([]);
    } else if (/\s/.test(c)) end();
    else add(c);
  }
  end();
  return out;
}

const base = (word: string): string => word.split(/[\\/]/).pop()!;

/** True when a word is git and its subcommand is `commit`. */
function runsCommit(words: Word[]): boolean {
  return words.some((w, at) => {
    if (!/^git(\.exe)?$/i.test(base(w.text))) return false;
    for (let i = at + 1; i < words.length; i++) {
      const next = words[i]!.text;
      // An alias can name the commit anything.
      if (next === '-c' && /^alias\..*\bcommit\b/.test(words[i + 1]?.text ?? '')) return true;
      if (TAKES_WORD.has(next)) i++;
      else if (!next.startsWith('-')) return next === 'commit';
    }
    return false;
  });
}

function parsedHolds(text: string, depth: number): boolean {
  return segments(text).some((words) => {
    if (runsCommit(words)) return true;
    if (depth > 3) return words.some((w) => /\bgit\b[\s\S]*\bcommit\b/.test(w.text));
    const shell = words.some((w) => SHELLS.test(base(w.text)));
    return words.some((w) => {
      if (shell && w.quoted && parsedHolds(w.text, depth + 1)) return true;
      // Inside double quotes a substitution runs too.
      const inner = w.quoted ? /\$\(|`/.exec(w.text) : null;
      return inner !== null && parsedHolds(w.text.slice(inner.index), depth + 1);
    });
  });
}

/** `git commit` as a command, also with options of git, in chains and in a string that a shell runs. */
export function holdsGitCommit(command: string): boolean {
  const s = command.replace(/\\\r?\n/g, ' ');
  if (!/git/i.test(s) || !/commit/.test(s)) return false;
  // Each line too: an odd quote in a heredoc must not hide the lines after it.
  return parsedHolds(s, 0) || s.split('\n').some((line) => parsedHolds(line, 0));
}

/** True when the command may take the work tree's version again, so that what is staged now need not be committed. */
function stagesAgain(command: string): boolean {
  const bare = command.replace(/\\\r?\n/g, ' ').replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, ' ');
  return /\bgit\b[^;&|\n]*\s(add|stage|rm|mv)(\s|$)/.test(bare) || /\s(--all|-[A-Za-z]*a[A-Za-z]*)(?=\s|$)/.test(bare);
}

/** The files that `-F` or `--file` name. */
function messageFiles(command: string, cwd: string): string[] {
  const out: string[] = [];
  for (const m of command.matchAll(/(?<=\s)(?:--file(?:=|\s+)|-[A-Za-z]*F\s*)("[^"]*"|'[^']*'|[^\s;&|()<>]+)/g)) {
    const text = readSmall(resolve(cwd, m[1]!.replace(/^["']|["']$/g, '')));
    if (text !== null) out.push(text);
  }
  return out;
}

/** A plain file of at most 5 MB, or null. */
function readSmall(path: string): string | null {
  try {
    const st = lstatSync(path);
    return st.isFile() && st.size <= MAX_FILE ? readFileSync(path, 'utf8') : null;
  } catch {
    return null;
  }
}

function mode(env: NodeJS.ProcessEnv): 'stop' | 'warn' | 'off' {
  const told = env['ZFORGE_SCAN_MODE'];
  if (told === 'stop' || told === 'warn' || told === 'off') return told;
  // ZFORGE_CONFIG is the trusted copy of a run; the checkout's own zforge.yaml is the agent's to write.
  try {
    return env['ZFORGE_CONFIG'] ? loadConfig(env['ZFORGE_CONFIG']).securityScan.secrets : 'stop';
  } catch {
    return 'stop';
  }
}

function allowedOf(root: string, changeId: string, env: NodeJS.ProcessEnv): ScanRecord['keys'] {
  const text = readSmall(join(resolve(root, env['ZFORGE_EVIDENCE_DIR'] || 'zforge-evidence'), changeId, 'security-scan.json'));
  return (text === null ? null : parseScanRecord(text))?.keys.filter((k) => k.state === 'allowed') ?? [];
}

export async function preCommit(o: { command: string; cwd: string; changeId: string; env: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<string[]> {
  const program = o.env['ZFORGE_SCAN_PROGRAM'];
  if (!holdsGitCommit(o.command) || !program || mode(o.env) !== 'stop') return [];

  let root = o.cwd;
  const git = async (args: string[]): Promise<string> =>
    (await promisify(execFile)(toolPath('git', o.env), ['-c', 'core.fsmonitor=false', '--literal-pathspecs', ...args], {
      cwd: root, env: o.env, encoding: 'utf8', maxBuffer: 4 * MAX_FILE, killSignal: 'SIGKILL', ...(o.signal === undefined ? {} : { signal: o.signal }),
    })).stdout;
  root = (await git(['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
  const names = async (args: string[]): Promise<string[]> => (await git([...args, '-z'])).split('\0').filter(Boolean);
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M'];

  /** What `from` and the work tree (or the index) differ in: the paths now, their paths in `from`, and what is gone. */
  const differences = async (from: string, cached: boolean): Promise<{ changed: string[]; renamed: Map<string, string>; gone: string[] }> => {
    const renamed = new Map<string, string>();
    const changed: string[] = [];
    const gone: string[] = [];
    // "<status>\0<path>\0", and for a rename "R<score>\0<old>\0<new>\0".
    const fields = await names([...diff, '--name-status', ...(cached ? ['--cached'] : []), from]);
    for (let i = 0; i < fields.length; ) {
      const status = fields[i++]!;
      const file = fields[i++]!;
      if (status.startsWith('R')) {
        const now = fields[i++]!;
        renamed.set(now, file);
        changed.push(now);
      } else (status === 'D' ? gone : changed).push(file);
    }
    return { changed, renamed, gone };
  };
  const head = await differences('HEAD', false);
  const { changed } = head;
  // A merge brings the lines of the other side, which are not this commit's.
  const merging = readSmall(resolve(root, (await git(['rev-parse', '--git-path', 'MERGE_HEAD'])).replace(/\r?\n$/, '')));
  const parents = ['HEAD', ...(merging?.match(/^[0-9a-f]{40,64}$/gm) ?? [])];
  const untracked = new Set(await names(['ls-files', '--others', '--exclude-standard']));

  const work = [...changed, ...untracked].flatMap((file) => {
    const text = readSmall(join(root, file));
    return text === null ? [] : [{ file, text }];
  });
  const staged: { file: string; text: string }[] = [];
  if (!stagesAgain(o.command)) {
    const later = new Set(await names([...diff, '--name-only']));
    for (const file of await names([...diff, '--name-only', '--cached', '--diff-filter=AMR'])) {
      if (!later.has(file)) continue;
      const text = await git(['cat-file', 'blob', `:0:${file}`]).catch(() => null);
      if (text !== null && text.length <= MAX_FILE) staged.push({ file, text });
    }
  }

  const once = <T>(made: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> => {
    if (!made.has(key)) made.set(key, make());
    return made.get(key)!;
  };
  const renames = new Map<string, Promise<Map<string, string>>>();
  const ranges = new Map<string, Promise<(readonly [number, number])[]>>();
  /** The lines of `file` that `parent` does not have. */
  const addedSince = (parent: string, file: string, cached: boolean) => once(ranges, JSON.stringify([parent, cached, file]), async () => {
    const from = (await once(renames, JSON.stringify([parent, cached]), async () => (await differences(parent, cached)).renamed)).get(file);
    const patch = await git([...diff, '-U0', '--text', ...(cached ? ['--cached'] : []), parent, '--', ...(from === undefined ? [] : [from]), file]);
    return [...patch.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)].map((m) => [Number(m[1]), Number(m[1]) + Number(m[2] ?? 1)] as const);
  });
  /** True when no parent of the commit has this line. */
  const added = async (file: string, line: number, cached: boolean): Promise<boolean> => {
    if (!cached && untracked.has(file)) return true;
    for (const parent of parents) {
      if (!(await addedSince(parent, file, cached)).some(([a, b]) => line >= a && line < b)) return false;
    }
    return true;
  };

  /** The lines, without their indent, that HEAD has in the changed files. */
  let before: Promise<Set<string>> | undefined;
  const linesBefore = (): Promise<Set<string>> => (before ??= (async () => {
    const lines = new Set<string>();
    for (const file of [...changed.map((f) => head.renamed.get(f) ?? f), ...head.gone]) {
      const text = await git(['cat-file', 'blob', `HEAD:${file}`]).catch(() => '');
      if (text.length <= MAX_FILE) for (const line of text.split('\n')) lines.add(line.trim());
    }
    return lines;
  })());
  /**
   * A line that was only moved or indented anew. Not a short one or the first of a private key: the same words can stand
   * there over another value.
   */
  const moved = async (text: string): Promise<boolean> => {
    const line = text.trim();
    return line.length >= 20 && !line.includes('-----BEGIN') && (await linesBefore()).has(line);
  };

  const allowed = allowedOf(root, o.changeId, o.env);
  const secrets = secretValuesFrom(o.env);
  const found = new Set<string>();
  const scan = async (files: { file: string; text: string }[], message: string, where: (file: string | null, line: number | null, endLine?: number) => Promise<string | null>): Promise<void> => {
    const r = await scanText({ program, files, message, ...(o.signal === undefined ? {} : { signal: o.signal }) });
    if (!r.ok) return;
    for (const f of r.findings) {
      if (f.confidence === 'low' || allowed.some((k) => k.file === f.file && k.kind === f.kind && k.line === f.line)) continue;
      const place = await where(f.file, f.line, f.endLine);
      if (place !== null) found.add(`- ${place}: ${f.title} (${f.kind})`);
    }
  };
  /** True when one of the lines from `first` to `last` is new. */
  const addedIn = async (file: string, first: number, last: number, cached: boolean): Promise<boolean> => {
    for (let line = first; line <= last; line++) if (await added(file, line, cached)) return true;
    return false;
  };
  const inFile = (cached: boolean) => async (file: string | null, line: number | null, endLine?: number): Promise<string | null> => {
    if (file === null) return 'the commit command or its message';
    const text = (cached ? staged : work).find((f) => f.file === file)?.text.split('\n')[(line ?? 1) - 1] ?? '';
    // A key over several lines can be new below a first line that was there.
    const isNew = endLine === undefined ? (await added(file, line ?? 0, cached)) && !(await moved(text)) : await addedIn(file, line ?? 0, endLine, cached);
    return isNew ? `${JSON.stringify(scrubSecrets(file, secrets))}, line ${line}` : null;
  };
  // The whole command is read as the message: -m, --message and a heredoc stand in it.
  await scan(work, o.command, inFile(false));
  if (staged.length > 0) await scan(staged, '', inFile(true));
  const messages = messageFiles(o.command, o.cwd);
  if (messages.length > 0) await scan([], messages.join('\n'), () => Promise.resolve('the commit message file'));

  if (found.size === 0) return [];
  const list = [...found];
  return [
    'commit refused: a key or password would be committed.',
    ...list.slice(0, LISTED),
    ...(list.length > LISTED ? [`and ${list.length - LISTED} more`] : []),
    "What to do: take each value out and read it from the environment or the project's secret store. For test data, make the value when the test runs. Stage the file again, then commit.",
    'If a value is certainly no secret, write it so that it is built when the code runs. If you cannot, stop and say so in zforge-work/say.md.',
  ];
}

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

/** `git`, and `commit` anywhere after it: options, chains and line breaks may stand between. In doubt it is a commit. */
export function holdsGitCommit(command: string): boolean {
  const s = command.replace(/\\\r?\n/g, ' ').replace(/["']/g, '');
  const git = /(?<![\w.-])git(\.exe)?(?![\w.-])/i.exec(s);
  return git !== null && /(?<![\w.-])commit(?![\w-])/.test(s.slice(git.index));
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

export async function preCommit(o: { command: string; cwd: string; changeId: string; env: NodeJS.ProcessEnv }): Promise<string[]> {
  const program = o.env['ZFORGE_SCAN_PROGRAM'];
  if (!holdsGitCommit(o.command) || !program || mode(o.env) !== 'stop') return [];

  let root = o.cwd;
  const git = async (args: string[]): Promise<string> =>
    (await promisify(execFile)(toolPath('git', o.env), ['-c', 'core.fsmonitor=false', '--literal-pathspecs', ...args], { cwd: root, env: o.env, encoding: 'utf8', maxBuffer: 4 * MAX_FILE })).stdout;
  root = (await git(['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
  const names = async (args: string[]): Promise<string[]> => (await git([...args, '-z'])).split('\0').filter(Boolean);
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M'];

  // Path now -> path in HEAD, for the files that HEAD has under another name.
  const renamed = new Map<string, string>();
  const changed: string[] = [];
  // "<status>\0<path>\0", and for a rename "R<score>\0<old>\0<new>\0".
  const fields = await names([...diff, '--name-status', 'HEAD']);
  for (let i = 0; i < fields.length; ) {
    const status = fields[i++]!;
    const file = fields[i++]!;
    if (status.startsWith('R')) {
      const now = fields[i++]!;
      renamed.set(now, file);
      changed.push(now);
    } else if (status !== 'D') changed.push(file);
  }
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

  /** The numbers of the lines that HEAD does not have. */
  const added = async (file: string, cached: boolean): Promise<(line: number) => boolean> => {
    if (!cached && untracked.has(file)) return () => true;
    const from = renamed.get(file);
    const patch = await git([...diff, '-U0', '--text', ...(cached ? ['--cached'] : ['HEAD']), '--', ...(from === undefined ? [] : [from]), file]);
    const ranges = [...patch.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)].map((m) => [Number(m[1]), Number(m[1]) + Number(m[2] ?? 1)] as const);
    return (line) => ranges.some(([a, b]) => line >= a && line < b);
  };

  const allowed = allowedOf(root, o.changeId, o.env);
  const secrets = secretValuesFrom(o.env);
  const found = new Set<string>();
  const scan = async (files: { file: string; text: string }[], message: string, where: (file: string | null, line: number | null) => Promise<string | null>): Promise<void> => {
    const r = await scanText({ program, files, message });
    if (!r.ok) return;
    for (const f of r.findings) {
      if (f.confidence === 'low' || allowed.some((k) => k.file === f.file && k.kind === f.kind && k.line === f.line)) continue;
      const place = await where(f.file, f.line);
      if (place !== null) found.add(`- ${place}: ${f.title} (${f.kind})`);
    }
  };
  const inFile = (cached: boolean) => async (file: string | null, line: number | null): Promise<string | null> => {
    if (file === null) return 'the commit command or its message';
    return (await added(file, cached))(line ?? 0) ? `${JSON.stringify(scrubSecrets(file, secrets))}, line ${line}` : null;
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

/** The reasons, or none when they take longer than `ms`. */
export async function withDeadline(work: Promise<string[]>, ms: number): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<string[]>((done) => { timer = setTimeout(done, ms, []); })]);
  } finally {
    clearTimeout(timer);
  }
}

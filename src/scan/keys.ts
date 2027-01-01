/**
 * The keys in a change: in every commit and commit message of it, or in what is about to be committed. git runs on the
 * trusted side of a repository the agent can write, so it obeys nothing of it that could hide content.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { toolPath } from '../cli/runner.js';
import { runBetterleaks, type Confidence, type RawFinding } from './betterleaks.js';

export interface KeyFinding { id: string; kind: string; title: string; confidence: Confidence; commit: string; file: string | null; line: number | null; inTip: boolean }
export type KeyScan = { ok: true; commits: number; findings: KeyFinding[] } | { ok: false; detail: string };
type TextFinding = Pick<KeyFinding, 'kind' | 'title' | 'confidence' | 'file' | 'line'>;

const SHA = /^[0-9a-f]{40}$/;
/** zforge's own text records that are masked when they are written. */
const LEFT_OUT = /^zforge-evidence\/[^/]+\/(test-output\.txt|security-scan\.json)$/;
/** An explicit limit, high enough for any change, whatever the configuration says. */
const RENAMES = ['-M', '-l32767'];
/** The program skips larger files too. */
const MAX_BLOB = 64 << 20;

/** An error whose message holds nothing of the repository. */
class Failed extends Error {}

const reason = (e: unknown): string => {
  if (e instanceof Failed) return e.message;
  const { code } = e as { code?: unknown };
  return `the scan could not run (${typeof code === 'string' ? code : 'unknown'})`;
};

export type Git = (args: string[]) => Promise<Buffer>;

/** No configuration, hooks, attributes, replace refs, grafts or commit graph of anyone. */
export function hardenedGit(gitDir: string): Git {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  Object.assign(env, {
    GIT_DIR: gitDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null', XDG_CONFIG_HOME: '/nonexistent',
  });
  const options = [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null', '-c', 'diff.external=',
    '-c', 'core.commitGraph=false', '-c', 'core.quotePath=true', '-c', 'core.bigFileThreshold=512m', '-c', 'protocol.allow=never', '--literal-pathspecs',
  ];
  return async (args) => {
    try {
      const { stdout } = await promisify(execFile)(toolPath('git', env), [...options, ...args], { env, encoding: 'buffer', maxBuffer: 4 * MAX_BLOB });
      return stdout;
    } catch {
      throw new Failed(`git ${args[0]} failed`);
    }
  };
}

async function inTempFolder<T>(work: (dir: string) => Promise<T>): Promise<T> {
  // mkdtemp makes it with mode 700.
  const dir = mkdtempSync(join(tmpdir(), 'zforge-keys-'));
  try {
    return await work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Names that Windows keeps for devices, with any extension. */
const DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** A path of the repository as a file that every system can write, below the folder of its own number. */
export const safeName = (file: string): string[] =>
  file.split('/').map((part) => {
    if (part === '' || part === '.' || part === '..') return '_';
    const name = part.replace(/[\u0000-\u001f\u007f<>:"|?*\\]/g, '_').replace(/[. ]+$/, (end) => '_'.repeat(end.length));
    return DEVICE.test(name) ? `_${name}` : name;
  });

/** Scans the contents as files; `index` says which of them a finding is in. */
async function scanContents(program: string, contents: { file: string; bytes: Buffer | string }[], signal?: AbortSignal): Promise<(RawFinding & { index: number })[]> {
  return inTempFolder(async (dir) => {
    mkdirSync(join(dir, 'files'));
    contents.forEach((c, i) => {
      const path = join(dir, 'files', String(i), ...safeName(c.file));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, c.bytes);
    });
    const r = await runBetterleaks({ program, mode: ['filesystem', 'files'], cwd: dir, signal });
    if (!r.ok) throw new Failed(r.detail);
    return r.findings.map((f) => {
      const index = Number(f.file?.split(/[\\/]/)[1]);
      if (contents[index] === undefined) throw new Failed('the program named a file it was not given');
      return { ...f, index };
    });
  });
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** `leak-` and the start of the hash of where a finding is; six characters, more where two would be equal. */
export function findingIds(places: string[][], hash: (s: string) => string = sha256): string[] {
  const hashes = places.map((p) => hash(JSON.stringify(p)));
  return hashes.map((h) => {
    let n = 6;
    while (n < h.length && hashes.some((other) => other !== h && other.startsWith(h.slice(0, n)))) n++;
    return `leak-${h.slice(0, n)}`;
  });
}

const unique = <T>(list: T[], key: (v: T) => unknown[]): T[] => [...new Map(list.map((v) => [JSON.stringify(key(v)), v])).values()];

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** A path as git writes it in a diff header: in quotes with C escapes when it holds special or non-ASCII bytes. */
function unquote(path: string): string {
  if (!path.startsWith('"')) return path;
  const bytes: number[] = [];
  for (const [, octal, escaped, plain] of path.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/g)) {
    if (octal !== undefined) bytes.push(parseInt(octal, 8));
    else if (escaped !== undefined) bytes.push(ESCAPES[escaped] ?? escaped.charCodeAt(0));
    else bytes.push(...Buffer.from(plain!));
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * For each file of a merge that differs from all its parents, the lines that none of them has. Renames are followed, so
 * that a line the default branch added to a file the change had renamed counts as the parent's.
 */
async function ownLines(git: Git, commit: string): Promise<Map<string, Set<number>>> {
  const diff = await git(['diff-tree', '-r', '-c', ...RENAMES, '-p', '-U0', '--no-commit-id', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--diff-algorithm=myers', commit]);
  const files = new Map<string, Set<number>>();
  let own = new Set<number>();
  let parents = 0;
  let line = 0;
  for (const text of diff.toString('utf8').split('\n')) {
    if (text.startsWith('diff --combined ')) {
      own = new Set();
      files.set(unquote(text.slice('diff --combined '.length)), own);
      parents = 0;
      continue;
    }
    // "@@@ -a -b +c,d @@@": one "@" and one prefix column for each parent.
    const hunk = /^(@{3,}) .*?\+(\d+)/.exec(text);
    if (hunk) {
      parents = hunk[1]!.length - 1;
      line = Number(hunk[2]);
      continue;
    }
    if (parents === 0 || text.startsWith('\\')) continue;
    const columns = text.slice(0, parents);
    if (columns.includes('-')) continue;
    if (columns === '+'.repeat(parents)) own.add(line);
    line++;
  }
  return files;
}

/** Path -> blob id of every file of a commit. */
async function treeOf(git: Git, commit: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const entry of (await git(['ls-tree', '-r', '-z', '--full-tree', commit])).toString('utf8').split('\0')) {
    // "<mode> <type> <id>\t<path>"
    const tab = entry.indexOf('\t');
    if (tab > 0) out.set(entry.slice(tab + 1), entry.slice(0, tab).split(' ')[2]!);
  }
  return out;
}

/** The program names a file in an archive "outer!inner". The file of the repository, or null when the name has none. */
function fileOfRepository(tree: Map<string, string>, name: string): string | null {
  if (tree.has(name)) return name;
  for (let at = name.indexOf('!'); at >= 0; at = name.indexOf('!', at + 1)) {
    if (tree.has(name.slice(0, at))) return name.slice(0, at);
  }
  return null;
}

/** Drops what a merge only took over from one of its parents. `merges`: each merge with its parents. */
async function withoutInherited(git: Git, findings: RawFinding[], merges: Map<string, string[]>, tree: (commit: string) => Promise<Map<string, string>>): Promise<RawFinding[]> {
  const diffs = new Map<string, Map<string, Set<number>>>();
  const inherits = async (f: RawFinding, parents: string[]): Promise<boolean> => {
    const commit = f.commit!;
    if (!diffs.has(commit)) diffs.set(commit, await ownLines(git, commit));
    const own = diffs.get(commit)!.get(f.file!);
    if (own !== undefined) {
      for (let line = f.line; line <= f.endLine; line++) if (own.has(line)) return false;
      return true;
    }
    const merged = await tree(commit);
    const file = fileOfRepository(merged, f.file!);
    // Not found by this name: kept, rather than dropped unseen.
    if (file === null) return false;
    // A file the merge did not change against one of its parents.
    if (file === f.file) return true;
    // An archive: taken over when a parent has the same one.
    for (const parent of parents) if ([...(await tree(parent)).values()].includes(merged.get(file)!)) return true;
    return false;
  };
  const out: RawFinding[] = [];
  for (const f of findings) {
    const parents = merges.get(f.commit!);
    if (f.file === null || parents === undefined || !(await inherits(f, parents))) out.push(f);
  }
  return out;
}

interface Rename { commit: string; from: string; to: string }

/** Every rename of base..tip, commit by commit; a merge is compared with each of its parents. */
async function renamesOf(git: Git, base: string, tip: string): Promise<Rename[]> {
  // "\x01<commit>\0", then "R<score>\0<old>\0<new>\0" for each rename of it, the first after a line break.
  const fields = (await git(['log', '--topo-order', '--reverse', '--diff-merges=separate', '--no-show-signature', '--no-ext-diff', '--no-textconv', '--name-status', ...RENAMES, '--diff-filter=R', '-z', '--format=%x01%H', tip, `^${base}`])).toString('utf8').split('\0');
  const renames: Rename[] = [];
  let commit = '';
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!.replace(/^\n/, '');
    if (field.startsWith('\x01')) commit = field.slice(1);
    else if (/^R\d+$/.test(field)) renames.push({ commit, from: fields[++i]!, to: fields[++i]! });
  }
  return renames;
}

/** `commit` and what it comes from, as far as the change's own commits go. */
function history(parents: Map<string, string[]>, commit: string): Set<string> {
  const seen = new Set([commit]);
  for (const c of seen) for (const p of parents.get(c) ?? []) if (parents.has(p)) seen.add(p);
  return seen;
}

/** Every name the file had after `before`, the commits up to the one that holds the finding. */
function namesSince(renames: Rename[], before: Set<string>, file: string): string[] {
  const names = new Set([file]);
  let size = 0;
  while (size < names.size) {
    size = names.size;
    for (const r of renames) if (!before.has(r.commit) && names.has(r.from)) names.add(r.to);
  }
  return [...names];
}

/** For each finding, whether its file at the tip, under any name it has had since, still gives one of its kind. */
async function stillThere(git: Git, program: string, base: string, tip: string, parents: Map<string, string[]>, findings: RawFinding[], tree: (commit: string) => Promise<Map<string, string>>): Promise<boolean[]> {
  const renames = findings.some((f) => f.file !== null) ? await renamesOf(git, base, tip) : [];
  const paths: string[][] = [];
  for (const f of findings) {
    if (f.file === null) {
      paths.push([]);
      continue;
    }
    const file = fileOfRepository(await tree(f.commit!), f.file) ?? f.file;
    paths.push(namesSince(renames, history(parents, f.commit!), file));
  }
  const contents: { file: string; bytes: Buffer }[] = [];
  for (const file of new Set(paths.flat())) {
    // "<mode> <type> <id> <size>\t<path>"
    const [, type, id, size] = (await git(['ls-tree', '-z', '-l', tip, '--', file])).toString('utf8').split('\t')[0]!.split(/ +/);
    if (type === 'blob' && Number(size) <= MAX_BLOB) contents.push({ file, bytes: await git(['cat-file', 'blob', id!]) });
  }
  if (contents.length === 0) return findings.map(() => false);
  const now = new Set((await scanContents(program, contents)).map((f) => JSON.stringify([contents[f.index]!.file, f.kind])));
  return findings.map((f, i) => paths[i]!.some((path) => now.has(JSON.stringify([path, f.kind]))));
}

const compare = <T extends string | number>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);
/** By file, line, column and kind, so that the order does not change between runs. */
const byPlace = (a: RawFinding & { name: string | null }, b: RawFinding & { name: string | null }): number =>
  compare(a.name ?? '', b.name ?? '') || compare(a.line, b.line) || compare(a.column, b.column) || compare(a.kind, b.kind);

/** The commits of base..tip. `git` runs in the repository `gitDir`. */
export async function scanKeys(o: { program: string; gitDir: string; base: string; tip: string }): Promise<KeyScan> {
  try {
    const gitDir = resolve(o.gitDir);
    // Full ids only: the program read a branch with a short name as a commit id and reported clean.
    if (![o.tip, o.base].every((id) => SHA.test(id))) throw new Failed('a commit was not given as a full id');
    const git = hardenedGit(gitDir);
    const { tip, base } = o;
    const rows = (await git(['rev-list', '--topo-order', '--reverse', '--parents', tip, `^${base}`])).toString('utf8').split('\n').filter((l) => l !== '').map((l) => l.split(' '));
    if (rows.length === 0) return { ok: true, commits: 0, findings: [] };
    const commits = new Set(rows.map((r) => r[0]!));
    const merges = new Map(rows.filter((r) => r.length > 2).map((r) => [r[0]!, r.slice(1)]));
    const order = new Map(rows.map((r, i) => [r[0]!, i]));
    const trees = new Map<string, Promise<Map<string, string>>>();
    const tree = (commit: string): Promise<Map<string, string>> => {
      if (!trees.has(commit)) trees.set(commit, treeOf(git, commit));
      return trees.get(commit)!;
    };

    const raw = await inTempFolder(async (dir) => {
      const list = join(dir, 'commits');
      writeFileSync(list, [...commits].join('\n') + '\n');
      // External objects: a linked worktree or a shared clone keeps them elsewhere.
      const mode = ['git', gitDir, '--commit-list-file', list, '--include', 'commit-messages', '--include', 'merges', '--allow-external-objects'];
      const r = await runBetterleaks({ program: o.program, mode, cwd: dir });
      if (!r.ok) throw new Failed(r.detail);
      return r.findings;
    });
    if (!raw.every((f) => f.commit !== null && commits.has(f.commit))) throw new Failed('the program named a commit it was not given');

    const wanted = unique(raw.filter((f) => f.file === null || !LEFT_OUT.test(f.file)), (f) => [f.kind, f.commit, f.file, f.line, f.column]);
    const own = (await withoutInherited(git, wanted, merges, tree))
      .map((f) => ({ ...f, name: f.file }))
      // Oldest commit first.
      .sort((a, b) => compare(order.get(a.commit!)!, order.get(b.commit!)!) || byPlace(a, b));
    const parents = new Map(rows.map((r) => [r[0]!, r.slice(1)]));
    const inTip = await stillThere(git, o.program, base, tip, parents, own, tree);
    const names = findingIds(own.map((f) => [f.kind, f.commit!, f.file ?? '', String(f.line), String(f.column)]));
    const findings = own.map((f, i) => ({
      id: names[i]!, kind: f.kind, title: f.title, confidence: f.confidence, commit: f.commit!, file: f.file, line: f.line, inTip: inTip[i]!,
    }));
    return { ok: true, commits: commits.size, findings };
  } catch (e) {
    return { ok: false, detail: reason(e) };
  }
}

/** What is about to be committed: text of added lines per file, and the message. Lines count within each text. */
export async function scanText(o: { program: string; files: { file: string; text: string }[]; message: string; signal?: AbortSignal }): Promise<{ ok: true; findings: TextFinding[] } | { ok: false; detail: string }> {
  try {
    const texts = o.files.filter((f) => !LEFT_OUT.test(f.file)).map((f) => ({ name: f.file as string | null, file: f.file, bytes: f.text }));
    if (o.message !== '') texts.push({ name: null, file: 'commit-message.txt', bytes: o.message });
    if (texts.length === 0) return { ok: true, findings: [] };
    const found = unique(await scanContents(o.program, texts, o.signal), (f) => [f.index, f.kind, f.line, f.column])
      .map((f) => ({ ...f, name: texts[f.index]!.name }))
      .sort(byPlace);
    return { ok: true, findings: found.map((f) => ({ kind: f.kind, title: f.title, confidence: f.confidence, file: f.name, line: f.line })) };
  } catch (e) {
    return { ok: false, detail: reason(e) };
  }
}

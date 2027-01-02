/**
 * The keys in a change: in every commit and commit message of it, or in what is about to be committed. git runs on the
 * trusted side of a repository the agent can write, so it obeys nothing of it that could hide content.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { toolPath } from '../cli/runner.js';
import { removeQuietly, runBetterleaks, type Confidence, type RawFinding } from './betterleaks.js';

export interface KeyFinding { id: string; kind: string; title: string; confidence: Confidence; commit: string; file: string | null; line: number | null; inTip: boolean }
export type KeyScan = { ok: true; commits: number; findings: KeyFinding[] } | { ok: false; detail: string };
/** `endLine`: only for a finding over several lines. */
type TextFinding = Pick<KeyFinding, 'kind' | 'title' | 'confidence' | 'file' | 'line'> & { endLine?: number };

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

export type Git = (args: string[], input?: string) => Promise<Buffer>;

/**
 * No configuration, hooks, attributes, replace refs, grafts or commit graph of anyone. `deadline` (ms since 1970): git is
 * stopped there and the call fails.
 */
export function hardenedGit(gitDir: string, deadline?: number): Git {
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
  return async (args, input) => {
    try {
      const run = promisify(execFile)(toolPath('git', env), [...options, ...args], { env, encoding: 'buffer', maxBuffer: 4 * MAX_BLOB, ...(deadline === undefined ? {} : { timeout: Math.max(1, deadline - Date.now()) }) });
      if (input !== undefined) run.child.stdin?.end(input);
      const { stdout } = await run;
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
    removeQuietly(dir);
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
async function scanContents(program: string, contents: { file: string; bytes: Buffer | string }[], signal?: AbortSignal): Promise<(RawFinding & { index: number; inner: boolean })[]> {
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
      // A file inside an archive has a longer name than the one that was written.
      const inner = !f.file!.replaceAll('\\', '/').endsWith(`/${safeName(contents[index]!.file).join('/')}`);
      return { ...f, index, inner };
    });
  });
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** `prefix` and the start of the hash of where a finding is; six characters, more where two would be equal. */
export function findingIds(places: string[][], hash: (s: string) => string = sha256, prefix = 'leak-'): string[] {
  const hashes = places.map((p) => hash(JSON.stringify(p)));
  return hashes.map((h) => {
    let n = 6;
    while (n < h.length && hashes.some((other) => other !== h && other.startsWith(h.slice(0, n)))) n++;
    return `${prefix}${h.slice(0, n)}`;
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

type MergeLines = (commit: string) => Promise<Map<string, Set<number>>>;

/** Drops what a merge only took over from one of its parents. `merges`: each merge with its parents. */
async function withoutInherited(findings: RawFinding[], merges: Map<string, string[]>, tree: (commit: string) => Promise<Map<string, string>>, mergeLines: MergeLines): Promise<RawFinding[]> {
  const inherits = async (f: RawFinding, parents: string[]): Promise<boolean> => {
    const commit = f.commit!;
    const own = (await mergeLines(commit)).get(f.file!);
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

/** For each finding, every name its file has had since its commit, the name at that commit first. None for a message. */
async function namesOf(git: Git, base: string, tip: string, parents: Map<string, string[]>, findings: RawFinding[], tree: (commit: string) => Promise<Map<string, string>>): Promise<string[][]> {
  const renames = findings.some((f) => f.file !== null) ? await renamesOf(git, base, tip) : [];
  const out: string[][] = [];
  for (const f of findings) {
    if (f.file === null) {
      out.push([]);
      continue;
    }
    const file = fileOfRepository(await tree(f.commit!), f.file) ?? f.file;
    out.push(namesSince(renames, history(parents, f.commit!), file));
  }
  return out;
}

/** The files the change adds or alters, from where it left the default branch to the tip; with the old name of a renamed one. */
async function touchedFiles(git: Git, from: string, tip: string): Promise<Map<string, string | undefined>> {
  // "<status>\0<path>\0", and for a rename "R<score>\0<old>\0<new>\0".
  const fields = (await git(['diff-tree', '-r', '-z', ...RENAMES, '--name-status', from, tip])).toString('utf8').split('\0');
  const out = new Map<string, string | undefined>();
  for (let i = 0; i + 1 < fields.length; ) {
    const status = fields[i++]!;
    const old = status.startsWith('R') ? fields[i++]! : undefined;
    const file = fields[i++]!;
    if (status !== 'D' && !LEFT_OUT.test(file)) out.set(file, old);
  }
  return out;
}

type TipFinding = RawFinding & { path: string; inner: boolean };

/** Scans the tip's version of each of these files that is there, all in one run. */
async function scanTip(git: Git, program: string, tip: string, files: Set<string>): Promise<TipFinding[]> {
  // "<mode> <type> <id> <size>\t<path>"
  const wanted: { file: string; id: string; size: number }[] = [];
  for (const entry of (await git(['ls-tree', '-r', '-z', '-l', '--full-tree', tip])).toString('utf8').split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0 || !files.has(entry.slice(tab + 1))) continue;
    const [, type, id, size] = entry.slice(0, tab).split(/ +/);
    if (type === 'blob' && Number(size) <= MAX_BLOB) wanted.push({ file: entry.slice(tab + 1), id: id!, size: Number(size) });
  }
  if (wanted.length === 0) return [];
  const contents: { file: string; bytes: Buffer }[] = [];
  /** One git call for many files, of at most MAX_BLOB bytes together or one file. */
  for (let at = 0; at < wanted.length; ) {
    let end = at;
    for (let sum = 0; end < wanted.length && (end === at || sum + wanted[end]!.size <= MAX_BLOB); end++) sum += wanted[end]!.size;
    const out = await git(['cat-file', '--batch'], wanted.slice(at, end).map((w) => `${w.id}\n`).join(''));
    // "<id> blob <size>\n<bytes>\n" for each.
    let from = 0;
    for (; at < end; at++) {
      const start = out.indexOf(10, from) + 1;
      contents.push({ file: wanted[at]!.file, bytes: out.subarray(start, start + wanted[at]!.size) });
      from = start + wanted[at]!.size + 1;
    }
  }
  return (await scanContents(program, contents)).map((f) => ({ ...f, path: contents[f.index]!.file }));
}

/** The lines of `file` at the tip that `from` does not have. */
async function addedLines(git: Git, from: string, tip: string, file: string, old: string | undefined): Promise<Set<number>> {
  const patch = await git(['diff-tree', '-r', '-p', '-U0', ...RENAMES, '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--diff-algorithm=myers', from, tip, '--', ...(old === undefined ? [] : [old]), file]);
  const out = new Set<number>();
  for (const [, start, count] of patch.toString('utf8').matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
    for (let i = 0; i < Number(count ?? 1); i++) out.add(Number(start) + i);
  }
  return out;
}

interface Origin { commit: string; line: number; file: string }

/** For each line from `first` to `last` of the file at the tip: the commit that wrote it, and its line and file there. */
async function blame(git: Git, tip: string, file: string, first: number, last: number): Promise<Map<number, Origin>> {
  // An empty --ignore-revs-file drops the list that the repository's config can name.
  const text = (await git(['blame', '--line-porcelain', '--no-textconv', '--ignore-revs-file=', '-L', `${first},${last}`, tip, '--', file])).toString('utf8');
  const out = new Map<number, Origin>();
  let at: { commit: string; line: number; final: number } | undefined;
  for (const row of text.split('\n')) {
    const head = /^([0-9a-f]{40}) (\d+) (\d+)/.exec(row);
    if (head) at = { commit: head[1]!, line: Number(head[2]), final: Number(head[3]) };
    else if (at !== undefined && row.startsWith('filename ')) out.set(at.final, { commit: at.commit, line: at.line, file: unquote(row.slice('filename '.length)) });
  }
  return out;
}

/**
 * The lines of a finding over several lines that can make it new: those between the first and the last, because other
 * text can stand on these two beside a key that was there. Of two lines the second, where a value stands below its name.
 */
export const valueLines = (line: number, endLine: number): number[] =>
  endLine - line === 1 ? [endLine] : Array.from({ length: Math.max(endLine - line - 1, 0) }, (_, i) => line + 1 + i);

/**
 * Keys over several lines whose first line the change did not write, such as a private key with a new body under an old
 * `-----BEGIN` line: the scan of the commits reads added lines only, so it does not see them. Each is placed at the
 * newest commit of the change that wrote a line of it which no finding of the commits holds.
 */
async function replacedBodies(o: {
  git: Git; from: string; tip: string; now: TipFinding[]; touched: Map<string, string | undefined>; history: RawFinding[]; names: string[][];
  order: Map<string, number>; merges: Map<string, string[]>; mergeLines: MergeLines;
}): Promise<RawFinding[]> {
  const out: RawFinding[] = [];
  const added = new Map<string, Set<number>>();
  for (const f of o.now) {
    if (f.inner || f.endLine === f.line || !o.touched.has(f.path)) continue;
    if (!added.has(f.path)) added.set(f.path, await addedLines(o.git, o.from, o.tip, f.path, o.touched.get(f.path)));
    const lines = valueLines(f.line, f.endLine).filter((l) => added.get(f.path)!.has(l));
    if (lines.length === 0) continue;
    const origins = await blame(o.git, o.tip, f.path, f.line, f.endLine);
    let place: Origin | undefined;
    for (const line of lines) {
      const origin = origins.get(line);
      // Not a commit of the change: it came from the default branch.
      if (origin === undefined || !o.order.has(origin.commit)) continue;
      if (o.merges.has(origin.commit) && !(await o.mergeLines(origin.commit)).get(origin.file)?.has(origin.line)) continue;
      const held = o.history.some((h, i) => h.kind === f.kind && h.commit === origin.commit && o.names[i]![0] === origin.file && origin.line >= h.line && origin.line <= h.endLine);
      if (held) continue;
      if (place === undefined || o.order.get(origin.commit)! > o.order.get(place.commit)!) place = origin;
    }
    if (place !== undefined) {
      out.push({ kind: f.kind, title: f.title, confidence: f.confidence, commit: place.commit, file: place.file, line: place.line, endLine: place.line, column: f.column });
    }
  }
  return out;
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
    const lines = new Map<string, Promise<Map<string, Set<number>>>>();
    const mergeLines: MergeLines = (commit) => {
      if (!lines.has(commit)) lines.set(commit, ownLines(git, commit));
      return lines.get(commit)!;
    };
    const committed = await withoutInherited(wanted, merges, tree, mergeLines);
    const names = await namesOf(git, base, tip, new Map(rows.map((r) => [r[0]!, r.slice(1)])), committed, tree);
    // Where the change left the default branch.
    const from = (await git(['merge-base', base, tip]).catch(() => Buffer.from(base))).toString('utf8').trim();
    const touched = await touchedFiles(git, from, tip);
    const now = await scanTip(git, o.program, tip, new Set([...names.flat(), ...touched.keys()]));
    const there = new Set(now.map((f) => JSON.stringify([f.path, f.kind])));
    const replaced = await replacedBodies({ git, from, tip, now, touched, history: committed, names, order, merges, mergeLines });
    const all = [
      ...committed.map((f, i) => ({ ...f, inTip: names[i]!.some((path) => there.has(JSON.stringify([path, f.kind]))) })),
      ...unique(replaced, (f) => [f.kind, f.commit, f.file, f.line, f.column]).map((f) => ({ ...f, inTip: true })),
    ]
      .map((f) => ({ ...f, name: f.file }))
      // Oldest commit first.
      .sort((a, b) => compare(order.get(a.commit!)!, order.get(b.commit!)!) || byPlace(a, b));
    const ids = findingIds(all.map((f) => [f.kind, f.commit!, f.file ?? '', String(f.line), String(f.column)]));
    const findings = all.map((f, i) => ({
      id: ids[i]!, kind: f.kind, title: f.title, confidence: f.confidence, commit: f.commit!, file: f.file, line: f.line, inTip: f.inTip,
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
    return { ok: true, findings: found.map((f) => ({ kind: f.kind, title: f.title, confidence: f.confidence, file: f.name, line: f.line, ...(f.endLine > f.line ? { endLine: f.endLine } : {}) })) };
  } catch (e) {
    return { ok: false, detail: reason(e) };
  }
}

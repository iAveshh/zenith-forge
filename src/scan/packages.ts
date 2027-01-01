/**
 * The packages with known problems that a change brings in: the package files of the change and of the commit it left
 * from are written into one private folder, one run reads both, and the two sides are compared.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import picomatch from 'picomatch';
import { PACKAGE_FILES } from '../config/schema.js';
import { removeQuietly } from './betterleaks.js';
import { findingIds, hardenedGit, type Git } from './keys.js';
import { runOsv, type OsvProblem, type OsvRun } from './osv.js';
import { OSV_VERSION, type ToolResult } from './tool.js';

export interface PackageFinding { id: string; kind: 'problem' | 'unreadable'; level: 'stop' | 'warn'; ecosystem: string; name: string; version: string; file: string; problem: string; title: string; severity: number | null; fixed: string[] }
export type PackageScan =
  | { ok: true; state: 'unchanged'; of: string }
  | { ok: true; state: 'checked' | 'no-lock-file'; of: string; files: number; existing: number; findings: PackageFinding[] }
  | { ok: false; of: string; detail: string };

const SHA = /^[0-9a-f]{40}$/;
const MAX_FILE = 10 << 20;
const MAX_FILES = 2000;
const STOP_FROM = 7;
const isPackageFile = picomatch([...PACKAGE_FILES], { dot: true, flags: 's' });

/** An error with one of our own sentences. */
class Failed extends Error {}

const reason = (e: unknown): string => {
  if (e instanceof Failed) return e.message;
  const { code } = e as { code?: unknown };
  return `the scan could not run (${typeof code === 'string' ? code : 'unknown'})`;
};

/** Path and blob id of a package file. */
type Listed = [path: string, id: string];

/** The plain files among the package files of a commit (no links, no submodules), in the order of their paths. */
async function packageFiles(git: Git, commit: string): Promise<Listed[]> {
  const files: Listed[] = [];
  for (const entry of (await git(['ls-tree', '-r', '-z', '-l', '--full-tree', commit])).toString('utf8').split('\0')) {
    // "<mode> <type> <id> <size>\t<path>"
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const path = entry.slice(tab + 1);
    const [mode, , id, size] = entry.slice(0, tab).split(/ +/);
    if (!mode!.startsWith('100') || !isPackageFile(path)) continue;
    if (Number(size) > MAX_FILE) throw new Failed('a package file is larger than 10 MB');
    files.push([path, id!]);
  }
  if (files.length > MAX_FILES) throw new Failed(`there are more than ${MAX_FILES} package files`);
  return files.sort(([a], [b]) => (a < b ? -1 : 1));
}

const writable = (path: string): boolean => !/[\u0000-\u001f\u007f]/.test(path) && !path.startsWith('/') && !path.split('/').includes('..');

async function writeSide(git: Git, dir: string, files: Listed[]): Promise<void> {
  mkdirSync(dir, { recursive: true });
  for (const [path, id] of files.filter(([path]) => writable(path))) {
    const to = join(dir, ...path.split('/'));
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, await git(['cat-file', 'blob', id]));
  }
}

async function runOnBoth(program: string, git: Git, before: Listed[], change: Listed[]): Promise<OsvRun> {
  // mkdtemp makes it with mode 700.
  const dir = mkdtempSync(join(tmpdir(), 'zforge-packages-'));
  try {
    const scan = join(dir, 'scan');
    await writeSide(git, join(scan, 'before'), before);
    await writeSide(git, join(scan, 'change'), change);
    return await runOsv({ program, folder: scan });
  } finally {
    removeQuietly(dir);
  }
}

interface Side { read: Set<string>; broken: Set<string>; problems: OsvProblem[] }

/** What the run says about the files below `name`, with paths of the repository. */
function side(run: Extract<OsvRun, { ok: true }>, name: 'before' | 'change'): Side {
  const prefix = `${name}/`;
  const own = (paths: string[]): Set<string> => new Set(paths.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length)));
  const problems = run.problems.filter((p) => p.file.startsWith(prefix)).map((p) => ({ ...p, file: p.file.slice(prefix.length) }));
  return { read: own(run.read), broken: own(run.broken), problems };
}

type Draft = Omit<PackageFinding, 'id'>;

/** The problems of the change that the side before does not have under any of their names. */
function newProblems(before: OsvProblem[], change: OsvProblem[]): Draft[] {
  const keys = (p: OsvProblem): string[] => p.names.map((n) => JSON.stringify([p.ecosystem, p.name, n]));
  const known = new Set(before.flatMap(keys));
  const out = new Map<string, Draft>();
  // The first file in order stands for a finding that is in several.
  for (const p of [...change].sort((a, b) => (a.file < b.file ? -1 : 1))) {
    const same = JSON.stringify([p.ecosystem, p.name, p.version, p.problem]);
    if (keys(p).some((k) => known.has(k)) || out.has(same)) continue;
    const { names: _, ...found } = p;
    out.set(same, { kind: 'problem', level: p.severity === null || p.severity >= STOP_FROM ? 'stop' : 'warn', ...found });
  }
  return [...out.values()];
}

const unreadable = (file: string): Draft => ({
  kind: 'unreadable', level: 'stop', ecosystem: '', name: '', version: '', file, problem: '', title: 'the file could not be read', severity: null, fixed: [],
});

/** The files that were read before and can no longer be. */
function lost(before: Side, change: Side, files: Listed[]): Draft[] {
  const paths = new Set([...change.broken].filter((p) => before.read.has(p)));
  // Nothing of the change was read, although it still has a package file.
  if (before.read.size > 0 && change.read.size === 0 && files.length > 0) {
    const there = new Set(files.map(([path]) => path));
    const read = [...before.read].sort();
    paths.add(read.find((p) => !there.has(p) || change.broken.has(p)) ?? read[0]!);
  }
  return [...paths].map(unreadable);
}

function withIds(drafts: Draft[]): PackageFinding[] {
  const order = (f: Draft): string => JSON.stringify([f.file, f.ecosystem, f.name, f.version, f.problem]);
  const sorted = [...drafts].sort((a, b) => (order(a) < order(b) ? -1 : 1));
  const places = sorted.map((f) => (f.kind === 'unreadable' ? [f.kind, f.file] : [f.kind, f.ecosystem, f.name, f.version, f.problem]));
  const ids = findingIds(places, undefined, 'pkg-');
  return sorted.map((f, i) => ({ id: ids[i]!, ...f }));
}

function compare(run: Extract<OsvRun, { ok: true }>, files: Listed[], of: string): PackageScan {
  const before = side(run, 'before');
  const change = side(run, 'change');
  // All package files removed is a result; otherwise no file that can be read on either side is not.
  const state = files.length > 0 && before.read.size === 0 && change.read.size === 0 ? 'no-lock-file' : 'checked';
  const existing = new Set(before.problems.map((p) => JSON.stringify([p.ecosystem, p.name, p.version]))).size;
  const findings = withIds([...newProblems(before.problems, change.problems), ...lost(before, change, files)]);
  return { ok: true, state, of, files: change.read.size, existing, findings };
}

/** `known`: the `of` of an earlier good result; equal means nothing to do, and null is returned. `program` is only called when it is needed. */
export async function scanPackages(o: { program: () => Promise<ToolResult>; gitDir: string; base: string; tip: string; known?: string }): Promise<PackageScan | null> {
  /** Empty until the package files are listed. */
  let of = '';
  try {
    if (![o.base, o.tip].every((id) => SHA.test(id))) throw new Failed('a commit was not given as a full id');
    const git = hardenedGit(resolve(o.gitDir));
    const from = await git(['merge-base', o.base, o.tip]).catch(() => {
      throw new Failed('the change has no commit in common with the default branch');
    });
    const before = await packageFiles(git, from.toString('utf8').trim());
    const change = await packageFiles(git, o.tip);
    of = createHash('sha256').update(JSON.stringify([OSV_VERSION, before, change])).digest('hex');
    if (of === o.known) return null;
    if (JSON.stringify(before) === JSON.stringify(change)) return { ok: true, state: 'unchanged', of };
    const program = await o.program();
    if (!program.ok) throw new Failed(`the scan program was not installed (${program.why}): ${program.detail}`);
    const run = await runOnBoth(program.path, git, before, change);
    if (!run.ok) throw new Failed(run.detail);
    return compare(run, change, of);
  } catch (e) {
    return { ok: false, of, detail: reason(e) };
  }
}

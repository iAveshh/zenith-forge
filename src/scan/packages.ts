/**
 * The packages with known problems that a change brings in: the package files of the change and of the commit it left
 * from are written into one private folder, one run reads both, and the two sides are compared. The package files are
 * those of `PACKAGE_FILE_FAMILIES` and every file that a requirements file names.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import picomatch from 'picomatch';
import { removeQuietly } from './betterleaks.js';
import { findingIds, hardenedGit, type Git } from './keys.js';
import { packageName, runOsv, TOTAL_MS, type OsvProblem, type OsvRun } from './osv.js';
import { OSV_VERSION, type ToolResult } from './tool.js';

export interface PackageFinding { id: string; kind: 'problem' | 'unreadable'; level: 'stop' | 'warn'; ecosystem: string; name: string; version: string; file: string; problem: string; title: string; severity: number | null; fixed: string[]; first?: true }
export type PackageScan =
  | { ok: true; state: 'unchanged'; of: string }
  | { ok: true; state: 'checked' | 'no-lock-file'; of: string; files: number; existing: number; findings: PackageFinding[] }
  | { ok: false; of: string; detail: string };

const SHA = /^[0-9a-f]{40}$/;
const MAX_FILE = 10 << 20;
const MAX_FILES = 2000;
const STOP_FROM = 7;

/** The names of package files by language: `PACKAGE_FILES` of the settings, and the other names the program reads. */
export const PACKAGE_FILE_FAMILIES: Readonly<Record<string, readonly string[]>> = {
  node: ['**/package.json', '**/package-lock.json', '**/npm-shrinkwrap.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/bun.lock', '**/bun.lockb', '**/pnpm-workspace.yaml'],
  python: [
    '**/requirements*.txt', '**/requirements/**/*.{txt,in}', '**/setup.py', '**/setup.cfg', '**/pdm.lock', '**/pyproject.toml', '**/Pipfile', '**/Pipfile.lock',
    '**/poetry.lock', '**/uv.lock', '**/pylock.toml', '**/pylock.*.toml',
  ],
  go: ['**/go.work', '**/go.work.sum', '**/go.mod', '**/go.sum'],
  rust: ['**/Cargo.toml', '**/Cargo.lock'],
  ruby: ['**/Gemfile', '**/Gemfile.lock', '**/gems.locked', '**/*.gemspec'],
  php: ['**/composer.json', '**/composer.lock'],
  java: [
    '**/pom.xml', '**/*.gradle', '**/*.gradle.kts', '**/gradle.properties', '**/gradle.lockfile', '**/buildscript-gradle.lockfile', '**/libs.versions.toml',
    '**/gradle-wrapper.properties', '**/gradle/verification-metadata.xml',
  ],
  dotnet: ['**/*.csproj', '**/*.fsproj', '**/packages.config', '**/packages.lock.json', '**/Directory.Packages.props'],
  dart: ['**/pubspec.yaml', '**/pubspec.lock'],
  elixir: ['**/mix.exs', '**/mix.lock'],
  deno: ['**/deno.lock'],
};
// `s`: a path can hold a line break.
const matcher = (patterns: readonly string[]): ((path: string) => boolean) => picomatch([...patterns], { dot: true, flags: 's' });
const FAMILIES = Object.entries(PACKAGE_FILE_FAMILIES).map(([name, patterns]) => [name, matcher(patterns)] as const);
const isPackageFile = matcher(Object.values(PACKAGE_FILE_FAMILIES).flat());
const isRequirements = matcher(['**/requirements*.txt', '**/requirements/**/*.{txt,in}']);
/** A file that only a requirements file names is one of Python. */
const familyOf = (path: string): string => FAMILIES.find(([, is]) => is(path))?.[0] ?? 'python';

/** An error with one of our own sentences. */
class Failed extends Error {}

const reason = (e: unknown): string => {
  if (e instanceof Failed) return e.message;
  const { code } = e as { code?: unknown };
  return `the scan could not run (${typeof code === 'string' ? code : 'unknown'})`;
};

/**
 * The lines of a requirements file, split and joined more ways than pip and the program do, so that nothing they follow
 * is missed.
 */
function lines(text: string): string[] {
  const splits = [text.split('\n'), text.split(/\r\n|\r|\n/)].map((split) => split.map((l) => l.replace(/\r$/, '')));
  const joined = splits.map((split) => split.join('\n').replace(/\\\n/g, '').split('\n'));
  // By itself, a line that is continued is read without its `\`.
  return [...new Set([...splits.map((split) => split.map((l) => l.replace(/\\$/, ''))), ...joined].flat())];
}

const unquoted = (s: string): string => s.replace(/^["']+|["']+$/g, '');

/** Leaves the repository, as the path stands and with `\` read as `/`. */
function escapes(from: string, target: string): boolean {
  return [target, target.replaceAll('\\', '/')].some((t) => {
    const path = posix.join(posix.dirname(from), t);
    return path === '..' || path.startsWith('../');
  });
}

/** Absolute, an address, or with a variable: where it leads cannot be told. */
const elsewhere = (from: string, target: string): boolean => /^[\\/]|^[A-Za-z]:|:\/\/|\$/.test(target) || escapes(from, target);

const writable = (path: string): boolean => !/[\u0000-\u001f\u007f]/.test(path) && !path.startsWith('/') && !path.split('/').includes('..');

interface Named { outside: boolean; files: { path: string; read: boolean }[] }

/**
 * What one `-r` or `-c` line of the file `from` names. `read`: by `-r`, which the program follows. `plain` says whether
 * the repository has such a file. Null for another line.
 */
function namedBy(from: string, line: string, plain: (path: string) => boolean): Named | null {
  const option = /^(?:(--requirement|--constraint)(?:\s*=\s*|\s+)?|(-[rc])\s*)(.*)$/s.exec(line.replaceAll('\u0085', ' ').trim());
  if (!option) return null;
  const follows = (name: string): boolean => name === '-r' || name === '--requirement';
  const rest = option[3]!;
  const uncommented = rest.replace(/(^|\s)#.*$/s, '').trim();
  // The program takes all that follows for one path; pip takes words, and further options.
  const whole = unquoted(uncommented);
  if (whole === '') return null;
  const target = (name: string, read: boolean) => ({ path: posix.join(posix.dirname(from), name), read, bad: elsewhere(from, name) });
  const further = [...uncommented.matchAll(/\s(-[rc]|--requirement|--constraint)(?:\s*=\s*|\s*)(\S+)/g)];
  const words = [target(unquoted(uncommented.split(/\s+/)[0]!), follows(option[1] ?? option[2]!)), ...further.map((m) => target(unquoted(m[2]!), follows(m[1]!)))];
  const one = target(whole, words[0]!.read);
  const targets = plain(one.path) ? [one] : words;
  const outside = escapes(from, unquoted(rest.trim())) || one.bad && escapes(from, whole) || targets.some((t) => t.bad || !plain(t.path));
  return { outside, files: outside ? [] : targets.map(({ path, read }) => ({ path, read })) };
}

/** Path and blob id of a package file. */
type Listed = [path: string, id: string];

interface Listing {
  files: Listed[];
  /** Requirements files that name a file outside the repository or one that is not there: not given to the program. */
  broken: Set<string>;
  /** The files that each requirements file names with `-r`, which are read where it is. */
  follows: Map<string, string[]>;
  /**
   * Files that only `-c` names and the program does not read by their name. Constraints install nothing by themselves,
   * so what cannot be read there is no finding.
   */
  constraints: Set<string>;
}

/** The package files of a commit, plain files only (no links, no submodules), in the order of their paths. */
async function packageFiles(git: Git, commit: string): Promise<Listing> {
  const tree = new Map<string, { id: string; size: number }>();
  for (const entry of (await git(['ls-tree', '-r', '-z', '-l', '--full-tree', commit])).toString('utf8').split('\0')) {
    // "<mode> <type> <id> <size>\t<path>"
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [mode, , id, size] = entry.slice(0, tab).split(/ +/);
    if (mode!.startsWith('100')) tree.set(entry.slice(tab + 1), { id: id!, size: Number(size) });
  }
  const found = new Set<string>();
  const add = (path: string): void => {
    if (found.has(path)) return;
    if (tree.get(path)!.size > MAX_FILE) throw new Failed('a package file is larger than 10 MB');
    if (found.size === MAX_FILES) throw new Failed(`there are more than ${MAX_FILES} package files`);
    found.add(path);
  };
  for (const path of tree.keys()) if (isPackageFile(path)) add(path);

  const broken = new Set<string>();
  const follows = new Map<string, string[]>();
  const requirements = new Set([...found].filter(isRequirements));
  const plain = (path: string): boolean => tree.has(path) && writable(path);
  // A set that grows is walked to its end: the named files are read for names too.
  for (const from of requirements) {
    const text = (await git(['cat-file', 'blob', tree.get(from)!.id])).toString('utf8');
    for (const line of lines(text)) {
      const named = namedBy(from, line, plain);
      if (named?.outside) broken.add(from);
      for (const { path, read } of named?.files ?? []) {
        add(path);
        requirements.add(path);
        if (read) follows.set(from, [...(follows.get(from) ?? []), path]);
      }
    }
  }
  const followed = new Set([...follows.values()].flat());
  // The program also reads a name such as "dev-requirements.txt".
  const constraints = new Set([...found].filter((path) => !isPackageFile(path) && !followed.has(path) && !/requirements[^/]*\.txt$/.test(path)));
  const files = [...found].sort().map((path): Listed => [path, tree.get(path)!.id]);
  return { files, broken, follows, constraints };
}

async function writeSide(git: Git, dir: string, { files, broken }: Listing): Promise<void> {
  mkdirSync(dir, { recursive: true });
  for (const [path, id] of files.filter(([path]) => writable(path) && !broken.has(path))) {
    const to = join(dir, ...path.split('/'));
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, await git(['cat-file', 'blob', id]));
  }
}

async function runOnBoth(program: string, git: Git, before: Listing, change: Listing, totalMs: number): Promise<OsvRun> {
  // mkdtemp makes it with mode 700.
  const dir = mkdtempSync(join(tmpdir(), 'zforge-packages-'));
  try {
    const scan = join(dir, 'scan');
    await writeSide(git, join(scan, 'before'), before);
    await writeSide(git, join(scan, 'change'), change);
    return await runOsv({ program, folder: scan, totalMs });
  } finally {
    removeQuietly(dir);
  }
}

interface Side { paths: string[]; read: Set<string>; broken: Set<string>; problems: OsvProblem[] }

/** What the run says about the files below `name`, with paths of the repository. */
function side(run: Extract<OsvRun, { ok: true }>, name: 'before' | 'change', listing: Listing): Side {
  const prefix = `${name}/`;
  const own = (paths: string[]): string[] => paths.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length));
  const problems = run.problems.filter((p) => p.file.startsWith(prefix)).map((p) => ({ ...p, file: p.file.slice(prefix.length) }));
  const broken = new Set([...own(run.broken), ...listing.broken]);
  const read = new Set(own(run.read));
  // The log names only the file that the program started with, not the files that it names.
  for (const file of read) for (const named of listing.follows.get(file) ?? []) read.add(named);
  for (const file of broken) read.delete(file);
  for (const file of listing.constraints) broken.delete(file);
  return { paths: listing.files.map(([path]) => path), read, broken, problems };
}

const folderOf = (path: string): string => path.slice(0, Math.max(path.lastIndexOf('/'), 0));
const isAbove = (folder: string, other: string): boolean => folder !== other && (folder === '' || other.startsWith(`${folder}/`));

/** The files of the language of `file` whose folder, seen from the folder of `file`, is as `where` asks. */
function ofFamily(files: Iterable<string>, file: string, where: (folder: string, own: string) => boolean): string[] {
  const family = familyOf(file);
  return [...files].filter((f) => familyOf(f) === family && where(folderOf(f), folderOf(file)));
}
const same = (folder: string, own: string): boolean => folder === own;
const near = (folder: string, own: string): boolean => folder === own || isAbove(folder, own);

type Draft = Omit<PackageFinding, 'id'>;

/** The problems of the change that the side before does not have under any of their names. */
function newProblems(before: Side, change: OsvProblem[]): Draft[] {
  const keys = (p: OsvProblem): string[] => p.names.map((n) => JSON.stringify([p.ecosystem, packageName(p.name, p.ecosystem), n]));
  const known = new Set(before.problems.flatMap(keys));
  // A first lock file: there were package files of its language near it, and none could be read.
  const isFirst = (file: string): boolean => {
    const there = ofFamily(before.paths, file, near);
    return there.length > 0 && !there.some((f) => before.read.has(f));
  };
  const out = new Map<string, Draft>();
  // The first file in order stands for a finding that is in several, one that is no first lock file before the others.
  const ordered = change.map((p) => ({ p, first: isFirst(p.file) })).sort((a, b) => Number(a.first) - Number(b.first) || (a.p.file < b.p.file ? -1 : 1));
  for (const { p, first } of ordered) {
    const key = JSON.stringify([p.ecosystem, p.name, p.version, p.problem]);
    if (keys(p).some((k) => known.has(k)) || out.has(key)) continue;
    const { names: _, ...found } = p;
    const level = !first && (p.severity === null || p.severity >= STOP_FROM) ? 'stop' : 'warn';
    out.set(key, { kind: 'problem', level, ...found, ...(first ? { first } : {}) });
  }
  return [...out.values()];
}

const unreadable = (file: string, level: 'stop' | 'warn'): Draft => ({
  kind: 'unreadable', level, ecosystem: '', name: '', version: '', file, problem: '', title: 'the file could not be read', severity: null, fixed: [],
});

/** The files that were read before and can no longer be, and the broken ones that never were. */
function unreadableFiles(before: Side, change: Side): Draft[] {
  const there = new Set(change.paths);
  // Another file of the folder that reads well, or one above, can hold what a gone file held, as when a project changes
  // its package manager or moves to the one lock file of a workspace. Nothing excuses a broken file.
  const gone = [...before.read].filter((file) => !there.has(file) && ofFamily(there, file, same).length > 0 && ofFamily(change.read, file, same).length === 0);
  return [
    ...gone.map((file) => unreadable(file, ofFamily(change.read, file, isAbove).length > 0 ? 'warn' : 'stop')),
    ...[...change.broken].map((file) => unreadable(file, before.read.has(file) ? 'stop' : 'warn')),
  ];
}

function withIds(drafts: Draft[]): PackageFinding[] {
  const order = (f: Draft): string => JSON.stringify([f.file, f.ecosystem, f.name, f.version, f.problem]);
  const sorted = [...drafts].sort((a, b) => (order(a) < order(b) ? -1 : 1));
  const places = sorted.map((f) => (f.kind === 'unreadable' ? [f.kind, f.file] : [f.kind, f.ecosystem, f.name, f.version, f.problem]));
  const ids = findingIds(places, undefined, 'pkg-');
  return sorted.map((f, i) => ({ id: ids[i]!, ...f }));
}

function compare(run: Extract<OsvRun, { ok: true }>, listings: { before: Listing; change: Listing }, of: string): PackageScan {
  const before = side(run, 'before', listings.before);
  const change = side(run, 'change', listings.change);
  // All package files removed is a result; otherwise no file that can be read on either side is not.
  const state = change.paths.length > 0 && before.read.size === 0 && change.read.size === 0 ? 'no-lock-file' : 'checked';
  const existing = new Set(before.problems.map((p) => JSON.stringify([p.ecosystem, p.name, p.version]))).size;
  const findings = withIds([...newProblems(before, change.problems), ...unreadableFiles(before, change)]);
  return { ok: true, state, of, files: change.read.size, existing, findings };
}

/**
 * `known`: the `of` of an earlier good result; equal means that the earlier result still holds, and `same` is returned.
 * `program` is only called when it is needed.
 */
export async function scanPackages(o: { program: () => Promise<ToolResult>; gitDir: string; base: string; tip: string; known?: string }): Promise<PackageScan | { ok: true; state: 'same' }> {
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
    of = createHash('sha256').update(JSON.stringify([OSV_VERSION, before.files, change.files])).digest('hex');
    if (of === o.known) return { ok: true, state: 'same' };
    if (JSON.stringify(before.files) === JSON.stringify(change.files)) return { ok: true, state: 'unchanged', of };
    // The time of the scan counts from here: getting the program is part of it.
    const started = Date.now();
    const program = await o.program();
    if (!program.ok) throw new Failed(`the scan program was not installed (${program.why}): ${program.detail}`);
    const run = await runOnBoth(program.path, git, before, change, Math.max(1, TOTAL_MS - (Date.now() - started)));
    if (!run.ok) throw new Failed(run.detail);
    return compare(run, { before, change }, of);
  } catch (e) {
    return { ok: false, of, detail: reason(e) };
  }
}

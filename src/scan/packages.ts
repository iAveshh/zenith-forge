/**
 * The packages with known problems that a change brings in: the package files of the change and of the commit it left
 * from are written into one private folder, one run reads both, and the two sides are compared. The package files are
 * those of `PACKAGE_FILE_FAMILIES` and every file that a requirements file names with `-r`. Files below `node_modules/`
 * are left out. A file named only with `-c` is read for the files it names with `-r`, and is not looked at itself:
 * constraints install nothing.
 *
 * Versions that the program does not find are given to it in files of zforge's own (central versions of .NET). A package
 * whose version stays unknown is counted, and listed when the change brings it in: it is not looked at.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import picomatch from 'picomatch';
import { removeQuietly } from './betterleaks.js';
import { findingIds, hardenedGit, type Git } from './keys.js';
import { centralVersions, projectFile, projectVersions, propertyDependencies, type Declared } from './manifests.js';
import { packageName, runOsv, TOTAL_MS, type OsvProblem, type OsvRun } from './osv.js';
import { readRequirements, type Requirements } from './requirements.js';
import { isStaleSource, isStaleHelper, staleEntries, type OsvPackage } from './stale.js';
import { OSV_VERSION, type ToolResult } from './tool.js';

export interface PackageFinding { id: string; kind: 'problem' | 'unreadable' | 'stale' | 'unversioned'; level: 'stop' | 'warn'; ecosystem: string; name: string; version: string; file: string; problem: string; title: string; severity: number | null; fixed: string[]; first?: true; partial?: true }
export type PackageScan =
  | { ok: true; state: 'unchanged'; of: string }
  | { ok: true; state: 'checked' | 'no-lock-file'; of: string; files: number; existing: number; unchecked?: number; findings: PackageFinding[] }
  | { ok: false; of: string; detail: string };

const SHA = /^[0-9a-f]{40}$/;
const MAX_FILE = 50 << 20;
const MAX_FILES = 5000;
const MAX_BATCH = 64 << 20;
const STOP_FROM = 7;
/** Raised when the same package files can give another result, so that an earlier result is not reused. */
const SCAN_RULES = 2;

/** The names of package files by language: `PACKAGE_FILES` of the settings, and the other names the program reads. */
export const PACKAGE_FILE_FAMILIES: Readonly<Record<string, readonly string[]>> = {
  node: ['**/package.json', '**/package-lock.json', '**/npm-shrinkwrap.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/bun.lock', '**/bun.lockb', '**/pnpm-workspace.yaml'],
  python: [
    '**/requirements/**/*.{txt,in}', '**/setup.py', '**/setup.cfg', '**/pdm.lock', '**/pyproject.toml', '**/Pipfile', '**/Pipfile.lock',
    '**/poetry.lock', '**/uv.lock', '**/pylock.toml', '**/pylock.*.toml', '**/*requirements*.txt', '**/*requirements*.in',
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
/** The requirements files by their name. */
const isRequirements = matcher(['**/*requirements*.txt', '**/*requirements*.in', '**/requirements/**/*.{txt,in}']);
/**
 * The names the program reads (seen with a run of 2.8.1 over one file of each name); requirements files are given to it
 * under such a name. Of each it says that it read it or that it could not, so one without either is unreadable. It reads
 * no `package.json`, `Cargo.toml`, `pyproject.toml`, `setup.py`, `composer.json`, `go.sum`, `bun.lockb`, `deno.lock` or
 * `*.gemspec`.
 */
const isRead = matcher([
  '**/package-lock.json', '**/npm-shrinkwrap.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/bun.lock', '**/Gemfile.lock', '**/gems.locked', '**/composer.lock', '**/go.mod',
  '**/Cargo.lock', '**/poetry.lock', '**/Pipfile.lock', '**/pdm.lock', '**/uv.lock', '**/pylock.toml', '**/pylock.*.toml', '**/pom.xml', '**/gradle.lockfile',
  '**/buildscript-gradle.lockfile', '**/gradle/verification-metadata.xml', '**/packages.lock.json', '**/packages.config', '**/Directory.Packages.props', '**/*.csproj',
  '**/*.fsproj', '**/pubspec.lock', '**/mix.lock',
]);
/** A file that only a requirements file names is one of Python. */
const familyOf = (path: string): string => FAMILIES.find(([, is]) => is(path))?.[0] ?? 'python';

/** An error with one of our own sentences. */
class Failed extends Error {}

const reason = (e: unknown): string => {
  if (e instanceof Failed) return e.message;
  const { code } = e as { code?: unknown };
  return `the scan could not run (${typeof code === 'string' ? code : 'unknown'})`;
};

const writable = (path: string): boolean => !/[\u0000-\u001f\u007f\ufffd]/.test(path) && !path.startsWith('/') && !path.split('/').includes('..');
const installed = (path: string): boolean => path.split('/').slice(0, -1).includes('node_modules');

/** Path and blob of a package file. */
type Listed = [path: string, blob: Blob];

interface Listing {
  files: Listed[];
  /** What was read of each requirements file; the text is null for one that cannot be given to the program. */
  requirements: Map<string, Pick<Requirements, 'broken' | 'lost' | 'text' | 'includes'>>;
  /** Links and submodules. */
  other: Set<string>;
}

interface Blob { id: string; size: number }

/** Calls `each` with the bytes of these blobs, with one git call for at most MAX_BATCH of them or one file. */
async function eachBlob(git: Git, wanted: Blob[], each: (bytes: Buffer, i: number) => void): Promise<void> {
  for (let at = 0; at < wanted.length; ) {
    let end = at;
    for (let sum = 0; end < wanted.length && (end === at || sum + wanted[end]!.size <= MAX_BATCH); end++) sum += wanted[end]!.size;
    const bytes = await git(['cat-file', '--batch'], wanted.slice(at, end).map((b) => `${b.id}\n`).join(''));
    // "<id> blob <size>\n<bytes>\n" for each.
    for (let from = 0; at < end; at++) {
      const start = bytes.indexOf(10, from) + 1;
      each(bytes.subarray(start, start + wanted[at]!.size), at);
      from = start + wanted[at]!.size + 1;
    }
  }
}

/**
 * The package files of a commit, plain files only (links and submodules are only noted), in the order of their paths. No limit holds
 * here, so that two sides can be compared whatever their sizes are.
 */
async function packageFiles(git: Git, commit: string): Promise<Listing> {
  const tree = new Map<string, Blob>();
  const other = new Set<string>();
  for (const entry of (await git(['ls-tree', '-r', '-z', '-l', '--full-tree', commit])).toString('utf8').split('\0')) {
    // "<mode> <type> <id> <size>\t<path>"
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [mode, , id, size] = entry.slice(0, tab).split(/ +/);
    if (mode!.startsWith('100')) tree.set(entry.slice(tab + 1), { id: id!, size: Number(size) });
    else other.add(entry.slice(tab + 1));
  }
  // A .in file beside the .txt made from it is only its input.
  const isInput = (path: string): boolean => path.endsWith('.in') && isRequirements(path) && tree.has(`${path.slice(0, -3)}.txt`);
  const found = new Set([...tree.keys()].filter((path) => isPackageFile(path) && !installed(path) && !isInput(path)));

  const requirements: Listing['requirements'] = new Map();
  const plain = (path: string): boolean => tree.has(path) && writable(path);
  /** The files to read for what they name; true for a requirements file, false for one that only `-c` names. */
  let round = new Map([...found].filter(isRequirements).map((path) => [path, true]));
  const seen = new Map(round);
  // Each round reads the files that the one before named.
  while (round.size > 0) {
    const next = new Map<string, boolean>();
    const queue = (path: string, isOne: boolean): void => {
      if (installed(path) || seen.get(path) === true || seen.get(path) === isOne) return;
      seen.set(path, isOne);
      next.set(path, isOne);
    };
    const files = [...round];
    // A file over the limit is not read, and cannot be given to the program.
    for (const [path, isOne] of files) if (isOne && tree.get(path)!.size > MAX_FILE) requirements.set(path, { broken: true, lost: 0, text: null, includes: [] });
    const small = files.filter(([path]) => tree.get(path)!.size <= MAX_FILE);
    await eachBlob(git, small.map(([path]) => tree.get(path)!), (bytes, i) => {
      const [from, isOne] = small[i]!;
      const read = readRequirements(from, bytes, plain);
      if (isOne) requirements.set(from, read);
      for (const path of read.includes.filter((p) => !installed(p))) {
        found.add(path);
        queue(path, true);
      }
      for (const path of read.constraints) queue(path, false);
    });
    round = next;
  }
  const files = [...found].sort().map((path): Listed => [path, tree.get(path)!]);
  return { files, requirements, other };
}

/** The limits of a scan, which hold once the two sides differ. A file that is the same on both sides is scanned whatever its size. */
function withinLimits(before: Listing, change: Listing): void {
  for (const [side, other] of [[before, change], [change, before]] as const) {
    if (side.files.length > MAX_FILES) throw new Failed(`there are more than ${MAX_FILES} package files`);
    const there = new Map(other.files.map(([path, blob]) => [path, blob.id]));
    if (side.files.some(([path, blob]) => blob.size > MAX_FILE && there.get(path) !== blob.id)) throw new Failed('a package file is larger than 50 MB');
  }
}

interface Written {
  /** The requirements files as they are written, with the paths of the repository. */
  names: Map<string, string>;
  /** zforge's own files with versions, with the path of the file that the versions are of. */
  added: Map<string, string>;
  /** The names with a literal version of each Directory.Packages.props, by its folder, in lower case. */
  central: Map<string, Set<string>>;
  /** What each project file says of versions in its references, by its path, in lower case. */
  projects: Map<string, { known: Set<string>; unclear: Set<string> }>;
  /** Packages whose version is not known, and that the program may not list. */
  unlisted: Pick<OsvPackage, 'file' | 'name' | 'ecosystem'>[];
}

const isCentral = (path: string): boolean => path.split('/').at(-1) === 'Directory.Packages.props';
const isProject = (path: string): boolean => /\.(cs|fs)proj$/.test(path);
const lower = (names: string[]): Set<string> => new Set(names.map((n) => n.toLowerCase()));

/** Writes one side. */
async function writeSide(git: Git, dir: string, { files, requirements }: Listing): Promise<Written> {
  mkdirSync(dir, { recursive: true });
  const write = (path: string, bytes: Buffer | string): void => {
    const to = join(dir, ...path.split('/'));
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, bytes);
  };
  const out: Written = { names: new Map(), added: new Map(), central: new Map(), projects: new Map(), unlisted: [] };
  /** A name the program surely reads, in the folder of the file. */
  const beside = (path: string, name: string): string => `${path.slice(0, path.lastIndexOf('/') + 1)}${name}`;
  /** So that no file of the change is written over, whatever its name is. */
  const taken = new Set(files.map(([path]) => path.toLowerCase()));
  let number = 0;
  const give = (path: string, versions: Declared['versions']): void => {
    if (versions.length === 0) return;
    let name: string;
    do name = beside(path, `zforge-versions-${number++}.csproj`);
    while (taken.has(name.toLowerCase()));
    write(name, projectFile(versions));
    out.added.set(name, path);
  };
  const read = (path: string, bytes: Buffer): void => {
    if (isCentral(path)) {
      const { versions, global } = centralVersions(bytes);
      out.central.set(folderOf(path), lower(versions.map(([name]) => name)));
      out.unlisted.push(...global.map((name) => ({ file: path, name, ecosystem: 'NuGet' })));
      give(path, versions);
    } else if (isProject(path)) {
      const { versions, unclear } = projectVersions(bytes);
      out.projects.set(path, { known: lower(versions.map(([name]) => name)), unclear: new Set(unclear) });
      give(path, versions);
    } else if (path.split('/').at(-1) === 'pom.xml') {
      out.unlisted.push(...propertyDependencies(bytes).map((name) => ({ file: path, name, ecosystem: 'Maven' })));
    }
  };
  // As they are: all but the requirements files by their name, which the program would take for such.
  // Left: the program follows the relativePath of a pom.xml parent out of this folder; that only adds packages.
  const asTheyAre = files.filter(([path]) => writable(path) && !isRequirements(path));
  await eachBlob(git, asTheyAre.map(([, blob]) => blob), (bytes, i) => {
    write(asTheyAre[i]![0], bytes);
    read(asTheyAre[i]![0], bytes);
  });
  for (const [path, { text }] of requirements) {
    if (text === null || !writable(path)) continue;
    const name = beside(path, `zforge-requirements-${out.names.size}.txt`);
    write(name, text);
    out.names.set(name, path);
  }
  return out;
}

async function runOnBoth(program: string, git: Git, before: Listing, change: Listing, deadline: number): Promise<{ run: OsvRun; written: Written[] }> {
  // mkdtemp makes it with mode 700.
  const dir = mkdtempSync(join(tmpdir(), 'zforge-packages-'));
  try {
    const scan = join(dir, 'scan');
    const written = [await writeSide(git, join(scan, 'before'), before), await writeSide(git, join(scan, 'change'), change)];
    return { run: await runOsv({ program, folder: scan, totalMs: Math.max(1, deadline - Date.now()) }), written };
  } finally {
    removeQuietly(dir);
  }
}

/**
 * `full`: the read files that hold a package. `broken`: files that could not be read; `partial`: requirements files that
 * were read but for an include, which are in `read` too.
 */
interface Side { paths: string[]; other: Set<string>; read: Set<string>; full: Set<string>; broken: Set<string>; partial: Set<string>; requirements: Listing['requirements']; problems: OsvProblem[]; packages: OsvPackage[]; unversioned: Unversioned[] }

/** A package of a file whose version is not known, so that it was not looked at. */
interface Unversioned { file: string; ecosystem: string; name: string }

/** Empty, or a property or an item of the build in the place of the version. */
const NO_VERSION = /^$|\$[({]|[%@]\(/;
/** One package under its spellings: NuGet takes no notice of case. */
const known = (p: Unversioned): string => JSON.stringify([p.ecosystem, p.ecosystem === 'NuGet' ? p.name.toLowerCase() : packageName(p.name, p.ecosystem)]);

/** Whether the project file itself, or the nearest Directory.Packages.props, gives this reference its version. */
function givenElsewhere(p: Unversioned, { central, projects }: Written): boolean {
  const own = projects.get(p.file);
  const name = p.name.toLowerCase();
  if (own === undefined || own.unclear.has(name)) return false;
  if (own.known.has(name)) return true;
  for (let folder = folderOf(p.file); ; folder = folderOf(folder)) {
    const names = central.get(folder);
    if (names !== undefined || folder === '') return names?.has(name) ?? false;
  }
}

/** The packages without a known version, each once for a file. */
function unversionedOf(packages: OsvPackage[], written: Written): Unversioned[] {
  const listed = new Set(packages.map((p) => JSON.stringify([p.file, p.name])));
  const found = [
    ...packages.filter((p) => !p.local && NO_VERSION.test(p.version) && !givenElsewhere(p as Unversioned, written)),
    ...written.unlisted.filter((p) => !listed.has(JSON.stringify([p.file, p.name]))),
  ].map((p): Unversioned => ({ file: p.file, ecosystem: p.ecosystem ?? '', name: p.name }));
  return [...new Map(found.map((p) => [JSON.stringify([p.file, known(p)]), p])).values()];
}

/** What the run says about the files below `name`, with paths of the repository. */
function side(run: Extract<OsvRun, { ok: true }>, name: 'before' | 'change', listing: Listing, written: Written): Side {
  const { names, added } = written;
  const prefix = `${name}/`;
  const original = (path: string): string => names.get(path) ?? path;
  // A file of zforge's own says nothing about whether the file that it stands for could be read.
  const own = (paths: string[]): string[] => paths.filter((p) => p.startsWith(prefix) && !added.has(p.slice(prefix.length))).map((p) => original(p.slice(prefix.length)));
  const ofSide = <T extends { file: string }>(found: T[]): T[] => found.filter((p) => p.file.startsWith(prefix)).map((p) => {
    const file = p.file.slice(prefix.length);
    return { ...p, file: added.get(file) ?? original(file) };
  });
  const problems = ofSide(run.problems);
  const empty = new Set(run.empty);
  const requirements = [...listing.requirements];
  const broken = new Set([...own(run.broken), ...requirements.filter(([, r]) => r.text === null).map(([path]) => path)]);
  const read = new Set(own(run.read));
  // What the program should read and says nothing about is unreadable, as are the files that were not written.
  for (const [path] of listing.files) if ((isRead(path) || listing.requirements.has(path)) && !read.has(path)) broken.add(path);
  // One of zforge's own files that was not read holds versions that were not looked at.
  const readAll = new Set(run.read);
  for (const [name, path] of added) if (!readAll.has(`${prefix}${name}`)) broken.add(path);
  for (const file of broken) read.delete(file);
  const full = new Set(own(run.read.filter((p) => !empty.has(p))).filter((p) => read.has(p)));
  const partial = new Set(requirements.filter(([path, r]) => r.broken && read.has(path)).map(([path]) => path));
  return { paths: listing.files.map(([path]) => path), other: listing.other, read, full, broken, partial, requirements: listing.requirements, problems, packages: ofSide(run.packages), unversioned: unversionedOf(ofSide(run.packages), written) };
}

const folderOf = (path: string): string => path.slice(0, Math.max(path.lastIndexOf('/'), 0));
const isAbove = (folder: string, other: string): boolean => folder !== other && (folder === '' || other.startsWith(`${folder}/`));

/** The files of the language of `file` whose folder, seen from the folder of `file`, is as `where` asks. */
function ofFamily(files: Iterable<string>, file: string, where: (folder: string, own: string) => boolean): string[] {
  const family = familyOf(file);
  return [...files].filter((f) => familyOf(f) === family && where(folderOf(f), folderOf(file)));
}
const same = (folder: string, own: string): boolean => folder === own;

type Draft = Omit<PackageFinding, 'id'>;

/** The problems of the change that the side before does not have under any of their names. */
function newProblems(before: Side, change: OsvProblem[]): Draft[] {
  const keys = (p: OsvProblem): string[] => p.names.map((n) => JSON.stringify([p.ecosystem, packageName(p.name, p.ecosystem), n]));
  const known = new Set(before.problems.flatMap(keys));
  // A first lock file: its folder had a package file of its language, and no file of the language could be read anywhere.
  const isFirst = (file: string): boolean => ofFamily(before.paths, file, same).length > 0 && ofFamily(before.read, file, () => true).length === 0;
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
  const replaced = [...before.read].filter((file) => change.other.has(file));
  // Another file of the folder with packages, or one above, can hold what a gone file held, as when a project changes
  // its package manager or moves to the one lock file of a workspace. Nothing excuses a broken file.
  const gone = [...before.full].filter((file) => !there.has(file) && !change.other.has(file) && ofFamily(there, file, same).length > 0 && ofFamily(change.full, file, same).length === 0);
  // An include that was read before is one of the lost ones now: its line stays or is another, its file is not read.
  const lostOne = (file: string): boolean => {
    const [was, is] = [before.requirements.get(file)!, change.requirements.get(file)!];
    return is.lost > was.lost && was.includes.some((name) => !is.includes.includes(name));
  };
  // A file that was read but for an include, and still is, stops only when it lost one more that could be read.
  const stops = (file: string): boolean => before.read.has(file) && (!(before.partial.has(file) && change.partial.has(file)) || lostOne(file));
  return [
    ...gone.map((file) => unreadable(file, ofFamily(change.full, file, isAbove).length > 0 ? 'warn' : 'stop')),
    ...replaced.map((file) => unreadable(file, 'stop')),
    ...[...change.broken].map((file) => unreadable(file, stops(file) ? 'stop' : 'warn')),
    ...[...change.partial].map((file): Draft => ({ ...unreadable(file, stops(file) ? 'stop' : 'warn'), partial: true })),
  ];
}

/** The packages that the change brings in without a known version: they only warn. */
function newUnversioned(before: Side, change: Side): Draft[] {
  const there = new Set(before.unversioned.map((p) => JSON.stringify([p.file, known(p)])));
  return change.unversioned
    .filter((p) => !there.has(JSON.stringify([p.file, known(p)])))
    .map((p) => ({ kind: 'unversioned', level: 'warn', ...p, version: '', problem: '', title: 'its version is not known', severity: null, fixed: [] }));
}

/** The texts of these files of a side. */
async function texts(git: Git, { files }: Listing, wanted: (path: string) => boolean): Promise<Map<string, string>> {
  const picked = files.filter(([path]) => wanted(path));
  const out = new Map<string, string>();
  await eachBlob(git, picked.map(([, blob]) => blob), (bytes, i) => out.set(picked[i]![0], bytes.toString('utf8')));
  return out;
}

/** The entries that manifests gain and their lock files do not hold. */
async function stalePackages(git: Git, before: Listing, change: Listing, side: Side): Promise<Draft[]> {
  const old = new Map(before.files.map(([path, blob]) => [path, blob.id]));
  const unchanged = new Set(change.files.filter(([path, blob]) => old.get(path) === blob.id).map(([path]) => path));
  const changed = new Set(side.paths.filter((path) => isStaleSource(path) && !unchanged.has(path) && writable(path)));
  if (changed.size === 0) return [];
  const was = await texts(git, before, (path) => changed.has(path));
  const now = await texts(git, change, isStaleHelper);
  for (const [path, text] of await texts(git, change, (path) => changed.has(path))) now.set(path, text);
  const found = staleEntries({ paths: side.paths, read: side.read, unchanged, packages: side.packages, before: (path) => was.get(path), text: (path) => now.get(path) });
  return found.map((e) => ({ kind: 'stale', ...e, problem: '', title: 'the lock file does not hold it', severity: null, fixed: [] }));
}

function withIds(drafts: Draft[]): PackageFinding[] {
  const order = (f: Draft): string => JSON.stringify([f.file, f.ecosystem, f.name, f.version, f.problem]);
  const sorted = [...drafts].sort((a, b) => (order(a) < order(b) ? -1 : 1));
  const places = sorted.map((f) => {
    if (f.kind === 'unreadable') return [f.kind, f.file];
    if (f.kind === 'unversioned') return [f.kind, f.file, f.ecosystem, f.name];
    return f.kind === 'stale' ? [f.kind, f.file, f.name, f.version] : [f.kind, f.ecosystem, f.name, f.version, f.problem];
  });
  const ids = findingIds(places, undefined, 'pkg-');
  return sorted.map((f, i) => ({ id: ids[i]!, ...f }));
}

async function compare(git: Git, run: Extract<OsvRun, { ok: true }>, written: Written[], listings: { before: Listing; change: Listing }, of: string): Promise<PackageScan> {
  const before = side(run, 'before', listings.before, written[0]!);
  const change = side(run, 'change', listings.change, written[1]!);
  // All package files removed is a result; otherwise no file that can be read on either side is not.
  const state = change.paths.length > 0 && before.read.size === 0 && change.read.size === 0 ? 'no-lock-file' : 'checked';
  const existing = new Set(before.problems.map((p) => JSON.stringify([p.ecosystem, p.name, p.version]))).size;
  const stale = await stalePackages(git, listings.before, listings.change, change);
  const findings = withIds([...newProblems(before, change.problems), ...unreadableFiles(before, change), ...stale, ...newUnversioned(before, change)]);
  const unchecked = new Set(change.unversioned.map(known)).size;
  return { ok: true, state, of, files: change.read.size, existing, ...(unchecked === 0 ? {} : { unchecked }), findings };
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
    // A link or submodule where a package file was decides a finding too.
    const replaced = before.files.map(([path]) => path).filter((path) => change.other.has(path));
    of = createHash('sha256').update(JSON.stringify([OSV_VERSION, SCAN_RULES, before.files, change.files, replaced])).digest('hex');
    if (of === o.known) return { ok: true, state: 'same' };
    if (JSON.stringify(before.files) === JSON.stringify(change.files)) return { ok: true, state: 'unchanged', of };
    withinLimits(before, change);
    // The time of the scan counts from here: getting the program and writing the files are part of it.
    const deadline = Date.now() + TOTAL_MS;
    const program = await o.program();
    if (!program.ok) throw new Failed(`the scan program was not installed (${program.why}): ${program.detail}`);
    const { run, written } = await runOnBoth(program.path, git, before, change, deadline);
    if (!run.ok) throw new Failed(run.detail);
    return await compare(git, run, written, { before, change }, of);
  } catch (e) {
    return { ok: false, of, detail: reason(e) };
  }
}

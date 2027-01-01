/**
 * What a change adds to a manifest and its lock file does not hold. The scan reads lock files only, so such a package is
 * not looked at, and an install that may write the lock file brings it in.
 * Only package.json and composer.json are read; nothing of the other manifests.
 */
import { posix } from 'node:path';
import picomatch from 'picomatch';
import { parse as parseYaml } from 'yaml';

export interface OsvPackage { file: string; name: string; version: string }

export interface StaleInput {
  /** The package files of the change. */
  paths: string[];
  /** The files of the change that the scanner read. */
  read: Set<string>;
  /** The files that are the same on both sides. */
  unchanged: Set<string>;
  /** The packages the scanner read in the files of the change. */
  packages: OsvPackage[];
  /** The text of a file of the side before. */
  before: (path: string) => string | undefined;
  /** The text of a file of the change. */
  text: (path: string) => string | undefined;
}

/** `warn` below a lock file whose workspace the manifest is no member of, as of an example or a template. */
export interface StaleEntry { level: 'stop' | 'warn'; file: string; ecosystem: 'npm' | 'Packagist'; name: string; version: string }

const KINDS = {
  'package.json': {
    ecosystem: 'npm', sections: ['dependencies', 'devDependencies', 'optionalDependencies'],
    locks: ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock'],
  },
  'composer.json': { ecosystem: 'Packagist', sections: ['require', 'require-dev'], locks: ['composer.lock'] },
} as const;
type Kind = (typeof KINDS)[keyof typeof KINDS];

export const isManifest = (path: string): boolean => Object.hasOwn(KINDS, posix.basename(path));
/** The files that add to what a lock file must hold: a manifest, and the file with pnpm's catalogs. */
export const isStaleSource = (path: string): boolean => isManifest(path) || posix.basename(path) === 'pnpm-workspace.yaml';

/** The other files of the change whose text is needed. */
export const isStaleHelper = (path: string): boolean => ['package.json', 'pnpm-workspace.yaml', 'composer.lock', ...KINDS['package.json'].locks].includes(posix.basename(path));

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const record = (v: unknown): Json => (isRecord(v) ? v : {});

function json(text: string | undefined): Json | undefined {
  try {
    const value: unknown = JSON.parse((text ?? '').replace(/^\ufeff/, ''));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** `[name, version text]` of each entry of these sections. */
const entries = (manifest: Json, kind: Kind): [string, string][] =>
  kind.sections.flatMap((s) => Object.entries(record(manifest[s])).filter((e): e is [string, string] => typeof e[1] === 'string'));

/** Addresses, paths and protocols of the package managers: no lock file must hold a version of these. */
const NOT_LOCKED = /^(workspace|file|link|portal|catalog|patch|jsr|git|github|gitlab|bitbucket|gist):|^git\+|:\/\/|^[./]|^~\/|^[\w-][\w.-]*\/[\w.-]+(#.*)?$/;
const ALIAS = /^npm:((?:@[^/]+\/)?[^@]+)(?:@(.*))?$/;
const EXACT = /^[=v\s]*(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\+[\w.-]+)?$/;
/** `npm:^4` or `npm:4.1.0`, as yarn 4 writes the version of the entry itself; `npm:left-pad` is another package. */
const OWN_VERSION = /^npm:(?=[\^~<>=*]|v?\d+(\.(\d+|[xX*]))*($|\s|\|)|v?\d+\.\d+\.\d+[-+])/;

/** composer takes 1.2, 1.2.0 and 1.2.0.0 for one version. */
function plainVersion(version: string, ecosystem: string): string {
  const plain = version.replace(/^v/, '').replace(/\+.*$/, '');
  return ecosystem === 'Packagist' ? plain.replace(/^([\d.]+?)(\.0)+(?=-|$)/, '$1') : plain;
}

/** What the lock file must hold for an entry; undefined when it must hold nothing. */
function wanted(name: string, spec: string, kind: Kind): { name: string; exact: string | undefined } | undefined {
  // Without a `/` it is the platform: php, ext-*, lib-*.
  const exact = (v: string): string | undefined => {
    const found = EXACT.exec(v)?.[1];
    return found === undefined ? undefined : plainVersion(found, kind.ecosystem);
  };
  if (kind.ecosystem === 'Packagist') return name.includes('/') ? { name: name.toLowerCase(), exact: exact(spec) } : undefined;
  const own = spec.replace(OWN_VERSION, '');
  const alias = ALIAS.exec(own);
  const version = alias ? (alias[2] ?? '') : own;
  return NOT_LOCKED.test(version) ? undefined : { name: alias?.[1] ?? name, exact: exact(version) };
}

const folderOf = (path: string): string => (posix.dirname(path) === '.' ? '' : posix.dirname(path));
const inFolder = (folder: string, name: string): string => (folder === '' ? name : `${folder}/${name}`);

/** The lock files in the nearest folder, of that of the manifest and those above, that has one. */
function nearest(paths: Set<string>, manifest: string, kind: Kind): string[] {
  for (let folder = folderOf(manifest); ; folder = folderOf(folder)) {
    const locks = kind.locks.map((name) => inFolder(folder, name)).filter((p) => paths.has(p));
    if (locks.length > 0 || folder === '') return locks;
  }
}

/** The packages a composer.lock holds under other names. */
function replaced(text: string | undefined): string[] {
  const lock = record(json(text));
  return ['packages', 'packages-dev']
    .flatMap((k) => (Array.isArray(lock[k]) ? (lock[k] as unknown[]) : []))
    .flatMap((p) => [...Object.keys(record(record(p)['replace'])), ...Object.keys(record(record(p)['provide']))])
    .map((n) => n.toLowerCase());
}

function yaml(text: string | undefined): Json {
  try {
    return record(parseYaml(text ?? '') as unknown);
  } catch {
    return {};
  }
}

/** All keys of an override setting: npm nests them. */
const keysOf = (v: unknown): string[] => Object.entries(record(v)).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
/** The package a key of `overrides` or `resolutions` is for: the last name of "a>b@^1" and of "parent/b". */
const targetOf = (key: string): string => /(?:^|[>/])((?:@[^>/@]+\/)?[^>/@]+)(?:@[^>/]*)?$/.exec(key)?.[1] ?? key;
/** A key for a package wherever it is asked for: no parent, no version. */
const EVERYWHERE = /^(?:\*\*\/)?((?:@[^>/@]+\/)?[^>/@]+)$/;

/** What an override puts in the place of a package, wherever it is asked for. */
const swapsOf = (setting: unknown): [string, string][] =>
  Object.entries(record(setting)).flatMap(([key, value]): [string, string][] => {
    const name = EVERYWHERE.exec(key)?.[1];
    const to = isRecord(value) ? value['.'] : value;
    return name !== undefined && typeof to === 'string' ? [[name, to]] : [];
  });

/** The entry as the overrides leave it: another package, nothing that is locked, or as it is. */
function swapped(name: string, spec: string, swaps: Map<string, string>): [string, string] | undefined {
  const to = swaps.get(name)?.replace(OWN_VERSION, '');
  if (to === undefined) return [name, spec];
  if (to === '-' || NOT_LOCKED.test(to)) return undefined;
  const alias = ALIAS.exec(to);
  return alias ? [alias[1]!, alias[2] ?? ''] : [name, spec];
}

/** The folder patterns of a workspace: pnpm reads its own file, the others package.json. */
function patterns(locks: string[], root: Json, pnpm: Json): string[] {
  const workspaces = root['workspaces'];
  const of = locks.flatMap((lock): unknown[] => {
    const list = posix.basename(lock) === 'pnpm-lock.yaml' ? pnpm['packages'] : isRecord(workspaces) ? workspaces['packages'] : workspaces;
    return Array.isArray(list) ? list : [];
  });
  return of.filter((p): p is string => typeof p === 'string').map((p) => p.replace(/^(!?)\.\//, '$1').replace(/\/+$/, ''));
}

/** Whether a folder, seen from that of the lock file, is in the workspace. */
function membership(list: string[]): (folder: string) => boolean {
  const matching = (some: string[]): ((folder: string) => boolean) => (some.length === 0 ? () => false : picomatch(some));
  const inside = matching(list.filter((p) => !p.startsWith('!')));
  const outside = matching(list.filter((p) => p.startsWith('!')).map((p) => p.slice(1)));
  return (folder) => inside(folder) && !outside(folder);
}

/** What the lock files of one folder hold, and what their project declares. */
interface Project {
  /** The folder of a manifest is that of the lock files or a member of their workspace. */
  member: (folder: string) => boolean;
  overridden: Set<string>;
  swaps: Map<string, string>;
  /** The workspace's own packages. */
  own: Set<string>;
  held: { lock: string; names: Set<string>; versions: Set<string>; other: Set<string>; keys: Set<string>; firstForm: boolean }[];
}

/** yarn 1 has one entry for each `name@range` that any package asks for, so that a new asker can leave it as it is. */
const yarnKeys = (lock: string): string[] =>
  lock.split('\n').filter((line) => /^[^\s#]/.test(line)).flatMap((line) => line.trimEnd().replace(/:$/, '').split(', ').map((k) => k.replaceAll('"', '')));

function heldBy(input: StaleInput, lock: string, kind: Kind): Project['held'][number] {
  const packages = input.packages.filter((p) => p.file === lock);
  const other = kind.ecosystem === 'Packagist' ? replaced(input.text(lock)) : [];
  const base = posix.basename(lock);
  return {
    lock,
    names: new Set([...packages.map((p) => (kind.ecosystem === 'Packagist' ? p.name.toLowerCase() : p.name)), ...other]),
    versions: new Set(packages.map((p) => `${p.name.toLowerCase()} ${plainVersion(p.version, kind.ecosystem)}`)),
    other: new Set(other),
    keys: new Set(base === 'yarn.lock' ? yarnKeys(input.text(lock) ?? '') : []),
    // npm may rewrite such a file without changing what it installs, and the scanner can miss nothing of a range.
    firstForm: (base === 'package-lock.json' || base === 'npm-shrinkwrap.json') && json(input.text(lock))?.['lockfileVersion'] === 1,
  };
}

function projectOf(input: StaleInput, locks: string[], kind: Kind): Project {
  const folder = folderOf(locks[0]!);
  const npm = kind.ecosystem === 'npm';
  const root = npm ? record(json(input.text(inFolder(folder, 'package.json')))) : {};
  const pnpm = npm ? yaml(input.text(inFolder(folder, 'pnpm-workspace.yaml'))) : {};
  const settings = [root['overrides'], root['resolutions'], record(root['pnpm'])['overrides'], pnpm['overrides']];
  const list = npm ? patterns(locks, root, pnpm) : [];
  const matches = membership(list);
  const seen = (at: string): string | undefined => (at === folder ? '' : folder === '' ? at : at.startsWith(`${folder}/`) ? at.slice(folder.length + 1) : undefined);
  const member = (at: string): boolean => {
    const below = seen(at);
    return below !== undefined && (below === '' || matches(below));
  };
  const own = list.length === 0 ? [] : input.paths
    .filter((p) => posix.basename(p) === 'package.json' && member(folderOf(p)))
    .flatMap((p) => json(input.text(p))?.['name'] ?? []);
  return {
    member,
    overridden: new Set(settings.flatMap(keysOf).map(targetOf)),
    swaps: new Map(settings.flatMap(swapsOf)),
    own: new Set(own.filter((n): n is string => typeof n === 'string')),
    held: locks.map((lock) => heldBy(input, lock, kind)),
  };
}

/** `undefined` when a lock file holds the entry, else how much that counts. */
function missing(input: StaleInput, project: Project, [name, spec]: [string, string], kind: Kind): 'stop' | 'warn' | undefined {
  const entry = swapped(name, spec, project.swaps);
  const want = entry && wanted(entry[0], entry[1], kind);
  if (want === undefined || project.own.has(want.name)) return undefined;
  const over = project.overridden.has(name) || project.overridden.has(want.name);
  let found: 'stop' | 'warn' = 'stop';
  for (const { lock, names, versions, other, keys, firstForm } of project.held) {
    const exact = over || other.has(want.name) ? undefined : want.exact;
    if (!names.has(want.name) || (exact !== undefined && !versions.has(`${want.name.toLowerCase()} ${exact}`))) continue;
    if (!input.unchanged.has(lock)) return undefined;
    // Seen with yarn 1, and with pnpm 10 for an overridden package: these lock files can rightly stay as they are.
    if (keys.has(`${name}@${spec}`) || (posix.basename(lock) === 'pnpm-lock.yaml' && over)) return undefined;
    if (firstForm && exact === undefined) found = 'warn';
  }
  return found;
}

/** The entries of one changed manifest that none of its lock files holds. */
function staleIn(input: StaleInput, file: string, project: Project, kind: Kind): StaleEntry[] {
  const now = json(input.text(file));
  if (now === undefined) return [];
  const old = new Set(entries(record(json(input.before(file))), kind).map((e) => JSON.stringify(e)));
  const changed = entries(now, kind).filter((e) => !old.has(JSON.stringify(e)));
  const tied = project.member(folderOf(file));
  const out = changed.flatMap(([name, version]): StaleEntry[] => {
    const found = missing(input, project, [name, version], kind);
    return found === undefined ? [] : [{ level: tied ? found : 'warn', file, ecosystem: kind.ecosystem, name, version }];
  });
  return [...new Map(out.map((e) => [JSON.stringify(e), e])).values()];
}

/** `[catalog, name, version text]` of a pnpm-workspace.yaml; `catalog` is the one named default. */
function catalogEntries(pnpm: Json): [string, string, string][] {
  const catalogs = [['default', pnpm['catalog']], ...Object.entries(record(pnpm['catalogs']))] as [string, unknown][];
  return catalogs.flatMap(([catalog, list]) =>
    Object.entries(record(list)).flatMap(([name, spec]): [string, string, string][] => (typeof spec === 'string' || typeof spec === 'number' ? [[catalog, name, String(spec)]] : [])));
}

/** `catalog name` of each entry that a package.json of the project takes from a catalog. */
function catalogUses(input: StaleInput, project: Project): Set<string> {
  const kind = KINDS['package.json'];
  const manifests = input.paths.filter((p) => posix.basename(p) === 'package.json' && project.member(folderOf(p)));
  return new Set(manifests.flatMap((p) => entries(record(json(input.text(p))), kind).flatMap(([name, spec]) =>
    (spec.startsWith('catalog:') ? [`${spec.slice('catalog:'.length) || 'default'} ${name}`] : []))));
}

/** The added or altered catalog entries that the pnpm-lock.yaml beside the file does not record. pnpm records the used ones. */
function staleCatalogs(input: StaleInput, file: string, project: Project): StaleEntry[] {
  const old = new Set(catalogEntries(yaml(input.before(file))).map((e) => JSON.stringify(e)));
  const changed = catalogEntries(yaml(input.text(file))).filter((e) => !old.has(JSON.stringify(e)));
  if (changed.length === 0) return [];
  const recorded = record(yaml(input.text(inFolder(folderOf(file), 'pnpm-lock.yaml')))['catalogs']);
  const used = catalogUses(input, project);
  return changed
    .filter(([catalog, name, spec]) => used.has(`${catalog} ${name}`) && !project.overridden.has(name) && record(record(recorded[catalog])[name])['specifier'] !== spec)
    .map(([, name, version]) => ({ level: 'stop', file, ecosystem: 'npm', name, version }));
}

export function staleEntries(input: StaleInput): StaleEntry[] {
  const paths = new Set(input.paths);
  const projects = new Map<string, Project>();
  // Once for each set of lock files: a workspace can have very many manifests.
  const project = (locks: string[], kind: Kind): Project => {
    const key = JSON.stringify(locks);
    const known = projects.get(key) ?? projectOf(input, locks, kind);
    projects.set(key, known);
    return known;
  };
  return input.paths
    .filter((file) => isStaleSource(file) && !input.unchanged.has(file))
    .flatMap((file) => {
      const catalogs = !isManifest(file);
      const kind: Kind = KINDS[catalogs ? 'package.json' : (posix.basename(file) as keyof typeof KINDS)];
      const beside = inFolder(folderOf(file), 'pnpm-lock.yaml');
      // A lock file that could not be read holds the change by itself.
      const locks = (catalogs ? [beside] : nearest(paths, file, kind)).filter((p) => input.read.has(p));
      if (locks.length === 0) return [];
      return catalogs ? staleCatalogs(input, file, project(locks, kind)) : staleIn(input, file, project(locks, kind), kind);
    });
}

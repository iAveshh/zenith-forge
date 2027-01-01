/**
 * What a change adds to a manifest and its lock file does not hold. The scan reads lock files only, so such a package is
 * not looked at, and an install that may write the lock file brings it in.
 * Only package.json and composer.json are read; nothing of the other manifests.
 */
import { posix } from 'node:path';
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

/** `warn` below a lock file that no workspace ties the manifest to, as of an example or a fixture. */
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

/** The other files of the change whose text is needed. */
export const isStaleHelper = (path: string): boolean => ['package.json', 'pnpm-workspace.yaml', 'yarn.lock', 'composer.lock'].includes(posix.basename(path));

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
const plainVersion = (v: string): string => v.replace(/^v/, '').replace(/\+.*$/, '');

/** What the lock file must hold for an entry; undefined when it must hold nothing. */
function wanted(name: string, spec: string, kind: Kind): { name: string; exact: string | undefined } | undefined {
  // Without a `/` it is the platform: php, ext-*, lib-*.
  if (kind.ecosystem === 'Packagist') return name.includes('/') ? { name: name.toLowerCase(), exact: EXACT.exec(spec)?.[1] } : undefined;
  const alias = ALIAS.exec(spec);
  const version = alias ? (alias[2] ?? '') : spec;
  return NOT_LOCKED.test(version) ? undefined : { name: alias?.[1] ?? name, exact: EXACT.exec(version)?.[1] };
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

/** What the project of a lock file folder overrides, whether it declares a workspace, and that workspace's own packages. */
function project(input: StaleInput, folder: string): { overridden: Set<string>; own: Set<string>; workspace: boolean } {
  const root = record(json(input.text(inFolder(folder, 'package.json'))));
  const pnpmFile = inFolder(folder, 'pnpm-workspace.yaml');
  const pnpm = yaml(input.text(pnpmFile));
  const settings = [root['overrides'], root['resolutions'], record(root['pnpm'])['overrides'], pnpm['overrides']];
  const workspace = root['workspaces'] !== undefined || input.paths.includes(pnpmFile);
  const own = !workspace ? [] : input.paths
    .filter((p) => posix.basename(p) === 'package.json' && (folder === '' || p.startsWith(`${folder}/`)))
    .flatMap((p) => json(input.text(p))?.['name'] ?? []);
  return { overridden: new Set(settings.flatMap(keysOf).map(targetOf)), own: new Set(own.filter((n): n is string => typeof n === 'string')), workspace };
}

/** yarn 1 has one entry for each `name@range` that any package asks for, so that a new asker can leave it as it is. */
function hasKey(lock: string | undefined, key: string): boolean {
  return (lock ?? '').split('\n').some((line) => /^[^\s#]/.test(line) && line.trimEnd().replace(/:$/, '').split(', ').some((k) => k.replaceAll('"', '') === key));
}

/** The entries of one changed manifest that none of its lock files holds. */
function staleIn(input: StaleInput, file: string, locks: string[], kind: Kind): StaleEntry[] {
  const now = json(input.text(file));
  if (now === undefined) return [];
  const old = new Set(entries(record(json(input.before(file))), kind).map((e) => JSON.stringify(e)));
  const changed = entries(now, kind).filter((e) => !old.has(JSON.stringify(e)));
  if (changed.length === 0) return [];
  const { overridden, own, workspace } = project(input, folderOf(locks[0]!));
  const level = workspace || folderOf(locks[0]!) === folderOf(file) ? 'stop' : 'warn';
  const held = locks.map((lock) => {
    const packages = input.packages.filter((p) => p.file === lock);
    const other = kind.ecosystem === 'Packagist' ? replaced(input.text(lock)) : [];
    const names = new Set([...packages.map((p) => (kind.ecosystem === 'Packagist' ? p.name.toLowerCase() : p.name)), ...other]);
    const versions = new Set(packages.map((p) => `${p.name.toLowerCase()} ${plainVersion(p.version)}`));
    return { lock, names, versions, other: new Set(other) };
  });
  const out = changed.filter(([name, spec]) => {
    const want = wanted(name, spec, kind);
    if (want === undefined || own.has(want.name)) return false;
    const over = overridden.has(want.name);
    return !held.some(({ lock, names, versions, other }) => {
      const exact = over || other.has(want.name) ? undefined : want.exact;
      if (!names.has(want.name) || (exact !== undefined && !versions.has(`${want.name.toLowerCase()} ${exact}`))) return false;
      if (!input.unchanged.has(lock)) return true;
      // Seen with yarn 1, and with pnpm 10 for an overridden package: these lock files can rightly stay as they are.
      const base = posix.basename(lock);
      return (base === 'yarn.lock' && hasKey(input.text(lock), `${name}@${spec}`)) || (base === 'pnpm-lock.yaml' && over);
    });
  });
  return [...new Map(out.map((e) => [JSON.stringify(e), e])).values()].map(([name, version]) => ({ level, file, ecosystem: kind.ecosystem, name, version }));
}

export function staleEntries(input: StaleInput): StaleEntry[] {
  const paths = new Set(input.paths);
  return input.paths
    .filter((file) => isManifest(file) && !input.unchanged.has(file))
    .flatMap((file) => {
      const kind: Kind = KINDS[posix.basename(file) as keyof typeof KINDS];
      // A lock file that could not be read holds the change by itself.
      const locks = nearest(paths, file, kind).filter((p) => input.read.has(p));
      return locks.length === 0 ? [] : staleIn(input, file, locks, kind);
    });
}

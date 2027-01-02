/**
 * The versions that the program does not find in .NET and Maven project files: what is given to it in files of zforge's
 * own, and which entries are left without a known version. Each entry is judged, not its name: in doubt it is listed.
 */
import { centralVersions, gradleLockFile, pomVersions, projectFile, projectVersions, type Central, type Pom, type Project, type Versions } from './manifests.js';
import { packageName } from './osv.js';
import type { OsvPackage } from './stale.js';

/** A package of a file whose version is not known, so that it was not looked at. */
export interface Unversioned { file: string; ecosystem: string; name: string }

/** What one side's project files say, by their paths. */
export interface Manifests {
  /** By the folder of the Directory.Packages.props. */
  central: Map<string, Central>;
  projects: Map<string, Project>;
  poms: Map<string, Pom>;
  /** The files that were not read to their end. */
  cut: Set<string>;
}

export const noManifests = (): Manifests => ({ central: new Map(), projects: new Map(), poms: new Map(), cut: new Set() });

export const folderOf = (path: string): string => path.slice(0, Math.max(path.lastIndexOf('/'), 0));
const fileName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** A file for the program: its name in the folder of the file it stands for, with `#` for a number. */
export interface Given { name: string; text: string }

const unique = (versions: Versions): Versions => [...new Map(versions.map((v) => [JSON.stringify(v), v])).values()];

/** Takes in one package file; returns what the program is to read besides it. */
export function readManifest(m: Manifests, path: string, bytes: Buffer): Given | undefined {
  const give = (name: string, versions: Versions, text: (v: Versions) => string): Given | undefined =>
    (versions.length === 0 ? undefined : { name, text: text(unique(versions)) });
  const read = <T extends { whole: boolean }>(into: Map<string, T>, key: string, found: T): T => {
    into.set(key, found);
    if (!found.whole) m.cut.add(path);
    return found;
  };
  if (fileName(path) === 'Directory.Packages.props') return give('zforge-versions-#.csproj', read(m.central, folderOf(path), centralVersions(bytes)).versions, projectFile);
  if (/\.(cs|fs)proj$/.test(path)) return give('zforge-versions-#.csproj', read(m.projects, path, projectVersions(bytes)).versions, projectFile);
  if (fileName(path) === 'pom.xml') return give('zforge-versions-#/gradle.lockfile', read(m.poms, path, pomVersions(bytes)).versions, gradleLockFile);
  return undefined;
}

/** Empty, or a property or an item of the build in the place of the version. */
const NO_VERSION = /^$|\$[({]|[%@]\(/;
/** One package under its spellings: NuGet takes no notice of case. */
export const packageKey = (p: Unversioned): string => JSON.stringify([p.ecosystem, p.ecosystem === 'NuGet' ? p.name.toLowerCase() : packageName(p.name, p.ecosystem)]);

/**
 * The Directory.Packages.props that count for a folder: the nearest one, and those above where it imports them. Worked
 * out once for each folder, and without copying their names: there can be very many project files and entries.
 */
function centralFor(m: Manifests, folder: string, known: Map<string, Central[]>): Central[] {
  let found = known.get(folder);
  if (found === undefined) {
    const props = m.central.get(folder);
    const above = (props && !props.inherits) || folder === '' ? [] : centralFor(m, folderOf(folder), known);
    found = props ? [props, ...above] : above;
    known.set(folder, found);
  }
  return found;
}

/** The references of the project files without a known version. */
function projectEntries(m: Manifests, packages: OsvPackage[]): Unversioned[] {
  /** What each packages.lock.json holds, which is what the project beside it gets. */
  const locked = new Map<string, Set<string>>();
  for (const p of packages) {
    if (fileName(p.file) !== 'packages.lock.json' || NO_VERSION.test(p.version)) continue;
    const folder = folderOf(p.file);
    locked.set(folder, (locked.get(folder) ?? new Set()).add(p.name.toLowerCase()));
  }
  const chains = new Map<string, Central[]>();
  return [...m.projects].flatMap(([file, project]) => {
    const central = centralFor(m, folderOf(file), chains);
    const off = project.off || central.some((props) => props.off);
    /** One of them gives the name a literal version, and none of them another. */
    const given = (name: string): boolean => central.some((props) => props.named.has(name)) && !central.some((props) => props.unclear.has(name));
    const held = locked.get(folderOf(file));
    return project.references
      .filter(({ name, written }) => {
        const lower = name.toLowerCase();
        if (written === 'literal' || held?.has(lower)) return false;
        return written === 'unclear' || off || !given(lower);
      })
      .map(({ name }) => ({ file, ecosystem: 'NuGet', name }));
  });
}

/**
 * The dependencies of the pom.xml files without a known version. One without a version, or with a property, is known
 * where the program found as many versions that the file does not write, as of a parent in the repository.
 */
function pomEntries(m: Manifests, packages: OsvPackage[]): Unversioned[] {
  const reported = new Map<string, Set<string>>();
  for (const p of packages) {
    if (!m.poms.has(p.file) || NO_VERSION.test(p.version)) continue;
    const key = JSON.stringify([p.file, p.name]);
    reported.set(key, (reported.get(key) ?? new Set()).add(p.version));
  }
  return [...m.poms].flatMap(([file, pom]) => {
    const written = new Set(pom.versions.map((v) => JSON.stringify(v)));
    const byName = new Map<string, Set<string>>();
    for (const d of pom.dependencies) for (const version of d.open) byName.set(d.name, (byName.get(d.name) ?? new Set()).add(version));
    return [...byName]
      .filter(([name, open]) => {
        // A range, or a word such as LATEST, is no exact version, whatever the program made of it.
        if ([...open].some((v) => v !== '' && !v.includes('${'))) return true;
        const elsewhere = [...(reported.get(JSON.stringify([file, name])) ?? [])].filter((v) => !written.has(JSON.stringify([name, v])));
        return elsewhere.length < open.size;
      })
      .map(([name]) => ({ file, ecosystem: 'Maven', name }));
  });
}

/** Whether a project file or pom.xml that was read says something of this name itself. */
function judged(m: Manifests, p: OsvPackage): boolean {
  const project = m.projects.get(p.file);
  // The program takes a `;` list of a project file for one name.
  if (project) return p.name.split(';').every((name) => name.trim() === '' || project.seen.has(name.trim().toLowerCase()));
  return m.poms.get(p.file)?.seen.has(p.name) ?? false;
}

/** The packages without a known version, each once for a file. `packages`: all that the program lists for the side. */
export function unversionedOf(m: Manifests, packages: OsvPackage[]): Unversioned[] {
  /** The project's own modules are no packages from outside. */
  const modules = new Set([...m.poms.values()].map((pom) => pom.module));
  const found: Unversioned[] = [
    ...packages.filter((p) => !p.local && NO_VERSION.test(p.version) && !judged(m, p)).map((p) => ({ file: p.file, ecosystem: p.ecosystem ?? '', name: p.name })),
    ...projectEntries(m, packages),
    ...pomEntries(m, packages),
    ...[...m.central].flatMap(([folder, props]) => props.global.map((name) => ({ file: `${folder}${folder === '' ? '' : '/'}Directory.Packages.props`, ecosystem: 'NuGet', name }))),
  ].filter((p) => !(p.ecosystem === 'Maven' && modules.has(p.name)));
  return [...new Map(found.map((p) => [JSON.stringify([p.file, packageKey(p)]), p])).values()];
}

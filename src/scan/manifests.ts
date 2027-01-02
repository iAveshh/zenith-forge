/**
 * What zforge reads itself of .NET and Maven project files, for the versions the program does not find. The text comes
 * from an untrusted branch: the reader is bounded, reads the text once and uses no pattern that goes back over it.
 */

const MAX_TEXT = 5 << 20;
/** Elements of a file, and entries of its items: an element can name many packages, each with many versions. */
const MAX_ELEMENTS = 100_000;
/** A group or artifact that its properties make longer than this is left as it is written. */
const MAX_NAME = 200;
const MAX_DEPTH = 100;

/** Element and attribute names are in lower case. */
interface Element { name: string; attributes: Map<string, string>; children: Element[]; text: string }

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decoded = (s: string): string => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name]!);
const NAME = /[^\s/>="']+/y;
const SPACE = /\s*/y;

/** The attributes of the start tag from `at`, and where it ends; `empty` for `<a />`. Null when it has no end. */
function tagRest(text: string, at: number): { attributes: Map<string, string>; end: number; empty: boolean } | null {
  const attributes = new Map<string, string>();
  const match = (pattern: RegExp): string => {
    pattern.lastIndex = at;
    const found = pattern.exec(text)?.[0] ?? '';
    at += found.length;
    return found;
  };
  while (at < text.length) {
    match(SPACE);
    if (text[at] === '>') return { attributes, end: at + 1, empty: false };
    if (text.startsWith('/>', at)) return { attributes, end: at + 2, empty: true };
    const name = match(NAME).toLowerCase();
    if (name === '') {
      at++;
      continue;
    }
    match(SPACE);
    if (text[at] !== '=') continue;
    at++;
    match(SPACE);
    const quote = text[at];
    if (quote !== '"' && quote !== "'") continue;
    const close = text.indexOf(quote, at + 1);
    if (close < 0) return null;
    attributes.set(name, decoded(text.slice(at + 1, close)));
    at = close + 1;
  }
  return null;
}

/**
 * The elements of a text, below a root of no name. What does not read as XML ends the reading there. `whole`: false when
 * the text is over a limit, so that not all of it was read.
 */
function readXml(bytes: Buffer): { root: Element; whole: boolean } {
  const root: Element = { name: '', attributes: new Map(), children: [], text: '' };
  if (bytes.length > MAX_TEXT) return { root, whole: false };
  const text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le', 2) : bytes.toString('utf8');
  const open = [root];
  let elements = 0;
  /** The position after `end`, or the end of the text. */
  const after = (end: string, from: number): number => {
    const found = text.indexOf(end, from);
    return found < 0 ? text.length : found + end.length;
  };
  for (let at = 0; at < text.length; ) {
    const next = text.indexOf('<', at);
    const here = open[open.length - 1]!;
    here.text += decoded(text.slice(at, next < 0 ? text.length : next));
    if (next < 0) break;
    if (text.startsWith('<!--', next)) at = after('-->', next + 4);
    else if (text.startsWith('<![CDATA[', next)) {
      at = after(']]>', next + 9);
      here.text += text.slice(next + 9, at - 3);
    } else if (text[next + 1] === '!' || text[next + 1] === '?') at = after('>', next);
    else if (text[next + 1] === '/') {
      at = after('>', next);
      if (open.length > 1) open.pop();
    } else {
      NAME.lastIndex = next + 1;
      const name = NAME.exec(text)?.[0];
      if (name === undefined) {
        at = next + 1;
        continue;
      }
      const rest = tagRest(text, next + 1 + name.length);
      if (rest === null) break;
      if (++elements > MAX_ELEMENTS || open.length > MAX_DEPTH) return { root, whole: false };
      const element: Element = { name: name.toLowerCase(), attributes: rest.attributes, children: [], text: '' };
      here.children.push(element);
      if (!rest.empty) open.push(element);
      at = rest.end;
    }
  }
  return { root, whole: true };
}

function below(element: Element): Element[] {
  const out: Element[] = [];
  const left = [element];
  for (let at = 0; at < left.length; at++) for (const child of left[at]!.children) {
    out.push(child);
    left.push(child);
  }
  return out;
}

/** What an attribute and every child element of that name say. */
const values = (e: Element, name: string): string[] =>
  [e.attributes.get(name), ...e.children.filter((c) => c.name === name).map((c) => c.text)].flatMap((v) => (v === undefined ? [] : [v.trim()]));
const first = (e: Element | undefined, name: string): string | undefined => (e === undefined ? undefined : values(e, name)[0]);

// Only these are written into a file for the program, so nothing in them needs escaping.
const ID = /^[A-Za-z0-9_.-]{1,200}$/;
const VERSION = /^v?\d[0-9A-Za-z_.+-]{0,99}$/;
/** Maven also has versions such as r09 and Hoxton.SR12; LATEST and RELEASE ask for whatever is newest. */
const MAVEN_VERSION = /^(?!(?:latest|release)$)[0-9A-Za-z][0-9A-Za-z_.+-]{0,99}$/i;
const unbracketed = (written: string): string => (written.startsWith('[') && written.endsWith(']') ? written.slice(1, -1).trim() : written);
/** One version as it stands, also in the brackets that ask for exactly it; undefined for a property or a range. */
const literalVersion = (written: string, pattern = VERSION): string | undefined => {
  const plain = unbracketed(written);
  return pattern.test(plain) ? plain : undefined;
};
const literals = (written: string[]): string[] => [...new Set(written.flatMap((v) => literalVersion(v) ?? []))];

export type Versions = [name: string, version: string][];

/**
 * Calls `each` for every name in the `Include` or `Update` of these elements, which can name several, with what `read`
 * says of the element. False when there are more entries than a file may give: the rest are left.
 */
function eachItem<T extends { versions: string[] }>(all: Element[], elements: string[], read: (e: Element) => T, each: (element: Element, name: string, include: boolean, of: T) => void): boolean {
  let entries = 0;
  for (const element of all) {
    if (!elements.includes(element.name)) continue;
    const include = element.attributes.get('include');
    const of = read(element);
    for (const name of (include ?? element.attributes.get('update') ?? '').split(';').map((n) => n.trim())) {
      if (name === '') continue;
      entries += Math.max(1, of.versions.length);
      if (entries > MAX_ELEMENTS) return false;
      each(element, name, include !== undefined, of);
    }
  }
  return true;
}

const centralOff = (all: Element[]): boolean => all.some((e) => e.name === 'managepackageversionscentrally' && e.text.trim().toLowerCase() === 'false');

/** Names are in lower case in the sets. */
export interface Central {
  /** The names and literal versions. */
  versions: Versions;
  named: Set<string>;
  /** The names that are also, or only, given a version which is not literal. */
  unclear: Set<string>;
  /** The packages that every project gets, without a literal version. */
  global: string[];
  /** It imports a Directory.Packages.props, the one above by what is usual. */
  inherits: boolean;
  off: boolean;
  whole: boolean;
}

/**
 * The properties that a props file sets for sure: once, and in a PropertyGroup of the project, with no condition on
 * either. By their names in lower case.
 */
function ownProperties(root: Element, all: Element[]): Map<string, string> {
  const times = new Map<string, number>();
  for (const group of all.filter((e) => e.name === 'propertygroup')) for (const p of group.children) times.set(p.name, (times.get(p.name) ?? 0) + 1);
  const sure = root.children
    .filter((e) => e.name === 'project')
    .flatMap((project) => project.children.filter((e) => e.name === 'propertygroup' && !e.attributes.has('condition')))
    .flatMap((group) => group.children.filter((p) => !p.attributes.has('condition') && times.get(p.name) === 1));
  return new Map(sure.map((p) => [p.name, p.text.trim()]));
}

/** A `Directory.Packages.props`. */
export function centralVersions(bytes: Buffer): Central {
  const { root, whole } = readXml(bytes);
  const all = below(root);
  const out: Central = {
    versions: [], named: new Set(), unclear: new Set(), global: [], off: centralOff(all), whole,
    inherits: all.some((e) => e.name === 'import' && (e.attributes.get('project') ?? '').toLowerCase().includes('directory.packages.props')),
  };
  const properties = ownProperties(root, all);
  /** `$(Name)`, also in brackets, as the file sets it; any other text as it is. */
  const filled = (written: string): string => {
    const name = /^\$\(([^()]*)\)$/.exec(unbracketed(written))?.[1]?.toLowerCase();
    return (name === undefined ? undefined : properties.get(name)) ?? written;
  };
  const read = (element: Element): { versions: string[]; written: number; clear: boolean } => {
    const written = values(element, 'version').map(filled);
    return { versions: literals(written), written: written.length, clear: written.length > 0 && written.every((v) => literalVersion(v) !== undefined) };
  };
  const complete = eachItem(all, ['packageversion', 'globalpackagereference'], read, (element, name, include, of) => {
    if (of.written === 0 && !include) return;
    const usable = ID.test(name);
    if (usable) {
      for (const version of of.versions) {
        out.versions.push([name, version]);
        out.named.add(name.toLowerCase());
      }
    }
    if (usable && of.clear) return;
    out.unclear.add(name.toLowerCase());
    if (element.name === 'globalpackagereference') out.global.push(name);
  });
  out.whole &&= complete;
  return out;
}

/** One `PackageReference`. `written`: `literal` when every version that counts is one; `none` when it writes none. */
export interface Reference { name: string; written: 'literal' | 'unclear' | 'none' }

export interface Project {
  references: Reference[];
  /** Every literal version of a reference, whether it counts or not. */
  versions: Versions;
  /** The names of all items, in lower case. */
  seen: Set<string>;
  off: boolean;
  whole: boolean;
}

/** A project file. `VersionOverride` counts before `Version`; an `Update` that writes no version changes none. */
export function projectVersions(bytes: Buffer): Project {
  const { root, whole } = readXml(bytes);
  const all = below(root);
  const out: Project = { references: [], versions: [], seen: new Set(), off: centralOff(all), whole };
  const read = (element: Element): { versions: string[]; counted: number; clear: boolean } => {
    const [overrides, plain] = [values(element, 'versionoverride'), values(element, 'version')];
    const counted = overrides.length > 0 ? overrides : plain;
    return { versions: literals([...overrides, ...plain]), counted: counted.length, clear: counted.every((v) => literalVersion(v) !== undefined) };
  };
  const complete = eachItem(all, ['packagereference'], read, (_, name, include, of) => {
    out.seen.add(name.toLowerCase());
    const usable = ID.test(name);
    if (usable) for (const version of of.versions) out.versions.push([name, version]);
    if (of.counted === 0) {
      if (include) out.references.push({ name, written: 'none' });
    } else {
      out.references.push({ name, written: usable && of.clear ? 'literal' : 'unclear' });
    }
  });
  out.whole &&= complete;
  return out;
}

/** A project file with these references, which the program reads. */
export const projectFile = (versions: Versions): string =>
  `<Project>\n  <ItemGroup>\n${versions.map(([name, version]) => `    <PackageReference Include="${name}" Version="${version}" />\n`).join('')}  </ItemGroup>\n</Project>\n`;

/** A Gradle lock file with these packages of Maven, which the program reads. */
export const gradleLockFile = (versions: Versions): string => `${versions.map(([name, version]) => `${name}:${version}=zforge\n`).join('')}empty=\n`;

/** One `<dependency>` of a `pom.xml`, as `group:artifact`. */
export interface Dependency {
  name: string;
  /** The versions it writes that are no literal one; `''` when it writes none. Empty: its version is known. */
  open: string[];
}

export interface Pom {
  /** The project itself, as `group:artifact`. */
  module: string | undefined;
  dependencies: Dependency[];
  /** Every literal version of a dependency. */
  versions: Versions;
  /** The names of all dependencies, as written and with their properties filled in. */
  seen: Set<string>;
  whole: boolean;
}

const PROPERTY = /^\$\{([^{}]*)\}$/;
const NESTED = 5;
const MANY = 20;

/**
 * A `pom.xml`: every dependency wherever it stands, plugins and profiles included. A property is followed where this file
 * sets it; a dependency without a version takes that of the file's own `dependencyManagement`, except in a plugin.
 */
export function pomVersions(bytes: Buffer): Pom {
  const { root, whole } = readXml(bytes);
  const project = root.children.find((e) => e.name === 'project');
  const parent = project?.children.find((e) => e.name === 'parent');
  const group = first(project, 'groupid') ?? first(parent, 'groupid');
  const version = first(project, 'version') ?? first(parent, 'version');
  const builtIn = new Map([['project.groupid', group], ['pom.groupid', group], ['project.version', version], ['pom.version', version]]);

  const properties = new Map<string, Set<string>>();
  for (const e of below(root).filter((e) => e.name === 'properties')) {
    for (const p of e.children) {
      const known = properties.get(p.name) ?? new Set<string>();
      if (known.size < MANY) properties.set(p.name, known.add(p.text.trim()));
    }
  }
  /** What a profile alone sets need not be set. */
  const always = new Set(project?.children.filter((e) => e.name === 'properties').flatMap((e) => e.children.map((p) => p.name)));

  const memo = new Map<string, { literal: string[]; open: boolean }>();
  /** The literal versions that a written one can be; `open`: it can also be something else. */
  const resolve = (written: string, depth: number): { literal: string[]; open: boolean } => {
    const name = PROPERTY.exec(written)?.[1]?.toLowerCase();
    if (name === undefined) {
      const literal = literalVersion(written, MAVEN_VERSION);
      return literal === undefined ? { literal: [], open: true } : { literal: [literal], open: false };
    }
    const own = builtIn.get(name);
    const set = own === undefined ? [...(properties.get(name) ?? [])] : [own];
    if (set.length === 0 || depth >= NESTED) return { literal: [], open: true };
    const known = memo.get(name);
    if (known) return known;
    memo.set(name, { literal: [], open: true });
    const each = set.map((v) => resolve(v, depth + 1));
    const literal = [...new Set(each.flatMap((r) => r.literal))];
    const out = { literal: literal.slice(0, MANY), open: literal.length > MANY || each.some((r) => r.open) || (own === undefined && !always.has(name)) };
    memo.set(name, out);
    return out;
  };
  /** A group or artifact with its properties filled in, where they are known and the result is not too long. */
  const filled = (written: string): string => {
    let length = written.length;
    let long = false;
    const out = written.replace(/\$\{([^{}]*)\}/g, (all, name: string) => {
      const value = builtIn.get(name.toLowerCase()) ?? properties.get(name.toLowerCase())?.values().next().value;
      if (value === undefined || long) return all;
      length += value.length - all.length;
      // Before it is put in: one long value in many names would not fit in memory.
      long = length > MAX_NAME;
      return long ? all : value;
    });
    return long ? written : out;
  };

  const asWritten: string[] = [];
  const found: { name: string; written: string[]; managed: boolean; plugin: boolean }[] = [];
  const left: { element: Element; managed: boolean; plugin: boolean }[] = [{ element: root, managed: false, plugin: false }];
  for (let at = 0; at < left.length; at++) {
    const { element, managed, plugin } = left[at]!;
    for (const child of element.children) {
      left.push({ element: child, managed: managed || child.name === 'dependencymanagement', plugin: plugin || child.name === 'plugin' });
      if (child.name !== 'dependency') continue;
      const [g, a] = [first(child, 'groupid'), first(child, 'artifactid')];
      if (!g || !a) continue;
      asWritten.push(`${g}:${a}`);
      found.push({ name: `${filled(g)}:${filled(a)}`, written: values(child, 'version'), managed, plugin });
    }
  }

  const out: Pom = { module: undefined, dependencies: [], versions: [], seen: new Set([...asWritten, ...found.map((d) => d.name)]), whole };
  const artifact = first(project, 'artifactid');
  if (group && artifact) out.module = `${filled(group)}:${filled(artifact)}`;

  /** The names that the file's own management gives a version, and whether always a literal one. */
  const managedNames = new Map<string, boolean>();
  const judged = found.map((d) => {
    const [g, a, ...rest] = d.name.split(':');
    const usable = rest.length === 0 && ID.test(g!) && ID.test(a!);
    const open: string[] = [];
    for (const written of d.written) {
      const r = resolve(written, 0);
      for (const v of usable ? r.literal : []) {
        if (out.versions.length < MAX_ELEMENTS) out.versions.push([d.name, v]);
        else out.whole = false;
      }
      if (r.open || !usable) open.push(written);
    }
    if (d.managed && d.written.length > 0) managedNames.set(d.name, (managedNames.get(d.name) ?? true) && open.length === 0);
    return { ...d, open };
  });
  for (const d of judged) {
    // A management entry without a version declares none.
    if (d.written.length === 0 && (d.managed || (!d.plugin && managedNames.get(d.name) === true))) continue;
    out.dependencies.push({ name: d.name, open: d.written.length === 0 ? [''] : d.open });
  }
  return out;
}

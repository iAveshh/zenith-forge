/**
 * What zforge reads itself of .NET and Maven project files, for the versions the program does not find. The text comes
 * from an untrusted branch: the reader is bounded, reads the text once and uses no pattern that goes back over it.
 */

const MAX_TEXT = 5 << 20;
const MAX_ELEMENTS = 100_000;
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

/** The elements of a text, below a root of no name. What does not read as XML ends the reading there. */
function readXml(bytes: Buffer): Element {
  const root: Element = { name: '', attributes: new Map(), children: [], text: '' };
  if (bytes.length > MAX_TEXT) return root;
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
      if (rest === null || ++elements > MAX_ELEMENTS || open.length > MAX_DEPTH) break;
      const element: Element = { name: name.toLowerCase(), attributes: rest.attributes, children: [], text: '' };
      here.children.push(element);
      if (!rest.empty) open.push(element);
      at = rest.end;
    }
  }
  return root;
}

function all(element: Element): Element[] {
  const out: Element[] = [];
  const left = [element];
  for (let at = 0; at < left.length; at++) for (const child of left[at]!.children) {
    out.push(child);
    left.push(child);
  }
  return out;
}

/** An attribute, or the child element of that name; undefined without either. */
const property = (e: Element, name: string): string | undefined => (e.attributes.get(name) ?? e.children.find((c) => c.name === name)?.text)?.trim();

// Only these are written into a file for the program, so nothing in them needs escaping.
const ID = /^[A-Za-z0-9_.-]{1,200}$/;
const VERSION = /^v?\d[0-9A-Za-z.+-]{0,99}$/;
/** One version as it stands, also in the brackets that ask for exactly it; undefined for a property or a range. */
const literalVersion = (written: string | undefined): string | undefined => {
  const plain = written?.startsWith('[') && written.endsWith(']') ? written.slice(1, -1).trim() : written;
  return plain !== undefined && VERSION.test(plain) ? plain : undefined;
};

export interface Declared {
  /** The names and literal versions, to be given to the program. */
  versions: [name: string, version: string][];
  /** The names, in lower case, that are given a version which is not literal. */
  unclear: string[];
}

/** The items of these elements by their `Include` or `Update`, which can name several. */
function items(bytes: Buffer, elements: string[]): { element: Element; name: string }[] {
  return all(readXml(bytes))
    .filter((e) => elements.includes(e.name))
    .flatMap((element) => (element.attributes.get('include') ?? element.attributes.get('update') ?? '').split(';').map((name) => ({ element, name: name.trim() })))
    .filter(({ name }) => ID.test(name));
}

/** A `Directory.Packages.props`. `global`: the packages that every project gets, without a literal version. */
export function centralVersions(bytes: Buffer): Declared & { global: string[] } {
  const out: Declared & { global: string[] } = { versions: [], unclear: [], global: [] };
  for (const { element, name } of items(bytes, ['packageversion', 'globalpackagereference'])) {
    const version = literalVersion(property(element, 'version'));
    if (version !== undefined) out.versions.push([name, version]);
    else if (element.name === 'globalpackagereference') out.global.push(name);
  }
  return out;
}

/**
 * What a project file says of versions in its references that the program does not read: a `VersionOverride`, which
 * counts before `Version`, and a `Version` written as a child element.
 */
export function projectVersions(bytes: Buffer): Declared {
  const out: Declared = { versions: [], unclear: [] };
  for (const { element, name } of items(bytes, ['packagereference'])) {
    const override = property(element, 'versionoverride');
    const written = override ?? property(element, 'version');
    if (written === undefined) continue;
    const version = literalVersion(written);
    // The program reads the attribute itself.
    if (version !== undefined && override === undefined && element.attributes.has('version')) continue;
    if (version === undefined) out.unclear.push(name.toLowerCase());
    else out.versions.push([name, version]);
  }
  return out;
}

/** A project file with these references, which the program reads. */
export const projectFile = (versions: Declared['versions']): string =>
  `<Project>\n  <ItemGroup>\n${versions.map(([name, version]) => `    <PackageReference Include="${name}" Version="${version}" />\n`).join('')}  </ItemGroup>\n</Project>\n`;

/**
 * The dependencies of a `pom.xml` whose version names a property, as `group:artifact`. The program leaves out of its
 * report one whose property it does not know, such as one that a parent outside the repository sets.
 */
export function propertyDependencies(bytes: Buffer): string[] {
  const project = readXml(bytes).children.find((e) => e.name === 'project');
  if (project === undefined) return [];
  const own = (name: string): string | undefined => property(project, name) ?? property(project.children.find((e) => e.name === 'parent') ?? project, name);
  return project.children
    .filter((e) => e.name === 'dependencies')
    .flatMap((e) => e.children)
    .filter((e) => e.name === 'dependency' && property(e, 'version')?.includes('${'))
    .flatMap((e) => {
      const [group, artifact] = [property(e, 'groupid'), property(e, 'artifactid')];
      return group && artifact ? [`${group.replace('${project.groupId}', own('groupid') ?? '')}:${artifact}`] : [];
    });
}

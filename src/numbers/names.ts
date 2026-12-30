/**
 * The pure rules of numbered files (part 1 of docs/superpowers/specs/2026-12-27-changes-that-meet-design.md): which
 * files carry a number, which new one a file gets, which text names it, and who lands first. File names and texts can
 * be written by an agent: every pattern here is linear.
 */
import picomatch from 'picomatch';
import type { ZforgeConfig } from '../config/schema.js';

export type NumberRule = ZforgeConfig['numberedFiles'][number];

export interface Numbered {
  path: string;
  folder: string;
  prefix: '' | 'V';
  digits: string;
  number: number;
  rest: string;
  afterDeploy: NumberRule['afterDeploy'];
}

/** More digits than this do not fit a number exactly. */
const MAX_DIGITS = 15;
const NAME = /^(V?)(\d+)(.*)$/s;
/** `1.2__x` and `1_2__x`: a version in several parts, of which the first number alone says nothing. */
const IN_PARTS = /^(?:\.\d|(?:_\d+)+__)/;
/** `2024_01_15`: a date written in parts, of which the year alone says nothing. */
const DATE_IN_PARTS = /^V?\d{4}[_.-]\d{2}[_.-]\d{2}(?!\d)/;

interface Read { folder: string; name: string; rule: NumberRule; parts: RegExpExecArray | null; supported: boolean }

function read(path: string, rules: readonly NumberRule[]): Read | null {
  // As the other file patterns of zforge match: dot files too, upper and lower case alike, a line break as any character.
  const flat = path.replace(/[\n\r\u2028\u2029]/g, '_');
  const rule = rules.find((r) => picomatch.isMatch(flat, r.files, { dot: true, nocase: true }));
  if (rule === undefined) return null;
  const cut = path.lastIndexOf('/');
  const name = path.slice(cut + 1);
  const parts = NAME.exec(name);
  const supported = parts !== null && parts[2]!.length <= MAX_DIGITS && !IN_PARTS.test(parts[3]!) && !DATE_IN_PARTS.test(name);
  return { folder: cut < 0 ? '' : path.slice(0, cut), name, rule, parts, supported };
}

/** The first rule that matches decides. Null: no rule, no number, or a name that is not supported. */
export function readNumbered(path: string, rules: readonly NumberRule[]): Numbered | null {
  const r = read(path, rules);
  if (r === null || r.parts === null || !r.supported) return null;
  const [, prefix, digits, rest] = r.parts;
  return { path, folder: r.folder, prefix: prefix as Numbered['prefix'], digits: digits!, number: Number(digits), rest: rest!, afterDeploy: r.rule.afterDeploy };
}

/** For `zforge check`: a file of a rule that has a number zforge cannot use. */
export function unsupported(path: string, rules: readonly NumberRule[]): boolean {
  const r = read(path, rules);
  return r !== null && r.parts !== null && !r.supported;
}

export interface Rename { from: string; to: string }

/** A person allowed a renaming with this comment. Rejects when GitHub cannot say. */
export type AskedBy = (commentId: number) => Promise<boolean>;

export type NumberPlan =
  | { kind: 'free' }
  | { kind: 'rename'; renames: Rename[]; starts: Record<string, number> }
  /**
   * Deployed, and taken or late, and nobody said yes: every deployed file that a yes changes. `lost`: it is no longer
   * there under its name; `to` is then where the yes records it, null: nowhere.
   */
  | { kind: 'ask'; files: { path: string; to: string | null; lost?: true }[] }
  /** A person has to rename. */
  | { kind: 'problem'; why: string };

export interface PlanInput {
  /** Added by this change, now. */
  own: readonly Numbered[];
  main: readonly Numbered[];
  /** Files of other open changes whose deploy has begun. */
  others: readonly Numbered[];
  /** Paths in `own` whose deploy has begun. */
  deployed: ReadonlySet<string>;
  /** A person said yes: deployed files may move too (as with afterDeploy: renumber). */
  yes: boolean;
}

const mayMove = (o: Pick<PlanInput, 'deployed' | 'yes'>, f: Numbered): boolean => o.yes || f.afterDeploy === 'renumber' || !o.deployed.has(f.path);
const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const highest = (files: readonly Numbered[]): number => files.reduce((n, f) => Math.max(n, f.number), 0);

/** The files of a folder by number, lowest first: files of one number (an `.up` and a `.down`) stay together. */
function groups(files: readonly Numbered[]): Numbered[][] {
  const by = new Map<number, Numbered[]>();
  for (const f of [...files].sort((a, b) => a.number - b.number || order(a.path, b.path))) {
    const g = by.get(f.number);
    if (g === undefined) by.set(f.number, [f]);
    else g.push(f);
  }
  return [...by.values()];
}

/** The highest start that is allowed: highest of main, others and own kept deployed files, plus one. */
export function highestStart(o: PlanInput, folder: string): number {
  const inFolder = (files: readonly Numbered[]): Numbered[] => files.filter((f) => f.folder === folder);
  const kept = groups(inFolder(o.own)).filter((g) => !g.every((f) => mayMove(o, f))).flat();
  return highest([...inFolder(o.main), ...inFolder(o.others), ...kept]) + 1;
}

/** The new names of a folder's files that may move, from `start` on. */
function renumber(o: PlanInput, own: readonly Numbered[], start: number): { renames: Rename[]; tooLong: boolean } {
  const renames: Rename[] = [];
  let next = start;
  let tooLong = false;
  for (const g of groups(own)) {
    if (!g.every((f) => mayMove(o, f))) continue;
    for (const f of g) {
      const digits = String(next).padStart(f.digits.length, '0');
      if (digits.length > MAX_DIGITS) tooLong = true;
      const to = `${f.path.slice(0, f.path.length - f.prefix.length - f.digits.length - f.rest.length)}${f.prefix}${digits}${f.rest}`;
      if (to !== f.path) renames.push({ from: f.path, to });
    }
    next++;
  }
  return { renames, tooLong };
}

/** Two paths that a file system which ignores case or the form of a letter cannot keep apart have the same key. */
const nameKey = (path: string): string => path.normalize('NFC').toLowerCase();

/** The new name that another path or folder, or another new name, already has. */
function clash(renames: readonly Rename[], taken: readonly string[]): string | null {
  const moving = new Set(renames.map((r) => r.from));
  const names = new Set<string>();
  for (const path of taken) {
    if (moving.has(path)) continue;
    const key = nameKey(path);
    names.add(key);
    for (let at = key.indexOf('/'); at >= 0; at = key.indexOf('/', at + 1)) names.add(key.slice(0, at));
  }
  for (const r of renames) {
    const key = nameKey(r.to);
    if (names.has(key)) return r.to;
    names.add(key);
  }
  return null;
}

export function planNumbers(o: PlanInput & {
  /** All paths of the tip and of main, for the name check. */
  taken: readonly string[];
  /** Only for the check of a renaming: rename the folder from this number, whether it is due or not. */
  starts?: Record<string, number>;
}): NumberPlan {
  const renames: Rename[] = [];
  const starts: [string, number][] = [];
  let asks = false;
  let tooLong = false;
  for (const folder of [...new Set(o.own.map((f) => f.folder))].sort(order)) {
    const own = o.own.filter((f) => f.folder === folder);
    const main = o.main.filter((f) => f.folder === folder);
    const used = new Set([...main, ...o.others.filter((f) => f.folder === folder)].map((f) => f.number));
    const top = highest(main);
    const offending = own.filter((f) => used.has(f.number) || f.number < top);
    const told = o.starts !== undefined && Object.hasOwn(o.starts, folder) ? o.starts[folder] : undefined;
    if (offending.length === 0 && told === undefined) continue;
    // A yes moves deployed files only where one of them is in the way.
    const blocked = offending.some((f) => !mayMove({ ...o, yes: false }, f));
    if (blocked && !o.yes) {
      asks = true;
      continue;
    }
    const here = blocked ? o : { ...o, yes: false };
    const start = told ?? highestStart(here, folder);
    const moved = renumber(here, own, start);
    tooLong ||= moved.tooLong;
    if (moved.renames.length === 0) continue;
    renames.push(...moved.renames);
    starts.push([folder, start]);
  }
  if (asks) {
    // The question names every deployed file that the yes would rename.
    const yes = planNumbers({ ...o, yes: true });
    return yes.kind === 'rename'
      ? { kind: 'ask', files: yes.renames.filter((r) => o.deployed.has(r.from)).map((r) => ({ path: r.from, to: r.to })) }
      : yes;
  }
  if (tooLong) return { kind: 'problem', why: `the next free number has more than ${MAX_DIGITS} digits` };
  if (renames.length === 0) return { kind: 'free' };
  const met = clash(renames, o.taken);
  if (met !== null) return { kind: 'problem', why: `the new name ${met} is, apart from upper and lower case, the name of another file or folder` };
  return { kind: 'rename', renames, starts: Object.fromEntries(starts) };
}

/** Letters, digits and `_`: what continues a name. */
const WORD = '\\p{L}\\p{N}\\p{M}_';
const escape = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

interface Target { to: string; folder: readonly string[]; cut: boolean }

/** Every way to name a renamed file, with what it becomes: the name, and the name cut at each dot from the right. */
function variants(renames: readonly Rename[]): Map<string, Target[]> {
  const found = new Map<string, Target[]>();
  for (const r of renames) {
    const from = r.from.slice(r.from.lastIndexOf('/') + 1).split('.');
    const to = r.to.slice(r.to.lastIndexOf('/') + 1).split('.');
    const folder = r.from.split('/').slice(0, -1);
    for (let parts = from.length; parts > 0; parts--) {
      const name = from.slice(0, parts).join('.');
      // A number alone names no file.
      if (/^V?\d+$/.test(name)) continue;
      const target = { to: to.slice(0, parts).join('.'), folder, cut: parts < from.length };
      const known = found.get(name);
      if (known === undefined) found.set(name, [target]);
      else known.push(target);
    }
  }
  return found;
}

/** What a folder name in a written path is made of. */
const SEGMENT = new RegExp(`^[${WORD}.@+~$%-]$`, 'u');
/** How far back a written path is read: bounded, so a hostile text costs no more than a pass per hit. */
const MAX_SEGMENTS = 10;
const MAX_WRITTEN = 2000;

/** The folders written before the `/` at `slash`, without leading `.` and `..`; null when they are too long to read. */
function written(text: string, slash: number): string[] | null {
  const found: string[] = [];
  let end = slash;
  let at = slash;
  while (found.length < MAX_SEGMENTS) {
    if (slash - at > MAX_WRITTEN) return null;
    // A letter outside the first 65,536 is two units long.
    const low = text.charCodeAt(at - 1);
    const width = low >= 0xdc00 && low <= 0xdfff ? 2 : 1;
    if (at > 0 && SEGMENT.test(text.slice(Math.max(0, at - width), at))) {
      at -= width;
      continue;
    }
    found.unshift(text.slice(at, end));
    if (at === 0 || text[at - 1] !== '/') break;
    end = --at;
  }
  const first = found.findIndex((s) => s !== '' && s !== '.' && s !== '..');
  return first < 0 ? [] : found.slice(first).filter((s) => s !== '');
}

/** Whether the written folders can be those of a file in `folder`: one ends with the other, whole segments. */
function samePlace(path: readonly string[], folder: readonly string[]): boolean {
  if (path.length === 0) return true;
  if (folder.length === 0) return false;
  const shared = Math.min(path.length, folder.length);
  return path.slice(-shared).join('/') === folder.slice(-shared).join('/');
}

/** `text` with the old names of renamed files replaced by the new ones, in one pass. */
export function replaceNames(text: string, renames: readonly Rename[]): string {
  const names = variants(renames);
  if (names.size === 0) return text;
  // Longest first, so that a full name wins over its cut forms. A cut form before `.x` is the name of another file.
  const any = [...names.keys()].sort((a, b) => b.length - a.length)
    .map((n) => `${escape(n)}${names.get(n)!.every((t) => t.cut) ? `(?!\\.[${WORD}])` : ''}`);
  const re = new RegExp(`(?<![${WORD}-])(?:${any.join('|')})(?![${WORD}-])`, 'gu');
  return text.replace(re, (hit: string, at: number) => {
    let targets = names.get(hit)!;
    // After a path the name is that of a file at that path.
    if (text[at - 1] === '/') {
      const path = written(text, at - 1);
      targets = path === null ? [] : targets.filter((t) => samePlace(path, t.folder));
    }
    const to = new Set(targets.map((t) => t.to));
    return to.size === 1 ? targets[0]!.to : hit;
  });
}

/**
 * Who has to go before `change`; `change` itself when nobody has. `order`: the waiting changes in the line's order.
 * `lowest`: per change, the lowest number it adds in each folder.
 */
export function goesFirst(
  change: string, order: readonly string[], lowest: ReadonlyMap<string, ReadonlyMap<string, number>>,
): string {
  const waiting = [...new Set([...order, change])];
  const lower = (x: string, than: string): boolean => [...(lowest.get(than) ?? [])].some(([folder, n]) => (lowest.get(x)?.get(folder) ?? Infinity) < n);
  const reached = new Map<string, Set<string>>();
  /** Everyone reached from `from` over steps to a lower change. */
  const reach = (from: string): Set<string> => {
    let found = reached.get(from);
    if (found !== undefined) return found;
    found = new Set<string>();
    const todo = [from];
    for (let c = todo.pop(); c !== undefined; c = todo.pop()) {
      for (const x of waiting) {
        if (!found.has(x) && lower(x, c)) {
          found.add(x);
          todo.push(x);
        }
      }
    }
    reached.set(from, found);
    return found;
  };
  /** `x` goes before `than`: it is lower, also over others, and the two are not in a circle. */
  const before = (x: string, than: string): boolean => reach(than).has(x) && !reach(x).has(than);
  const ahead = order.find((x) => before(x, change) && !waiting.some((y) => before(y, x)));
  if (ahead !== undefined) return ahead;
  return order.find((x) => x === change || (reach(change).has(x) && reach(x).has(change))) ?? change;
}

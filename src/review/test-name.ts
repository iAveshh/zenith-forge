/**
 * Does a file of the reviewed commit hold a test of this name, and does that test run? A small reader of the text, not a
 * parser: comments and strings are told apart, a skip is looked for on the test, around it and in its body. What it
 * cannot tell (a conditional skip) counts as skipped. Seen as far as this file only, never a test config.
 *
 * The name may also be the one a test run prints: with the titles of the groups around it, and with the placeholder of a
 * table or loop title filled in. What fills it must stand in the table or list of this file, so a made-up case name is
 * not found.
 */

import { sliceSafe } from '../github/safe-text.js';

export type TestFound = 'runs' | 'skipped' | 'absent';

/** A shorter name, or one of these words, says nothing about which test is meant. */
const NAME_MIN = 5;
const GENERIC = new Set(['async', 'await', 'const', 'default', 'describe', 'error', 'expect', 'export', 'false', 'function', 'import', 'return', 'should',
  'status', 'string', 'success', 'tests', 'value', 'works']);

type Family = 'js' | 'python' | 'go' | 'rust' | 'java' | 'csharp' | 'swift' | 'php' | 'ruby' | 'elixir' | 'other';

const FAMILIES: Record<string, Family> = {
  js: 'js', jsx: 'js', ts: 'js', tsx: 'js', mjs: 'js', cjs: 'js', mts: 'js', cts: 'js', py: 'python', go: 'go', rs: 'rust', java: 'java', kt: 'java',
  scala: 'java', groovy: 'java', cs: 'csharp', swift: 'swift', php: 'php', rb: 'ruby', ex: 'elixir', exs: 'elixir',
};

/** A source file of a language this reader knows. */
export const isCodeFile = (path: string): boolean => Object.hasOwn(FAMILIES, path.slice(path.lastIndexOf('.') + 1).toLowerCase());

export const tooShort = (name: string): string | null => {
  const n = squash(name);
  if (n.length < NAME_MIN) return `the test name is too short to find (at least ${NAME_MIN} characters)`;
  return GENERIC.has(n.toLowerCase()) ? 'the test name is too generic to say which test is meant' : null;
};

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();
const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const blank = (s: string): string => s.replace(/[^\n]/g, ' ');

/** Before a `/`, these mean a regular expression starts there and not a division (not `<` or `}`: JSX). */
const REGEX_BEFORE = /(?:^|[(,=:[!&|?{;+\-*%~^]|=>|(?<![\w$.])(?:return|typeof|case|do|else|in|of|delete|void|instanceof|new|yield|await|throw))\s*$/;
/** The regular expression literal at `i`, on one line; its end, or 0 when there is none. */
function regexEnd(text: string, i: number): number {
  for (let j = i + 1, set = false; j < text.length && text[j] !== '\n'; j++) {
    if (text[j] === '\\') j++;
    else if (text[j] === '[') set = true;
    else if (text[j] === ']') set = false;
    else if (text[j] === '/' && !set) return j + 1;
  }
  return 0;
}

/** `code`: comments blanked. `bare`: the text of strings blanked too. Both as long as the text. */
function lex(text: string, family: Family): { code: string; bare: string } {
  if (family === 'other') {
    const code = text.split('\n').map((l) => (/^\s*(?:\/\/|#|--|;|%|\/\*|\*)/.test(l) ? blank(l) : l)).join('\n');
    return { code, bare: code };
  }
  const hash = family === 'python' || family === 'ruby' || family === 'elixir';
  const slashes = !hash;
  const triple = family === 'python' || family === 'java' || family === 'csharp' || family === 'swift' || family === 'elixir';
  let code = '';
  let bare = '';
  let i = 0;
  const comment = (end: number): void => {
    const s = blank(text.slice(i, end));
    code += s;
    bare += s;
    i = end;
  };
  const until = (mark: string, from: number): number => {
    const at = text.indexOf(mark, from);
    return at < 0 ? text.length : at;
  };
  let end = 0;
  while (i < text.length) {
    const c = text[i]!;
    const two = text.slice(i, i + 2);
    if (slashes && two === '/*') comment(Math.min(text.length, until('*/', i + 2) + 2));
    else if ((slashes && two === '//') || (hash && c === '#') || (family === 'php' && c === '#' && two !== '#[')) comment(until('\n', i));
    else if (family === 'ruby' && /^=begin\b/.test(text.slice(i, i + 7)) && (i === 0 || text[i - 1] === '\n')) comment(until('\n=end', i) + 5);
    else if (family === 'js' && c === '/' && REGEX_BEFORE.test(bare.slice(Math.max(0, bare.length - 40))) && (end = regexEnd(text, i)) > 0) {
      code += text.slice(i, end);
      bare += `/${blank(text.slice(i + 1, end - 1))}/`;
      i = end;
    } else if (c === '\\') {
      code += two;
      bare += two;
      i += 2;
    } else if (triple && (text.startsWith('"""', i) || text.startsWith("'''", i))) {
      const mark = text.slice(i, i + 3);
      const end = until(mark, i + 3);
      code += text.slice(i, end + 3);
      bare += mark + blank(text.slice(i + 3, end)) + (end < text.length ? mark : '');
      i = end + 3;
    } else if (c === '"' || c === '`' || (c === "'" && (family !== 'rust' || /^'(?:\\.|[^'\\\n])'/.test(text.slice(i, i + 4))))) {
      // Only a backtick string runs over lines; a quote with no partner (a regex, an apostrophe) ends with its line.
      let j = i + 1;
      while (j < text.length && text[j] !== c && (c === '`' || text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1;
      const closed = text[j] === c;
      code += text.slice(i, closed ? j + 1 : j);
      bare += c + blank(text.slice(i + 1, j)) + (closed ? c : '');
      i = closed ? j + 1 : j;
    } else {
      code += c;
      bare += c;
      i++;
    }
  }
  return { code, bare };
}

/** The end of the bracket that opens at `open`; the end of the text when it never closes. */
function closeOf(bare: string, open: number): number {
  const a = bare[open]!;
  const b = a === '(' ? ')' : '}';
  for (let i = open, depth = 0; i < bare.length; i++) {
    if (bare[i] === a) depth++;
    else if (bare[i] === b && --depth === 0) return i;
  }
  return bare.length;
}

const skipSpace = (s: string, i: number): number => {
  while (/\s/.test(s[i] ?? '')) i++;
  return i;
};

/** The string literal at `i` (and those joined to it with `+`), unescaped. */
function literal(code: string, i: number): { value: string; end: number } | null {
  type Lit = { value: string; end: number };
  let out = null as Lit | null;
  for (;;) {
    const q = code[i];
    if (q !== "'" && q !== '"' && q !== '`') return out;
    let j = i + 1;
    while (j < code.length && code[j] !== q) j += code[j] === '\\' ? 2 : 1;
    if (j >= code.length) return out;
    out = { value: (out?.value ?? '') + code.slice(i + 1, j).replace(/\\(['"`\\])/g, '$1'), end: j + 1 };
    const plus = skipSpace(code, j + 1);
    if (code[plus] !== '+') return out;
    i = skipSpace(code, plus + 1);
  }
}

/** Every bracket of `bare` and its partner, each kind on its own as `closeOf` counts them, in one pass. */
function pairs(bare: string): Map<number, number> {
  const out = new Map<number, number>();
  const open: Record<string, number[]> = { '(': [], '[': [], '{': [] };
  for (const m of bare.matchAll(/[()[\]{}]/g)) {
    if (open[m[0]] !== undefined) open[m[0]]!.push(m.index);
    else {
      const at = open[m[0] === ')' ? '(' : m[0] === ']' ? '[' : '{']!.pop();
      if (at !== undefined) out.set(at, m.index).set(m.index, at);
    }
  }
  return out;
}

/** The end of the type argument (`test<Ctx>(...)`) that opens at `i`; `i` when there is none. */
function typeArgsEnd(bare: string, i: number): number {
  if (bare[i] !== '<') return i;
  for (let j = i, depth = 0; j < i + 300 && j < bare.length; j++) {
    if (bare[j] === '<') depth++;
    else if (bare[j] === '>' && bare[j - 1] !== '=' && --depth === 0) return j + 1;
  }
  return i;
}

/** Whether a body follows the title that ends at `at`: something to call, after the options when there are some. */
function hasBody(code: string, bare: string, pair: Map<number, number>, at: number): boolean {
  let i = skipSpace(code, at);
  if (code[i] !== ',') return false;
  i = skipSpace(code, i + 1);
  if (code[i] === '{') {
    i = skipSpace(code, (pair.get(i) ?? bare.length) + 1);
    if (code[i] !== ',') return false;
    i = skipSpace(code, i + 1);
  }
  return !/^(?:[){\d]|(?:undefined|null)\b|$)/.test(code.slice(i, i + 12));
}

/** A literal value of a table or list, as a run would print it. `null`: nothing that can be read here. */
type Val = { text: string; num: boolean; word?: boolean } | { items: Val[] } | { keys: Map<string, Val>; skip: boolean } | null;
/** The rows of one table or list. `numbered`: no spread among them, so the place of each row is known. */
interface Rows { rows: Val[]; numbered: boolean }
/** A loop of the file: its body, the path from a row to each name it binds, and where the list it goes over is written. */
interface Loop { from: number; to: number; vars: Map<string, Step[]>; list: Range | null }
type Step = string | number;
/** The loops around a place, the innermost first. */
type Around = { loop: Loop; up: Around } | null;

/**
 * The work one `findTest` may spend on values, loops and filled-in titles, for all its names together. When it is used
 * up, only a title found as written counts.
 */
const WORK = 3_000_000;
class Spent extends Error {}
interface Budget { left: number }
const spend = (b: Budget, n = 1): void => {
  if ((b.left -= n) < 0) throw new Spent();
};

/** After a value: past `as const` and `satisfies X`, to what follows. */
function tail(code: string, i: number): number {
  let j = skipSpace(code, i);
  if (code.startsWith('as const', j)) j = skipSpace(code, j + 8);
  if (code.startsWith('satisfies ', j)) j = skipSpace(code, j + /^satisfies [\w$.<>[\]|& ]{0,200}/.exec(code.slice(j, j + 210))![0].length);
  return j;
}

/** The parts between the commas of the bracket that opens at `open`. */
function parts(bare: string, pair: Map<number, number>, open: number, budget: Budget): Range[] {
  const close = pair.get(open) ?? bare.length;
  const out: Range[] = [];
  let from = open + 1;
  for (let i = from; i <= close; i++) {
    const c = bare[i];
    if (i === close || c === ',') {
      spend(budget);
      if (skipSpace(bare, from) < i) out.push([from, i]);
      else if (i < close) out.push([i, i]); // a hole
      from = i + 1;
    } else if (c === '(' || c === '[' || c === '{') i = pair.get(i) ?? close;
  }
  return out;
}

const textValue = (value: string, num: boolean, budget: Budget): Val => {
  spend(budget, value.length >> 6);
  const text = squash(value);
  return text === '' ? null : { text, num };
};

/** A literal word a run prints as it is written. */
const WORD = /^(?:true|false|null|undefined)(?![\w$.])/;
const wordValue = (text: string): Val => ({ text, num: false, word: true });

/** Lists and objects nested deeper than this are not read: each level is a call of `valueAt`. */
const DEPTH_MAX = 50;

/** The value written from `from` to `to`: a string, a number, a literal word, a list or an object, and nothing done to it. */
function valueAt(code: string, bare: string, pair: Map<number, number>, [from, to]: Range, budget: Budget, depth = 0): Val {
  spend(budget);
  if (depth > DEPTH_MAX) return null;
  const i = skipSpace(code, from);
  if (code[i] === "'" || code[i] === '"' || code[i] === '`') {
    const s = literal(code, i);
    return s === null || tail(code, s.end) < to || (code[i] === '`' && s.value.includes('${')) ? null : textValue(s.value, false, budget);
  }
  const number = /^-?\d[\d_]*(?:\.\d+)?(?![\w$.])/.exec(code.slice(i, i + 40));
  if (number !== null) return tail(code, i + number[0].length) < to ? null : textValue(number[0].replace(/_/g, ''), true, budget);
  const word = WORD.exec(code.slice(i, i + 12))?.[0];
  if (word !== undefined) return tail(code, i + word.length) < to ? null : wordValue(word);
  if ((code[i] !== '[' && code[i] !== '{') || tail(code, (pair.get(i) ?? bare.length) + 1) < to) return null;
  if (code[i] === '[') return { items: parts(bare, pair, i, budget).map((p) => valueAt(code, bare, pair, p, budget, depth + 1)) };
  const keys = new Map<string, Val>();
  let skip = false;
  for (const [a, b] of parts(bare, pair, i, budget)) {
    const at = skipSpace(code, a);
    // A spread may put another value under a key read so far.
    if (code.startsWith('...', at)) keys.clear();
    const key = /^(?:([A-Za-z_$][\w$]*)|'([^'\\\n]{0,100})'|"([^"\\\n]{0,100})")\s{0,50}(:?)/.exec(code.slice(at, at + 200));
    if (key === null) continue;
    const name = key[1] ?? key[2] ?? key[3]!;
    const start = at + key[0].length;
    if (/^(?:skip|todo)$/.test(name) && !(key[4] === ':' && /^\s{0,50}false\b/.test(code.slice(start, start + 60)))) skip = true;
    keys.set(name, key[4] === ':' ? valueAt(code, bare, pair, [start, b], budget, depth + 1) : null);
  }
  return { keys, skip };
}

/** The rows of a tagged table (`each` with a backtick): the header names the columns, each line below is a row. */
function taggedRows(text: string, budget: Budget): Rows {
  spend(budget, text.length >> 4);
  const lines = text.slice(1, -1).split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('//'));
  const header = (lines[0] ?? '').split('|').map((h) => h.trim());
  const cell = /\$\{([^{}]*)\}/g;
  const rows = lines.slice(1).filter((l) => l.includes('${')).map((line): Val => {
    // Anything beside the cells and their bars (a cell that spans lines, a brace in a string): the row cannot be read.
    if (!/^[\s|]*(?:\/\/.*)?$/.test(line.replace(cell, ''))) return null;
    const items = [...line.matchAll(cell)].map((m): Val => {
      const s = m[1]!.trim();
      const string = literal(s, 0);
      if (string !== null) return string.end === s.length ? textValue(string.value, false, budget) : null;
      if (WORD.exec(s)?.[0] === s) return wordValue(s);
      return /^-?\d[\d_]*(?:\.\d+)?$/.test(s) ? textValue(s.replace(/_/g, ''), true, budget) : null;
    });
    const keys = new Map(header.map((h, n) => [h, items[n] ?? null]));
    const skip = header.some((h, n) => /^(?:skip|todo)$/.test(h) && (items[n] as { text?: string } | null)?.text !== 'false');
    return { keys, skip };
  });
  return { rows, numbered: true };
}

/** The names a loop binds (`c`, `{ name, can: verb }`, `[a, b]`), each with the path from a row to its value. */
function bindings(pattern: string): Map<string, Step[]> {
  if (!/^[{[]/.test(pattern)) return new Map([[pattern, []]]);
  const out = new Map<string, Step[]>();
  pattern.slice(1, -1).split(',').forEach((part, n) => {
    const m = /^\s*([A-Za-z_$][\w$]*)(?:\s{0,50}:\s{0,50}([A-Za-z_$][\w$]*))?\s*(?:=|$)/.exec(part);
    if (m !== null) out.set(m[2] ?? m[1]!, [pattern[0] === '[' ? n : m[1]!]);
  });
  return out;
}

const PATTERN = String.raw`[A-Za-z_$][\w$]*|\[[^\][]{0,200}\]|\{[^{}]{0,200}\}`;
/** No unbounded run of spaces in these: a hostile file must not make them slow. */
const FOR_HEAD = new RegExp(String.raw`^\s{0,50}(?:const|let|var)\s{1,50}(${PATTERN})\s{1,50}of(?![\w$])`);
const PARAM = new RegExp(String.raw`^\s{0,50}(?:async\s{1,50})?(?:function\b[^(]{0,100})?\(\s{0,50}(${PATTERN})|^\s{0,50}(?:async\s{1,50})?([A-Za-z_$][\w$]*)\s{0,50}=>`);

/** The `for ... of`, `forEach` and `map` loops, in the order they start. */
function loopsOf(code: string, bare: string, pair: Map<number, number>): Loop[] {
  const out: Loop[] = [];
  for (const m of bare.matchAll(/(?<![\w$.])for\s{0,50}(?:await\s{0,50})?\(|\.\s{0,50}(?:forEach|map)\s{0,50}\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = pair.get(open) ?? bare.length;
    if (m[0].startsWith('for')) {
      const head = FOR_HEAD.exec(code.slice(open + 1, Math.min(close, open + 500)));
      if (head === null) continue;
      let start = skipSpace(code, close + 1);
      // Without braces the body is the call that follows at once.
      if (code[start] !== '{') start += /^[\w$.\s]{0,200}\(/.exec(code.slice(start, start + 201))?.[0].length ?? 0;
      if (code[start] !== '{') start--;
      out.push({ from: close, to: pair.get(start) ?? close, vars: bindings(head[1]!), list: [open + 1 + head[0].length, close] });
      continue;
    }
    const param = PARAM.exec(code.slice(open + 1, open + 500));
    if (param === null) continue;
    // What the loop is called on: an array written here, or a name.
    let end = m.index;
    while (/\s/.test(bare[end - 1] ?? '')) end--;
    let from = end;
    if (bare[end - 1] === ']') from = pair.get(end - 1) ?? end;
    else while (from > 0 && end - from < 100 && /[\w$]/.test(bare[from - 1]!)) from--;
    const owned = /[\w$.)\]]/.test(bare[from - 1] ?? '');
    out.push({ from: open, to: close, vars: bindings(param[1] ?? param[2]!), list: from < end && !owned ? [from, end] : null });
  }
  return out;
}

/** The number of entries of the sorted `list` that are below `n`. */
function below(list: number[], n: number): number {
  let a = 0;
  for (let b = list.length; a < b;) {
    const mid = (a + b) >> 1;
    if (list[mid]! < n) a = mid + 1;
    else b = mid;
  }
  return a;
}
const between = (list: number[], from: number, to: number): boolean => (list[below(list, from + 1)] ?? Infinity) < to;
const places = (s: string, re: RegExp): number[] => [...s.matchAll(re)].map((m) => m.index);

/** Where the values of one or more placeholders come from: the rows of a table or of a loop. */
interface Source extends Rows { skipped: boolean }
/** A placeholder: the rows it reads, and what can stand there when row `n` is the one. */
interface Slot { from: Source; get: (row: Val, n: number) => (string | null)[] }
type Token = string | Slot;
type Kind = 'text' | 'number' | 'quoted' | 'named';

/** A `$name` value longer than this is printed cut, with `…` (the test runner's default). */
const NAMED_CUT = 40;

function printed(v: Val, kind: Kind): (string | null)[] {
  if (v === null || !('text' in v) || (kind === 'number' && !v.num)) return [];
  // %j prints these bare; `undefined` is no JSON.
  if (kind === 'quoted' && v.word) return v.text === 'undefined' ? [] : [v.text];
  if (kind === 'quoted' && !v.num) return [`'${v.text}'`, `"${v.text}"`];
  return kind === 'named' && !v.num && v.text.length > NAMED_CUT ? [v.text, `${sliceSafe(v.text, NAMED_CUT - 1)}…`] : [v.text];
}

/** The value at the end of `path` in a row. */
function walk(v: Val, path: Step[]): Val {
  for (const step of path) {
    if (v === null) return null;
    v = (typeof step === 'number' ? ('items' in v ? v.items[step] : undefined) : 'keys' in v ? v.keys.get(step) : undefined) ?? null;
  }
  return v;
}

/** The table of an `each` call: written in brackets, or a tagged template. */
interface Each { list?: Range; tagged?: Range }

/** One test or group call of the file. */
interface Call {
  at: number; end: number; group: boolean; off: boolean;
  /** The title as written, squashed; `''` when it is no literal. */
  written: string;
  title: string | null; template: boolean; each: Each | null;
  /** The first argument when it is no literal. */
  expression: string | null;
  loops: Around;
}

interface Js { tokens: (call: Call, budget: Budget) => Token[]; calls: Call[]; inSkipped: (at: number) => boolean; runsInside: (call: Call) => boolean }

/** The test and group calls of a JavaScript or TypeScript file, read once for all the names looked for. */
function readJs(code: string, bare: string): Js {
  const pair = pairs(bare);
  const loops = loopsOf(code, bare, pair);
  const selfSkips = places(bare, /\b(?:this|t|ctx|context)\.skip\s*\(/g);
  const calls: Call[] = [];
  /** Skipped groups that are not inside one another. */
  const skippedFrom: number[] = [];
  const skippedTo: number[] = [];
  const inSkipped = (at: number): boolean => {
    const n = below(skippedFrom, at) - 1;
    return n >= 0 && at < skippedTo[n]!;
  };
  /** Where the tests that run are. */
  const running: number[] = [];
  let around: Around = null;
  let nextLoop = 0;
  const leave = (p: number): void => {
    while (around !== null && around.loop.to < p) around = around.up;
  };
  const call = /(?<![\w$.])(?:t\.|Deno\.)?(it|test|specify|describe|context|suite|xit|xtest|xspecify|xdescribe|xcontext|fit|fdescribe)(?![\w$])/g;
  for (const m of code.matchAll(call)) {
    if (bare.slice(m.index, m.index + m[0].length) !== m[0]) continue; // inside a string
    const mods: string[] = [];
    let i = m.index + m[0].length;
    /** A modifier that takes its own brackets before the call's: each(...), skipIf(...). */
    let group = false;
    let each: Each | null = null;
    for (;;) {
      i = skipSpace(code, i);
      const word = /^\.\s*([A-Za-z]+)/.exec(code.slice(i, i + 40));
      if (word !== null) {
        mods.push(word[1]!);
        group = /^(?:each|for|skipIf|runIf)$/.test(word[1]!);
        i += word[0].length;
      } else if (code[i] === '`' && group) {
        const table = literal(code, i);
        if (table === null) break;
        each = { tagged: [i, table.end] };
        i = table.end;
        group = false;
      } else if (code[i] === '<' && group && typeArgsEnd(bare, i) > i) {
        i = typeArgsEnd(bare, i);
      } else if (code[i] === '(' && group) {
        const close = pair.get(i) ?? bare.length;
        if (/^(?:each|for)$/.test(mods.at(-1)!)) each = { list: [i + 1, close] };
        i = close + 1;
        group = false;
      } else break;
    }
    i = skipSpace(code, typeArgsEnd(bare, i));
    if (code[i] !== '(') continue;
    const end = pair.get(i) ?? bare.length;
    const isGroup = /describe|context|suite/.test(m[1]!) || mods.includes('describe');
    const at = skipSpace(code, i + 1);
    const title = literal(code, at);
    // A title that is not a literal (`it(c.name, ...)`): its end is the first comma of the call.
    const comma = title === null ? bare.slice(at, end).indexOf(',') : -1;
    const past = title?.end ?? at + Math.max(0, comma);
    const skipped = m[1]!.startsWith('x') || mods.some((x) => /^(?:skip|skipIf|runIf|todo|fixme|fails|failing|ignore)$/.test(x))
      || /^\s*,\s*\{[^{}]*\b(?:skip|todo|ignore)\s*:(?!\s*false\b)/.test(code.slice(past, past + 300));
    if (skipped && isGroup && !inSkipped(m.index)) {
      skippedFrom.push(m.index);
      skippedTo.push(end);
    }
    const off = skipped || (!isGroup && (!hasBody(code, bare, pair, past) || between(selfSkips, i, end)));
    if (!off && !isGroup && !inSkipped(m.index)) running.push(m.index);
    for (; nextLoop < loops.length && loops[nextLoop]!.from < m.index; nextLoop++) {
      leave(loops[nextLoop]!.from);
      around = { loop: loops[nextLoop]!, up: around };
    }
    leave(m.index);
    calls.push({
      at: m.index, end, group: isGroup, off, written: title === null ? '' : squash(title.value), title: title?.value ?? null,
      template: code[at] === '`', each, expression: comma > 0 ? code.slice(at, at + comma) : null, loops: around,
    });
  }
  return {
    calls, inSkipped, tokens: tokensOf(code, bare, pair),
    runsInside: (c) => between(running, c.at, c.end),
  };
}

/**
 * The titles of the calls as tokens. A value comes from the table of an `each` or the list of a loop around the call:
 * written there, or the `const` of that name the call can see. Anything else gives no value.
 */
function tokensOf(code: string, bare: string, pair: Map<number, number>): Js['tokens'] {
  let consts: Map<string, { at: number; value: number; to: number }[]> | undefined;
  let leftOut: number[] | undefined;
  const lists = new Map<number, Source>();
  const made = new Map<Call, Token[]>();
  const none = (): Source => ({ rows: [], numbered: true, skipped: false });

  /** Every `const` that is a list or an object, with the block it can be seen in. */
  const declared = (): NonNullable<typeof consts> => {
    if (consts !== undefined) return consts;
    consts = new Map();
    const blocks: number[] = [];
    for (const m of bare.matchAll(/[{}]|(?<![\w$.])const(?![\w$])/g)) {
      if (m[0] === '{') blocks.push(pair.get(m.index) ?? bare.length);
      else if (m[0] === '}') {
        if (blocks.at(-1) === m.index) blocks.pop();
      } else {
        const d = /^const\s{1,50}([A-Za-z_$][\w$]*)\s{0,50}(?::[^=;\n]{0,200})?=\s{0,50}(?=[[{])/.exec(code.slice(m.index, m.index + 500));
        if (d === null) continue;
        const all = consts.get(d[1]!) ?? consts.set(d[1]!, []).get(d[1]!)!;
        all.push({ at: m.index, value: m.index + d[0].length, to: blocks.at(-1) ?? bare.length });
      }
    }
    return consts;
  };
  /** Whether the value of a `const` that ends at `end` is left as it is: nothing is called on it. */
  const whole = (end: number): boolean => {
    const j = tail(code, end);
    return j >= code.length || ';,)}'.includes(code[j]!) || (!'.[(?+'.includes(code[j]!) && code.slice(end, j).includes('\n'));
  };

  /** The rows of the list written at `[from, to]`, seen from the call at `at`. */
  const listed = ([from, to]: Range, at: number, budget: Budget): Source => {
    let start = skipSpace(code, from);
    if (code[start] === '[') {
      const past = tail(code, (pair.get(start) ?? bare.length) + 1);
      if (past < to && code[past] !== ',') return none();
    } else {
      const name = /^[A-Za-z_$][\w$]{0,100}/.exec(code.slice(start, start + 101))?.[0];
      const past = name === undefined ? 0 : tail(code, start + name.length);
      if (name === undefined || (past < to && code[past] !== ',')) return none();
      const all = declared().get(name) ?? [];
      let n = all.length - 1;
      while (n >= 0 && (spend(budget), all[n]!.at > at || all[n]!.to < at)) n--;
      const value = all[n]?.value;
      if (value === undefined || code[value] !== '[' || !whole((pair.get(value) ?? bare.length) + 1)) return none();
      start = value;
    }
    const cached = lists.get(start);
    if (cached !== undefined) return cached;
    const ranges = parts(bare, pair, start, budget);
    const source = {
      rows: ranges.map((p) => valueAt(code, bare, pair, p, budget)),
      numbered: ranges.every(([a]) => !code.startsWith('...', skipSpace(code, a))),
      skipped: false,
    };
    lists.set(start, source);
    return source;
  };

  return (call, budget) => {
    const known = made.get(call);
    if (known !== undefined) return known;
    const { title, each, expression, at } = call;
    const text = title ?? (expression === null ? '' : `\${${expression}}`);
    const marks = each !== null ? /\$\{([^{}]*)\}|%[%#$sidfjpo]|\$(?:\d+|[A-Za-z_]\w*(?:\.\w+)*)/g : call.template || title === null ? /\$\{([^{}]*)\}/g : null;
    let table: Source | undefined;
    const rows = (): Source => (table ??= each === null ? none()
      : each.tagged !== undefined ? { ...taggedRows(code.slice(...each.tagged), budget), skipped: false } : listed(each.list!, at, budget));
    /** One source for each loop used, so that its placeholders share a row. */
    const looped = new Map<Loop, Source>();
    const variable = (inner: string): Token | null => {
      const m = /^\s*([A-Za-z_$][\w$]*)((?:\??\.[A-Za-z_$][\w$]*|\[\d+\])*)\s*$/.exec(inner);
      if (m === null) return null;
      let a = call.loops;
      while (a !== null && !a.loop.vars.has(m[1]!)) {
        spend(budget);
        a = a.up;
      }
      const loop = a?.loop;
      if (loop === undefined || loop.list === null) return null;
      let source = looped.get(loop);
      if (source === undefined) {
        // A `continue`, a bare `return` or an `if (...) return` before the call may leave a row out: it counts as skipped.
        leftOut ??= places(bare, /(?<![\w$.])(?:continue(?![\w$])|return(?=[ \t]{0,50}[;}\n])|if\s{0,50}\((?:[^()\n]|\([^()\n]{0,100}\)){0,200}\)\s{0,50}\{?\s{0,50}return(?![\w$]))/g);
        source = { ...listed(loop.list, at, budget), skipped: between(leftOut, loop.from, at) };
        looped.set(loop, source);
      }
      const path = [...loop.vars.get(m[1]!)!, ...[...m[2]!.matchAll(/[A-Za-z_$][\w$]*|\d+/g)].map((s) => (/^\d/.test(s[0]) ? Number(s[0]) : s[0]))];
      return { from: source, get: (row) => printed(walk(row, path), 'text') };
    };

    const out: Token[] = [];
    let last = 0;
    let column = 0;
    for (const m of marks === null ? [] : text.matchAll(marks)) {
      if (out.length > 40) break;
      const mark = m[0];
      let token: Token | null;
      if (mark.startsWith('${')) token = title === null || call.template ? variable(m[1]!) : mark;
      else if (mark === '%%') token = '%';
      else if (mark === '%#' || mark === '%$') {
        const source = rows();
        token = { from: source, get: (_row, n) => [source.numbered ? String(mark === '%#' ? n : n + 1) : null] };
      } else if (mark.startsWith('%')) {
        // The n-th of these takes the n-th column; a row that is no list is its own first column.
        const n = column++;
        const kind = mark === '%s' ? 'text' : /%[idf]/.test(mark) ? 'number' : 'quoted';
        token = { from: rows(), get: (row) => printed(row !== null && 'items' in row ? row.items[n] ?? null : n === 0 ? row : null, kind) };
      } else {
        const path = mark.slice(1).split('.').map((s) => (/^\d/.test(s) ? Number(s) : s));
        token = { from: rows(), get: (row) => printed(walk(row, path), 'named') };
      }
      // A placeholder whose value cannot be told: the title is not filled in.
      if (token === null) {
        made.set(call, []);
        return [];
      }
      out.push(text.slice(last, m.index), token);
      last = m.index + mark.length;
    }
    if (last > 0 && out.length <= 42) out.push(text.slice(last));
    else out.length = 0;
    const tokens = out.map((t, i) => {
      if (typeof t !== 'string') return t;
      const one = t.replace(/\s+/g, ' ');
      return i === 0 ? one.trimStart() : i === out.length - 1 ? one.trimEnd() : one;
    });
    made.set(call, tokens);
    return tokens;
  };
}

/** Places in a name, each with whether a case that runs leads there. */
type Ends = Map<number, boolean>;
const reach = (ends: Ends, at: number, runs: boolean): void => {
  ends.set(at, runs || ends.get(at) === true);
};

/** Where in `name` the title `tokens` can end. The placeholders of one source take their values from one row. */
function matchTitle(name: string, from: Ends, tokens: Token[], budget: Budget): Ends {
  interface State { at: number; runs: boolean; rows: Map<Source, number> }
  let states: State[] = [...from].map(([at, runs]) => ({ at, runs, rows: new Map() }));
  for (const t of tokens) {
    const next = new Map<string, State>();
    const add = (s: State): void => {
      const key = `${s.at};${[...s.rows.values()].join()}`;
      if (s.runs || !next.has(key)) next.set(key, s);
    };
    for (const s of states) {
      spend(budget);
      if (typeof t === 'string') {
        if (name.startsWith(t, s.at)) add({ ...s, at: s.at + t.length });
        continue;
      }
      const chosen = s.rows.get(t.from);
      const [a, b] = chosen === undefined ? [0, t.from.rows.length] : [chosen, chosen + 1];
      for (let n = a; n < b; n++) {
        spend(budget);
        const row = t.from.rows[n]!;
        for (const value of t.get(row, n)) {
          if (value === null || !name.startsWith(value, s.at)) continue;
          const skip = t.from.skipped || (row !== null && 'skip' in row && row.skip);
          add({ at: s.at + value.length, runs: s.runs && !skip, rows: chosen === undefined ? new Map(s.rows).set(t.from, n) : s.rows });
        }
      }
    }
    states = [...next.values()];
    if (states.length === 0) break;
  }
  const out: Ends = new Map();
  for (const s of states) reach(out, s.at, s.runs);
  return out;
}

/** Between a group's title and what is in it, as a person writes it or a run prints it. */
const SEPARATORS = [' > ', ' › ', ' '];
const after = (name: string, ends: Iterable<[number, boolean]>): [number, boolean][] =>
  [...ends].flatMap(([e, runs]) => SEPARATORS.filter((s) => name.startsWith(s, e)).map((s): [number, boolean] => [e + s.length, runs]));

interface Hit { at: number; skipped: boolean }
type Range = [number, number];
const inside = (ranges: Range[], at: number): boolean => ranges.some(([a, b]) => at > a && at < b);

const hit = (js: Js, c: Call, skipped: boolean): Hit => ({ at: c.at, skipped: skipped || js.inSkipped(c.at) || (c.group && !js.runsInside(c)) });

/** A title as it is written is the name. A test runs when it has a body and nothing skips it; a group when such a test is inside it. */
const plainHits = (js: Js, name: string): Hit[] => js.calls.filter((c) => c.title !== null && c.written === name).map((c) => hit(js, c, c.off));

/**
 * The name as a run prints it: a title with its placeholders filled in, alone or after the titles of the groups around
 * it, and the file's path.
 */
function printedHits(path: string, js: Js, name: string, budget: Budget): Hit[] {
  const starts: [number, boolean][] = [[0, true]];
  for (const p of [path, path.slice(path.lastIndexOf('/') + 1)]) if (name.startsWith(p)) starts.push(...after(name, [[p.length, true]]));
  /** The groups around the call that is read, each with where its titles can end in `name`. */
  const groups: { end: number; ends: Ends }[] = [];
  const found: Hit[] = [];
  for (const c of js.calls) {
    while (groups.length > 0 && groups.at(-1)!.end < c.at) groups.pop();
    const from: Ends = new Map();
    for (const [at, runs] of [...starts, ...after(name, groups.at(-1)?.ends ?? [])]) reach(from, at, runs);
    if (from.size > 4) spend(budget, from.size);
    const ends: Ends = new Map();
    if (c.written !== '') for (const [at, runs] of from) if (name.startsWith(c.written, at)) reach(ends, at + c.written.length, runs);
    const tokens = js.tokens(c, budget);
    if (tokens.length > 0) for (const [at, runs] of matchTitle(name, from, tokens, budget)) reach(ends, at, runs);
    if (c.group) groups.push({ end: c.end, ends });
    const runs = ends.get(name.length);
    if (runs !== undefined) found.push(hit(js, c, c.off || !runs));
  }
  return found;
}

/** The annotations and decorators above a declaration, with its own line up to the name. */
function header(code: string, bare: string, at: number, end: number): string {
  let start = bare.lastIndexOf('\n', at) + 1;
  let depth = 0;
  while (start > 0) {
    const from = bare.lastIndexOf('\n', start - 2) + 1;
    const line = bare.slice(from, start - 1).trim();
    for (const c of line) depth += c === ')' || c === ']' ? 1 : c === '(' || c === '[' ? -1 : 0;
    if (depth <= 0 && line !== '' && !/^(?:@|#\[|\[|\)|\]|(?:public|private|protected|internal|static|final|open|override|suspend|async)\b[^;{}]*$)/.test(line)) break;
    start = from;
  }
  return code.slice(start, end);
}

/** The body that follows a declaration at `at`: the indented lines below it, or its braces. */
function body(bare: string, at: number, end: number, indented: boolean): Range {
  if (!indented) {
    const open = bare.indexOf('{', end);
    return open < 0 ? [end, end] : [open, closeOf(bare, open)];
  }
  const lineStart = bare.lastIndexOf('\n', at) + 1;
  const indent = /^[ \t]*/.exec(bare.slice(lineStart))![0].length;
  let i = bare.indexOf('\n', end);
  while (i >= 0) {
    const line = /^([ \t]*)([^\n]*)/.exec(bare.slice(i + 1, i + 2000))!;
    if (line[2] !== '' && line[1]!.length <= indent && !/^[)\]}]/.test(line[2]!)) return [at, i];
    i = bare.indexOf('\n', i + 1);
  }
  return [at, bare.length];
}

const SKIP_HEADER: Record<Family, RegExp> = {
  js: /(?!)/,
  python: /\b(?:skip|skipif|skipIf|skipUnless|xfail|expectedFailure)\b/,
  go: /(?!)/,
  rust: /#\[\s*ignore\b/,
  // Every @Disabled... and @Ignore... skips, conditional ones too. Except exactly these two: they leave a test out of a native
  // image or an AOT run only, and Spring puts them on classes that every ordinary test run does run.
  java: /@(?:[\w$]+\.)*(?!(?:DisabledInNativeImage|DisabledInAotMode)(?![\w$]))(?:Disabled|Ignore)|\benabled\s*=\s*false\b/,
  csharp: /\[\s*(?:Ignore|Explicit)\b|,\s*(?:Ignore|Explicit)\b|\bSkip\s*=/,
  swift: /\.disabled\b/,
  php: /@group\s+skip/,
  ruby: /(?!)/,
  elixir: /@(?:module)?tag\s+:?skip/,
  other: /(?!)/,
};
const SKIP_BODY = /pytest\.(?:skip|xfail)\s*\(|self\.skipTest\s*\(|raise\s+(?:unittest\.)?SkipTest|\b[tbf]\.(?:Skip|Skipf|SkipNow)\s*\(|Assert\.(?:Ignore|Skip|Inconclusive)\s*\(|XCTSkip|markTest(?:Skipped|Incomplete)|assumeTrue\s*\(\s*false(?![\w$])/;
// A line that starts with `skip` or `pending` skips (Ruby, bats, ScalaTest, an imported pytest.skip), unless it names a
// variable: an assignment or field, a member of it (`pending.append`), a Go declaration, or a longer word.
const SKIP_LINE = /(?:^|\n)[ \t]*(?:skip|pending)(?![\w$?!.]|:(?!:)|[ \t]+(?:\[\])?(?:u?int(?:8|16|32|64)?|bool|string)[ \t]*(?:=|\n|$)|[ \t]*(?:\[[^\]\n]{0,200}\][ \t]*)?(?:,[ \t]*[\w$.]{1,100}[ \t]*){0,20}(?::=|\+\+|--|<-|(?:\|\||&&|<<|>>|\*\*|[-+*/%&|^])?=(?![=~>])))/;

/** The declarations of a test function or method of this name, and whether the language takes it for a test. */
function declarations(family: Family, name: string): { at: RegExp; isTest: (head: string) => boolean } | null {
  const n = escaped(name);
  const starts = (re: RegExp): boolean => re.test(name);
  switch (family) {
    case 'python': return { at: new RegExp(`(?<![\\w$])(?:def|class)[ \\t]+${n}(?![\\w$])`, 'g'), isTest: () => starts(/^[Tt]est/) };
    case 'go': return { at: new RegExp(`(?<![\\w$])func[ \\t]+(?:\\([^)]*\\)[ \\t]*)?${n}[ \\t]*[\\[(]`, 'g'), isTest: () => starts(/^(?:Test|Fuzz|Example)/) };
    case 'rust': return { at: new RegExp(`(?<![\\w$])fn[ \\t]+${n}(?![\\w$])`, 'g'), isTest: (h) => /#\[[^\]]*test/.test(h) };
    case 'java': return { at: new RegExp(`(?<![\\w$])(?:void|fun|def)[ \\t]+\`?${n}\`?[ \\t]*\\(`, 'g'), isTest: (h) => /@(?:\w*Test|Property)\b/.test(h) || starts(/^test/) };
    case 'csharp': return { at: new RegExp(`(?<![\\w$])(?:void|Task|ValueTask)[ \\t]+${n}[ \\t]*\\(`, 'g'), isTest: (h) => /\[\s*(?:Fact|Theory|Test|TestCase|TestCaseSource|TestMethod|DataTestMethod)\b/.test(h) };
    case 'swift': return { at: new RegExp(`(?<![\\w$])func[ \\t]+${n}[ \\t]*\\(`, 'g'), isTest: (h) => /@Test\b/.test(h) || starts(/^test/) };
    case 'php': return { at: new RegExp(`(?<![\\w$])function[ \\t]+${n}[ \\t]*\\(`, 'g'), isTest: (h) => /#\[Test\b/.test(h) || starts(/^test/) };
    case 'ruby': return { at: new RegExp(`(?<![\\w$])def[ \\t]+${n}(?![\\w$?!])`, 'g'), isTest: () => starts(/^test_/) };
    case 'other': return { at: new RegExp(`(?<![\\w$])(?:function|func|fun|fn|def|sub|proc)[ \\t]+${n}(?![\\w$-])|(?<=^|\\n)[ \\t]*${n}[ \\t]*\\(\\)`, 'g'), isTest: () => true };
    default: return null;
  }
}

/** What can name a Go subtest: the text of `.Run(`, or a string in the name position of a table row. */
const SUBTEST = /(?:\.Run\(|(?<![\w$])(?:name|desc|description|title|label|scenario)\s{0,20}:|\{)\s{0,50}("(?:\\.|[^"\\\n])*"|`[^`]*`)|("(?:\\.|[^"\\\n])*")(?=\s{0,20}:)/g;

/** The names of the subtests written in the Go code of `range`, spaces as `_`, the way they are printed. */
function subtests(code: string, [a, b]: Range): Set<string> {
  const part = code.slice(a, b);
  // A plain list of strings is a table of names.
  const flat = [...part.matchAll(/\[\]string\s{0,20}\{([^{}]*)\}/g)].flatMap((m) => [...m[1]!.matchAll(/"(?:\\.|[^"\\\n])*"/g)].map((v) => v[0]));
  const found = [...part.matchAll(SUBTEST)].map((m) => (m[1] ?? m[2])!);
  return new Set([...found, ...flat].map((v) => squash(literal(v, 0)?.value ?? '').replace(/\s/g, '_')));
}

/**
 * Every other language: a test function of this name, or a test call (`test("name")`, `it 'name'`) with it. `printed`:
 * also a name only a run prints, a pytest case or a Go subtest.
 */
function otherHits(family: Family, text: string, code: string, bare: string, name: string, printed: boolean): Hit[] {
  // A pytest case (`test_x[case]`) is the parametrized function; a Go subtest (`TestX/sub case`) is text in TestX.
  const bracket = printed && family === 'python' ? name.indexOf('[') : -1;
  const isCase = bracket > 0 && name.endsWith(']');
  const plain = isCase ? name.slice(0, bracket) : name;
  const go = printed && family === 'go' ? /^((?:Test|Fuzz)\w*)\/(.+)$/.exec(name) : null;
  const indented = family === 'python' || family === 'ruby' || family === 'elixir';
  const off: Range[] = [];
  // A skipped class or group takes what is in it with it.
  for (const m of bare.matchAll(/(?<![\w$.])(class|xdescribe|xcontext)(?![\w$])/g)) {
    const end = m.index + m[0].length;
    if (m[1] !== 'class' || SKIP_HEADER[family].test(header(code, bare, m.index, end))) off.push(body(bare, m.index, end, indented));
  }
  const all = (family === 'python' && /(?:^|\n)pytestmark\s*=[^\n]*\bskip/.test(bare)) || (family === 'go' && /^\/\/go:build ignore\b/m.test(text));
  const hits: Hit[] = [];
  const add = (at: number, end: number, skipped: boolean): void => {
    const [a, b] = body(bare, at, end, indented);
    const inner = bare.slice(Math.max(a, end), b);
    hits.push({ at, skipped: all || skipped || inside(off, at) || SKIP_HEADER[family].test(header(code, bare, at, end)) || SKIP_BODY.test(inner) || SKIP_LINE.test(inner) });
  };
  // `Class.method`, `Class::method`: the function is the last part.
  const last = printed && family === 'python' && plain.includes('::') ? plain.slice(plain.lastIndexOf('::') + 2)
    : /^[\w$]+(?:(?:::|\.|#|\/)[\w$]+)+$/.test(plain) ? plain.split(/::|\.|#|\//).at(-1)! : plain;
  const decl = declarations(family, go === null ? last : go[1]!);
  /** Whether the body of the declaration that ends at `end` names the subtest, or each part of it. */
  const hasSubtest = (at: number, end: number): boolean => {
    const texts = subtests(code, body(bare, at, end, indented));
    const sub = go![2]!.replace(/\s/g, '_');
    return texts.has(sub) || sub.split('/').every((s) => texts.has(s));
  };
  // Read in `code`, for a Kotlin name in backticks; one that starts inside a string is not a declaration.
  for (const m of decl === null ? [] : code.matchAll(decl.at)) {
    if (bare[m.index] !== code[m.index]) continue;
    const end = m.index + m[0].length;
    const head = header(code, bare, m.index, end);
    if (!decl!.isTest(head) || (isCase && !/@[\w.]*\bparametrize\b/.test(head)) || (go !== null && !hasSubtest(m.index, end))) continue;
    add(m.index, end, false);
  }
  const call = /(\.Run|(?<![\w$.])(?:it|test|specify|describe|context|xit|xspecify|xdescribe|xcontext|fit))(?![\w$])[ \t]*\(?\s*(?=['"`])/g;
  for (const m of code.matchAll(call)) {
    if (bare[m.index] !== code[m.index] || (m[1] === '.Run' && family !== 'go')) continue;
    const at = m.index + m[0].length;
    const title = literal(code, at);
    if (title === null || squash(title.value) !== name) continue;
    const rest = code.slice(title.end, code.indexOf('\n', title.end) >>> 0);
    const open = bare.indexOf('(', m.index);
    const chained = open >= 0 && open < at && /^\s*->\s*(?:skip|todo)\b/.test(bare.slice(closeOf(bare, open) + 1, closeOf(bare, open) + 100));
    add(m.index, title.end, m[1]!.startsWith('x') || chained || /\bskip:(?!\s*false\b)/.test(rest));
  }
  if (family === 'other') {
    for (const m of code.matchAll(new RegExp(`(['"])${escaped(name)}\\1`, 'g'))) hits.push({ at: m.index, skipped: false });
  }
  return hits;
}

/** Most names one proof may join. */
const PARTS_MAX = 8;

/** How the test `name` stands in `text`, the file at `path`. Several names joined by `;` or a new line must all stand. */
export function findTest(path: string, text: string, name: string): TestFound {
  const family = FAMILIES[/\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? ''] ?? 'other';
  const { code, bare } = lex(text.replace(/\r\n/g, '\n'), family);
  const js = family === 'js' ? readJs(code, bare) : null;
  const budget: Budget = { left: WORK };
  const found = (hits: Hit[]): TestFound => (hits.some((h) => !h.skipped) ? 'runs' : hits.length > 0 ? 'skipped' : 'absent');
  const one = (wanted: string): TestFound => {
    // First the name as written in the file: what that finds is the answer. Only then what a run would print.
    const plain = found(js === null ? otherHits(family, text, code, bare, wanted, false) : plainHits(js, wanted));
    if (plain !== 'absent') return plain;
    if (js === null) return found(otherHits(family, text, code, bare, wanted, true));
    try {
      return found(printedHits(path, js, wanted, budget));
    } catch (e) {
      if (e instanceof Spent) return 'absent';
      throw e;
    }
  };
  const whole = one(squash(name));
  if (whole !== 'absent') return whole;
  const parts = name.split(/; |\n/).map(squash).filter((p) => p !== '');
  if (parts.length < 2 || parts.length > PARTS_MAX || parts.some((p) => tooShort(p) !== null)) return 'absent';
  const each = parts.map(one);
  if (each.includes('absent')) return 'absent';
  return each.includes('skipped') ? 'skipped' : 'runs';
}

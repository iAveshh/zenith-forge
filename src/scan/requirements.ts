/**
 * A requirements file as pip reads it: the files it names with `-r` and `-c`, and the text the program gets, which names
 * none and gives a version only where the file pins one.
 * So nothing rests on how the program reads `-r` or versions, and it never follows a file out of its folder.
 */
import { posix } from 'node:path';

export interface Requirements {
  /** Cannot be read, or names with `-r` something outside the repository, an address or nothing. */
  broken: boolean;
  /** How many lines name with `-r` something that cannot be read. */
  lost: number;
  /** One `name` or `name==version` line for each requirement; null where the file cannot be read at all. */
  text: string | null;
  /** The files that `-r` names, as paths of the repository. */
  includes: string[];
  /** Those that `-c` names and the repository has. Constraints install nothing, but pip follows a `-r` in them. */
  constraints: string[];
}

const MAX_LINE = 4096;
/** Where Python's splitlines, which pip uses, ends a line. */
const BREAK = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;
const SPACE = /\s/;
/** A first or second line by which Python reads the file in that encoding (PEP 263). */
const CODING = /^#.*coding[:=]\s*([-\w.]+)/;
const PLAIN_CODING = /^(utf-?8|(us-)?ascii|latin-?1|iso-8859-1)$/i;
/** A name with its extras, and what can follow one: so an address or a path has no name. */
const NAMED = /^([A-Za-z0-9][\w.-]*)\s*(?:\[[^\]]*\])?(?=$|[\s=<>!~;@(,])(.*)$/;
const PIN = /^===?\s*([\w.+!-]+)$/;

/** UTF-8 with or without a mark, or UTF-16 with one; null for other bytes, another coding line and a text with a NUL. */
function decode(bytes: Buffer): string | null {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    const other = text.split('\n', 2).some((line) => !PLAIN_CODING.test(CODING.exec(line)?.[1] ?? 'utf-8'));
    return other || text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

// Loops where a pattern would look at a long run again and again.
function withoutBackslashes(line: string, fromStart: boolean): string {
  let start = 0;
  let end = line.length;
  while (fromStart && start < end && line[start] === '\\') start++;
  while (end > start && line[end - 1] === '\\') end--;
  return line.slice(start, end);
}

/** The line up to the first `mark` that starts a word. */
function before(line: string, mark: '#' | '-'): string {
  for (let i = line.indexOf(mark); i >= 0; i = line.indexOf(mark, i + 1)) {
    if (i === 0 || SPACE.test(line[i - 1]!)) return line.slice(0, i);
  }
  return line;
}

/** pip's joining of lines that end with `\`: a comment line is never continued, and ends the line before it. */
function joined(lines: string[]): string[] {
  const out: string[] = [];
  let parts: string[] = [];
  for (const line of lines) {
    const comment = line.trimStart().startsWith('#');
    if (line.endsWith('\\') && !comment) {
      parts.push(withoutBackslashes(line, true));
      continue;
    }
    parts.push(comment ? ` ${line}` : line);
    out.push(parts.join(''));
    parts = [];
  }
  if (parts.length > 0) out.push(parts.join(''));
  return out;
}

/** The words of a line as a shell splits them (pip uses Python's shlex); null where a quote is not closed. */
function words(line: string): string[] | null {
  const out: string[] = [];
  let word: string | null = null;
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote !== '') {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && (line[i + 1] === '"' || line[i + 1] === '\\')) word += line[++i]!;
      else word += c;
    } else if (c === ' ' || c === '\t') {
      if (word !== null) out.push(word);
      word = null;
    } else {
      word ??= '';
      if (c === '"' || c === "'") quote = c;
      else if (c === '\\') word += line[++i] ?? '';
      else word += c;
    }
  }
  if (word !== null) out.push(word);
  return quote === '' ? out : null;
}

/** `name` is the start of the long option `option` that no other option of pip shares. */
const isOption = (name: string, option: string, shortest: string): boolean => name.startsWith(shortest) && option.startsWith(name);

interface Named { option: 'r' | 'c'; target: string }

/**
 * What an option line names with `-r`, or else with `-c`: undefined for neither, null where the line cannot be split. As
 * pip: the first of a kind counts, `-r` before `-c`, and none on a line with `-e`.
 */
function named(line: string): Named | null | undefined {
  const all = words(line);
  if (all === null) return null;
  const found: { r?: string; c?: string } = {};
  for (let i = 0; i < all.length && all[i] !== '--'; i++) {
    const word = all[i]!;
    const equals = word.indexOf('=');
    const name = equals < 0 ? word : word.slice(0, equals);
    const short = /^-[rc]/.test(word) ? (word[1] as 'r' | 'c') : undefined;
    const option = short ?? (isOption(name, '--requirement', '--requirem') ? 'r' : isOption(name, '--constraint', '--cons') ? 'c' : undefined);
    if (word.startsWith('-e') || isOption(name, '--editable', '--ed')) return undefined;
    if (option === undefined) continue;
    const attached = short === undefined ? (equals < 0 ? undefined : word.slice(equals + 1)) : word.slice(2) || undefined;
    const target = attached ?? all[++i] ?? '';
    found[option] ??= target;
  }
  if (found.r !== undefined) return { option: 'r', target: found.r };
  return found.c === undefined ? undefined : { option: 'c', target: found.c };
}

/** The path of the repository that `target` names from the folder of `from`; null for an address or a way out. */
function inside(from: string, target: string): string | null {
  if (target === '' || /^([\\/]|[A-Za-z]:|https?:|file:)/i.test(target) || target.includes('://') || target.includes('${')) return null;
  const path = posix.join(posix.dirname(from), target);
  return path === '..' || path.startsWith('../') ? null : path;
}

/** `name==version` where a line pins one, else the name. A floor as `>=` installs the newest version, which is no finding. */
function written(requirement: string): string | null {
  const parts = NAMED.exec(requirement);
  if (parts === null) return null;
  const rest = parts[2]!.split(';')[0]!.trim();
  // After `@` comes an address.
  const clauses = rest.startsWith('@') ? [] : rest.replace(/[()]/g, '').split(',');
  const version = clauses.map((c) => PIN.exec(c.trim())?.[1]).find((v) => v !== undefined);
  return version === undefined ? parts[1]! : `${parts[1]!}==${version}`;
}

/** `from`: the file's path in the repository. `plain`: whether the repository has such a file, which can be written. */
export function readRequirements(from: string, bytes: Buffer, plain: (path: string) => boolean): Requirements {
  const lines = decode(bytes)?.split(BREAK);
  if (lines === undefined || lines.some((line) => line.length > MAX_LINE)) return { broken: true, lost: 0, text: null, includes: [], constraints: [] };
  let lost = 0;
  const includes: string[] = [];
  const constraints: string[] = [];
  const kept: string[] = [];
  for (const whole of joined(lines)) {
    const line = before(whole, '#').trim();
    if (line.startsWith('-')) {
      const found = named(line);
      if (found === undefined) continue;
      // pip cannot split it either; only a `-r` would name packages.
      if (found === null && !/^(-r|--r)/.test(line)) continue;
      const path = found === null ? null : inside(from, found.target);
      const there = path !== null && plain(path);
      // A `-c` never breaks a file.
      if (found?.option === 'c') {
        if (there) constraints.push(path!);
      } else if (there) includes.push(path!);
      else lost++;
      continue;
    }
    const requirement = written(withoutBackslashes(before(line, '-').trim(), false).trim());
    if (requirement !== null) kept.push(`${requirement}\n`);
  }
  return { broken: lost > 0, lost, text: kept.join(''), includes, constraints };
}

/**
 * A requirements file as pip reads it: the files it names with `-r`, and the text the program gets, which names none.
 * So nothing rests on how the program reads `-r`, and it never follows one out of its folder.
 */
import { posix } from 'node:path';

export interface Requirements {
  /** Cannot be read, or names with `-r` something outside the repository, an address or nothing. */
  broken: boolean;
  /** Without the lines that start with `-` and without options; empty when broken. */
  text: string;
  /** The files that `-r` names, as paths of the repository. */
  includes: string[];
}

const MAX_LINE = 4096;
/** Where Python's splitlines, which pip uses, ends a line. */
const BREAK = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;
const SPACE = /\s/;

/** UTF-8 with or without a mark, or UTF-16 with one; null for other bytes and for a text with a NUL. */
function decode(bytes: Buffer): string | null {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes('\0') ? null : text;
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

/**
 * What an option line names with `-r`: undefined for none, null where it cannot be told. As pip: the first `-r` of the
 * line counts, and none on a line with `-e`.
 */
function named(line: string): string | null | undefined {
  const all = words(line);
  if (all === null) return null;
  let found: string | undefined;
  for (let i = 0; i < all.length && all[i] !== '--'; i++) {
    const word = all[i]!;
    const equals = word.indexOf('=');
    const name = equals < 0 ? word : word.slice(0, equals);
    if (word.startsWith('-e') || isOption(name, '--editable', '--ed')) return undefined;
    if (word.startsWith('-r')) found ??= word.length > 2 ? word.slice(2) : (all[++i] ?? '');
    else if (isOption(name, '--requirement', '--requirem')) found ??= equals < 0 ? (all[++i] ?? '') : word.slice(equals + 1);
  }
  return found;
}

/** The path of the repository that `target` names from the folder of `from`; null for an address or a way out. */
function inside(from: string, target: string): string | null {
  if (target === '' || /^([\\/]|[A-Za-z]:|https?:|file:)/i.test(target) || target.includes('://') || target.includes('${')) return null;
  const path = posix.join(posix.dirname(from), target);
  return path === '..' || path.startsWith('../') ? null : path;
}

const BROKEN = (includes: string[]): Requirements => ({ broken: true, text: '', includes });

/** `from`: the file's path in the repository. `plain`: whether the repository has such a file, which can be written. */
export function readRequirements(from: string, bytes: Buffer, plain: (path: string) => boolean): Requirements {
  const lines = decode(bytes)?.split(BREAK);
  if (lines === undefined || lines.some((line) => line.length > MAX_LINE)) return BROKEN([]);
  let broken = false;
  const includes: string[] = [];
  const kept: string[] = [];
  for (const whole of joined(lines)) {
    const line = before(whole, '#').trim();
    if (line.startsWith('-')) {
      const target = named(line);
      if (target === undefined) continue;
      const path = target === null ? null : inside(from, target);
      if (path === null || !plain(path)) broken = true;
      else includes.push(path);
      continue;
    }
    const requirement = withoutBackslashes(before(line, '-').trim(), false).trim();
    if (requirement !== '') kept.push(`${requirement}\n`);
  }
  return broken ? BROKEN(includes) : { broken, text: kept.join(''), includes };
}

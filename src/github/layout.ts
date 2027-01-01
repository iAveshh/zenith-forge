/**
 * The layout of what zforge writes for a person on GitHub: one box for what the reader must do, folds for the rest,
 * and the same text for every stop.
 */
import { stripInvisible } from '../review/findings.js';
import { unlink, unmention } from './safe-text.js';

/** The text in GitHub's alert box; only zforge's own text can start one (pr-body's defang breaks `[!`). */
export const box = (kind: 'IMPORTANT' | 'WARNING', text: string): string =>
  [`> [!${kind}]`, ...text.split(/\r\n?|\n/).map((l) => (l === '' ? '>' : `> ${l}`))].join('\n');

/** A line that may open a fence: indented at any depth, also behind list markers (its indentation is all before it). */
const OPENER = /^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(`{3,}|~{3,})(.*)$/;
const width = (s: string): number => s.replace(/\t/g, '    ').length;

/**
 * True when every fence of `text` is closed however GitHub reads it: no non-blank line inside is indented less than the
 * opener (a list item that ends also ends its fence, and the next fence line would open a new one), and every line that
 * could close the fence stands at the opener's indentation: GitHub counts it from the list item, which this cannot know.
 */
function balanced(text: string): boolean {
  let open: { mark: string; indent: number } | null = null;
  for (const line of text.split('\n')) {
    if (open === null) {
      const m = OPENER.exec(line);
      if (m !== null && !(m[2]![0] === '`' && m[3]!.includes('`'))) open = { mark: m[2]!, indent: width(m[1]!) };
      continue;
    }
    if (line.trim() === '') continue;
    const indent = width(/^[ \t]*/.exec(line)![0]);
    if (indent < open.indent) return false;
    const c = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (c !== null && c[1]![0] === open.mark[0] && c[1]!.length >= open.mark.length) {
      if (indent !== open.indent) return false;
      open = null;
    }
  }
  return open === null;
}

/**
 * Text of others that can never swallow what follows it: its fences stay only when all are balanced; else every run of
 * three or more backticks or tildes is broken with a zero-width space, so nothing renders as a fence.
 */
export function tameFences(text: string): string {
  const t = text.replace(/\r\n?/g, '\n');
  return balanced(t) ? t : t.replace(/`{3,}|~{3,}/g, (run) => run.replace(/(..)(?=.)/g, '$1\u200b'));
}

/** A folded section. `summary` is trusted HTML; a fence in `body` cannot reach past the fold. */
export function fold(summary: string, body: string): string {
  return `<details>\n<summary>${summary}</summary>\n\n${tameFences(body.trim())}\n\n</details>`;
}

/** Pipes escaped, the backslashes before each doubled. The lookbehind keeps a long run of backslashes from being slow. */
const escapePipes = (s: string): string => s.replace(/(?<!\\)(\\*)\|/g, (_, slashes: string) => `${slashes}${slashes}\\|`);

/**
 * Every ASCII punctuation character as a decimal entity: nothing is left to read as HTML, Markdown, a mention or a pipe.
 * GitHub still links an e-mail address written this way, so callers run `unmention` first.
 */
const entities = (s: string): string => s.replace(/[!-/:-@[-`{-~]/g, (c) => `&#${c.charCodeAt(0)};`);

/** Untrusted text as plain words: no Markdown, HTML, pipe, mention, issue reference or link. */
export const plain = (s: string): string =>
  entities(unlink(unmention(stripInvisible(s).replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/:\/\/|www(?=\.)/gi, '$&\u200b'))));

/** Untrusted text shown as it is, in a code element: nothing in it can act. */
export const literal = (s: string): string => `<code>${entities(unmention(stripInvisible(s).replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ')))}</code>`;

/**
 * The code spans of `s` whose content has a backslash before a pipe, as GitHub finds them: a run of backticks, not
 * escaped, up to the next run of the same length; one space at both ends of the content is not part of it.
 */
function slashPipeSpans(s: string): { start: number; end: number; content: string }[] {
  const runs = [...s.matchAll(/`+/g)];
  const byLength = new Map<number, { at: number[]; next: number }>();
  runs.forEach((run, i) => {
    const same = byLength.get(run[0].length) ?? { at: [], next: 0 };
    same.at.push(i);
    byLength.set(run[0].length, same);
  });
  const spans: { start: number; end: number; content: string }[] = [];
  for (let i = 0; i < runs.length; i++) {
    let start = runs[i]!.index;
    let length = runs[i]![0].length;
    let slashes = 0;
    while (s[start - slashes - 1] === '\\') slashes++;
    // An odd number of backslashes makes the first backtick plain text.
    if (slashes % 2 === 1) {
      start++;
      length--;
    }
    const same = byLength.get(length);
    if (same === undefined) continue;
    while (same.next < same.at.length && same.at[same.next]! <= i) same.next++;
    const close = same.at[same.next];
    if (close === undefined) continue;
    let content = s.slice(start + length, runs[close]!.index);
    if (content.startsWith(' ') && content.endsWith(' ')) content = content.slice(1, -1);
    if (content.includes('\\|')) spans.push({ start, end: runs[close]!.index + length, content });
    i = close;
  }
  return spans;
}

/**
 * A table cell's text: one line, every `|` escaped (GitHub splits on it also inside a code span). Backslashes before a
 * pipe or at the end are doubled, so they cannot undo an escape or take the cell's closing pipe. In a code span GitHub
 * shows doubled backslashes as two, so a span with a backslash before a pipe is written as HTML instead.
 */
export function cell(s: string): string {
  const line = s.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();
  let out = '';
  let done = 0;
  for (const { start, end, content } of slashPipeSpans(line)) {
    // An escaped backtick right before the span would be left as a run of its own, which an earlier backtick could close on.
    const before = escapePipes(line.slice(done, start)).replace(/\\`$/, '&#96;');
    out += `${before}<code>${entities(content)}</code>`;
    done = end;
  }
  return out + escapePipes(line.slice(done)).replace(/(?<!\\)\\+$/, '$&$&');
}

/** Why zforge stopped, what to do about it, and anything more. */
export const stopText = (o: { why: string; todo: string; more?: string }): string =>
  [`**zforge stopped: ${o.why}.**`, box('WARNING', `**What to do:** ${o.todo}`), ...(o.more ? [o.more] : [])].join('\n\n');

/**
 * The layout of what zforge writes for a person on GitHub: one box for what the reader must do, folds for the rest,
 * and the same text for every stop.
 */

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

/**
 * A table cell's text: one line, every `|` escaped (GitHub splits on it also inside a code span). Backslashes before a
 * pipe or at the end are doubled, so they cannot undo an escape or take the cell's closing pipe.
 */
export const cell = (s: string): string =>
  s
    .replace(/[\s\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .replace(/(\\*)(\||$)/g, (_, slashes: string, pipe: string) => `${slashes}${slashes}${pipe && '\\|'}`);

/** Why zforge stopped, what to do about it, and anything more. */
export const stopText = (o: { why: string; todo: string; more?: string }): string =>
  [`**zforge stopped: ${o.why}.**`, box('WARNING', `**What to do:** ${o.todo}`), ...(o.more ? [o.more] : [])].join('\n\n');

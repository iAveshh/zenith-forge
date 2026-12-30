/**
 * Makes agent-written text safe to post. A leaf without imports: the review modules use it while they load, and an
 * import of pr-body there closed a cycle that left their constants undefined.
 */

/** `@` would notify whoever it names: a zero-width space after it keeps the text and drops the mention. */
export const unmention = (s: string): string => s.replace(/@/g, '@​');

/** At most `n` UTF-16 units of `s`, never ending on half a surrogate pair. */
export function sliceSafe(s: string, n: number): string {
  const t = s.slice(0, n);
  return /[\ud800-\udbff]$/.test(t) ? t.slice(0, -1) : t;
}

/**
 * Agent-written text must not link, close or reopen issues when the pull request merges: a zero-width space after the
 * `#` of `#5`, after the `/` of `owner/repo#5` and after the `-` of `GH-5`, and inside a closing keyword before a URL.
 */
export const unlink = (s: string): string =>
  s
    .replace(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?=:?\s+https?:\/\/)/gi, (m) => `${m[0]}​${m.slice(1)}`)
    .replace(/(?<=[A-Za-z0-9_.-])\/(?=[A-Za-z0-9_.-]+#\d)/g, '/​')
    .replace(/#(?=\d)/g, '#​')
    .replace(/\b(GH-)(?=\d)/gi, '$1​');

/** The words that name zforge's own part: the other texts may not hold them unbroken. */
const MEASURED = /measured by zforge/gi;

/**
 * pr.md's part of the body: no issue links (also through the entities of # and @), no raw HTML at all (every `<` is
 * escaped, so no comment, details, script, pre or similar block can hide or swallow text), no alert box and no
 * definition of its label (`[!` broken, also through a backslash, entities or space), and no copy of the table heading.
 */
export const defang = (s: string): string =>
  unlink(s)
    .replace(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b/gi, (m) => `${m[0]}\u200b${m.slice(1)}`)
    .replace(/&(?=num;|commat;|#0*(?:35|64)(?![0-9])|#x0*(?:23|40)(?![0-9a-f]))/gi, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/(?:\[|&(?:#x0*5b|lbrack|lsqb);)(?=\s*(?:\\?!|&(?:#x0*21|excl);))/gi, '$&\u200b')
    .replace(MEASURED, (m) => `${m.slice(0, 15)}\u200b${m.slice(15)}`);

/** A backtick fence longer than any in `s`, at least `least` long. */
export const fenceFor = (s: string, least: number): string => '`'.repeat(Math.max(least, ...[...s.matchAll(/`+/g)].map((m) => m[0].length + 1)));

/** A code span that `s`, one line, cannot leave. */
export function code(s: string): string {
  const fence = fenceFor(s, 1);
  const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${s}${pad}${fence}`;
}

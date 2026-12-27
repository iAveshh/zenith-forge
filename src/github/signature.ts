/**
 * The zforge line: a small logo and the name, so a person sees zforge's work also where GitHub shows
 * `github-actions[bot]`. It is the first thing a reader sees in every description, comment, review and reply; hidden
 * marker lines stay before it, for the readers that know a comment by its start. GitHub draws its markdown there too: an
 * HTML comment block ends at the line with `-->`, and `<img` with text after it on its line starts no HTML block.
 * Versions up to 2.x wrote it last, so every reader takes both places (`unsigned`). Added before a body's hash is taken.
 * The text holds no quote, `$`, backtick or backslash: the workflow writes it inside its shell strings.
 */
/**
 * The logo's one address, at a commit and not at a release tag: a tag does not exist before its release (GitHub answers
 * 404), and a commit never changes. A new logo means a new commit id, first in
 * LOGO_COMMITS; the older ones stay there, so a body with their line is still known.
 */
const LOGO_COMMITS = ['aa61f6b5992bb7e13f5fe050567738d87adcada2'];
export const LOGO_URL = `https://raw.githubusercontent.com/iAveshh/zenith-forge/${LOGO_COMMITS[0]}/docs/images/zforge-logo.png`;
export const SIGNATURE = `<img width=16 alt=logo src=${LOGO_URL}> **zforge**`;

/** The line with the logo at one of zforge's commits, or at a release's tag as 2.1 wrote it: a body that has one keeps it. */
const LINE = '<img width=16 alt=logo src=https://raw\\.githubusercontent\\.com/iAveshh/zenith-forge/(?:' + LOGO_COMMITS.join('|') + '|v[0-9A-Za-z.-]+)/docs/images/zforge-logo\\.png> \\*\\*zforge\\*\\*';
const AT_END = new RegExp(`(?:(?:\\r?\\n){1,2}|^)${LINE}\\s*$`);
const AT_START = new RegExp(`^${LINE}(?:\\r?\\n(?:\\r?\\n)?|$)`);
/** The lines a body starts with that hold only hidden comments. The workflow's shell takes them the same way (`sign`). */
const MARKERS = /^(?:<!--(?:(?!-->)[^\n])*-->\r?(?:\n|$))*/;

/** A body with the line before its first visible text, once. */
export function signed(body: string): string {
  const head = MARKERS.exec(body)![0];
  const rest = body.slice(head.length);
  if (AT_START.test(rest) || AT_END.test(body)) return body;
  return `${head}${head === '' || head.endsWith('\n') ? '' : '\n'}${SIGNATURE}${rest === '' ? '' : `\n\n${rest}`}`;
}

/** A body without the line, wherever a release put it: what a reader that goes by position or exact text looks at. */
export function unsigned(body: string): string {
  const head = MARKERS.exec(body)![0];
  const rest = body.slice(head.length);
  return AT_START.test(rest) ? head + rest.replace(AT_START, '') : body.replace(AT_END, '');
}

/**
 * The zforge line: a small logo and the name, so a person sees zforge's work also where GitHub shows
 * `github-actions[bot]`. It is the first thing a reader sees in every description, comment, review and reply; hidden
 * marker lines stay before it, for the readers that know a comment by its start. GitHub draws its markdown there too: an
 * HTML comment block ends at the line with `-->`, and `<img` with text after it on its line starts no HTML block.
 * Versions up to 2.x wrote it last, so every reader takes both places (`unsigned`). Added before a body's hash is taken.
 * The text holds no quote, `$`, backtick or backslash: the workflow writes it inside its shell strings.
 */
/**
 * The logo's one address: the picture of the owner's GitHub App, which GitHub serves to everyone, also when the
 * repository is private. Up to 2.4.0 the logo was a file of the repository, at a commit or (2.1) at a release's tag:
 * a body with such a line is still known. A new address keeps the older ones in LINE.
 */
export const LOGO_URL = 'https://avatars.githubusercontent.com/in/6482198';
export const SIGNATURE = `<img width=16 alt=logo src=${LOGO_URL}> **zforge**`;

const IN_REPOSITORY = 'https://raw\\.githubusercontent\\.com/iAveshh/zenith-forge/(?:aa61f6b5992bb7e13f5fe050567738d87adcada2|v[0-9A-Za-z.-]+)/docs/images/zforge-logo\\.png';
/** The line as it is now or as an older release wrote it: a body that has one keeps it. */
const LINE = `<img width=16 alt=logo src=(?:${LOGO_URL.replaceAll('.', '\\.')}|${IN_REPOSITORY})> \\*\\*zforge\\*\\*`;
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

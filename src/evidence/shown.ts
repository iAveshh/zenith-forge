import { scrubSecrets } from './scrub.js';

/** Control characters, line separators and the characters that reorder text on a terminal. */
export const CONTROL = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;
export const plain = (s: string): string => s.replace(CONTROL, '');

/** A value written into a command line: quoted, or one word. Not a variable (`$TOKEN`), which holds no password. */
const WRITTEN = String.raw`(?!["']?\$)("[^"]*"|'[^']*'|[^\s'"&;|]+)`;
/** `$TOKEN` or `${TOKEN}` as a whole password in an address. */
const REFERENCE = String.raw`(?!\$(?:\w+|\{\w+\})@)`;
const PASSWORDS: [RegExp, string][] = [
  // user:password@host; the password may hold an @, so it ends at the last one.
  [new RegExp(String.raw`([^\s:/@'"=]*):${REFERENCE}[^\s/'"]+@(?=[\w.[-])`, 'g'), '$1:***@'],
  // https://token@host
  [new RegExp(String.raw`(https?://)${REFERENCE}[^\s/:?#'"]+@(?=[\w.[-])`, 'g'), '$1***@'],
  // -u user:password, --user user:password; not two numbers, which are docker's user and group.
  [/((?:^|\s)(?:-u|--user)(?:\s+|=)?["']?(?!\d+:\d+["']?(?:\s|$))[^\s:'"]+:)(?!\$)[^\s'"]+/g, '$1***'],
  // token=, password=, secret=, *_KEY=
  [new RegExp(String.raw`((?:token|password|passwd|secret|key)[\w-]*=)${WRITTEN}`, 'gi'), '$1***'],
  // --token value, --password value, --secret value, --api-key value
  [new RegExp(String.raw`((?:^|\s)--(?:[\w-]*-)?(?:token|password|passwd|secret|api-?key)\s+)(?!-)${WRITTEN}`, 'gi'), '$1***'],
  // login -p password; -p means other things to other commands.
  [new RegExp(String.raw`((?:^|\s)login\s(?:[^|;&\n]*?\s)?-p(?:\s+|=))${WRITTEN}`, 'g'), '$1***'],
  // -H "X-Api-Key: value" (Authorization is hidden by scrubSecrets)
  [/((?:^|\s)(?:-H|--header)(?:\s+|=)?["']?[\w-]*(?:api-?key|token|secret|password)[\w-]*:\s*)(?!\$)[^\s'"]+/gi, '$1***'],
];
/** A password written inside a command is not printed. */
export const masked = (s: string): string => PASSWORDS.reduce((out, [re, to]) => out.replace(re, to), s);

/** A problem of zforge.yaml as printed: no control characters, no password written inside it. */
export const shownProblem = (s: string): string => scrubSecrets(masked(plain(s)));

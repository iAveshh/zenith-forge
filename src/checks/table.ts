/**
 * What people and the AI reviewer see of the lint and type checks: the rows of the table "Is it safe?" on the pull
 * request, and the sentence of the reviewer's facts on switched-off rules. File names, comments and reasons are data.
 */
import { scrubSecrets } from '../evidence/scrub.js';
import { literal, plain } from '../github/layout.js';
import { sliceSafe } from '../github/safe-text.js';
import type { Kind } from './compare.js';
import { isOpen, listKeys, openProblems, parseChecksRecord, type CheckPart, type ChecksRecord } from './record.js';
import type { Switched } from './switched-off.js';

const LABEL: Record<Kind, string> = { lint: 'Lint', types: 'Types' };
const TEXT_MAX = 150;
/** Entries named in one cell of the table. */
const NAMED = 5;
/** Comments named to the reviewer. */
const TOLD = 20;
/** `switchedOff` lists no more comments than this, so a full list with `more` is not an exact number. */
const COMMENTS_FULL = 50;

interface Safe { literal: (s: string) => string; plain: (s: string) => string }
const safeIn = (secrets: string[]): Safe => {
  const cut = (s: string): string => sliceSafe(scrubSecrets(s, secrets), TEXT_MAX);
  return { literal: (s) => literal(cut(s)), plain: (s) => plain(cut(s)) };
};

const named = (list: string[], safe: Safe): string =>
  `${list.slice(0, NAMED).map(safe.literal).join(', ')}${list.length > NAMED ? ` and ${list.length - NAMED} more` : ''}`;

/** The new problems that no allow covers; exact while the record has the keys of the whole list. */
function openCount(p: CheckPart): number {
  if (!isOpen(p)) return 0;
  if (p.more !== undefined && p.keys === undefined) return openProblems(p).length + p.more;
  const allowed = p.allowed?.keys ?? {};
  return Object.entries(listKeys(p)).reduce((sum, [k, n]) => sum + Math.max(0, n - (allowed[k] ?? 0)), 0);
}

/**
 * One check's result, with what limits it: a comparison of a very large change cannot follow every rename. `rules`: the changed files that set the rules, which never leave a clean result unsaid. */
function resultText(p: CheckPart, rules: string[], safe: Safe): string {
  const text = outcomeText(p, rules, safe);
  return p.state === 'compared' && p.why !== undefined ? `${text} (${safe.plain(p.why)})` : text;
}

function outcomeText(p: CheckPart, rules: string[], safe: Safe): string {
  const allowed = p.allowed === undefined ? '' : `allowed by ${safe.plain(p.allowed.by)}: "${safe.plain(p.allowed.reason)}"`;
  if (p.state === 'none') return isOpen(p) ? `no result: ${safe.plain(p.why ?? 'the check gave no result')}` : `no result, ${allowed}`;
  if (p.state === 'uncompared') {
    const why = (p.why ?? '').replace(/^the default branch could not be checked: /, '');
    return `could not be compared with the default branch${why === '' ? '' : `: ${safe.plain(why)}`}`;
  }
  const total = p.new.length + (p.more ?? 0);
  const open = openCount(p);
  if (open > 0) return `${open} new, open${total > open && allowed !== '' ? `; ${total - open} ${allowed}` : ''}`;
  if (total > 0) return `${total} new, ${allowed}`;
  const clean = p.repaired > 0 ? `${p.repaired} new, repaired` : 'Nothing new';
  const edited = rules.length === 0 ? '' : `, but the change edits the rules: ${named(rules, safe)}`;
  return `${clean}${edited}${(p.old ?? 0) > 0 ? `. The project already had ${p.old}` : ''}`;
}

/** The comments that switch rules off; '' when there are none. */
function commentsText(s: Switched, safe: Safe): string {
  const { comments, more } = s;
  if (comments.length === 0) return more === 0 ? '' : 'not counted: the change is too large to read';
  const list = comments.slice(0, NAMED).map((c) => `${safe.literal(c.text)}, ${safe.literal(c.file)} line ${c.line}`).join('; ');
  if (more > 0 && comments.length >= COMMENTS_FULL) return `${comments.length} or more: ${list}; and more`;
  const total = comments.length + more;
  return `${total}: ${list}${total > NAMED ? `; and ${total - NAMED} more` : ''}`;
}

/**
 * The rows for `text`, the checks.json of the commit the description is built from (null: it has none). `stack`: the
 * commands of the default branch; without one there is no row. `code`: the CODE SIG of that commit, when known: a record
 * of other code is shown as of an earlier version, never as the result of this one.
 */
export function checksRows(
  text: string | null,
  o: { stack: { lintCommand?: string | undefined; typeCommand?: string | undefined }; code?: string | undefined; secrets: string[] },
): [string, string][] {
  const commands: Record<Kind, string | undefined> = { lint: o.stack.lintCommand, types: o.stack.typeCommand };
  if (commands.lint === undefined && commands.types === undefined) return [];
  const safe = safeIn(o.secrets);
  const record: ChecksRecord | null = text === null ? null : parseChecksRecord(text);
  const dated = (value: string): string =>
    o.code === undefined ? `in the last check run: ${value}`
      : record!.codeSig === o.code ? value
        : `not checked yet for the newest code. For an earlier version: ${value}`;
  let rulesSaid = false;
  const rows = (['lint', 'types'] as const).map((kind): [string, string] => {
    const row = (value: string): [string, string] => [LABEL[kind], value];
    if (commands[kind] === undefined) return row('not set up');
    if (text === null) return row('not run yet');
    if (record === null) return row('no result: the record could not be read');
    const p = record.parts[kind];
    // Another command, or '' (not run yet for this code).
    if (p === undefined || p.command !== commands[kind]) return row('not run yet');
    const value = resultText(p, record.switched.rules, safe);
    // With its punctuation, which `plain` never leaves in a person's words.
    rulesSaid ||= value.includes(', but the change edits the rules: ');
    return row(dated(value));
  });
  if (record === null) return rows;
  const { rules } = record.switched;
  const off = [commentsText(record.switched, safe), rulesSaid || rules.length === 0 ? '' : `changed rules: ${named(rules, safe)}`].filter((x) => x !== '').join('; ');
  return off === '' ? rows : [...rows, ['Rules switched off', dated(off)]];
}

/** Which kind of marker a comment is, from a fixed list: its words are the builder's and never reach a prompt. */
const MARKERS: [RegExp, string?][] = [
  [/^(eslint-disable(?:-next-line|-line)?|@ts-ignore|@ts-expect-error|@ts-nocheck)/],
  [/^#.*noqa/i, 'noqa'],
  [/^#\s*(?:type|pyright):\s*ignore/, 'type ignore'],
  [/nolint/, 'nolint'],
  [/^#!?\[allow\(/, 'allow attribute'],
  [/^@SuppressWarnings/, 'SuppressWarnings'],
  [/^#pragma/, 'pragma warning disable'],
];
const markerOf = (text: string): string => {
  for (const [re, name] of MARKERS) {
    const m = re.exec(text);
    if (m !== null) return name ?? m[1]!;
  }
  return 'new any type';
};

/**
 * A path or script name in a prompt: nothing that can end a quoted string or read as a sentence, and no token, which is
 * masked before the name is cut.
 */
const safePath = (s: string): string => sliceSafe(scrubSecrets(s).replace(/[^A-Za-z0-9._/-]/g, '?'), 120);

const ruleName = (r: string): string => {
  const script = /^package\.json \(script (.*)\)$/.exec(r);
  return script === null ? safePath(r) : `the script ${safePath(script[1]!)} in package.json`;
};

/** The sentences of the reviewer's facts on what the change switches off; none when it switches nothing off. */
export function switchedFact(s: Switched): string[] {
  const out: string[] = [];
  const places = s.comments.slice(0, TOLD).map((c) => `${safePath(c.file)} line ${c.line} (${markerOf(c.text)})`);
  if (places.length > 0) {
    const more = s.comments.length > TOLD || s.more > 0 ? ', and more' : '';
    out.push(`Trusted check: at the last lint and type check this change switched off rules here: ${places.join('; ')}${more}. Judge each in the code: an ignore comment or any type without a good reason is a medium finding.`);
  } else if (s.more > 0) {
    out.push('Trusted check: this change is too large to read for switched-off lint and type rules; look for new ignore comments and any types yourself.');
  }
  if (s.rules.length > 0) {
    const shown = s.rules.slice(0, TOLD).map(ruleName).join(', ');
    out.push(`Trusted check: this change edits what sets the lint and type rules: ${shown}${s.rules.length > TOLD ? ', and more' : ''}. Check that it hides no problem.`);
  }
  return out;
}

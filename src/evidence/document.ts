import { isJiraChange } from '../change-id.js';
/** The documentation standard: a pure check that a spec or pull-request description has the required sections. */

export type DocKind = 'spec' | 'pr';

export const SPEC_HEADINGS: readonly string[] = [
  'Problem', 'Goals', 'Non-goals', 'Design', 'Alternatives', 'Acceptance criteria', 'Risks and rollback', 'Assumptions', 'Open questions',
];
export const PR_HEADINGS: readonly string[] = ['Why', 'What changed', 'How verified', 'Risk and rollback', 'Out of scope'];

/** pr.md may end with this section: the answers to the project's pull-request template. */
const PR_TEMPLATE = 'Project template';

/** Sections that may say "None". */
const OPTIONAL: ReadonlySet<string> = new Set(['Assumptions', 'Open questions', 'Out of scope', PR_TEMPLATE]);
const FILLER = /^(n\/a|na|none|-|tbd|_no response_|(?:\.\s*){3,}|…+)$/;

const isFiller = (body: string): boolean => {
  const t = body.trim().toLowerCase();
  return t === '' || FILLER.test(t) || FILLER.test(t.replace(/[.!,;:]+$/, '').trim() || t);
};

interface Parsed { title: string | null; sections: { name: string; body: string }[] }

function parse(text: string): Parsed {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length && lines[i]!.trim() === '') i++;
  const first = lines[i];
  const title = first !== undefined && /^# \S/.test(first) ? first.slice(2).trim() : null;
  if (title !== null) i++;
  const sections: Parsed['sections'] = [];
  // Fences as CommonMark has them: up to 3 spaces, 3+ of one character; only the same character, at least as long,
  // with nothing after it, closes.
  let open: string | null = null;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    let inFence = open !== null;
    if (f !== null) {
      if (open === null) {
        if (!(f[1]![0] === '`' && f[2]!.includes('`'))) {
          open = f[1]!;
          inFence = true;
        }
      } else if (f[1]![0] === open[0] && f[1]!.length >= open.length && f[2]!.trim() === '') open = null;
    }
    const m = !inFence ? /^ {0,3}## +(.*?)\s*#*\s*$/.exec(line) : null;
    if (m) sections.push({ name: m[1]!, body: '' });
    else if (sections.length > 0) sections[sections.length - 1]!.body += line + '\n';
  }
  return { title, sections };
}

/**
 * The body of a document's `## <name>` section (fences respected as in the check), or null when it has none; `empty`
 * when it is blank or says None/N/A (the documentation standard's emptiness rule).
 */
export function sectionOf(text: string, name: string): { body: string; empty: boolean } | null {
  const s = parse(text).sections.find((x) => x.name === name);
  return s === undefined ? null : { body: s.body, empty: isFiller(s.body) };
}

/**
 * How many open questions the spec lists: the top-level list items of its "## Open questions" section (a plain
 * paragraph counts as one), without those that say there is none; 0 when the section is missing or is empty.
 */
export function openQuestionCount(text: string): number {
  const s = parse(text).sections.find((x) => x.name === 'Open questions');
  if (s === undefined || isFiller(s.body)) return 0;
  const items: string[] = [];
  for (const line of s.body.split('\n')) {
    if (LIST_ITEM.test(line)) items.push(line);
    else if (items.length > 0) items[items.length - 1] += `\n${line}`;
  }
  return (items.length > 0 ? items : [s.body]).filter((x) => !saysNone(x)).length;
}

/**
 * An entry that says only None, No open questions or N/A (beside its bullet, case and punctuation; no question mark)
 * asks nothing (W9). Anything more is a question: "None, but the owner must choose the time" asks for a choice.
 */
const saysNone = (entry: string): boolean => {
  const t = entry.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  return !entry.includes('?') && /^(?:none|no open questions|n\/a)$/i.test(t);
};

/** A top-level list item (as `openQuestionCount` counts them); `- [ ] x` is one too. */
const LIST_ITEM = /^ ?(?:[-*+]|\d+[.)])\s+\S/;

/** A thematic break (`* * *`, `- - -`, `***`): not a list item. */
const THEMATIC_BREAK = /^ {0,3}([-*_] *){3,}$/;

/** The lines of a section body that are not inside a code fence (fence lines themselves left out). */
function unfenced(body: string): string[] {
  const out: string[] = [];
  let open: string | null = null;
  for (const line of body.split('\n')) {
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open === null) {
      if (f !== null && !(f[1]![0] === '`' && f[2]!.includes('`'))) open = f[1]!;
      else out.push(line);
    } else if (f !== null && f[1]![0] === open[0] && f[1]!.length >= open.length && f[2]!.trim() === '') open = null;
  }
  return out;
}

/**
 * How many acceptance criteria the spec lists: the top-level list items of its "## Acceptance criteria" section,
 * outside code fences. 0 when the section is missing or is prose (then no `AC<n>` line is asked for).
 */
export function criteriaCount(spec: string): number {
  const s = parse(spec).sections.find((x) => x.name === 'Acceptance criteria');
  return s === undefined ? 0 : unfenced(s.body).filter((l) => LIST_ITEM.test(l) && !THEMATIC_BREAK.test(l)).length;
}

/**
 * The criterion numbers (1 to `criteriaCount(spec)`) for which the "## How verified" section of pr.md has no line
 * `AC<n>` or `**AC<n>**` (optionally as a list item), outside code fences. `AC10` does not count as `AC1`.
 */
export function missingCriteria(spec: string, pr: string): number[] {
  const n = criteriaCount(spec);
  const s = parse(pr).sections.find((x) => x.name === 'How verified');
  const lines = s === undefined ? [] : unfenced(s.body);
  const missing: number[] = [];
  for (let i = 1; i <= n; i++) {
    const re = new RegExp(`^\\s*(?:[-*+]\\s+)?(?:\\*\\*AC${i}\\*\\*|AC${i}\\b)`);
    if (!lines.some((l) => re.test(l))) missing.push(i);
  }
  return missing;
}

/** The `## ` sections of a document, in order (fences respected as in the check). */
export const sectionsOf = (text: string): { name: string; body: string }[] => parse(text).sections;

/**
 * The text of each acceptance criterion (the items `criteriaCount` counts), one line each with its wrapped and nested
 * lines, without its list marker, checkbox or own `AC<n>` label.
 */
export function criteriaTexts(spec: string): string[] {
  const s = parse(spec).sections.find((x) => x.name === 'Acceptance criteria');
  const out: string[] = [];
  let open = false;
  for (const l of s === undefined ? [] : unfenced(s.body)) {
    if (LIST_ITEM.test(l) && !THEMATIC_BREAK.test(l)) {
      out.push(l.replace(/^ ?(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(?:(?:\*\*)?AC\d+(?:\*\*)?\s*[:.)]?(?:\*\*)?\s+)?/, '').trim());
      open = true;
    } else if (open && /^\s+\S/.test(l)) out[out.length - 1] += ` ${l.trim()}`;
    else if (l.trim() !== '') open = false;
  }
  return out;
}

export interface VerifiedPoint { how: string; result: 'Passed' | 'Failed' | 'Not verified' }

/**
 * The `AC<n>: <how> - <result>` lines of a "How verified" body for criteria 1 to `n`, and every other line (`rest`).
 * Null unless each number has exactly one line in that form and no other `AC<n>` line exists: then nothing is read.
 */
export function verifiedPoints(body: string, n: number): { points: VerifiedPoint[]; rest: string } | null {
  if (n === 0) return null;
  const items: string[] = [];
  const rest: string[] = [];
  let open: string | null = null;
  let item = false;
  for (const line of body.replace(/\r\n?/g, '\n').split('\n')) {
    const f = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (open === null && f === null && /^\s*(?:[-*+]\s+)?(?:\*\*)?AC\d+\b/.test(line)) {
      items.push(line.trim());
      item = true;
      continue;
    }
    if (open === null && f === null && item && /^\s+(?![-*+]\s)\S/.test(line)) {
      items[items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    item = false;
    if (open === null) {
      if (f !== null) open = f[1]!;
    } else if (f !== null && f[1]![0] === open[0] && f[1]!.length >= open.length && f[2]!.trim() === '') open = null;
    rest.push(line);
  }
  const points: (VerifiedPoint | undefined)[] = new Array<VerifiedPoint | undefined>(n);
  for (const t of items) {
    const m = /^(?:[-*+]\s+)?(?:\*\*)?AC(\d+)(?:\*\*)?\s*[:.)]?(?:\*\*)?\s*(.*?)\s+(?:-{1,3}|\u2013|\u2014)\s+(?:\*\*)?(passed|failed|not verified)(?:\*\*)?\s*\.?$/i.exec(t);
    const i = m === null ? 0 : Number(m[1]);
    if (m === null || i < 1 || i > n || points[i - 1] !== undefined || m[2] === '') return null;
    const r = m[3]!.toLowerCase();
    points[i - 1] = { how: m[2]!, result: r === 'passed' ? 'Passed' : r === 'failed' ? 'Failed' : 'Not verified' };
  }
  return items.length === n ? { points: points as VerifiedPoint[], rest: rest.join('\n').trim() } : null;
}

const JIRA_ANY = /(?:^|[\s(,])([A-Z][A-Z0-9_]{1,9}-[1-9][0-9]*)(?=$|[\s),])/;

/** The title line of a spec and the Jira id in it (null when none), or null when there is no title line. */
export function specTitle(text: string): { title: string; jiraId: string | null } | null {
  const { title } = parse(text);
  if (title === null) return null;
  return { title, jiraId: JIRA_ANY.exec(title)?.[1] ?? null };
}

/** A Jira id of project `key` as the spec title must carry it: between spaces, commas or brackets. */
const jiraIdRe = (key: string): RegExp => new RegExp(`(?:^|[\\s(,])(${key}-[1-9][0-9]*)(?=$|[\\s),])`, 'g');

/**
 * True when free text (a ticket's title and description) holds a Jira id of project `key`, outside HTML comments (an
 * issue template's example). Lenient on purpose, unlike the spec title rule above: any case, and anything but a letter
 * or digit may stand next to the id ("_KAN-5_", "feature/KAN-5-login"). A wrong stop is worse than a missed one, since
 * `evidence write` still refuses a spec title without a proper id.
 */
export const hasJiraId = (text: string, key: string): boolean =>
  new RegExp(`(?<![A-Za-z0-9])${key}-[1-9][0-9]*(?![A-Za-z0-9])`, 'i').test(text.replace(/<!--[\s\S]*?-->/g, ' '));

/**
 * The checker's Jira options for a change: the project key, and for a Jira change (its id is a Jira key of the project)
 * that exact id, which the spec title must then carry (only with jira.tickets on: `tickets`).
 */
export function docOpts(jiraKey: string | undefined, changeId: string, tickets = false): { jiraKey?: string; jiraId?: string } {
  if (jiraKey === undefined) return {};
  return tickets && isJiraChange(changeId, jiraKey) ? { jiraKey, jiraId: changeId } : { jiraKey };
}

/** Problems with a spec or pr.md (empty when it is well-formed). */
export function checkDocument(kind: DocKind, text: string, opts: { jiraKey?: string; jiraId?: string } = {}): string[] {
  const required = kind === 'spec' ? SPEC_HEADINGS : PR_HEADINGS;
  const { title, sections } = parse(text);
  const problems: string[] = [];
  if (title === null) problems.push('missing title line');
  else if (kind === 'spec' && opts.jiraKey !== undefined) {
    const ids = [...title.matchAll(jiraIdRe(opts.jiraKey))].map((m) => m[1]);
    if (ids.length === 0) problems.push(`spec title needs a Jira id like ${opts.jiraKey}-123`);
    else if (opts.jiraId !== undefined) {
      if (ids.some((x) => x !== opts.jiraId)) problems.push(`spec title must carry the Jira id of this change, ${opts.jiraId}, and no other`);
    }
  }
  const seen = new Set<string>();
  for (const s of sections) {
    if (!required.includes(s.name) && !(kind === 'pr' && s.name === PR_TEMPLATE)) problems.push(`unknown section: ${s.name}`);
    else if (seen.has(s.name)) problems.push(`section out of order: ${s.name}`);
    seen.add(s.name);
  }
  // Walk the required order; a section placed before one already kept is out of order.
  let last = -1;
  for (const name of required) {
    const at = sections.findIndex((s) => s.name === name);
    if (at < 0) {
      problems.push(`missing section: ${name}`);
      continue;
    }
    if (at < last) problems.push(`section out of order: ${name}`);
    else last = at;
    if (!OPTIONAL.has(name) && isFiller(sections[at]!.body)) problems.push(`empty section: ${name}`);
  }
  // The one optional section comes after all the required ones.
  const template = kind === 'pr' ? sections.findIndex((s) => s.name === PR_TEMPLATE) : -1;
  if (template >= 0 && template < last) problems.push(`section out of order: ${PR_TEMPLATE}`);
  return problems;
}

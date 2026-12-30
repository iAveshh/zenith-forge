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
 * The form of an open question (documentation standard 3): it says what approving the spec answers (`default`), it
 * cannot be approved without an answer (`needs-answer`), or neither, and then the AI review asks it.
 */
export type QuestionForm = 'default' | 'needs-answer' | 'none';
/** `n` from 1, in order; `text`: the raw lines of the item. */
export interface OpenQuestion { n: number; form: QuestionForm; text: string }

/** A list item at any indent up to 3; the first one of the section sets which indent starts a question. */
const ITEM_AT = /^( {0,3})(?:[-*+]|\d+[.)])\s+\S/;
/** A line that starts a block of its own, where no code span reaches from the line above. */
const NEW_BLOCK = /^\s*(?:[-*+]|\d+[.)])\s|^\s*$|^\s*(?:`{3,}|~{3,})/;
/** Stands for a character of code: no marker is read there, and every position stays where it was. */
const MASKED = '\u0001';

/** `s` with its inline code spans masked (CommonMark: a run of backticks closes with a run of the same length). */
function maskSpans(s: string): string {
  const out = [...s.split('')];
  const run = (at: number): number => {
    let n = 0;
    while (s[at + n] === '`') n++;
    return n;
  };
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '`') {
      const n = run(i);
      let j = i + n;
      while (j < s.length && run(j) !== n) j += Math.max(1, run(j));
      if (j < s.length) {
        for (let k = i; k < j + n; k++) if (out[k] !== '\n') out[k] = MASKED;
        i = j + n - 1;
      } else i += n - 1;
    }
  }
  return out.join('');
}

/**
 * The lines with all code masked, and the fences that nothing closes. Unlike `parse`, such a fence masks nothing: what
 * follows it could hide a question that needs an answer. A fence inside a list item ends where its item ends.
 */
function maskCode(lines: string[]): { masked: string[]; unclosed: Set<number>; fenced: boolean[] } {
  const fenced = lines.map(() => false);
  const unclosed = new Set<number>();
  let inList = false;
  for (let i = 0; i < lines.length; i++) {
    inList ||= ITEM_AT.test(lines[i]!);
    const f = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(lines[i]!);
    if (f === null || (f[2]![0] === '`' && f[3]!.includes('`'))) continue;
    const indent = inList ? f[1]!.length : 0;
    let end = -1;
    for (let j = i + 1; j < lines.length && end < 0; j++) {
      const c = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[j]!);
      if (lines[j]!.trim() !== '' && lines[j]!.search(/\S/) < indent) end = j - 1;
      else if (c !== null && c[1]![0] === f[2]![0] && c[1]!.length >= f[2]!.length) end = j;
    }
    if (end < 0) unclosed.add(i);
    else {
      fenced.fill(true, i, end + 1);
      i = end;
    }
  }
  const masked = lines.map((l, i) => (fenced[i] ? MASKED.repeat(l.length) : l));
  for (let from = 0; from < lines.length;) {
    let to = from + 1;
    while (to < lines.length && !fenced[to] && !NEW_BLOCK.test(lines[to]!)) to++;
    if (!fenced[from]) masked.splice(from, to - from, ...maskSpans(lines.slice(from, to).join('\n')).split('\n'));
    from = to;
  }
  return { masked, unclosed, fenced };
}

/** `**If you approve:**`, the colon inside or outside the bold. */
const APPROVE_MARK = /(\*\*|__)\s*if\s+you\s+approve\s*(?::\s*\1|\1\s*:)/gi;
const NEEDS_BOLD = /(?:\*\*|__)needs\s+an\s+answer\b/i;
/** "Needs an answer" in plain text where the item starts, after its list marker, checkbox and bold. */
const NEEDS_FIRST = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]\]\s*)?(?:\*\*|__)?\s*needs\s+an\s+answer\b/i;
/** The same at the start of a later line (a nested item, a paragraph); only with its colon, so a wrapped sentence does not hold. */
const NEEDS_LATER = /\n\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]\]\s*)?(?:\*\*|__)?\s*needs\s+an\s+answer\s*(?:\*\*|__)?\s*:/i;
const ITEM_HEAD = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]\]\s*)?/;
const WORD = /[\p{L}\p{N}]/u;

interface Read extends OpenQuestion {
  /** How many "If you approve" markers it has, and whether text stands before and after a single one. */
  marks: number;
  before: boolean;
  after: boolean;
  /** A code fence that nothing closes starts in it. */
  unclosed: boolean;
  /** Text before the first item of a list, or a paragraph after an item that is no part of it. */
  outside: boolean;
}

/** What stands after a marker is no answer when it is empty or filler; none, no and nothing are answers. */
const answers = (text: string): boolean => {
  const t = text.replace(/[*_`~>]/g, '').trim();
  return WORD.test(t) && !/^(?:tbd|n\/a|na|no response)[.!,;:]*$/i.test(t);
};

function readQuestions(spec: string): Read[] {
  const s = parse(spec).sections.find((x) => x.name === 'Open questions');
  if (s === undefined || isFiller(s.body)) return [];
  const lines = s.body.split('\n');
  const { masked, unclosed, fenced } = maskCode(lines);
  const indents = lines.map((l, i) => (fenced[i] || THEMATIC_BREAK.test(l) ? undefined : ITEM_AT.exec(l)?.[1]!.length));
  const first = indents.find((n) => n !== undefined);
  const starts = indents.flatMap((n, i) => (n !== undefined && n <= Math.max(1, first!) ? [i] : []));
  // No list: the paragraph is one question. Else unfenced text before the first item is one of its own.
  const preamble = starts.length > 0 && lines.slice(0, starts[0]).some((l, i) => !fenced[i] && l.trim() !== '' && !THEMATIC_BREAK.test(l));
  const cuts = starts.length === 0 || preamble ? [0, ...starts] : starts;
  const out: Read[] = [];
  cuts.forEach((from, c) => {
    const to = cuts[c + 1] ?? lines.length;
    let a = from;
    let b = to;
    while (a < b && lines[a]!.trim() === '') a++;
    while (b > a && lines[b - 1]!.trim() === '') b--;
    const text = lines.slice(a, b).join('\n');
    if (text === '' || saysNone(text)) return;
    const mask = masked.slice(a, b).join('\n');
    const marks = [...mask.matchAll(APPROVE_MARK)];
    const broken = [...unclosed].some((i) => i >= a && i < b);
    const needs = NEEDS_BOLD.test(mask) || NEEDS_FIRST.test(mask) || NEEDS_LATER.test(mask);
    const one = marks.length === 1 ? marks[0]! : undefined;
    const before = one !== undefined && WORD.test(text.slice(0, one.index).replace(ITEM_HEAD, ''));
    // A paragraph that is not indented ends the list: it is no part of the question above, whose default does not answer it.
    const loose = starts.length > 0 && lines.slice(a + 1, b).some((l, i) => /^\S/.test(l) && !fenced[a + 1 + i] && lines[a + i]!.trim() === '' && !THEMATIC_BREAK.test(l));
    const after = one !== undefined && answers(text.slice(one.index + one[0].length));
    out.push({
      n: out.length + 1, text, marks: marks.length, before, after, unclosed: broken, outside: loose || (preamble && from === 0),
      form: needs ? 'needs-answer' : before && after && !broken && !loose ? 'default' : 'none',
    });
  });
  return out;
}

/**
 * The open questions of the spec with their forms: the top-level list items of "## Open questions" outside code fences,
 * without those that say there is none.
 */
export function openQuestionList(spec: string): OpenQuestion[] {
  return readQuestions(spec).map(({ n, form, text }) => ({ n, form, text }));
}

/** Problems for `evidence write` under standard 3; empty when every question has exactly one form. */
export function questionFormProblems(spec: string): string[] {
  return readQuestions(spec).flatMap((q) => {
    const at = `open question ${q.n}`;
    if (q.outside) return ['open questions: text outside the list; put each question in its own list item'];
    if (q.unclosed) return [`${at}: a code fence is not closed`];
    if (q.form === 'needs-answer') return q.marks > 0 ? [`${at} has both forms`] : [];
    if (q.marks === 0) return [`${at} needs one of the forms "**If you approve:** <answer>" or "**Needs an answer:** <question>"`];
    if (q.marks > 1) return [`${at} has "If you approve" more than once`];
    if (!q.before) return [`${at}: nothing before "If you approve"`];
    return q.after ? [] : [`${at}: nothing after "If you approve"`];
  });
}

/** The open questions a comment shows: whole ones, while they fit in this many characters. */
export const QUESTIONS_CAP = 2000;

/**
 * The questions the "Spec ready" comment shows in full: in order, while their raw text fits QUESTIONS_CAP; none after
 * the first that does not fit. One rule for the comment and for what an approval settles.
 */
export function shownQuestions(spec: string): OpenQuestion[] {
  const out: OpenQuestion[] = [];
  let used = 0;
  for (const q of openQuestionList(spec)) {
    used += q.text.length + (out.length === 0 ? 0 : 1);
    if (used > QUESTIONS_CAP) break;
    out.push(q);
  }
  return out;
}

/** What the facts say of the spec's questions before any approval is looked at: nothing is settled. */
export function questionFacts(spec: string): { count: number; needsAnswer: number[]; settled: [] } {
  const list = openQuestionList(spec);
  return { count: list.length, needsAnswer: list.filter((q) => q.form === 'needs-answer').map((q) => q.n), settled: [] };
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

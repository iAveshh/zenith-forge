import { createHash } from 'node:crypto';
import { fenced } from '../git/branch-update.js';
import type { Proof } from '../line/proof.js';
import { sliceSafe, unmention } from '../github/safe-text.js';
import { isZforge, type Identity } from '../github/identity.js';
import { box, cell, fold, stopText, tameFences } from '../github/layout.js';
import { signed, unsigned } from '../github/signature.js';
import { withoutPostId } from '../github/voice.js';
import { GhError, APPROVER_ROLES, isBotLogin, unedited, type IssueComment, type ReviewClient, type ReviewComment, type ReviewThread } from '../github/client.js';
import type { CriterionVerdict } from './criteria.js';
import type { LoadSaid } from './load.js';
import { clean, counts, fingerprint, oneLine, PR_DESCRIPTION, visibleCode, type Finding, type Severity } from './findings.js';
import { CHANGED_FILES_ID } from './zforge-findings.js';
import { TRUSTED_FINDING_IDS } from './prompt-facts.js';
import { answeredIds, emptyPosted, reviewerOwed, startBlocked, type Decisions, type PostedIds, type Replies, type ReviewRecord } from './records.js';
import { PORT_IN_USE_ID } from './e2e.js';

/*
 * Finding text in a ReviewRecord is already cleaned (scrubbed, defanged with every `<` escaped, capped) by
 * validateFindings, and builder replies by `review replies`: none of it can forge the hidden markers below. A
 * suggestion is only made visible and scrubbed (it is literal text inside its fence); one that holds an HTML comment,
 * or that cleaning changed, is never fenced but posted as cleaned, quoted text (findingText). Markers only count on zforge's own posts: their ids are recorded
 * (PostedIds), because the CI builder holds the job token and can post or edit as the same bot login.
 */

const TAG: Record<Severity, string> = { high: '**HIGH**', medium: '**MEDIUM**', low: '**LOW**', decision: '**Your decision is needed**' };

/** Every tag a posted first line may start with: threads and comments of earlier releases stay the finding's. */
const tagsOf = (s: Severity): string[] => (s === 'decision' ? [TAG.decision, '**◆ DECISION NEEDED**'] : [TAG[s]]);

/** Hidden marker of a posted finding (inline comment or review body entry): it maps a thread back to its finding id. */
export const findingMarker = (id: string): string => `<!-- zforge:finding ${id} -->`;
/** Hidden marker of a round's review body: a round is posted once. */
export const roundMarker = (round: number): string => `<!-- zforge:ai-review-round ${round} -->`;
/** Hidden marker of the approved comment of a round. */
export const approvedMarker = (round: number): string => `<!-- zforge:ai-review-approved ${round} -->`;
const REPLY_MARKER_PREFIX = '<!-- zforge:reply ';
/** Hidden marker of the note posted in a dismissed finding's thread: the note is posted once. */
export const dismissedMarker = (id: string): string => `<!-- zforge:dismissed ${id} -->`;
/** Hidden marker of a posted builder reply, by finding id and the reply's time. */
export const replyMarker = (id: string, at: string): string => `${REPLY_MARKER_PREFIX}${id} ${at} -->`;

/** GitHub refuses a review or comment body over 65,536 characters; zforge stays well under it. */
export const BODY_CAP = 60_000;

const all = (rec: ReviewRecord): Finding[] => [...rec.findings, ...rec.bodyOnly];

/** A file path shown in posted text: paths come from the change (agent-chosen names), so no mention and `<` escaped. */
const shownPath = (p: string): string => unmention(p).replace(/</g, '&lt;');

/** A fence longer than any run of backticks in `s` (at least three). */
function fence(s: string): string {
  const longest = Math.max(0, ...[...s.matchAll(/`+/g)].map((m) => m[0].length));
  return '`'.repeat(Math.max(3, longest + 1));
}

/** A suggestion can go in a fence when it holds no HTML comment (which could forge a hidden marker in the raw body). */
const fenceable = (s: string): boolean => !/<!--|-->/.test(s);

/** Text cut from a finding to keep a body under BODY_CAP. */
const CUT_TEXT = '(text cut to keep this review under GitHub\'s size limit; the full text is in the review record ai-review.json)';

/** Caps of the evidence texts, as in the record; they are cleaned again when posted (a record file is not trusted twice). */
const FINDING_EVIDENCE_CAP = 1000;
const CRITERION_EVIDENCE_CAP = 600;
/** Longest evidence in a table cell. */
const CELL_CAP = 300;
/** Most rows of the criteria table. */
const MAX_ROWS = 50;

/** An example answer. An option letter is named only when the reviewer's text really has the options `a)` and `b)`. */
const exampleAnswer = (body: string): string =>
  ['a', 'b'].every((o) => new RegExp(`^\\s*(?:[-*]\\s+)?(?:\\*\\*)?${o}\\)`, 'm').test(body)) ? 'a' : 'accept it, because ...';

/**
 * zforge's box over a posted decision that says how to answer it, by where it is posted: a thread (inline or file-level
 * comment) or an issue comment. Only a new comment that starts with `/decide` is an answer (`readDecide`); an edited
 * comment is not accepted. Trusted text; the id is a plain token (ID_RE). `body` only picks the example.
 */
export function howToAnswer(id: string, form: 'thread' | 'issue', body = ''): string {
  const example = exampleAnswer(body);
  return box('IMPORTANT', form === 'thread'
    ? `**To answer:** reply here with \`/decide\` and your choice, for example \`/decide ${example}\`. zforge waits until then.`
    : `**To answer:** write a new comment on this pull request: \`/decide ${id}\` and your choice, for example \`/decide ${id} ${example}\`. zforge waits until then.`);
}

/** The small print under a decision: who may answer, and the other way to do it. */
export function answerNote(id: string, form: 'thread' | 'issue'): string {
  const elsewhere = form === 'thread' ? ` From elsewhere on the pull request, write \`/decide ${id}\` and your choice.` : '';
  return `<sub>Only a new comment that starts with \`/decide\` counts, from a person with write access. An edited comment is not accepted.${elsewhere}</sub>`;
}

/** zforge's line under an open finding of the reviewer that a person can dismiss: the exact command, the id included. */
export function howToDismiss(id: string): string {
  return `<sub>To close this without a fix, a person with write access writes \`/dismiss ${id} <reason>\` as a new comment on the pull request, not as a reply here.</sub>`;
}

/** A login as GitHub writes it; anything else is shown as `a person`. */
const PLAIN_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
/** A comment link that is safe to show: plain https, no white space or markup. */
const PLAIN_LINK = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~\/#-]{1,300}$/;
/** Most findings named in one line of a body. */
const NAMED_MAX = 20;

/** zforge's line over a builder reply that closed a low, posted in the finding's thread. */
export const REPLY_CLOSES = 'This low finding is now closed. The agent that wrote the code replied:';
export const LOW_REPLIES_HEAD = 'AI review: these low findings are closed. The agent that wrote the code replied to each with a reason.';
export const LOW_REPLIES_MAX = 20;

/** The one issue comment for lows closed by a reply that have no thread. The reply is cleaned again, one line, no double quote. */
export function lowRepliesComment(entries: { f: Finding; reply: { text: string; at: string } }[]): string {
  const lines = entries.flatMap(({ f, reply }) => [
    `- \`${f.id}\` · ${shownPath(f.file)} · ${titleOf(f)}`,
    `  Reply: "${oneLine(clean(reply.text, 500, [])).replace(/"/g, '\'')}"`,
    replyMarker(f.id, reply.at),
  ]);
  return [LOW_REPLIES_HEAD, '', ...lines].join('\n');
}

/**
 * The note posted once in the thread of a dismissed finding (`f.dismissed` is set). The reason is a person's text: cleaned
 * again, made one line, and a double quote inside it becomes a single quote, so it cannot close its quote.
 */
export function dismissedNote(f: Finding): string {
  const d = f.dismissed!;
  const who = PLAIN_LOGIN.test(d.login) ? `\`${d.login}\`` : 'a person';
  const where = d.url !== undefined && PLAIN_LINK.test(d.url) ? d.url : `comment ${d.comment}`;
  const reason = oneLine(clean(d.reason, 500, [])).replace(/"/g, '\'');
  return `Dismissed by ${who} in ${where}, so this finding counts as closed. Reason: "${reason}"\n\n${dismissedMarker(f.id)}`;
}

/** zforge's line over a suggestion that cleaning changed (findingText): shown as quoted, cleaned text. */
const SUGGESTION_CHANGED = 'Suggested change, shown as plain text. You cannot commit it with one click, because zforge removed or cut part of it: hidden or unusual characters, very long white space, a secret, or text over the length limit.';

/**
 * A finding's title and body as they are posted: cleaned again, so one recorded by an earlier release is made as safe as
 * a new one. zforge's own findings are zforge's text.
 */
const again = (f: Finding, s: string): string => (TRUSTED_FINDING_IDS.includes(f.id) ? s : clean(s, Number.MAX_SAFE_INTEGER, []));
const titleOf = (f: Finding): string => again(f, f.title);
const bodyOf = (f: Finding): string => again(f, f.body);
/** True when `line` is the first line of the finding's post: as posted now, or as an earlier release wrote it. */
const isTitleLine = (line: string | undefined, f: Finding, severity: Severity): boolean =>
  tagsOf(severity).some((t) => line === `${t} · ${titleOf(f)}` || line === `${t} · ${f.title}`);

/** What the reviewer saw, folded, or '' without any. */
function seen(f: Finding): string {
  const evidence = f.evidence === undefined ? '' : clean(f.evidence, FINDING_EVIDENCE_CAP, []);
  return evidence.trim() === '' ? '' : fold('What the reviewer saw', evidence);
}

/**
 * The text of one finding: tag and title, body, a suggestion block when given, its evidence folded (or `No evidence
 * given.` on an open high or medium of the reviewer without any), and its hidden marker. A suggestion that cannot be
 * fenced safely (an HTML comment), or that cleaning changed (SUGGESTION_CHANGED), is posted as plain quoted text,
 * cleaned like any finding text. `cut`: the body, evidence and suggestion are left out (CUT_TEXT instead). `thread`:
 * the text opens a thread (inline or file-level comment), so a decision gets the trusted box that says how to answer
 * under its first line, and the small print before its marker. The first line (tag and title) is what thread matching
 * reads (`tagsOf`); a comment posted by an earlier release still matches (its recorded body hash).
 */
export function findingText(f: Finding, cut = false, thread = false): string {
  const asks = thread && f.severity === 'decision';
  let s = `${TAG[f.severity]} · ${titleOf(f)}`;
  if (asks) s += `\n\n${howToAnswer(f.id, 'thread', f.body)}`;
  // A fence the reviewer left open is closed, so it cannot swallow what zforge writes below.
  s += `\n\n${cut ? CUT_TEXT : tameFences(bodyOf(f))}`;
  if (f.suggestion !== undefined && !cut) {
    // Made visible again (a record file is not trusted twice). A block is offered only for code nobody changed: not
    // when cleaning changed it, now or at record time (suggestionAsText), so a click never commits text that differs
    // from what the reviewer wrote while the diff shows the two as the same.
    const code = visibleCode(f.suggestion);
    const changed = code !== f.suggestion || f.suggestionAsText === true;
    if (!changed && fenceable(code)) {
      const fc = fence(code);
      s += `\n\n${fc}suggestion\n${code}\n${fc}`;
    } else {
      const quoted = clean(code, Number.MAX_SAFE_INTEGER, []).split('\n').map((l) => `> ${l}`).join('\n');
      s += `\n\n${changed ? SUGGESTION_CHANGED : 'Suggested change (not a suggestion block: it holds an HTML comment):'}\n\n${quoted}`;
    }
  }
  if (!cut) {
    const evidence = seen(f);
    if (evidence !== '') s += `\n\n${evidence}`;
    else if (f.status === 'open' && (f.severity === 'high' || f.severity === 'medium') && !TRUSTED_FINDING_IDS.includes(f.id)) s += '\n\nNo evidence given.';
  }
  if (asks) s += `\n\n${answerNote(f.id, 'thread')}`;
  if (f.status === 'open' && f.severity !== 'decision' && !TRUSTED_FINDING_IDS.includes(f.id)) s += `\n\n${howToDismiss(f.id)}`;
  return `${s}\n\n${findingMarker(f.id)}`;
}

const VERDICT_TEXT: Record<CriterionVerdict['verdict'], string> = { met: 'Met', 'not-met': 'Not met', unverified: 'Not checked' };

/** An evidence cell: one line, cleaned again, cut at CELL_CAP, then made safe for a table; `(none)` when empty. */
function evidenceCell(evidence: string): string {
  const one = oneLine(clean(evidence, CRITERION_EVIDENCE_CAP, []));
  if (one === '') return '(none)';
  return cell([...one].length > CELL_CAP ? `${[...one].slice(0, CELL_CAP).join('')}…` : one);
}

/** How a met criterion was shown, in the table's words. */
const SHOWN = { live: 'shown live', test: 'shown by a test', code: 'shown in the code' } as const;

/**
 * The acceptance criteria as a table (`full`: folded when all are met, open when one is not), or one line (`cut`). At
 * most MAX_ROWS rows: those not met first, then the met ones, shown in number order; a last line counts the rows left out.
 */
export function criteriaTable(criteria: CriterionVerdict[]): { full: string; cut: string } {
  const met = criteria.filter((c) => c.verdict === 'met').length;
  const count = `${met} of ${criteria.length} met`;
  const rank = (c: CriterionVerdict): number => (c.verdict === 'met' ? 1 : 0);
  const taken = criteria.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).slice(0, MAX_ROWS)
    .sort((a, b) => a.i - b.i).map((x) => x.c);
  const by = (c: CriterionVerdict): string => (c.by === undefined ? '' : ` (${SHOWN[c.by]}${c.answered === undefined ? '' : `, answered ${c.answered.join(', ')}`})`);
  const why = (c: CriterionVerdict): string => (c.why === undefined ? '' : ` · Why nothing can run it: ${evidenceCell(c.why)}`);
  const rows = taken.map((c) => `| ${c.criterion} | ${VERDICT_TEXT[c.verdict]}${by(c)} | ${evidenceCell(c.evidence)}${why(c)} |`);
  const more = criteria.length - taken.length;
  const table = ['| # | Result | What the reviewer saw |', '|---:|---|---|', ...rows, ...(more > 0 ? ['', `(${more} more in the review record ai-review.json)`] : [])].join('\n');
  return {
    full: met === criteria.length ? fold(`<b>What the ticket asked</b> (${count})`, table) : `**What the ticket asked** (${count})\n\n${table}`,
    cut: `**What the ticket asked:** ${count}`,
  };
}

/** What the reviewer said it did about load, for a person to question; its texts are cleaned again. */
function loadLine(load: LoadSaid): string {
  const text = (s: string | undefined): string => oneLine(clean(s ?? '', CRITERION_EVIDENCE_CAP, []));
  if (!load.needed) return `Under load: no check needed, because ${text(load.why)}`;
  const why = load.why === undefined ? '' : ` (${text(load.why)})`;
  return `Under load: needed${why}. ${load.by === 'burst' ? 'Checked by a burst' : 'Checked by reading only, no burst was sent'}: ${text(load.evidence)}`;
}

/** An answer round: that only the answers were checked, and each of them; nothing for a full round. */
function answerLines(rec: ReviewRecord): string | null {
  const a = rec.answerRound;
  if (a === undefined) return null;
  const rows = a.answers.map((x) => {
    const q = all(rec).find((f) => f.id === x.id);
    return `- ${q === undefined ? `\`${x.id}\`` : titleOf(q)}: ${x.verdict === 'settled' ? 'settled' : 'asks for a change'}. ${oneLine(clean(x.reason, CRITERION_EVIDENCE_CAP, []))}`;
  });
  return [`The code is the same as in round ${a.from}, so only your answers were checked. The verdicts below are from round ${a.from}.`, '', ...rows].join('\n');
}

/** A body with CRLF line endings made LF (as GitHub may give a body back). */
const lf = (body: string): string => body.replace(/\r\n/g, '\n');
/** A body's hash as recorded in PostedIds (line endings normalised; without the App post's hidden id, voice.ts). */
export const bodyHash = (body: string): string => createHash('sha256').update(withoutPostId(lf(body))).digest('hex');

/**
 * Parts joined under BODY_CAP: the cuttable entries (`full`, `cut`) are cut from the last one back, then entries are
 * left out from the end, until `head + entries + tail` fits; a note says how many were cut or left out.
 */
function capped(head: string[], entries: { full: string; cut: string }[], tail: string[], sep: string): string {
  const join = (es: string[], note: string[]): string => [...head, ...es, ...note, ...tail].join(sep);
  const texts = entries.map((e) => e.full);
  let cut = 0;
  let left = 0;
  const note = (): string[] => (cut + left === 0 ? [] : [`(${cut} text${cut === 1 ? '' : 's'} cut${left > 0 ? `, ${left} entr${left === 1 ? 'y' : 'ies'} left out` : ''} to keep this under GitHub's size limit; the full text is in the review records under zforge-evidence/)`]);
  for (let i = texts.length - 1; i >= 0 && join(texts, note()).length > BODY_CAP; i--) {
    if (texts[i] === entries[i]!.cut) continue;
    texts[i] = entries[i]!.cut;
    cut++;
  }
  while (texts.length > 0 && join(texts, note()).length > BODY_CAP) {
    texts.pop();
    left++;
  }
  const out = join(texts, note());
  return out.length > BODY_CAP ? sliceSafe(out, BODY_CAP) : out;
}

/** The line that names the findings a person dismissed (at most NAMED_MAX), or nothing. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
/** The review level and model of the round; the model only when it is a model id. */
function levelLine(rec: ReviewRecord): string[] {
  if (rec.level === undefined) return [];
  const from = rec.answerRound === undefined ? '' : ` (from round ${rec.answerRound.from})`;
  return [rec.model !== undefined && MODEL_ID.test(rec.model) ? `Review level: ${rec.level} · model \`${rec.model}\`${from}.` : `Review level: ${rec.level}${from}.`];
}

/** The one line on what the second look did in this round, or null (it did not run, or had no candidate). */
export function secondLookLine(rec: ReviewRecord): string | null {
  const s = rec.secondLook;
  if (s === undefined || s.state === 'skipped') return null;
  if (s.state === 'failed') return 'Second look: it did not run or did not finish; every finding stands as the reviewer wrote it.';
  const sev = severityCounts(all(rec).filter((f) => f.closedBy === 'not-confirmed' && f.closedRound === rec.round));
  const none = s.checked - s.confirmed - s.rejected;
  const n = `${s.checked} new ${s.checked === 1 ? 'finding' : 'findings'}`;
  const nc = `${s.rejected} not confirmed${s.rejected > 0 ? sev : ''}`;
  if (none <= 0) return `Second look: ${n} checked, ${nc}.`;
  return `Second look: ${n} asked, ${s.confirmed} confirmed, ${nc}; ${none} got no verdict and ${none === 1 ? 'stands' : 'stand'}.`;
}

/** ` (1 high, 2 medium)` for the high and medium findings in `list` (a zero part is left out); empty when there are none. */
function severityCounts(list: Finding[]): string {
  const h = list.filter((f) => f.severity === 'high').length;
  const m = list.filter((f) => f.severity === 'medium').length;
  const parts = [...(h > 0 ? [`${h} high`] : []), ...(m > 0 ? [`${m} medium`] : [])];
  return parts.length === 0 ? '' : ` (${parts.join(', ')})`;
}

/** The findings the second look closed in this round (at most 20), with the reason; `cut` has no reason lines. */
export function notConfirmedList(rec: ReviewRecord): { full: string; cut: string } | null {
  const gone = all(rec).filter((f) => f.closedBy === 'not-confirmed' && f.closedRound === rec.round);
  if (gone.length === 0) return null;
  const head = '**Closed, because the second look could not confirm them.** If you think one is real, leave a review comment about it and comment `/zforge fix`.';
  const more = gone.length > NAMED_MAX ? [`and ${gone.length - NAMED_MAX} more in the review record ai-review.json`] : [];
  const cut: string[] = [];
  const full: string[] = [];
  for (const f of gone.slice(0, NAMED_MAX)) {
    const where = f.line === undefined ? shownPath(f.file) : `${shownPath(f.file)}:${f.line}`;
    const line = `- \`${f.id}\` · ${TAG[f.severity]} · ${where} · ${titleOf(f)}`;
    cut.push(line);
    full.push(line, `  Reason: "${oneLine(clean(f.secondLook?.reason ?? '', 500, [])).replace(/"/g, '\'')}"`);
  }
  return { full: [head, '', ...full, ...more].join('\n'), cut: [head, '', ...cut, ...more].join('\n') };
}

function dismissedLine(rec: ReviewRecord): string[] {
  const d = all(rec).filter((f) => f.closedBy === 'dismissed');
  if (d.length === 0) return [];
  const named = d.slice(0, NAMED_MAX).map((f) => `\`${f.id}\` (${f.severity})`);
  return [`Dismissed by a person: ${named.join(', ')}${d.length > NAMED_MAX ? ` and ${d.length - NAMED_MAX} more` : ''}.`];
}

const many = (n: number, one: string, more = `${one}s`): string => `${n} ${n === 1 ? one : more}`;

/**
 * The first lines of a round's review: the result in words, then what the reader must do. A box only when a person must
 * answer; a pause has its own comment (`pausedComment`), which this text cannot know of yet.
 */
function resultLines(rec: ReviewRecord, decisions: Decisions): string[] {
  const asked = unanswered(rec, decisions);
  const open = all(rec).filter((f) => f.status === 'open' && f.severity !== 'decision').length;
  const toFix = many(open, 'thing') + ' to fix';
  if (asked.length > 0) {
    const ids = asked.slice(0, NAMED_MAX).map((f) => `\`${f.id}\``).join(', ');
    const id = asked[0]!.id;
    return [
      `**AI review: ${many(asked.length, 'question')} for you${open > 0 ? `, and ${toFix}` : ''}.**`,
      box('IMPORTANT', `**To answer:** reply in a question's thread with \`/decide\` and your choice, or write a new comment: \`/decide ${id}\` and your choice. zforge waits until then.\nWaiting for an answer: ${ids}${asked.length > NAMED_MAX ? ` and ${asked.length - NAMED_MAX} more` : ''}.`),
    ];
  }
  if (rec.green) return ['**AI review: approved, nothing open.**'];
  if (open === 0) return ['**AI review: not approved yet.**'];
  return [
    reviewerOwed(rec) ? `**AI review: not approved yet, ${many(open, 'open finding')}.**` : `**AI review: ${toFix}.**`,
    'Nothing is needed from you now. If zforge needs a person, it says so in a new comment.',
  ];
}

/**
 * The review of the record's round: always a COMMENT. One inline comment per open finding with a line, except those
 * already posted (`posted`: ids with a thread from an earlier round); the body starts with the result (`resultLines`),
 * ends with the technical facts (round, commit, counts, e2e, level) in a fold, and holds every open finding without a postable line in full, and the ones closed this round (fixed or accepted;
 * on the first round any closed one) in one line each; closed in an earlier round, they are left out. `inline: false`
 * (GitHub refused an inline line) puts those inline comments in the body too, each with its file:line and marker. The
 * body stays under BODY_CAP: finding texts are cut from the last one back, with a note.
 */
export function reviewPayload(rec: ReviewRecord, headSha: string, posted: ReadonlySet<string> = new Set(), inline = true, decisions: Decisions = {}, note?: string): {
  event: 'COMMENT'; body: string; comments: { path: string; line: number; side: 'RIGHT'; body: string }[];
} {
  const c = counts(all(rec));
  const answeredBy = answeredDecisions(rec, decisions);
  // Header only: a decision a person answered (bound to its fingerprint) is no longer "needed"; open or closed, an unanswered one still is.
  const stillNeeded = all(rec).filter((f) => f.severity === 'decision' && !answeredBy.has(f.id)).length;
  const total = rec.e2e.passed + rec.e2e.failed;
  const head = [
    ...resultLines(rec, decisions),
    ...(note === undefined ? [] : [note]),
    ...(rec.e2e.failed > 0 ? [`⚠️ ${rec.e2e.failed} of ${many(total, 'end-to-end check')} failed${rec.answerRound === undefined ? '' : ` (from round ${rec.answerRound.from})`}.`] : []),
  ];
  // An answer round tried nothing: the counts are those of the round that gave the verdicts.
  const carried = rec.answerRound === undefined ? '' : ` (from round ${rec.answerRound.from})`;
  const second = secondLookLine(rec);
  const facts = fold('Technical facts', [
    `Round ${rec.round}. Reviewed commit ${headSha.slice(0, 12)}.`,
    `Open findings: ${c.high} high, ${c.medium} medium, ${c.low} low. Decisions waiting for an answer: ${stillNeeded}.`,
    total === 0 ? `End-to-end checks: none ran${carried}.` : `End-to-end checks: ${rec.e2e.passed} of ${total} passed${carried}.`,
    ...levelLine(rec),
    ...(second === null ? [] : [second]),
    ...dismissedLine(rec),
  ].map((l) => `- ${l}`).join('\n'));
  const toPost = rec.findings.filter((f) => f.line !== undefined && f.status === 'open' && !posted.has(f.id));
  // The previous round's open fingerprints: a finding closed since is listed in this round's body once.
  const prev = rec.history.length >= 2 ? new Set(rec.history[rec.history.length - 2]!.open) : undefined;
  const entries: { full: string; cut: string }[] = [];
  const checked = answerLines(rec);
  if (checked !== null) entries.push({ full: checked, cut: `The code is the same as in round ${rec.answerRound!.from}, so only your answers were checked: see the review record ai-review.json` });
  if (rec.criteria !== undefined && rec.criteria.length > 0) entries.push(criteriaTable(rec.criteria));
  if (rec.load !== undefined) entries.push({ full: loadLine(rec.load), cut: 'Under load: see the review record ai-review.json' });
  const gone = notConfirmedList(rec);
  if (gone !== null) entries.push(gone);
  for (const f of inline ? rec.bodyOnly : [...rec.bodyOnly, ...toPost]) {
    if (f.closedBy === 'not-confirmed') continue;
    const where = f.line === undefined ? shownPath(f.file) : `${shownPath(f.file)}:${f.line}`;
    const answered = f.severity === 'decision' ? answeredBy.get(f.id) : undefined;
    if (f.status === 'open' && answered !== undefined && rec.bodyOnly.includes(f)) {
      const line = `---\n\n${where} · **Decision answered by \`${answered}\`** · ${titleOf(f)}`;
      entries.push({ full: line, cut: line });
    } else if (f.status === 'open') {
      entries.push({ full: `---\n\n${where}\n\n${findingText(f)}`, cut: `---\n\n${where}\n\n${findingText(f, true)}` });
    } else if (prev === undefined || prev.has(fingerprint(f)) || f.severity === 'decision') {
      const by = f.severity === 'decision' ? answeredBy.get(f.id) : undefined;
      const dis = f.closedBy === 'dismissed' && f.dismissed !== undefined ? (PLAIN_LOGIN.test(f.dismissed.login) ? `\`${f.dismissed.login}\`` : 'a person') : undefined;
      const line = dis !== undefined ? `---\n\n${where} · **Dismissed by ${dis}** · ${TAG[f.severity]} · ${titleOf(f)}` : by === undefined ? `---\n\n${where} (${f.status}) · ${TAG[f.severity]} · ${titleOf(f)}` : `---\n\n${where} · **Decision answered by \`${by}\`** · ${titleOf(f)}`;
      entries.push({ full: line, cut: line });
    }
  }
  const body = capped(head, entries, [facts, roundMarker(rec.round)], '\n\n');
  const comments = inline ? toPost.map((f) => ({ path: f.file, line: f.line!, side: 'RIGHT' as const, body: findingText(f, false, true) })) : [];
  return { event: 'COMMENT', body, comments };
}

/** A review with the zforge line on its body and on each of its comments. */
const signedReview = <R extends { body: string; comments: { body: string }[] }>(r: R): R =>
  ({ ...r, body: signed(r.body), comments: r.comments.map((c) => ({ ...c, body: signed(c.body) })) });

/**
 * zforge's own posts, as recorded in PostedIds, with the recording `save` called after each new post (so a job
 * that fails half way still knows what it posted). Only the workflow posts (local runs never do), so zforge's author
 * (`who`: the bot or the project's App) is required too; but that alone proves nothing (the CI builder holds the job
 * token), so a post counts only when its id was recorded and, for a comment, its body is still exactly a body zforge
 * posted.
 */
export class PostedLog {
  readonly ids: PostedIds;
  constructor(readonly who: Identity, ids: PostedIds = emptyPosted(), private readonly save: (ids: PostedIds) => void = () => {}) {
    this.ids = { reviews: [...ids.reviews], comments: [...ids.comments], issueComments: [...ids.issueComments], bodies: [...ids.bodies] };
  }
  private body(b: string): void {
    const h = bodyHash(b);
    if (!this.ids.bodies.includes(h)) this.ids.bodies.push(h);
  }
  review(id: number, body: string, comments: string[]): void {
    this.ids.reviews.push(id);
    this.body(body);
    for (const c of comments) this.body(c);
    this.save(this.ids);
  }
  comment(id: number, body: string): void {
    this.ids.comments.push(id);
    this.body(body);
    this.save(this.ids);
  }
  issueComment(id: number, body: string): void {
    this.ids.issueComments.push(id);
    this.body(body);
    this.save(this.ids);
  }
  private same(body: string): boolean {
    return this.ids.bodies.includes(bodyHash(body));
  }
  /** zforge edited one of its own comments to this body: it stays zforge's. */
  edited(body: string): void {
    this.body(body);
    this.save(this.ids);
  }
  /** A review zforge submitted. */
  isReview(r: { id: number; login: string; authorId?: number }): boolean {
    return isZforge(r, this.who) && this.ids.reviews.includes(r.id);
  }
  /** zforge's own comment with exactly this text, recorded or not; another author or another text never counts. */
  wrote(c: ReviewComment, body: string): boolean {
    // The line may stand elsewhere, or be of another release, in a post of an earlier run.
    const text = (b: string): string => bodyHash(unsigned(b).trimEnd());
    return isZforge(c, this.who) && text(c.body) === text(body);
  }
  /** A review comment zforge posted (inline in its review, a file comment or a reply), unedited. */
  isComment(c: ReviewComment): boolean {
    const ours = this.ids.comments.includes(c.id) || (c.reviewId !== undefined && this.ids.reviews.includes(c.reviewId));
    return isZforge(c, this.who) && ours && this.same(c.body);
  }
  /** An issue comment zforge posted, unedited. */
  isIssueComment(c: IssueComment): boolean {
    return isZforge(c, this.who) && c.id !== undefined && this.ids.issueComments.includes(c.id) && this.same(c.body);
  }
}

/** The comment posted once when a round is green. */
export function approvedComment(rec: ReviewRecord, decisions: Decisions = {}): string {
  const lows = all(rec).filter((f) => f.severity === 'low' && f.status === 'accepted').length;
  const d = answeredDecisions(rec, decisions).size;
  const k = all(rec).filter((f) => f.closedBy === 'dismissed').length;
  const nc = all(rec).filter((f) => f.closedBy === 'not-confirmed');
  const facts = [
    `The review took ${many(rec.round, 'round')}.`,
    ...(lows > 0 ? [`${many(lows, 'low finding')} closed with a reason instead of a change.`] : []),
    ...(d > 0 ? [`${many(d, 'decision')} answered.`] : []),
    ...(nc.length > 0 ? [`${nc.length} not confirmed by the second look${severityCounts(nc)}.`] : []),
    ...(k > 0 ? [`${k} dismissed by a person.`] : []),
  ];
  return `**AI review: approved, nothing open.**\n\n${facts.join(' ')}`;
}

/** The decisions of the round a person answered (answers from the trusted record, bound to the decision's fingerprint), by id. */
function answeredDecisions(rec: ReviewRecord, decisions: Decisions): Map<string, string> {
  const out = new Map<string, string>();
  for (const id of answeredIds(decisions, all(rec))) {
    const login = decisions[id]!.login;
    if (/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) out.set(id, login);
  }
  return out;
}

/** The text an approved comment becomes when a later round is not green. */
export const supersededComment = (n: number, m: number): string =>
  `**AI review: the approval from round ${n} no longer holds.**\n\nRound ${m} has open findings or decisions.\n\n<!-- zforge:ai-review-approved-superseded ${n} -->`;

const statusOf = (e: unknown): number | undefined => (e instanceof GhError ? e.status : undefined);

/**
 * GitHub refused the review as unprocessable (HTTP 422), e.g. a line it does not accept for an inline comment. Read only
 * from the response markers (`"status": "422"`, `Unprocessable Entity`, `HTTP 422`), never from any number in the
 * message (pull request 422, for one).
 */
const unprocessable = (e: unknown): boolean =>
  statusOf(e) === 422 || /"status"\s*:\s*"?422\b|\bUnprocessable Entity\b|\bHTTP 422\b/i.test(e instanceof Error ? e.message : String(e));

interface FindingThread {
  thread: ReviewThread;
  root: ReviewComment;
  replies: ReviewComment[];
}

/** GitHub said no (HTTP 4xx, a 408 aside): nothing was posted, so another way of posting cannot double it. */
const refused = (e: unknown): boolean => {
  const s = statusOf(e);
  if (s !== undefined) return s >= 400 && s < 500 && s !== 408;
  return /"status"\s*:\s*"?4(?!08)\d\d\b|\bUnprocessable Entity\b|\bHTTP 4(?!08)\d\d\b/i.test(e instanceof Error ? e.message : String(e));
};

/**
 * The threads of the record's findings, by id. A thread belongs to a finding when its root comment is one zforge
 * posted, unedited (PostedLog), carries the finding's marker, and is on the finding's file with its title: an id the
 * reviewer reused for a different finding (another fingerprint) has no thread, and a copy or an edit by anyone else
 * (the CI builder included) is not zforge's. A decision's thread must also open with the decision tag, and a
 * thread opened with the decision tag belongs to a decision only: a medium or low re-sent as a decision gets a thread of
 * its own that shows the question and how to answer it, so a reply written under the old finding is never its answer,
 * and the replies under a decision raised to high are never read as anything. Those old threads are `stale` (postReview
 * resolves them). High, medium and low keep their thread across those three severities.
 */
async function findingThreads(gh: ReviewClient, pr: number, rec: ReviewRecord, log: PostedLog): Promise<{ threads: Map<string, FindingThread[]>; stale: FindingThread[] }> {
  const [comments, threads] = await Promise.all([gh.listReviewComments(pr), gh.listReviewThreads(pr)]);
  const byId = new Map(comments.map((c) => [c.id, c]));
  const out = new Map<string, FindingThread[]>();
  const stale: FindingThread[] = [];
  for (const thread of threads) {
    const root = byId.get(thread.rootCommentId);
    if (root === undefined || !log.isComment(root)) continue;
    const body = lf(root.body);
    const f = all(rec).find((x) => body.includes(findingMarker(x.id)));
    if (f === undefined || root.path !== f.file) continue;
    const firstLine = unsigned(body).split('\n', 1)[0]!;
    const tag = (Object.keys(TAG) as Severity[]).find((s) => isTitleLine(firstLine, f, s));
    if (tag === undefined) continue;
    const replies = comments.filter((c) => c.inReplyTo === root.id);
    if ((tag === 'decision') !== (f.severity === 'decision')) {
      stale.push({ thread, root, replies });
      continue;
    }
    const list = out.get(f.id) ?? [];
    list.push({ thread, root, replies });
    out.set(f.id, list);
  }
  return { threads: out, stale };
}

/** A reply that starts with `/dismiss` or `/zforge` is a command, never the answer of a decision (S1). */
const COMMAND_REPLY = /^\s*\/(dismiss|zforge)\b/;

type Answers = Record<string, { login: string; at: string; text: string }>;

/** An open decision with no postable line: on a changed file (file-level comment) or on the PR description (issue comment). */
const lineless = (rec: ReviewRecord): Finding[] => rec.bodyOnly.filter((f) => f.severity === 'decision' && f.status === 'open');

/** The issue comment of a decision that cannot be anchored to a file: the answer box, its text, where it is, its marker. */
export function decisionIssueText(f: Finding): string {
  const evidence = seen(f);
  return [
    `${TAG[f.severity]} · ${titleOf(f)}`, howToAnswer(f.id, 'issue', f.body), tameFences(bodyOf(f)), `On: ${shownPath(f.file)}`,
    ...(evidence === '' ? [] : [evidence]), answerNote(f.id, 'issue'), findingMarker(f.id),
  ].join('\n\n');
}

/**
 * zforge's issue comments of the record's decisions, by id: a comment zforge posted, unedited (PostedLog),
 * whose marker, title line and file match (id + fingerprint).
 */
function decisionIssueComments(comments: IssueComment[], rec: ReviewRecord, log: PostedLog): Map<string, IssueComment> {
  const out = new Map<string, IssueComment>();
  for (const f of all(rec)) {
    if (f.severity !== 'decision') continue;
    for (const c of comments) {
      const body = lf(c.body);
      if (!log.isIssueComment(c) || !body.includes(findingMarker(f.id)) || !isTitleLine(unsigned(body).split('\n', 1)[0], f, f.severity)
        || !body.includes(`\n\nOn: ${shownPath(f.file)}\n\n`)) continue;
      const had = out.get(f.id);
      if (had === undefined || Date.parse(c.at) < Date.parse(had.at)) out.set(f.id, c);
    }
  }
  return out;
}

/** The answer text of `/decide <id>` followed by any white space (a line break too) and the answer; null otherwise. */
export function decideAnswer(body: string, id: string): string | null {
  const prefix = `/decide ${id}`;
  if (!body.startsWith(prefix) || !/^\s/.test(body.slice(prefix.length))) return null;
  return body.slice(prefix.length).trim();
}

/**
 * Whether a review comment is unedited. A reply sent through a pending review gets an `updated_at` equal to the
 * submit time of its review (seen on the trial repository), so a review comment also counts as unedited when its
 * `updated_at` equals the `submitted_at` of the review it belongs to (`submittedAt`: review id to submitted time).
 * A review that is missing, has no submitted time, or a comment with no review id: edited (fail closed).
 */
export function reviewCommentUnedited(c: { at: string; updatedAt?: string; reviewId?: number }, submittedAt: ReadonlyMap<number, string | undefined>): boolean {
  if (unedited(c)) return true;
  if (c.updatedAt === undefined || c.reviewId === undefined) return false;
  const sub = submittedAt.get(c.reviewId);
  if (sub === undefined) return false;
  const t = Date.parse(sub);
  return !Number.isNaN(t) && Date.parse(c.updatedAt) === t;
}

export { unedited };

export const DECIDE_HELP = 'To answer a decision of the AI reviewer, write `/decide <id> <answer>` as a new comment on the pull request. Or reply in the decision\'s thread with `/decide <answer>`. You need write access, and an edited comment does not count.';
export const DECIDE_NOTES_MAX = 20;

/**
 * A reply in a decision's thread: `null` unless it starts with `/decide` and white space. The thread's own id as first
 * word is dropped; the id of another decision (`others`) as first word gives `{ other }`; `text` is trimmed, maybe empty.
 */
export function threadDecide(body: string, id: string, others: readonly string[]): { text: string } | { other: string } | null {
  if (!/^\/decide\s/.test(body)) return null;
  const rest = body.slice('/decide'.length).trim();
  const first = /^\S+/.exec(rest)?.[0];
  if (first === undefined) return { text: '' };
  if (first === id) return { text: rest.slice(first.length).trim() };
  if (others.includes(first)) return { other: first };
  return { text: rest };
}

export interface DecideNote {
  kind: 'hint' | 'edited' | 'empty' | 'unknown' | 'other-thread';
  where: 'issue' | 'thread';
  comment: number;
  login: string;
  id?: string;
  named?: string;
  replyTo?: number;
}

const decideHintMarker = (id: string): string => `<!-- zforge:decide-hint ${id} -->`;

/**
 * The text of one note: a hidden marker, then what to do, then why (spec B3); every refusal ends with DECIDE_HELP. No box
 * when there is nothing to answer (an unknown id).
 */
export function decideNoteText(n: DecideNote): string {
  if (n.kind === 'hint') {
    return `${decideHintMarker(n.id ?? '')}\n${box('IMPORTANT', `**To answer:** reply here with \`/decide <answer>\`, as a new reply and not an edit.`)}\n\nzforge did not record the reply above as the answer of \`${n.id}\`, because it does not start with \`/decide\`.`;
  }
  const who = PLAIN_LOGIN.test(n.login) ? `@${n.login}` : 'a person';
  const why: Record<Exclude<DecideNote['kind'], 'hint'>, string> = {
    edited: 'the comment was edited.',
    empty: 'it gives no answer.',
    unknown: `the latest review has no decision \`${n.named}\`.`,
    'other-thread': `this thread is for decision \`${n.id}\`.`,
  };
  const todo: Record<Exclude<DecideNote['kind'], 'hint'>, string> = {
    edited: 'write your answer again as a new comment.',
    empty: 'write `/decide` again, with your choice after it.',
    unknown: '',
    'other-thread': `answer \`${n.named}\` in its own thread, or with a new comment \`/decide ${n.named} <answer>\`.`,
  };
  const ask = todo[n.kind] === '' ? '' : `${box('IMPORTANT', `**To answer:** ${todo[n.kind]}`)}\n\n`;
  return `<!-- zforge:decide-answered ${n.where} ${n.comment} -->\n${ask}The \`/decide\` of ${who} (comment ${n.comment}) was not recorded: ${why[n.kind]}\n\n${DECIDE_HELP}`;
}

const ID_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The decision answers on the pull request, and the notes to post about comments that were not recorded (spec B1, B3).
 * Only `/decide` answers: an issue comment `/decide <id> <answer>` (any decision of the record, later than the decision's
 * post), or a reply in the decision's thread `/decide <answer>`; by a non-bot with write, maintain or admin access, at the
 * very start of an unedited comment, never one that holds a zforge marker. The latest wins. A failed permission lookup
 * stops the read of that kind of comment at that comment, and then no answer is recorded this time (`cut`).
 */
export async function readDecide(gh: ReviewClient, pr: number, rec: ReviewRecord, who: Identity, posted: PostedIds = emptyPosted(), decisions: Decisions = {}): Promise<{ answers: Answers; notes: DecideNote[]; cut?: true; settled?: ReadTo; owed?: ReadTo }> {
  const log = new PostedLog(who, posted);
  const [{ threads }, comments, reviews] = await Promise.all([findingThreads(gh, pr, rec, log), gh.issueComments(pr), gh.reviewBodies(pr)]);
  const submitted = new Map<number, string | undefined>(reviews.map((r) => [r.id, r.at]));
  const posts = decisionIssueComments(comments, rec, log);
  const decisionFindings = all(rec).filter((f) => f.severity === 'decision');
  const ids = decisionFindings.map((f) => f.id);
  const byId = new Map(decisionFindings.map((f) => [f.id, f]));
  const candidates = new Map<string, { login: string; at: string; text: string }[]>();
  const add = (id: string, a: { login: string; at: string; text: string }): void => {
    const l = candidates.get(id) ?? [];
    l.push(a);
    candidates.set(id, l);
  };
  const roles = new Map<string, string | null>();
  const role = async (login: string): Promise<string | null> => {
    if (!roles.has(login)) roles.set(login, await gh.permissionStrict(login));
    return roles.get(login) ?? null;
  };
  const person = (c: { login: string; authorId?: number }): boolean => c.login !== '' && !isZforge(c, who) && !isBotLogin(c.login) && PLAIN_LOGIN.test(c.login);
  const notes: DecideNote[] = [];
  const room = (): boolean => notes.length < DECIDE_NOTES_MAX;
  // The watermark of a kind: `settled` is the highest comment that already holds its note (a zforge comment with the
  // note's marker), `owed` the lowest comment that was owed a note this time and got none (the cap): the watermark
  // never passes it (`nextReadTo`).
  const settled: ReadTo = {};
  const owed: ReadTo = {};
  const settle = (k: keyof ReadTo, id: number): void => { settled[k] = Math.max(settled[k] ?? 0, id); };
  const owe = (k: keyof ReadTo, id: number): void => { owed[k] = Math.min(owed[k] ?? id, id); };
  const marks = (): { settled?: ReadTo; owed?: ReadTo } => ({
    ...(Object.keys(settled).length > 0 ? { settled } : {}), ...(Object.keys(owed).length > 0 ? { owed } : {}),
  });
  const noteMarker = (where: 'issue' | 'thread', id: number): string => `<!-- zforge:decide-answered ${where} ${id} -->`;
  let cut = false;
  const recAt = Date.parse(rec.at);
  const postTime = (id: string): number => {
    const times = [
      ...(posts.has(id) ? [Date.parse(posts.get(id)!.at)] : []),
      ...(threads.get(id) ?? []).map((t) => Date.parse(t.root.at)),
    ].filter((t) => !Number.isNaN(t));
    return times.length === 0 ? NaN : Math.min(...times);
  };

  // Issue comments, in id order.
  const issueMark = rec.decideReadTo?.issue ?? 0;
  const issue = comments.filter((c): c is IssueComment & { id: number } => c.id !== undefined && /^\/decide\s/.test(c.body))
    .sort((a, b) => a.id - b.id);
  for (const c of issue) {
    if (c.bot === true || !person(c) || c.body.includes('<!-- zforge:')) continue;
    const m = /^\/decide\s+(\S+)([\s\S]*)$/.exec(c.body);
    if (m === null || !ID_TOKEN.test(m[1]!)) continue;
    const named = m[1]!;
    let r: string | null;
    try {
      r = await role(c.login);
    } catch {
      cut = true;
      break;
    }
    if (r === null || !APPROVER_ROLES.has(r)) continue;
    const known = byId.has(named);
    const note = (kind: DecideNote['kind'], extra: Partial<DecideNote> = {}): void => {
      if (c.id <= issueMark) return;
      const m = noteMarker('issue', c.id);
      if (comments.some((x) => x.body.includes(m) && log.isIssueComment(x))) settle('issue', c.id);
      else if (room()) notes.push({ kind, where: 'issue', comment: c.id, login: c.login, ...extra });
      else owe('issue', c.id);
    };
    if (!unedited(c)) { if (Date.parse(c.at) > recAt) note('edited', known ? { id: named } : {}); continue; }
    if (!known) {
      if (Date.parse(c.at) > recAt) note('unknown', { named });
      continue;
    }
    const t = Date.parse(c.at);
    const post = postTime(named);
    if (Number.isNaN(t) || Number.isNaN(post) || t <= post) continue;
    const text = m[2]!.trim();
    if (text === '') { note('empty', { id: named }); continue; }
    add(named, { login: c.login, at: c.at, text });
  }

  // Thread replies, in id order (across the decisions' threads).
  const reviewMark = rec.decideReadTo?.review ?? 0;
  const replies = decisionFindings.flatMap((f) => (threads.get(f.id) ?? []).map((t) => ({ f, t })))
    .flatMap(({ f, t }) => t.replies.map((r) => ({ f, t, r }))).sort((a, b) => a.r.id - b.r.id);
  const plain: { f: Finding; t: FindingThread; r: ReviewComment }[] = [];
  for (const { f, t, r } of replies) {
    if (cut) break;
    if (!person(r) || r.body.includes('<!-- zforge:') || COMMAND_REPLY.test(r.body)) continue;
    let rl: string | null;
    try {
      rl = await role(r.login);
    } catch {
      cut = true;
      break;
    }
    if (rl === null || !APPROVER_ROLES.has(rl)) continue;
    const d = threadDecide(r.body, f.id, ids.filter((x) => x !== f.id));
    if (d === null) { plain.push({ f, t, r }); continue; }
    const note = (kind: DecideNote['kind'], extra: Partial<DecideNote> = {}): void => {
      if (r.id <= reviewMark) return;
      const m = noteMarker('thread', r.id);
      if (t.replies.some((x) => x.body.includes(m) && log.isComment(x))) settle('review', r.id);
      else if (room()) notes.push({ kind, where: 'thread', comment: r.id, login: r.login, id: f.id, replyTo: t.root.id, ...extra });
      else owe('review', r.id);
    };
    if (!reviewCommentUnedited(r, submitted)) { if (Date.parse(r.at) > recAt) note('edited'); continue; }
    if ('other' in d) { note('other-thread', { named: d.other }); continue; }
    if (d.text === '') { note('empty'); continue; }
    add(f.id, { login: r.login, at: r.at, text: d.text });
  }

  if (cut) {
    process.stderr.write('warning: a permission lookup failed; no decision answer was read this time\n');
    return { answers: Object.create(null) as Answers, notes, cut: true, ...marks() };
  }

  const answers = Object.create(null) as Answers;
  for (const f of decisionFindings) {
    let best: { login: string; at: string; text: string } | undefined;
    for (const a of candidates.get(f.id) ?? []) {
      if (Number.isNaN(Date.parse(a.at)) || a.text.trim() === '' || a.text.includes(REPLY_MARKER_PREFIX)) continue;
      if (best === undefined || Date.parse(a.at) > Date.parse(best.at)) best = a;
    }
    if (best !== undefined) answers[f.id] = best;
  }

  // A plain reply gets the hint once per thread, when it is later than the recorded answer and no valid answer follows it.
  const hinted = new Set<FindingThread>();
  for (const { f, t, r } of plain) {
    if (r.id <= reviewMark || hinted.has(t)) continue;
    const at = Date.parse(r.at);
    if (Number.isNaN(at)) continue;
    const old = Object.hasOwn(decisions, f.id) && decisions[f.id]!.fingerprint === fingerprint(f) ? Date.parse(decisions[f.id]!.at) : NaN;
    if (!Number.isNaN(old) && at <= old) continue;
    if ((candidates.get(f.id) ?? []).some((a) => Date.parse(a.at) > at)) continue;
    const marker = decideHintMarker(f.id);
    if (t.replies.some((c) => c.body.includes(marker) && log.isComment(c))) continue;
    if (!room()) { owe('review', r.id); continue; }
    hinted.add(t);
    notes.push({ kind: 'hint', where: 'thread', comment: r.id, login: r.login, id: f.id, replyTo: t.root.id });
  }
  notes.sort((a, b) => (a.where === b.where ? a.comment - b.comment : a.where === 'issue' ? -1 : 1));
  return { answers, notes: notes.slice(0, DECIDE_NOTES_MAX), ...marks() };
}

/** The highest comment id read, per kind of comment (issue comments, thread replies). */
export interface ReadTo { issue?: number; review?: number }

/**
 * The watermark the record keeps after a read: per kind the highest comment that got its note (`to`, from
 * `postDecideNotes`) or already had it (`read.settled`), but never past the comment before the lowest one that was
 * owed a note and got none this time (`read.owed`: the cap of 20): it is read again next time. Never lower than `was`.
 */
export function nextReadTo(was: ReadTo | undefined, read: { settled?: ReadTo; owed?: ReadTo }, to: ReadTo): ReadTo {
  const out: ReadTo = { ...(was ?? {}) };
  for (const k of ['issue', 'review'] as const) {
    let top = Math.max(to[k] ?? 0, read.settled?.[k] ?? 0);
    const o = read.owed?.[k];
    if (o !== undefined) top = Math.min(top, o - 1);
    if (top > (was?.[k] ?? 0)) out[k] = top;
  }
  return out;
}

/**
 * The decision answers on the pull request (`readDecide`'s answers; the notes are read by `review answers`). The text is
 * raw: `review decisions` cleans it.
 */
export async function readDecisionAnswers(gh: ReviewClient, pr: number, rec: ReviewRecord, who: Identity, posted: PostedIds = emptyPosted()): Promise<Answers> {
  return (await readDecide(gh, pr, rec, who, posted)).answers;
}

/**
 * Posts each note (a thread note as a reply to its thread) and records it in `log`. Returns the highest comment id per
 * kind over all notes, also of a note whose post failed (it is not tried again).
 */
export async function postDecideNotes(gh: Pick<ReviewClient, 'postComment' | 'replyToReviewComment'>, pr: number, notes: DecideNote[], log: PostedLog): Promise<{ issue?: number; review?: number }> {
  const to: { issue?: number; review?: number } = {};
  for (const n of notes) {
    const body = signed(decideNoteText(n));
    try {
      if (n.where === 'issue') log.issueComment(await gh.postComment(pr, body), body);
      else log.comment(await gh.replyToReviewComment(pr, n.replyTo!, body), body);
    } catch (e) {
      process.stderr.write(`review answers: could not post a note on comment ${n.comment} (${(e as Error).message.split('\n', 1)[0]})\n`);
    }
    const key = n.where === 'issue' ? 'issue' : 'review';
    to[key] = Math.max(to[key] ?? 0, n.comment);
  }
  return to;
}

/**
 * Posts the record's round: the review once per round (round marker in a review zforge posted); each open
 * decision without a line once, as a file-level comment on its changed file or, on the PR description (or when the
 * file comment is refused), as an issue comment; then resolves the threads of findings now fixed or accepted, posts
 * each builder reply under its thread once (lows of the record only), and the approved comment once when green for the
 * code given (`code`, the CODE SIG of the reviewed tip: without it, or when it is not the record's, no approved
 * comment). Threads of a finding under its old kind (a decision it became, or a decision raised to high) are resolved.
 * A builder reply that closed a low is posted once in its thread under `REPLY_CLOSES`; for a low without a thread, one issue
 * comment lists the replies (`lowRepliesComment`, at most `LOW_REPLIES_MAX`, once per reply marker).
 * `headSha` is the commit to review (default: the PR head). A finding is posted again inline when all its
 * threads are resolved (it was fixed or accepted and is open again). `note`: a trusted line for the review and the
 * approved comment (checks that did not run). Every post is recorded in `log` at once. Returns
 * what it did and the decision answers it read.
 */
export async function postReview(gh: ReviewClient, pr: number, rec: ReviewRecord, replies: Replies,
  o: { headSha?: string | undefined; code?: string | undefined; log?: PostedLog; decisions?: Decisions; note?: string } = {}): Promise<{
  posted: boolean; resolved: number; replied: number; approved: boolean; answers: Answers;
}> {
  const log = o.log ?? new PostedLog({});
  const [{ threads, stale }, comments] = await Promise.all([findingThreads(gh, pr, rec, log), gh.issueComments(pr)]);
  const posts = decisionIssueComments(comments, rec, log);
  // Ids with a visible (unresolved) thread: an open finding whose threads are all resolved is posted again.
  const visible = new Set([...threads].filter(([, ts]) => ts.some((t) => !t.thread.isResolved)).map(([id]) => id));
  let sha = o.headSha;
  const commit = async (): Promise<string> => (sha ??= await gh.headSha(pr));
  // Every body is signed here, before it is recorded: the record holds the hash of what GitHub will show.
  const issueComment = async (text: string): Promise<void> => {
    const body = signed(text);
    log.issueComment(await gh.postComment(pr, body), body);
  };

  let posted = false;
  let fellBack = false;
  const marker = roundMarker(rec.round);
  const seen = (await gh.reviewBodies(pr)).some((r) => r.body.includes(marker) && log.isReview(r));
  if (!seen) {
    const c = await commit();
    const p = signedReview(reviewPayload(rec, c, visible, true, o.decisions, o.note));
    try {
      log.review(await gh.createReview(pr, { commitId: c, ...p }), p.body, p.comments.map((x) => x.body));
    } catch (e) {
      // One line GitHub will not take would fail every post of the round: once more, every inline comment in the body.
      if (p.comments.length === 0 || !unprocessable(e)) throw e;
      process.stderr.write(`review post: GitHub refused the inline comments (${(e as Error).message.split('\n', 1)[0]}); posting them in the review body\n`);
      const q = signedReview(reviewPayload(rec, c, visible, false, o.decisions, o.note));
      log.review(await gh.createReview(pr, { commitId: c, ...q }), q.body, []);
      fellBack = true;
    }
    posted = true;
  }

  // A decision with a line that has no thread (its inline comment went into the body after a refusal, now or in an
  // earlier post of this round) is posted the lineless way: an issue comment answered by `/decide <id> <answer>`.
  if (fellBack || seen) {
    for (const f of rec.findings) {
      if (f.severity !== 'decision' || f.status !== 'open' || f.line === undefined || threads.has(f.id) || posts.has(f.id)) continue;
      await issueComment(decisionIssueText(f));
    }
  }

  let onPr: Promise<ReviewComment[]> | undefined;
  for (const f of lineless(rec)) {
    if (visible.has(f.id) || posts.has(f.id)) continue;
    if (f.file !== PR_DESCRIPTION) {
      const body = signed(findingText(f, false, true));
      // An earlier run may have posted it and lost the answer: that comment is taken over, not posted a second time.
      const had = (await (onPr ??= gh.listReviewComments(pr))).find((c) => c.inReplyTo === undefined && c.path === f.file && !log.isComment(c) && log.wrote(c, body));
      if (had !== undefined) {
        log.comment(had.id, had.body);
        continue;
      }
      let id: number | undefined;
      try {
        id = await gh.createFileComment(pr, { commitId: await commit(), path: f.file, body });
      } catch (e) {
        if (!refused(e)) throw e;
        // The file cannot carry a comment: the decision goes in an issue comment instead.
        process.stderr.write(`review post: file comment on ${f.file} refused (${(e as Error).message.split('\n', 1)[0]}); posting decision ${f.id} as an issue comment\n`);
      }
      if (id !== undefined) {
        log.comment(id, body);
        continue;
      }
    }
    await issueComment(decisionIssueText(f));
  }

  // A finding a person dismissed gets one note in its thread, before the thread is resolved below.
  for (const f of all(rec)) {
    if (f.closedBy !== 'dismissed' || f.dismissed === undefined) continue;
    const ts = threads.get(f.id) ?? [];
    const t = ts.find((x) => !x.thread.isResolved) ?? ts[0];
    if (t === undefined) continue;
    const m = dismissedMarker(f.id);
    if (ts.some((x) => x.replies.some((c) => c.body.includes(m) && log.isComment(c)))) continue;
    const body = signed(dismissedNote(f));
    log.comment(await gh.replyToReviewComment(pr, t.root.id, body), body);
  }

  let resolved = 0;
  // A thread of the finding under its old kind (decision or not) is no longer where it is discussed: resolved.
  for (const t of stale) {
    if (t.thread.isResolved) continue;
    try {
      await gh.resolveThread(t.thread.id);
      resolved++;
    } catch (e) {
      // Only tidying: a later run resolves it again.
      process.stderr.write(`review post: could not resolve a thread of ${t.root.path} (${(e as Error).message.split('\n', 1)[0]})\n`);
    }
  }
  for (const f of all(rec)) {
    if (f.status !== 'fixed' && f.status !== 'accepted') continue;
    for (const t of threads.get(f.id) ?? []) {
      if (t.thread.isResolved) continue;
      await gh.resolveThread(t.thread.id);
      resolved++;
    }
  }

  let replied = 0;
  const lows = new Set(all(rec).filter((f) => f.severity === 'low').map((f) => f.id));
  for (const [id, reply] of Object.entries(replies)) {
    const ts = lows.has(id) ? threads.get(id) ?? [] : [];
    // After a reopen the finding has a new, unresolved thread: the reply goes there.
    const t = ts.find((x) => !x.thread.isResolved) ?? ts[0];
    if (t === undefined) continue;
    const m = replyMarker(id, reply.at);
    if (ts.some((x) => x.replies.some((c) => c.body.includes(m) && log.isComment(c)))) continue;
    const body = signed(`${REPLY_CLOSES}\n\n${tameFences(reply.text)}\n\n${m}`);
    log.comment(await gh.replyToReviewComment(pr, t.root.id, body), body);
    replied++;
  }
  // A low closed by a reply that has no thread: its reply was never shown. One issue comment lists them, once per reply.
  const listed: { f: Finding; reply: { text: string; at: string } }[] = [];
  for (const f of all(rec)) {
    if (listed.length >= LOW_REPLIES_MAX) break;
    const reply = Object.hasOwn(replies, f.id) ? replies[f.id] : undefined;
    if (f.severity !== 'low' || f.closedBy !== 'reply' || reply === undefined || (threads.get(f.id) ?? []).length > 0) continue;
    const m = replyMarker(f.id, reply.at);
    if (comments.some((c) => c.body.includes(m) && log.isIssueComment(c))) continue;
    listed.push({ f, reply });
  }
  if (listed.length > 0) await issueComment(lowRepliesComment(listed));

  let approved = false;
  if (rec.green && o.code !== undefined && o.code === rec.codeSig) {
    const am = approvedMarker(rec.round);
    if (!comments.some((c) => c.body.includes(am) && log.isIssueComment(c))) {
      await issueComment(`${approvedComment(rec, o.decisions)}${o.note === undefined ? '' : `\n\n${o.note}`}\n\n${am}`);
      approved = true;
    }
  } else if (!rec.green) {
    // An approval of an earlier round no longer holds: each of zforge's own approved comments (bot login, id
    // recorded, body unedited) is edited, so readers do not see a stale approval. A failed edit is logged only.
    for (const c of comments) {
      const m = /<!-- zforge:ai-review-approved (\d+) -->/.exec(c.body);
      if (m === null || c.id === undefined || !log.isIssueComment(c)) continue;
      const n = Number(m[1]);
      if (!(n < rec.round)) continue;
      const body = signed(supersededComment(n, rec.round));
      try {
        await gh.updateComment(c.id, body);
        log.edited(body);
      } catch (e) {
        process.stderr.write(`review post: could not mark the approval of round ${n} as superseded (${(e as Error).message.split('\n', 1)[0]})\n`);
      }
    }
  }

  const { answers } = await readDecide(gh, pr, rec, log.who, log.ids, o.decisions);
  return { posted, resolved, replied, approved, answers };
}

/** Hidden marker of the comment posted when the review pauses for lack of progress (await-ai-review-help). */
export const PAUSED_MARKER = '<!-- zforge:ai-review-paused -->';
/** Longest quoted reason per criterion in the paused comment. */
const PAUSED_REASON_CAP = 200;
/** Most criteria the paused comment names and quotes; the rest are counted. */
const PAUSED_QUOTED = 5;
/** Binds a paused comment to the CODE SIG it was posted for: one comment per code. */
const pausedCodeMarker = (code: string): string => `<!-- zforge:ai-review-paused-code ${code} -->`;

/**
 * The comment of a paused review, in the form of every stop: the ways on, why it paused, the open findings (record text,
 * already cleaned) and the builder's replies to them. `code` is the tip's CODE SIG. It stays under BODY_CAP: replies are cut from the last one back,
 * then finding lines left out, with a note.
 */
export function pausedComment(rec: ReviewRecord, replies: Replies, code: string, decisions: Decisions = {}): string {
  // W18: a question a person answered is not open any more, though the record still says so until the next round.
  const answeredNow = answeredDecisions(rec, decisions);
  const open = all(rec).filter((f) => f.status === 'open' && !(f.severity === 'decision' && answeredNow.has(f.id)));
  const noop = rec.fixNoop?.codeSig === code;
  // Only the reviewer's own omissions open: the stage never asks the builder, and /zforge runs the reviewer again.
  const owed = reviewerOwed(rec);
  // Only start findings (and reviewer-owed ones) block: the app could not be tried; /zforge runs the reviewer again.
  const untried = startBlocked(rec);
  const why = !noop ? 'The same findings stayed open without progress'
    : rec.fixNoop?.lost === true ? 'The last fix run committed changes that did not reach the branch (the push was refused or did not happen)' : 'The last fix run changed no code and replied to nothing';
  // Criteria the reviewer said it could not check (an explicit unverified with evidence): quoted, and a person decides.
  const couldNot = open.some((f) => f.id === 'criteria-unverified') ? (rec.criteria ?? []).filter((c) => c.verdict === 'unverified' && c.evidence !== '' && c.proofFailed !== true) : [];
  const incomplete = open.some((f) => f.id === 'findings-dropped') || (rec.criteria ?? []).some((c) => c.verdict === 'unverified' && (c.evidence === '' || c.proofFailed === true));
  // zforge's sentence names at most PAUSED_QUOTED criteria; the reasons follow on their own lines, each in double
  // quotes with any double quote inside turned single, so a reason can neither close its quote nor read as zforge.
  const shown = couldNot.slice(0, PAUSED_QUOTED);
  const more = couldNot.length - shown.length;
  const nums = `${shown.map((c) => c.criterion).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
  const reasons = couldNot.length === 0 || !owed || noop ? [] : [
    '',
    'The reviewer\'s reasons, in its own words:',
    ...shown.map((c) => `- Criterion ${c.criterion}: "${oneLine(clean(c.evidence, PAUSED_REASON_CAP, [])).replace(/"/g, '\'')}"`),
    ...(more > 0 ? [`- and ${more} more (see the table in the review)`] : []),
  ];
  const changedFiles = open.some((f) => f.id === CHANGED_FILES_ID);
  const cannot = 'The agent that wrote the code cannot fix that, so a person decides.';
  const because = owed && !noop
    ? changedFiles && couldNot.length === 0 && !incomplete
      ? 'Files outside zforge-work/ changed during the review run, so the reviewer\'s findings were not recorded. A person decides.'
      : couldNot.length > 0
      ? `The reviewer could not check acceptance ${couldNot.length === 1 ? 'criterion' : 'criteria'} ${nums}${incomplete ? ', and its other output was incomplete' : ''}. ${cannot}`
      : `The reviewer's own output was incomplete. ${cannot}`
    : `${why}, so zforge stopped asking for another fix.`;
  const port = open.some((f) => f.id === PORT_IN_USE_ID);
  const first = !untried ? 'choose one of these.' : port
    ? 'free the port on the machine that runs the review, then comment `/zforge`. The app could not be tried because its port was already in use.\nOr choose another way:'
    : 'check the install and the start command, then comment `/zforge`. The app could not be tried.\nOr choose another way:';
  const todo = [
    first,
    '- Push a fix to this branch.',
    `- Comment \`/zforge\` to ${owed || untried ? 'run the reviewer again' : 'have the open findings fixed once more'}.`,
    '- Add the label `zforge:ai-review-override` to accept the change as it is (it does not count on the short road). It counts for the current code only, and the pull request\'s history shows who added it.'
      // The merge line makes new code at a turn: the label counts there only for a `/zforge merge` that came after it.
      + (couldNot.length === 0 ? '' : ' With the merge line, comment `/zforge merge` (again) after you add the label: for the criteria the reviewer could not check, it then also counts for code that zforge makes at later turns.'),
    // `/dismiss` closes neither zforge's own findings nor a decision (dismissable): say what does.
    ...(open.some((f) => f.severity !== 'decision' && !TRUSTED_FINDING_IDS.includes(f.id)) ? ['- Close one finding with `/dismiss <id> <reason>`. The id is shown under each finding in the review.'] : []),
    '',
    'You need write access.',
  ].join('\n');
  const own = open.filter((f) => TRUSTED_FINDING_IDS.includes(f.id)).map((f) => `\`${f.id}\``);
  const cannotDismiss = own.length === 0 ? [] : ['', `\`/dismiss\` cannot close zforge's own findings (${own.join(', ')}): only the label \`zforge:ai-review-override\` covers them.`];
  const head = [stopText({ why: `the AI review is paused after round ${rec.round}`, todo }), ...cannotDismiss, '', `**Why:** ${because}`, ...reasons, '', '**Open findings:**'];
  const entries: { full: string; cut: string }[] = open.map((f) => {
    const line = `- ${TAG[f.severity]} · ${shownPath(f.file)}${f.line === undefined ? '' : `:${f.line}`} · ${titleOf(f)}`;
    return { full: line, cut: line };
  });
  const answered = open.filter((f) => replies[f.id] !== undefined);
  if (answered.length > 0) {
    const title = '\n**What the agent that wrote the code replied:**';
    entries.push({ full: title, cut: title });
    // One line each, as lowRepliesComment: a reply that starts with a fence must not take the lines after it.
    for (const f of answered) entries.push({ full: `- ${f.id}: "${oneLine(clean(replies[f.id]!.text, 500, [])).replace(/"/g, '\'')}"`, cut: `- ${f.id}: (cut)` });
  }
  return capped(head, entries, ['', PAUSED_MARKER, pausedCodeMarker(code)], '\n');
}

/** Posts the paused comment once per CODE SIG (only zforge's own, unedited comments count). True when it posted. */
/**
 * `mention`: the requester's logins (item 2), each matched against the login pattern here again; at most 5 are mentioned
 * after zforge's text (the only @mentions in the comment).
 */
export async function postPaused(gh: ReviewClient, pr: number, rec: ReviewRecord, replies: Replies, code: string, log: PostedLog = new PostedLog({}), mention: string[] = [], decisions: Decisions = {}): Promise<boolean> {
  const m = pausedCodeMarker(code);
  // One pause: this round, and the fix run that changed nothing, when there was one.
  const at = `<!-- zforge:ai-review-paused-at ${rec.round} ${rec.fixNoop?.codeSig === code ? createHash('sha256').update(rec.fixNoop.at).digest('hex').slice(0, 16) : '-'} -->`;
  const mine = (await gh.issueComments(pr)).filter((c) => c.body.includes(PAUSED_MARKER) && c.body.includes(m) && log.isIssueComment(c));
  if (mine.some((c) => c.body.includes(at))) return false;
  // W18: paused again for the same code: one sentence, not the whole list again.
  const text = mine.length === 0 ? pausedComment(rec, replies, code, decisions)
    : [stopText({ why: `the AI review paused again after round ${rec.round}, on the same code`, todo: 'choose one of the ways in the comment above.' }), '', PAUSED_MARKER, m].join('\n');
  const body = signed(`${text}\n${at}${ccLine(mention)}`);
  log.issueComment(await gh.postComment(pr, body), body);
  return true;
}

/** The mention line after a comment of zforge: at most 5 logins, each matched against the login pattern; else nothing. */
function ccLine(mention: string[]): string {
  const who = mention.filter((l) => PLAIN_LOGIN.test(l)).slice(0, 5);
  return who.length > 0 ? `\n\ncc ${who.map((l) => `@${l}`).join(' ')}` : '';
}

/** Hidden marker of the comment that says the change waits for a decision (await-decision). */
export const WAITING_MARKER = '<!-- zforge:ai-review-waiting -->';

/** The open decisions of the record nobody answered. */
const unanswered = (rec: ReviewRecord, decisions: Decisions): Finding[] => {
  const by = answeredDecisions(rec, decisions);
  return all(rec).filter((f) => f.severity === 'decision' && f.status === 'open' && !by.has(f.id));
};

/** One key per open question (id and fingerprint): a question an earlier comment holds needs no new comment. */
const waitingKeyMarker = (f: Finding): string =>
  `<!-- zforge:ai-review-waiting-for ${createHash('sha256').update(`${f.id}:${fingerprint(f)}`).digest('hex')} -->`;

/** A cleaned line with no markdown link, image or autolinked address left in it. */
const plain = (s: string): string => s.replace(/[\\[]/g, '\\$&').replace(/:\/\//g, ':\u200b//').replace(/\bwww\./gi, 'www\u200b.');

/** The comment of a change that waits for decisions: the unanswered questions (cleaned again) and how to answer. */
export function waitingComment(rec: ReviewRecord, decisions: Decisions, local = false, repair?: Proof): string {
  const open = unanswered(rec, decisions);
  const n = open.length;
  const entries = open.map((f) => {
    const place = f.file === PR_DESCRIPTION ? '' : ` · ${plain(oneLine(shownPath(f.file)))}${f.line === undefined ? '' : `:${f.line}`}`;
    const line = `- \`${f.id}\`${place} · ${plain(oneLine(clean(f.title, 200, [])))}`;
    return { full: line, cut: line };
  });
  const how = `\`/decide ${open[0]?.id ?? '<id>'} <your answer>\``;
  const next = 'zforge then says here which stage is ready to run on your computer. No `/zforge` is needed.';
  const todo = n === 1
    ? `write a new comment: ${how}. ${local ? next : 'zforge then goes on by itself, so no `/zforge` is needed.'}`
    : `answer each question with its own new comment, for example ${how}. ${local ? `After the last answer, ${next.replace('then ', '')}` : 'zforge goes on by itself after the last answer, so no `/zforge` is needed.'}`;
  const head = [`**zforge waits for ${n} ${n === 1 ? 'answer' : 'answers'}.** Nothing more happens on this change until a person with write access answers.`,
    '', box('IMPORTANT', `**To answer:** ${todo}`), ''];
  const held = repair === undefined ? [] : ['', 'This change also holds these small repairs, which came after your `/zforge merge` comment:', '',
    fenced(repair.files.map((f) => `${f.file} (${f.lines} line${f.lines === 1 ? '' : 's'})`)), '', `[Compare the code](${repair.compare})`, '',
    'zforge tests and reviews them once more after your answer. If you have read them and do not want to wait, comment `/zforge merge` when zforge says that the change is ready.'];
  const tail = [...held, '', WAITING_MARKER, ...open.map(waitingKeyMarker)];
  return capped(head, entries, tail, '\n');
}

/**
 * Posts the waiting comment, which lists all unanswered questions, only when at least one of them is in no earlier
 * comment of zforge's own, unedited. `mention` as in postPaused. True when it posted.
 */
export async function postWaiting(gh: ReviewClient, pr: number, rec: ReviewRecord, decisions: Decisions, log: PostedLog = new PostedLog({}), mention: string[] = [], local = false, repair?: Proof): Promise<boolean> {
  const open = unanswered(rec, decisions);
  if (open.length === 0) return false;
  const own = (await gh.issueComments(pr)).filter((c) => c.body.includes(WAITING_MARKER) && log.isIssueComment(c));
  if (open.every((f) => own.some((c) => c.body.includes(waitingKeyMarker(f))))) return false;
  const body = signed(`${waitingComment(rec, decisions, local, repair)}${ccLine(mention)}`);
  log.issueComment(await gh.postComment(pr, body), body);
  return true;
}

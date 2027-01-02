/**
 * zforge's gate comments (`zforge gate`, layout: one box for what the reader must do): spec and plan ready, a question of
 * the spec that needs an answer, review ready, the high-tier human steps, the deploy
 * approval and the changed ticket. Built here, not in the workflow's shell, so zforge text and the requester's
 * mentions cannot be mixed up (S1) and the rendered workflow stays small. Every comment is zforge text plus, last, the
 * requester's logins (matched against LOGIN_RE again, at most PEOPLE_MAX). A marker in the comment makes each one once
 * per document, code or ticket; the CI agent posts as the same bot and could pre-post a marker: that silences a notice
 * only, never a gate (docs/workflow.md, limits).
 */
import { createHash } from 'node:crypto';
import { APPROVER_ROLES, approvalsFromEvents, isBotLogin, latestDecisive, limitApprovals, type IssueComment, type LabelEvent, type Review } from './client.js';
import { approverWords, capital } from '../config/schema.js';
import { DOCS } from '../docs-url.js';
import { LOGIN_RE, PEOPLE_MAX } from './ticket.js';
import { STAGES } from '../gates/gates.js';
import { answerByHand, answeredLines, finalSource, openQuestionCount, openQuestionList, QUESTIONS_CAP, sectionOf, shownQuestions } from '../evidence/document.js';
import { box, fold, stopText, tameFences } from './layout.js';
import { defang, sliceSafe, unmention } from '../cli/pr-body.js';
import { scrubSecrets } from '../evidence/scrub.js';
import { inert } from '../checks/results.js';
import { CI_FIX_ROUNDS, type CiCheck, type CiState } from '../checks/state.js';
import { requiredChecksNote } from './required-checks-note.js';
import type { RoadFacts } from '../road/road.js';
import { isRoadAccepted } from '../road/road.js';
import { ROAD_IGNORED, ROAD_TAKEN, roadAcceptedText, roadIgnoredText, roadLine, roadStopMarker, roadStopText, roadTakenText, skippedLine } from '../road/texts.js';
import { isGateRecord, isZforge, type Identity } from './identity.js';
import type { ScanModes, ScanRecord } from '../scan/record.js';
import { waitComment } from '../scan/text.js';
import type { ChecksRecord } from '../checks/record.js';
import { checksWaitText } from '../checks/text.js';
import { acceptedText } from '../review/accepted.js';

export interface GateClient {
  issueComments(pr: number): Promise<IssueComment[]>;
  comment(pr: number, body: string): Promise<void>;
  addAssignees(pr: number, logins: string[]): Promise<void>;
  requestReviewers(pr: number, logins: string[]): Promise<void>;
  prAuthor(pr: number): Promise<string>;
}

export type GateKind = 'spec-ready' | 'spec-question' | 'plan-ready' | 'review-ready' | 'await-review' | 'deploy-approval' | 'deploy-wait' | 'ticket-changed' | 'ci' | 'road-stop' | 'road-ignored' | 'road-accepted' | 'scan' | 'checks';
export const GATE_KINDS: readonly GateKind[] = ['spec-ready', 'spec-question', 'plan-ready', 'review-ready', 'await-review', 'deploy-approval', 'deploy-wait', 'ticket-changed', 'ci', 'road-stop', 'road-ignored', 'road-accepted', 'scan', 'checks'];

export interface GateInput {
  kind: GateKind;
  pr: number;
  /** await-review: the run was started by a person's plain /zforge. */
  asked?: boolean;
  /** deploy-wait: the run that hands over to the deploy job, and deploy.environment. */
  run?: string;
  environment?: string;
  /** The requester's logins (item 2). */
  requesters: string[];
  /** spec-ready / spec-question / plan-ready: the document's trusted time. */
  at?: string;
  tier?: string;
  /** review-ready, await-review, deploy-approval: the CODE SIG of the verified tip. */
  code?: string;
  /** review-ready: the stage the change waits at. */
  stage?: string;
  /** review-ready at done: the commit that was deployed, when its code is not the verified code any more. */
  deployed?: string;
  /** review-ready: a person overrode the AI review for this code (facts). */
  overridden?: boolean;
  /** review-ready, with `overridden`: the label counts for a later review of the code; the criteria nobody checked again. */
  accepted?: number[];
  /** review-ready: the default branch, when it requires status checks that zforge's push starts none of (W72). */
  checksOn?: string;
  /** review-ready at done: the merge line is on, so the comment names `/zforge merge`. */
  mergeLine?: boolean;
  /** review-ready during the change's turn in the merge line: its request counts, so none is asked for. */
  inTurn?: boolean;
  /** spec-ready / plan-ready with approvals.reviewersOnly: who alone approves; and the label that does not count. */
  approvers?: string[];
  notCounted?: NotCounted;
  /** spec-ready, plan-ready: the gate label is on and was added before the time an approval must be later than
   *  (`since`, else `at`); `labelAt`: when it was added. */
  oldLabel?: boolean;
  labelAt?: string;
  /** await-review: the configured reviewers; and the deploy approval mode. */
  reviewers?: string[];
  deployApproval?: 'environment' | 'label';
  /** await-review: who requests changes (F12); the comment then says only that. */
  changes?: string[];
  /** await-review: a reviewer approved before, and that approval does not count now (lostApproval). */
  lost?: LostApproval;
  /** deploy-approval: the time an approval must post-date (facts' deployUpdatedAt), when known. */
  since?: string;
  /** spec-ready: a plan exists already. plan-ready: code is built already. Neither is written again. */
  planned?: boolean;
  built?: boolean;
  /** spec-question: the label `zforge:spec-approved` is on (since `labelAt`), where it cannot count. */
  labelOn?: boolean;
  /** ticket-changed: the comment's text (changedComment). */
  text?: string;
  id?: string;
  /** spec-ready / spec-question / plan-ready: the document's text, for its open questions (item 4, S2). */
  doc?: string;
  /** spec-ready, spec-question, under documentation standard 3 only (the `specQuestions` fact). */
  specQuestions?: { count: number; needsAnswer: number[] };
  /** spec-ready, review-ready: false when the AI review is switched off. */
  aiReview?: boolean;
  /** spec-ready, road-stop, road-ignored, review-ready: the road of a small ticket (the `road` fact). */
  road?: RoadFacts;
  /** road-stop, road-ignored: who zforge is, as only its own comments count there. */
  who?: Identity;
  /** Values to scrub from quoted document text. */
  secrets?: string[];
  /** spec-ready / plan-ready: the link to the document on the change's branch, when it can be built. */
  docUrl?: string;
  /** The change is run on a member's computer (LOCAL_MODE): a label starts no run by itself. */
  local?: boolean;
  /** scan: the security scan record. */
  scan?: ScanRecord;
  /** scan: the settings of both scans. */
  scanModes?: ScanModes;
  /** scan: the facts say that the newest commits were not scanned. */
  unscanned?: boolean;
  /** checks: the record of the lint and type checks. */
  checks?: ChecksRecord;
  /** checks: the facts say that the newest code was not checked. */
  unchecked?: boolean;
  /** ci: what the trusted shell read again just now (`readCi`), the fix rounds used, the config's wait, and local mode. */
  ci?: { state: CiState; checks: CiCheck[]; rounds: number; waitMinutes: number; local: boolean; /** The run has too little job time left to start a fix round: the next run fixes. */ noTime?: boolean; /** No commit of the pull request carries the verified code: no check can count. */ noCommits?: boolean };
}

/**
 * Logins per review request: GitHub is taken to accept at most 15 requested reviewers on a pull request (not stated on the
 * REST docs page; to be seen on GitHub, batch B acceptance row WGB-9), so larger lists go in requests of this size.
 */
export const REVIEW_REQUEST_MAX = 15;

export { QUESTIONS_CAP };

/** A document's words as a comment quotes them: scrubbed, without mentions, links or markers. */
const quotable = (raw: string, secrets: string[]): string =>
  // Inside the fence an entity prints as typed (b6): `<` is followed by a zero-width space instead of escaped, which
  // keeps it visible and still forges no hidden marker.
  unmention(defang(scrubSecrets(raw, secrets))).replace(/&lt;/g, '<\u200b');
/** Fenced with a backtick run longer than any in it, so the quote cannot close the block. */
const fenced = (text: string): string => {
  const fence = '`'.repeat(Math.max(3, Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)) + 1));
  return `${fence}text\n${text}\n${fence}`;
};
/** GitHub does not wrap a fenced block, so a long line is broken at spaces, at about this width. */
const WRAP_AT = 100;
function wrapped(text: string): string {
  return text.split('\n').flatMap((line) => {
    const pad = ' '.repeat(Math.min(line.length - line.trimStart().length + 2, 10));
    const out: string[] = [];
    let rest = line;
    while (rest.length > WRAP_AT) {
      const start = rest.length - rest.trimStart().length;
      let at = rest.lastIndexOf(' ', WRAP_AT);
      // A word longer than a line stays whole.
      if (at <= start) at = rest.indexOf(' ', Math.max(WRAP_AT, start));
      if (at < 0) break;
      out.push(rest.slice(0, at).trimEnd());
      rest = pad + rest.slice(at + 1).trimStart();
    }
    return [...out, rest];
  }).join('\n');
}

/** A long quote cut at QUESTIONS_CAP, fenced, and said so. `wrap`: documentation standard 3 (older comments stay as they are). */
function cutQuote(raw: string, kind: 'spec' | 'plan', secrets: string[], wrap = false): string {
  const text = sliceSafe(quotable(raw, secrets), QUESTIONS_CAP);
  return `${fenced(wrap ? wrapped(text) : text)}${text.length < raw.length ? `\n(cut at ${QUESTIONS_CAP} characters; the full list is in the ${kind})` : ''}`;
}

/**
 * A hidden line that says what a comment of documentation standard 3 asked: its texts and how they are answered, as a
 * hash. It keeps an edit that leaves the same questions open from being announced again, and tells the Jira report that
 * the comment asks something.
 */
const asksMarker = (parts: unknown[]): string => `<!-- zforge:spec-asks ${createHash('sha256').update(JSON.stringify(parts)).digest('hex')} -->`;
/** The questions that hold the change. */
const holding = (doc: string | undefined): string[] => (doc === undefined ? [] : openQuestionList(doc).filter((q) => q.form === 'needs-answer').map((q) => q.text));
/** A plan under this spec, or code, exists already: the spec is not written again. */
const specKept = (g: GateInput): boolean => g.planned === true || g.built === true;
const questionAsks = (g: GateInput): string => asksMarker([holding(g.doc), specKept(g), g.local === true]);

/**
 * Item 4 (S2): the document's "Open questions" section for the spec- and plan-ready comments, as zforge-built text: the
 * agent's words scrubbed, defanged (no links, closing keywords or HTML: every `<` broken by a zero-width space, so no hidden marker), without
 * mentions, cut at QUESTIONS_CAP and fenced with a backtick run longer than any in it, so the quote cannot close the
 * block. '' when the document has no such section (a plan need not); a line saying there are none when it asks nothing.
 */
export function openQuestions(doc: string, kind: 'spec' | 'plan', secrets: string[] = [], rewrite = true): string {
  const s = sectionOf(doc, 'Open questions');
  if (s === null) return '';
  if (s.empty || openQuestionCount(doc) === 0) return `Open questions in the ${kind}: none.`;
  const one = openQuestionCount(doc) === 1;
  return `**Open question${one ? '' : 's'}.** Answer ${one ? 'it' : 'them'} ${rewrite ? 'with `/zforge revise`' : `by editing the ${kind} on the branch`}, or approve and the ${kind} stays as it is:\n\n${cutQuote(s.body.trim(), kind, secrets)}`;
}

/** "1", "1 and 2", "1, 2 and 3". */
const numbered = (n: number[]): string => `question${n.length === 1 ? '' : 's'} ${n.length === 1 ? n[0] : `${n.slice(0, -1).join(', ')} and ${n.at(-1)}`}`;

/**
 * Under documentation standard 3 an approval answers the questions whose default this comment showed in full
 * (`shownQuestions`, the same rule that says what is settled). So the comment says which ones it did not show, and which
 * shown one has no answer to approve.
 */
function answeredByApproval(doc: string, secrets: string[], rewrite: boolean, aiReview: boolean): string {
  const all = openQuestionList(doc);
  if (all.length === 0) return 'Open questions in the spec: none.';
  const shown = shownQuestions(doc);
  const left = all.slice(shown.length).map((q) => q.n);
  const formless = shown.filter((q) => q.form === 'none').map((q) => q.n);
  const one = all.length === 1;
  const change = rewrite ? 'comment `/zforge revise` and say it.' : 'edit the spec on the branch.';
  const intro = shown.length === 0
    ? `They are too long to show here. To answer ${one ? 'it' : 'them'} now, ${change}`
    : shown.every((q) => q.form !== 'default')
      ? `To answer ${one ? 'it' : 'them'} now, ${change}`
      : `Approving the spec answers ${left.length > 0 ? 'each question shown here' : one ? 'it' : 'each one'} as it says after "If you approve". For another answer ${change}`;
  const them = (n: number[]): string => (n.length === 1 ? 'it' : 'them');
  return [
    `**Open question${one ? '' : 's'}.** ${intro}`,
    ...(shown.length === 0 ? [] : [fenced(wrapped(quotable(shown.map((q) => q.text).join('\n').trimEnd(), secrets)))]),
    ...(left.length === 0 ? [] : [`Not shown here: ${numbered(left)}, counted from the top. Read ${them(left)} in the spec. Approving does not settle ${them(left)}${aiReview ? `, and the AI review asks ${them(left)}` : ''}.`]),
    ...(formless.length === 0 ? [] : [`${capital(numbered(formless))} ${formless.length === 1 ? 'has' : 'have'} no answer to approve${aiReview ? `, so the AI review asks ${them(formless)}` : ''}.`]),
  ].join('\n\n');
}

/** Of the lines the agent answered itself, a comment shows at most this many, in at most this many characters. */
const ANSWERED_MAX = 5;
const ANSWERED_CAP = 1200;
/** One line is cut here, so that one long answer does not hide the others. */
const ANSWERED_LINE = 400;
/** A longer source of a cut line is not kept. */
const ANSWERED_SOURCE = 200;

/** A long line, edited by hand: cut before its source, which the person who approves needs most. */
function cutAnswer(line: string): string {
  if (line.length <= ANSWERED_LINE) return line;
  const source = finalSource(line)?.source;
  const tail = source !== undefined && source.length <= ANSWERED_SOURCE ? source : '(source not shown, read the spec)';
  return `${sliceSafe(line, ANSWERED_LINE - tail.length - 2)}… ${tail}`;
}

/**
 * The spec's "Answered" lines for the spec-ready comment, so that the person who approves can say that one is wrong:
 * cleaned as the open questions are, and fenced. '' when there are none.
 */
function answeredText(doc: string, secrets: string[]): string {
  const all = answeredLines(doc);
  const shown: string[] = [];
  let used = 0;
  for (const line of all.slice(0, ANSWERED_MAX)) {
    const bullet = wrapped(`- ${cutAnswer(quotable(line.replace(/\s+/g, ' '), secrets))}`);
    used += bullet.length + 1;
    if (used > ANSWERED_CAP) break;
    shown.push(bullet);
  }
  if (shown.length === 0) return '';
  const more = all.length - shown.length;
  return [
    '**Answered by the agent, from the ticket or the project.** Say so if one is wrong:',
    fenced(shown.join('\n')),
    ...(more === 0 ? [] : [`and ${more} more in the spec`]),
  ].join('\n\n');
}

/** How to answer: in the comment while the spec can be written again, else (or after the redrafts) in the file. */
const whereSpec = (id: string | undefined): string => (id !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) ? `\`zforge-evidence/${id}/spec.md\`` : 'the spec');

/**
 * The short word to a person who acted (a redraft, an edit or `/zforge`) while the same question is still open: the full
 * comment is above, so this one only says so and how to end it.
 */
function stillOpenText(g: GateInput): string {
  const one = (g.specQuestions?.needsAnswer.length ?? holding(g.doc).length) === 1;
  const byHand = answerByHand(whereSpec(g.id));
  return [
    `**The question${one ? '' : 's'} of the spec ${one ? 'is' : 'are'} still open.**`,
    box('IMPORTANT', [
      `**Your turn: answer ${one ? 'it' : 'them'}.** ${specKept(g) ? byHand : 'Comment `/zforge revise <answer>`.'}`,
      ...(specKept(g) ? [] : [`When the three redrafts are used up: ${byHand}`]),
      ...(g.local === true ? [`Then the person who runs this change runs \`node .zforge/zforge.mjs run ${g.id ?? '<id>'}\`.`] : []),
    ].join('\n')),
    ...(g.labelOn === true ? [LABEL_HELD] : []),
  ].join('\n\n');
}

/**
 * The spec-question comment below its marker: what is open and how to answer it. No approval counts here, so it names
 * no approval label (except to say that one which is on does not count).
 */
function questionText(g: GateInput): string {
  const open = holding(g.doc);
  const n = g.specQuestions?.needsAnswer.length ?? open.length;
  const one = n === 1;
  const id = g.id !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(g.id) ? g.id : undefined;
  // A plan under this spec, or code, exists already: the spec is not written again, and `/zforge revise` is refused.
  const kept = specKept(g);
  const where = whereSpec(g.id);
  const how = kept
    ? `${g.built === true ? 'The code is built' : 'A plan exists'} already, so the spec is not written again. ${answerByHand(where)}`
    : `Comment \`/zforge revise\` and write your answer${one ? '' : 's'}.`;
  return [
    `### Spec: ${n} question${one ? ' needs' : 's need'} your answer`,
    box('IMPORTANT', [
      `**Your turn: answer ${one ? 'it' : 'them'}.** zforge cannot go on without ${one ? 'it' : 'them'}.`,
      how,
      ...(g.local === true ? [`Then the person who runs this change runs \`node .zforge/zforge.mjs run ${id ?? '<id>'}\`.`] : []),
    ].join('\n')),
    `**Open question${one ? '' : 's'}.**${g.docUrl === undefined ? '' : ` ([read the full spec](${g.docUrl}))`}`,
    ...(open.length === 0 ? [] : [cutQuote(open.join('\n').trimEnd(), 'spec', g.secrets ?? [], true)]),
    ...(kept ? [] : [`After three redrafts \`/zforge revise\` is used up. Then answer in the file. ${answerByHand(where)}`]),
    ...(g.labelOn === true ? [LABEL_HELD] : []),
    questionAsks(g),
  ].join('\n\n');
}
const LABEL_HELD = 'The label `zforge:spec-approved` does not count while a question needs an answer.';

/** At most this many points of the document are listed under "What you approve". */
const POINTS_MAX = 8;

/**
 * A point draws only inline code and bold: outside code spans `[` is escaped (no link, picture or reference), a bare
 * address is broken, and a `#` cannot start a heading, also behind quote or list markers. The tokens are GitHub's: an
 * escaped character, a code span, or a run of backticks nothing closes (so an escaped backtick opens no span).
 */
export const plainPoint = (p: string): string => {
  // The split gives text, token, the span's backticks, text, ...
  const parts = p.split(/(\\[\s\S]|(`+)(?!`)[\s\S]*?(?<!`)\2(?!`)|`+)/);
  let out = '';
  let text = '';
  const flush = (): void => {
    out += text
      .replace(/(\\*)\[/g, (_, s: string) => `${s}${s.length % 2 === 1 ? '' : '\\'}[`)
      .replace(/:(?=\/\/)|\bwww(?=\.)/gi, '$&\u200b');
    text = '';
  };
  for (let i = 0; i < parts.length; i += 3) {
    text += parts[i]!;
    if (parts[i + 2] === undefined) text += parts[i + 1] ?? '';
    else {
      flush();
      out += parts[i + 1]!;
    }
  }
  flush();
  return out.replace(/^((?:(?:[>*+-]|\d{1,9}[.)])[ \t]*)*)#/, '$1\\#');
};

/**
 * What the approver says yes to, in the document's own words: the spec's goals, the plan's task titles. One line each,
 * scrubbed, defanged and without mentions; a line cannot open a code block.
 */
function points(doc: string, kind: 'spec' | 'plan', secrets: string[]): string[] {
  const found: string[] = [];
  if (kind === 'plan') {
    let open = '';
    for (const line of doc.split(/\r\n?|\n/)) {
      const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (f !== null) open = open === '' ? f[1]! : f[1]!.startsWith(open) ? '' : open;
      const t = open === '' ? /^#{2,3} +(Task\b.*)$/.exec(line) : null;
      if (t !== null) found.push(t[1]!);
    }
  } else {
    const s = sectionOf(doc, 'Goals');
    let open = '';
    let more = false;
    for (const line of s === null || s.empty ? [] : s.body.split('\n')) {
      const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (f !== null) open = open === '' ? f[1]! : f[1]!.startsWith(open) ? '' : open;
      if (open !== '' || f !== null) continue;
      const item = /^ ?(?:[-*+]|\d+[.)])\s+(\S.*)$/.exec(line);
      if (item !== null) found.push(item[1]!);
      else if (more && /^\s+(?![-*+]\s|\d+[.)]\s)\S/.test(line)) found[found.length - 1] += ` ${line.trim()}`;
      more = item !== null || (more && /^\s+(?![-*+]\s|\d+[.)]\s)\S/.test(line));
    }
  }
  const clean = found.map((p) => sliceSafe(unmention(defang(scrubSecrets(p, secrets))).replace(/\s+/g, ' ').replace(/^[\s`~]+(?=```|~~~)/, '').trim(), 300)).map((p) => (/^(```|~~~)/.test(p) ? `\u200b${p}` : p)).filter((p) => p !== '').map(plainPoint);
  return clean.length <= POINTS_MAX ? clean : [...clean.slice(0, POINTS_MAX), `and ${clean.length - POINTS_MAX} more in the ${kind}`];
}

/** The spec-ready and plan-ready comment below its marker. */
function readyText(g: GateInput, doc: 'spec' | 'plan'): string {
  const asked = doc === 'spec' ? g.specQuestions : undefined;
  const n = asked !== undefined ? asked.count : g.doc === undefined ? 0 : openQuestionCount(g.doc);
  const id = g.id !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(g.id) ? g.id : undefined;
  const who = g.approvers === undefined ? '' : ` Here only ${approverWords(g.approvers)} can approve.`;
  // The short road has no plan: the build follows the approval of the spec.
  const after = doc === 'spec' && g.road?.road !== 'short' ? 'Planning' : 'Building';
  // A plan under this spec, or code for this plan, exists already: it is kept, and `/zforge revise` is refused.
  const kept = doc === 'spec' ? g.planned === true || g.built === true : g.built === true;
  const starts = g.local === true
    ? `${kept ? 'The next step' : after} starts when the person who runs this change runs \`node .zforge/zforge.mjs run ${id ?? '<id>'}\`.`
    : kept ? 'zforge goes on by itself.' : `${after} starts by itself.`;
  const tier = `risk level ${g.tier ?? 'unknown'}`;
  const where = g.docUrl !== undefined ? `([read the full ${doc}](${g.docUrl}), ${tier})` : `(${tier}${id === undefined ? '' : `; the full ${doc} is \`zforge-evidence/${id}/${doc}.md\` on the branch`})`;
  const list = g.doc === undefined ? [] : points(g.doc, doc, g.secrets ?? []);
  const what = list.length === 0 ? `**What you approve:** the ${doc} ${where}` : `**What you approve** ${where}\n\n${list.map((p) => `- ${p}`).join('\n')}`;
  const q = g.doc === undefined ? '' : asked === undefined ? openQuestions(g.doc, doc, g.secrets, !kept) : answeredByApproval(g.doc, g.secrets ?? [], !kept, g.aiReview !== false);
  const answered = doc === 'spec' && g.doc !== undefined ? answeredText(g.doc, g.secrets ?? []) : '';
  const road = doc === 'spec' ? roadLine(g.road) : { text: '', once: false };
  return [
    ...(road.once ? [ROAD_IGNORED] : []),
    `### ${doc === 'spec' ? 'Spec' : 'Plan'} ready${n === 0 ? '' : `: ${n} question${n === 1 ? '' : 's'} for you`}`,
    box('IMPORTANT', [
      `**Your turn: approve the ${doc}, or ask for a change.**`,
      g.oldLabel === true
        ? `- **Approve:** remove the label \`zforge:${doc}-approved\` and add it again. It is on already but does not count: it was added before ${doc}.md last changed (${g.since ?? g.at}). ${starts}`
        : `- **Approve:** add the label \`zforge:${doc}-approved\`. ${starts}`,
      kept ? `- **Change it:** edit the ${doc} on the branch.${who}` : `- **Change it:** comment \`/zforge revise\` and say what should be different.${who}`,
    ].join('\n')),
    ...(road.text === '' ? [] : [road.text]),
    ...(q === '' ? [] : [q]),
    ...(answered === '' ? [] : [answered]),
    tameFences(what),
    fold('I approved, and nothing happens', `Only the label counts. GitHub's own "Approve" review does not start the next step. The label must be added by ${approverWords(g.approvers)}. If the label is already there, it is too old: remove it and add it again.`),
    // Only where the spec asks something (documentation standard 3).
    ...(asked !== undefined && asked.count > 0 ? [asksMarker([shownQuestions(g.doc ?? '').map((x) => x.text)])] : []),
  ].join('\n\n');
}

const valid = (logins: string[]): string[] => [...new Set(logins.filter((l) => LOGIN_RE.test(l)))].slice(0, PEOPLE_MAX);
export const withMentions = (text: string, logins: string[]): string => {
  const who = valid(logins);
  return who.length === 0 ? text : `${text}\n\ncc ${who.map((l) => `@${l}`).join(' ')}`;
};
/** The person behind a gate label that does not count, and when they added it. */
export interface NotCounted { actor: string; at?: string }

/**
 * With approvals.reviewersOnly: the `gate` label that is on and does not count (the adder is not listed, is a bot or has
 * no write access), or undefined. Also undefined when the role of a listed person could not be looked up: the stage does
 * not count the label then either, but no cause is known to tell. A label that is not later than `since`, the spec's or
 * plan's time, is not about this document (an unreadable time keeps every label, as the stage machine does).
 */
export async function notCountedApproval(
  events: LabelEvent[], gate: 'spec' | 'plan', approvers: readonly string[], permission: (login: string) => Promise<string | null>, since?: string,
): Promise<NotCounted | undefined> {
  const a = approvalsFromEvents(events).find((x) => x.gate === gate);
  if (a === undefined) return undefined;
  const from = Date.parse(since ?? '');
  if (!Number.isNaN(from) && !(a.at !== undefined && Date.parse(a.at) > from)) return undefined;
  if (limitApprovals([a], approvers).length > 0 && !isBotLogin(a.actor)) {
    const role = await permission(a.actor).catch(() => null);
    if (role === null || APPROVER_ROLES.has(role)) return undefined;
  }
  return a.at === undefined ? { actor: a.actor } : { actor: a.actor, at: a.at };
}

/** `at`: the review's time. `dismissed`: GitHub's state says so (by a person, or by a push that zforge cannot read). */
export interface LostApproval { login: string; at: string; dismissed: boolean }

/**
 * Asked while a change waits for its review: the newest approval or dismissal among the configured reviewers' decisive
 * reviews, which then no longer counts. Undefined when nobody approved, or a reviewer requests changes (the cause then).
 */
export function lostApproval(reviews: readonly Review[], reviewers: readonly string[]): LostApproval | undefined {
  const allowed = new Set(reviewers.map((r) => r.toLowerCase()));
  const mine = reviews.filter((r) => LOGIN_RE.test(r.login) && !isBotLogin(r.login) && allowed.has(r.login.toLowerCase()));
  const last = [...latestDecisive(mine, (r) => r.submittedAt).values()];
  if (last.some((r) => r.state.toUpperCase() === 'CHANGES_REQUESTED')) return undefined;
  const newest = last.sort((a, b) => Date.parse(a.submittedAt ?? '') - Date.parse(b.submittedAt ?? '')).pop();
  if (newest === undefined || Number.isNaN(Date.parse(newest.submittedAt ?? ''))) return undefined;
  return { login: newest.login, at: new Date(Date.parse(newest.submittedAt!)).toISOString().replace('.000Z', 'Z'), dismissed: newest.state.toUpperCase() === 'DISMISSED' };
}

const reviewKey = (code: string): string => `<!-- zforge:review-ready ${code} -->`;

/**
 * n3: the values a gate comment prints come from the trusted shell, and are checked here anyway, so no later caller can
 * pass text through: an ISO time, a tier, a CODE SIG, a stage name, a change id. Returns the problems.
 */
export function gateInputProblems(g: GateInput): string[] {
  const out: string[] = [];
  if (g.at !== undefined && g.at !== 'unknown' && !(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{8,15}Z$/.test(g.at) && !Number.isNaN(Date.parse(g.at)))) out.push('--at must be an ISO time (UTC) or unknown');
  if (g.tier !== undefined && !['low', 'medium', 'high'].includes(g.tier)) out.push('--tier must be low, medium or high');
  if (g.code !== undefined && g.code !== 'unknown' && !/^[0-9a-f]{64}$/.test(g.code)) out.push('--code must be a CODE SIG or unknown');
  if (g.stage !== undefined && !(STAGES as readonly string[]).includes(g.stage)) out.push('--stage must be a stage name');
  if (g.deployed !== undefined && !/^[0-9a-f]{40}$/.test(g.deployed)) out.push('--deployed must be a commit');
  if (g.id !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(g.id)) out.push('--id must be a change id');
  return out;
}

/** Posts the gate comment unless its marker is already there; 'posted' or 'skipped'. Reads that fail throw. */
export async function postGate(gh: GateClient, g: GateInput, warn: (m: string) => void = () => undefined): Promise<'posted' | 'skipped'> {
  const comments = await gh.issueComments(g.pr);
  const bodies = comments.map((c) => c.body);
  /** zforge's own comments, oldest first. */
  const own = (): string[] => comments.filter((c) => isZforge(c, g.who ?? {})).map((c) => c.body);
  const has = (...parts: string[]): boolean => bodies.some((b) => parts.every((p) => b.includes(p)));
  const post = async (text: string): Promise<'posted'> => {
    await gh.comment(g.pr, withMentions(text, g.requesters));
    return 'posted';
  };
  /**
   * Asks the requester for a review (never the pull request's author, M10). A failed read or request is tried once more
   * at once; when it still fails the comment is posted anyway with a line saying so (p1), so a request that keeps
   * failing never holds the review-ready comment back. Returns that line, or ''.
   */
  const askReview = async (): Promise<string> => {
    if (valid(g.requesters).length === 0) return '';
    const twice = async <T>(f: () => Promise<T>): Promise<T> => f().catch(() => f());
    let author = '';
    try {
      author = (await twice(() => gh.prAuthor(g.pr))).toLowerCase();
    } catch {
      warn('the pull request author could not be read; nobody is asked for a review');
      return `\nzforge could not ask ${valid(g.requesters).join(', ')} for a review (the pull request could not be read): ask by hand.`;
    }
    // Never the pull request's author (M10): GitHub refuses it, and a local run opens the pull request as the member.
    const who = valid(g.requesters).filter((l) => l.toLowerCase() !== author);
    if (who.length === 0) return '';
    try {
      await twice(() => gh.requestReviewers(g.pr, who));
      return '';
    } catch {
      warn('could not request a review from the requester');
      return `\nzforge could not request a review from ${who.join(', ')}: ask by hand.`;
    }
  };
  /** A person's /zforge that would be answered by nothing: said once per code and reason (`why`) what is awaited. */
  const stillWaits = async (why: string, head: string, todo: string): Promise<'posted' | 'skipped'> => {
    const mark = `<!-- zforge:review-awaited ${g.code ?? 'unknown'} ${why} -->`;
    return g.asked !== true || has(mark) ? 'skipped' : post(`${mark}\n${head}\n\n${box('IMPORTANT', todo)}`);
  };
  switch (g.kind) {
    case 'spec-question': {
      const key = `<!-- zforge:spec-question ${g.at ?? 'unknown'} -->`;
      // Once per set of open questions too: an edit that leaves them open moves the text's time and asks nothing new.
      // Only zforge's newest word on the spec counts, so a question that comes back is asked again.
      const newest = own().filter((b) => /^<!-- zforge:spec-(?:ready|question) /.test(b)).pop();
      const same = holding(g.doc).length > 0 && newest !== undefined && newest.startsWith('<!-- zforge:spec-question ') && newest.includes(questionAsks(g));
      // A label added after the comment is said once per label event, as an approval that does not count is.
      const held = g.labelOn === true ? `<!-- zforge:approval-held spec ${g.labelAt ?? 'unknown'} -->` : '';
      if (has(key) || same) {
        // A new text that asks the same (a redraft or an edit), or a person's /zforge: said once per text.
        const still = `<!-- zforge:spec-still-open ${g.at ?? 'unknown'} -->`;
        if ((g.asked === true || !has(key)) && !has(still)) {
          return post(`${still}\n${held === '' || has(held) ? '' : `${held}\n`}${stillOpenText(g)}`);
        }
        if (held === '' || has(held)) return 'skipped';
        await gh.comment(g.pr, [`${held}\n**That approval does not count.**`, box('IMPORTANT', '**Your turn: answer the question first.** The zforge comment above says how.'), LABEL_HELD].join('\n\n'));
        return 'posted';
      }
      if (valid(g.requesters).length > 0) await gh.addAssignees(g.pr, valid(g.requesters)).catch(() => warn('could not assign the pull request to the requester'));
      return post(`${key}\n${held === '' ? '' : `${held}\n`}${questionText(g)}`);
    }
    case 'spec-ready':
    case 'plan-ready': {
      const doc = g.kind === 'spec-ready' ? 'spec' : 'plan';
      const key = `<!-- zforge:${g.kind} ${g.at ?? 'unknown'} -->`;
      // An approval settles the questions this comment shows, so one that cannot show them is not posted: the next run does.
      if (doc === 'spec' && (g.specQuestions?.count ?? 0) > 0 && openQuestionList(g.doc ?? '').length !== g.specQuestions!.count) {
        warn('the questions of the spec could not be read; the spec-ready comment waits for the next run');
        return 'skipped';
      }
      // Once per label event, also when the ready comment is there already. No mentions: nobody is asked to act by name.
      const ignored = async (): Promise<'posted' | 'skipped'> => {
        if (g.approvers === undefined || g.notCounted === undefined) return 'skipped';
        const { actor, at } = g.notCounted;
        const mark = `<!-- zforge:approval-not-counted ${doc} ${at ?? 'unknown'} -->`;
        if (has(mark)) return 'skipped';
        const by = isBotLogin(actor) ? 'a bot' : LOGIN_RE.test(actor) ? actor : 'somebody whose login zforge does not accept';
        await gh.comment(g.pr, [
          `${mark}\n**That approval does not count.**`,
          box('IMPORTANT', `**Your turn: a reviewer who agrees removes the label \`zforge:${doc}-approved\` and adds it again.**`),
          `The label was added by ${by}. Here only ${approverWords(g.approvers)} approves the ${doc} (the setting \`approvals.reviewersOnly\`).`,
        ].join('\n\n'));
        return 'posted';
      };
      // `at` is the commit date, so the comment is posted once. A label that this date would let count, on a text that
      // reached GitHub later, is said once per label event, also when the ready comment is there.
      const lost = g.oldLabel === true && Date.parse(g.labelAt ?? '') > Date.parse(g.at ?? '')
        ? `<!-- zforge:approval-too-old ${doc} ${g.labelAt} -->` : '';
      if (has(key) && (lost === '' || has(lost))) return ignored();
      // The first time for the spec, the pull request is assigned to the requester (both modes: a local run opens it).
      if (doc === 'spec' && valid(g.requesters).length > 0) await gh.addAssignees(g.pr, valid(g.requesters)).catch(() => warn('could not assign the pull request to the requester'));
      await post(`${key}\n${lost === '' ? '' : `${lost}\n`}${readyText(g, doc)}`);
      await ignored();
      return 'posted';
    }
    case 'review-ready': {
      const key = reviewKey(g.code ?? 'unknown');
      if (has(key)) return 'skipped';
      const failed = (await askReview()).trim();
      const line = g.mergeLine === true
        ? 'Comment `/zforge merge` and zforge merges it in its turn, tested with everything merged before it; you can also merge it yourself, but a change that has its turn in the line at that moment is then tested again from the start.'
        : "Merge it with GitHub's merge button.";
      const deployedOlder = g.deployed === undefined ? '' : `**The deployed code is older.** Commit ${g.deployed.slice(0, 12)} was deployed, and the code changed after that (a fix, or a merge of the main branch). A change deploys once, so the code checked here is not deployed. If a fix made after the deploy must be deployed, open a follow-up ticket.`;
      const merge = g.stage === 'done' && !(g.mergeLine === true && g.inTurn === true);
      const head = g.stage === 'done' && g.mergeLine === true && g.inTurn === true
        ? '**The change is built and its checks passed.** It is in the merge line, and zforge goes on by itself. You need not comment again, unless a zforge comment below says it was not merged.'
        : g.stage === 'deploy' ? '**The change is built and its checks passed.** It is ready for review. zforge deploys it next.'
          : g.stage === 'await-deploy-approval' ? '**The change is built and its checks passed.** It is ready for review. The deploy waits for its approval: see the comment that follows.'
            : '**The change is built and its checks passed.**';
      const skipped = skippedLine(g.road, { after: g.aiReview === false ? 'The tests ran.' : 'The tests and the AI review ran.' });
      return post([
        `${key}\n${head}`,
        ...(skipped === null ? [] : [skipped]),
        ...(merge ? [box('IMPORTANT', `**Your turn: review and merge this change.** ${line}`)] : []),
        ...(g.stage === 'done' && deployedOlder !== '' ? [deployedOlder] : []),
        ...(g.accepted !== undefined ? [acceptedText(g.accepted)] : g.overridden === true ? ['⚠️ **The AI review did not approve this code.** A person overrode it with the label `zforge:ai-review-override` (the history of this pull request shows who), so its open findings still stand. They are in its last comment.'] : []),
        ...(failed === '' ? [] : [failed]),
        ...(g.stage !== 'done' || g.checksOn === undefined ? [] : [requiredChecksNote(g.checksOn)]),
        `<sub>Checked code: \`${g.code ?? 'unknown'}\`</sub>`,
      ].join('\n\n'));
    }
    case 'await-review': {
      const asking = (g.changes ?? []).filter((l) => LOGIN_RE.test(l));
      if (asking.length > 0) {
        // F12: said once for this code and these people.
        const mark = `<!-- zforge:deploy-held ${g.code ?? 'unknown'} ${asking.join(',')} -->`;
        const who = asking.map((l) => `\`${l}\``).join(', ');
        const asks = `${who} ${asking.length === 1 ? 'requests' : 'request'} changes`;
        if (has(mark)) return stillWaits(asking.join(','), `**Nothing moved: ${asks}, and that is still open.**`, '**Your turn: after that review is approved or dismissed, comment `/zforge` again.**');
        return post([
          `<!-- zforge:await-review -->\n${mark}\n**zforge holds the deploy: ${asks}.**`,
          box('IMPORTANT', `**Your turn: after ${asking.length === 1 ? 'that review is' : 'those reviews are'} dismissed or replaced by an approval, comment \`/zforge\`.**`),
          'Nothing is deployed until then. To have the points worked on, comment `/zforge fix`.',
        ].join('\n\n'));
      }
      // Every configured reviewer (n4), in requests of at most REVIEW_REQUEST_MAX logins each.
      const reviewers = [...new Set((g.reviewers ?? []).filter((l) => LOGIN_RE.test(l)))];
      for (let k = 0; k < reviewers.length; k += REVIEW_REQUEST_MAX) {
        await gh.requestReviewers(g.pr, reviewers.slice(k, k + REVIEW_REQUEST_MAX)).catch(() => warn('could not request reviewers'));
      }
      const key = reviewKey(g.code ?? 'unknown');
      const first = !has('<!-- zforge:await-review -->');
      // Said once per lost approval and code, also when this code's wait was announced before.
      const lostMark = g.lost === undefined ? '' : `<!-- zforge:approval-lost ${g.lost.at} ${g.code ?? 'unknown'} -->`;
      if (!first && has(key) && (lostMark === '' || has(lostMark))) {
        return stillWaits('approval', `**Nothing moved: this high-risk change still waits for the approval of a configured reviewer** (${reviewers.join(', ')}).`, '**Your turn: after that reviewer has approved this pull request, comment `/zforge` again.**');
      }
      const failed = (await askReview()).trim();
      const tail = [...(failed === '' ? [] : [failed]), `<sub>Checked code: \`${g.code ?? 'unknown'}\`</sub>`];
      const lost = g.lost === undefined ? [] : [`The approval of \`${g.lost.login}\` no longer counts: ${g.lost.dismissed
        ? 'the review was dismissed'
        : 'it was given on other code (somebody pushed, or the default branch was merged in), or before the AI reviewer last passed the change'}.${g.mergeLine === true ? ' A change in the merge line goes back to it by itself after the new approval. After a push by a person, comment `/zforge merge` again.' : ''}`];
      const marks = lostMark === '' ? key : `${key}\n${lostMark}`;
      if (!first) {
        return post([
          `${marks}\n**${g.lost === undefined ? 'The change was verified again' : 'An approval no longer counts'}.**`,
          box('IMPORTANT', `**Your turn: approve ${g.lost === undefined ? 'the new code' : 'again'}.** A configured reviewer${g.lost === undefined ? '' : ` (${reviewers.join(', ')})`} approves this pull request again, then comment \`/zforge\`.`),
          ...lost,
          ...tail,
        ].join('\n\n'));
      }
      const step = g.deployApproval === 'label'
        ? 'A person with write access adds the label `zforge:deploy-approved`, and zforge goes on by itself. It counts only when added after the current code was verified: a label added before that must be removed and added again.'
        : 'Approve the protected environment for the deploy.';
      return post([
        `<!-- zforge:await-review -->\n${marks}\n### Ready for review: high-risk change`,
        box('IMPORTANT', [
          '**Your turn: three steps, in this order.**',
          `1. A configured reviewer (${reviewers.join(', ')}) approves this pull request.`,
          '2. Comment `/zforge`, so zforge goes on.',
          `3. ${step}`,
        ].join('\n')),
        "An approval counts only for the code it was given on. Any new code push needs a new approval. zforge's own commits that only save records do not.",
        ...lost,
        ...tail,
      ].join('\n\n'));
    }
    case 'deploy-approval': {
      const code = /^[0-9a-f]{64}$/.test(g.code ?? '') ? g.code! : 'unknown';
      const since = g.since !== undefined && /^[0-9A-Za-z:.+-]{1,40}$/.test(g.since) ? g.since : undefined;
      // The hidden marker says which code and time were asked for; comments of 2.x said it in their text only.
      const key = `<!-- zforge:deploy-approval ${code} ${since ?? 'unknown'} -->`;
      const before = since === undefined ? `code ${code}, verification time unknown)` : `code ${code}, approvals after ${since})`;
      if (has('<!-- zforge:await-deploy-approval -->', key) || has('<!-- zforge:await-deploy-approval -->', before)) return 'skipped';
      const id = g.id ?? 'the change';
      const text = since === undefined
        // No verification time: no approval can count (fail closed), so the label is not asked for.
        ? stopText({
          why: 'it could not read when this code was verified',
          todo: `comment \`/zforge\` to read it again. Adding \`zforge:deploy-approved\` does not help yet. If this happens again, check the workflow logs and the commit dates on the branch \`zforge/${id}\`.`,
          more: `Until then no deploy approval can count, and nothing will be deployed.\n\n<sub>Checked code: \`${code}\`</sub>`,
        })
        : [
          '**The change is verified and waits to be deployed.**',
          box('IMPORTANT', '**Your turn: allow the deploy.** Add the label `zforge:deploy-approved`. zforge then deploys by itself.'),
          'A person with write access adds it. It counts only when given after this verification: if the label is already on this pull request, it is too old, so remove it and add it again.',
          `<sub>Checked code: \`${code}\`. Approvals count after ${since}.</sub>`,
        ].join('\n\n');
      return post(`<!-- zforge:await-deploy-approval -->\n${key}\n${text}`);
    }
    case 'deploy-wait': {
      const key = `<!-- zforge:deploy-wait ${g.code ?? 'unknown'} -->`;
      if (has(key)) return 'skipped';
      const name = `"${inert(g.environment ?? '', g.secrets ?? [], 100)}"`;
      const where = `${g.run ?? 'the newest zforge run in the Actions tab'}`;
      const text = g.deployApproval === 'label'
        ? [`**The deploy job runs next,** in ${where}.`, `If the GitHub environment ${name} has required reviewers, it waits there until one of them approves it ("Review deployments").`]
        : ['**The deploy waits for its approval.**', box('IMPORTANT', `**Your turn: a required reviewer of the GitHub environment ${name} approves the deploy.** Open ${where} and choose "Review deployments".`)];
      return post([
        `${key}\n${text[0]}`, text[1]!,
        'While a deploy request is open, runs for newer pushes to this change wait behind it: rejecting it frees them. If that run has ended, look for the newest zforge run in the Actions tab.',
      ].join('\n\n'));
    }
    case 'scan': {
      if (g.scan === undefined && g.unscanned !== true) return 'skipped';
      const { mark, text } = waitComment(g.scan ?? null, g.scanModes ?? { secrets: 'stop', packages: 'stop' }, g.secrets ?? [], g.unscanned === true);
      const failed = g.scan?.failed != null || g.scan?.packages?.failed != null;
      // A scan that could not run, or is missing, is said again to a person who asks.
      return has(mark) && !(g.asked === true && (g.unscanned === true || failed)) ? 'skipped' : post(text);
    }
    case 'checks': {
      if (g.checks === undefined && g.unchecked !== true) return 'skipped';
      const { mark, text, again } = checksWaitText(g.checks ?? null, { secrets: g.secrets ?? [], unchecked: g.unchecked === true });
      // Only the newest one counts: after lists A, B and A again, the comment with B's id must not be the last word.
      const newest = own().filter((b) => b.startsWith('<!-- zforge:await-checks ')).at(-1);
      return newest?.startsWith(mark) === true && !(g.asked === true && again) ? 'skipped' : post(text);
    }
    case 'ci': {
      const ci = g.ci;
      // Green on the re-read (the checks finished while the run was ending): nothing to say, nothing to wait for.
      if (ci === undefined || ci.state === 'green') return 'skipped';
      const code = /^[0-9a-f]{64}$/.test(g.code ?? '') ? g.code! : 'unknown';
      const names = (list: readonly CiCheck[]): string => list.map((c) => inert(c.name, g.secrets ?? [], 120)).join(', ');
      let kind: string;
      let text: string;
      /** A bold line, the box for what the reader does, then the rest. */
      const ask = (head: string, todo: string, ...more: string[]): string => [head, box('IMPORTANT', todo), ...more].join('\n\n');
      if (ci.noCommits === true) {
        kind = 'no-commits';
        text = ask('**The change is verified, but no check of yours can count yet.**', '**Your turn: comment `/zforge`.** zforge then looks at the commits again.', 'No commit of this pull request carries the verified code.');
      } else if (ci.state === 'unknown') {
        kind = 'unreadable';
        text = stopText({
          why: 'it could not read which checks your branch requires',
          todo: 'set `ci.requiredChecks` in `zforge.yaml` on the default branch to the names of those checks. Then comment `/zforge`.',
          more: '`ci.enabled` is on. The job token may not be allowed to read the branch rules.',
        });
      } else if (ci.state === 'failed') {
        const list = `Failed checks: ${ci.checks.filter((c) => c.result === 'fail').map((c) => `${inert(c.name, g.secrets ?? [], 120)}: ${inert(c.conclusion, g.secrets ?? [], 40)}`).join('; ')}`;
        const round = ci.rounds + 1;
        if (ci.noTime === true && !ci.local && ci.rounds < CI_FIX_ROUNDS) {
          kind = 'fix-later';
          text = ask('**Your CI failed on the verified code.**', `**Your turn: comment \`/zforge\`.** The next run starts fix round ${round} of ${CI_FIX_ROUNDS}.`, list, 'This run had too little time left to fix it, and no fix round was used up.');
        } else if (!ci.local && ci.rounds < CI_FIX_ROUNDS) {
          kind = `fix-${round}`;
          text = [`**Your CI failed on the verified code.** zforge's builder now tries to fix it (round ${round} of ${CI_FIX_ROUNDS}). Nothing is needed from you.`, list, 'The builder gets the check names, results and annotations, not the logs.'].join('\n\n');
        } else {
          kind = 'failed';
          text = stopText({
            why: 'your CI failed on the verified code, and zforge will not try again by itself',
            todo: 'comment `/zforge fix` and say what to do, or push a fix.',
            more: `${list}\n\nRunning the check again on the same commit does not clear it: a new commit is needed. A commit whose subject starts \`zforge: \` or \`format: \`, or that has a \`Zforge-*\` line, counts as zforge's and does not clear it either.`,
          });
        }
      } else if (ci.state === 'pending') {
        kind = 'running';
        text = ask('**Waiting for your own CI.**', '**Your turn: comment `/zforge` when the checks below have finished.**', `The required checks ${names(ci.checks.filter((c) => c.result !== 'pass'))} have not finished (zforge's run waits at most ${ci.waitMinutes} minutes for them).`);
      } else {
        kind = 'not-started';
        text = ask(
          '**Waiting for your own CI: some required checks have not started on this code.**',
          `**Your turn: start your checks.** zforge's pushes do not start GitHub Actions workflows. Push an empty commit to this branch, or close and reopen the pull request ([how](${DOCS}/guides/your-ci.md#start-your-checks)).`,
          `Not started: ${names(ci.checks.filter((c) => c.result === 'missing'))}`,
          'The run that your push starts reads the checks. If your CI is another system, comment `/zforge` when it has finished.',
          'A check whose workflow runs only for certain paths never starts when the change touches none of them: leave such a check out of `ci.requiredChecks`.',
        );
      }
      const key = `<!-- zforge:await-ci ${code} ${kind} -->`;
      if (has(key)) return 'skipped';
      return post(`${key}\n${text}`);
    }
    case 'road-stop': {
      if (g.road === undefined || !/^[0-9a-f]{64}$/.test(g.code ?? '')) return 'skipped';
      // Again when zforge spoke of other code since: the newest comment is the one that a person reads.
      if (own().filter((b) => b.includes('<!-- zforge:road-stop ')).pop()?.includes(roadStopMarker(g.code!, g.road.why))) return 'skipped';
      return post(roadStopText({ road: g.road, code: g.code!, local: g.local === true, id: g.id, approvers: g.approvers }));
    }
    case 'road-ignored': {
      const said = own();
      const text = roadIgnoredText(g.road, g.planned === true);
      if (text !== null) return said.some((b) => b.includes(ROAD_IGNORED)) ? 'skipped' : post(text);
      // The label came after "spec ready" and counts all the same: the approver has not heard of the short road.
      const taken = roadTakenText(g.road);
      const ready = said.filter((b) => b.includes('<!-- zforge:spec-ready ')).pop();
      if (taken === null || ready === undefined || ready.includes(taken.line)) return 'skipped';
      return said.some((b) => b.includes(ROAD_TAKEN)) ? 'skipped' : post(taken.text);
    }
    case 'road-accepted': {
      // Once per code: a comment whose record was lost to a push is not the acceptance of the code after it.
      if (!/^[0-9a-f]{64}$/.test(g.code ?? '')) throw new Error('the acceptance names no code');
      return comments.some((c) => isGateRecord(c) && isRoadAccepted(c.body, g.code!)) ? 'skipped' : post(roadAcceptedText(g.code!));
    }
    case 'ticket-changed': {
      // Once per recorded ticket: the marker (first line) holds its signature, so a failed post is retried (n2).
      const text = g.text ?? '';
      const key = text.split('\n')[0]!;
      if (!/^<!-- zforge:ticket-changed [0-9a-f]{64} -->$/.test(key)) throw new Error('the ticket-changed notice has no marker');
      if (has(key)) return 'skipped';
      return post(text);
    }
  }
}

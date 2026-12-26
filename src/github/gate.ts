/**
 * zforge's gate comments (`zforge gate`): spec and plan ready, review ready, the high-tier human steps, the deploy
 * approval and the changed ticket. Built here, not in the workflow's shell, so zforge text and the requester's
 * mentions cannot be mixed up (S1) and the rendered workflow stays small. Every comment is zforge text plus, last, the
 * requester's logins (matched against LOGIN_RE again, at most PEOPLE_MAX). A marker in the comment makes each one once
 * per document, code or ticket; the CI agent posts as the same bot and could pre-post a marker: that silences a notice
 * only, never a gate (docs/workflow.md, limits).
 */
import { APPROVER_ROLES, approvalsFromEvents, isBotLogin, latestDecisive, limitApprovals, type IssueComment, type LabelEvent, type Review } from './client.js';
import { approverWords, capital } from '../config/schema.js';
import { DOCS } from '../docs-url.js';
import { LOGIN_RE, PEOPLE_MAX } from './ticket.js';
import { STAGES } from '../gates/gates.js';
import { openQuestionCount, sectionOf } from '../evidence/document.js';
import { defang, sliceSafe, unmention } from '../cli/pr-body.js';
import { scrubSecrets } from '../evidence/scrub.js';
import { inert } from '../checks/results.js';
import { CI_FIX_ROUNDS, type CiCheck, type CiState } from '../checks/state.js';
import { requiredChecksNote } from './required-checks-note.js';

export interface GateClient {
  issueComments(pr: number): Promise<IssueComment[]>;
  comment(pr: number, body: string): Promise<void>;
  addAssignees(pr: number, logins: string[]): Promise<void>;
  requestReviewers(pr: number, logins: string[]): Promise<void>;
  prAuthor(pr: number): Promise<string>;
}

export type GateKind = 'spec-ready' | 'plan-ready' | 'review-ready' | 'await-review' | 'deploy-approval' | 'deploy-wait' | 'ticket-changed' | 'ci';
export const GATE_KINDS: readonly GateKind[] = ['spec-ready', 'plan-ready', 'review-ready', 'await-review', 'deploy-approval', 'deploy-wait', 'ticket-changed', 'ci'];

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
  /** spec-ready / plan-ready: the document's trusted time. */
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
  /** review-ready: the default branch, when it requires status checks that zforge's push starts none of (W72). */
  checksOn?: string;
  /** review-ready at done: the merge line is on, so the comment names `/zforge merge`. */
  mergeLine?: boolean;
  /** review-ready during the change's turn in the merge line: its request counts, so none is asked for. */
  inTurn?: boolean;
  /** spec-ready / plan-ready with approvals.reviewersOnly: who alone approves; and the label that does not count. */
  approvers?: string[];
  notCounted?: NotCounted;
  /** spec-ready, plan-ready: the gate label is on and was added before the document's time (`at`). */
  oldLabel?: boolean;
  /** await-review: the configured reviewers; and the deploy approval mode. */
  reviewers?: string[];
  deployApproval?: 'environment' | 'label';
  /** await-review: who requests changes (F12); the comment then says only that. */
  changes?: string[];
  /** await-review: a reviewer approved before, and that approval does not count now (lostApproval). */
  lost?: LostApproval;
  /** deploy-approval: the time an approval must post-date (facts' deployUpdatedAt), when known. */
  since?: string;
  /** ticket-changed: the comment's text (changedComment). */
  text?: string;
  id?: string;
  /** spec-ready / plan-ready: the document's text, for its "Open questions" section (item 4, S2). */
  doc?: string;
  /** Values to scrub from quoted document text. */
  secrets?: string[];
  /** ci: what the trusted shell read again just now (`readCi`), the fix rounds used, the config's wait, and local mode. */
  ci?: { state: CiState; checks: CiCheck[]; rounds: number; waitMinutes: number; local: boolean; /** The run has too little job time left to start a fix round: the next run fixes. */ noTime?: boolean; /** No commit of the pull request carries the verified code: no check can count. */ noCommits?: boolean };
}

/**
 * Logins per review request: GitHub is taken to accept at most 15 requested reviewers on a pull request (not stated on the
 * REST docs page; to be seen on GitHub, batch B acceptance row WGB-9), so larger lists go in requests of this size.
 */
export const REVIEW_REQUEST_MAX = 15;

/** The open-questions quote: at most this many characters of the section. */
export const QUESTIONS_CAP = 2000;

/**
 * Item 4 (S2): the document's "Open questions" section for the spec- and plan-ready comments, as zforge-built text: the
 * agent's words scrubbed, defanged (no links, closing keywords or HTML: every `<` broken by a zero-width space, so no hidden marker), without
 * mentions, cut at QUESTIONS_CAP and fenced with a backtick run longer than any in it, so the quote cannot close the
 * block. '' when the document has no such section (a plan need not); a line saying there are none when it asks nothing.
 */
export function openQuestions(doc: string, kind: 'spec' | 'plan', secrets: string[] = []): string {
  const s = sectionOf(doc, 'Open questions');
  if (s === null) return '';
  if (s.empty || openQuestionCount(doc) === 0) return `Open questions in the ${kind}: none.`;
  // Inside the fence an entity prints as typed (b6): `<` is followed by a zero-width space instead of escaped, which
  // keeps it visible and still forges no hidden marker.
  const text = sliceSafe(unmention(defang(scrubSecrets(s.body.trim(), secrets))).replace(/&lt;/g, '<\u200b'), QUESTIONS_CAP);
  const cut = text.length < s.body.trim().length ? `\n(cut at ${QUESTIONS_CAP} characters; the full list is in the ${kind})` : '';
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `The ${kind} lists open questions: answer them on the pull request and comment \`/zforge revise\`, or approve if they can stay open.\n${fence}text\n${text}\n${fence}${cut}`;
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
  const bodies = (await gh.issueComments(g.pr)).map((c) => c.body);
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
  const stillWaits = async (why: string, what: string): Promise<'posted' | 'skipped'> => {
    const mark = `<!-- zforge:review-awaited ${g.code ?? 'unknown'} ${why} -->`;
    return g.asked !== true || has(mark) ? 'skipped' : post(`${mark}\nZforge: nothing moved. ${what}`);
  };
  switch (g.kind) {
    case 'spec-ready':
    case 'plan-ready': {
      const doc = g.kind === 'spec-ready' ? 'spec' : 'plan';
      const key = `<!-- zforge:${g.kind} ${g.at ?? 'unknown'} -->`;
      // Once per label event, also when the ready comment is there already. No mentions: nobody is asked to act by name.
      const ignored = async (): Promise<'posted' | 'skipped'> => {
        if (g.approvers === undefined || g.notCounted === undefined) return 'skipped';
        const { actor, at } = g.notCounted;
        const mark = `<!-- zforge:approval-not-counted ${doc} ${at ?? 'unknown'} -->`;
        if (has(mark)) return 'skipped';
        const by = isBotLogin(actor) ? 'a bot' : LOGIN_RE.test(actor) ? actor : 'somebody whose login zforge does not accept';
        await gh.comment(g.pr, `${mark}\nThe label zforge:${doc}-approved was added by ${by} and does not count: here only ${approverWords(g.approvers)} approves the ${doc} (approvals.reviewersOnly). A reviewer who agrees removes the label and adds it again.`);
        return 'posted';
      };
      if (has(key)) return ignored();
      // The first time for the spec, the pull request is assigned to the requester (both modes: a local run opens it).
      if (doc === 'spec' && valid(g.requesters).length > 0) await gh.addAssignees(g.pr, valid(g.requesters)).catch(() => warn('could not assign the pull request to the requester'));
      const q = g.doc === undefined ? '' : openQuestions(g.doc, doc, g.secrets);
      const old = g.oldLabel === true ? `\n\nThe label zforge:${doc}-approved is already on and does not count: it was added before ${doc}.md last changed (${g.at}). Remove it and add it again.` : '';
      await post(`${key}\n${doc === 'spec' ? 'Spec' : 'Plan'} drafted (tier ${g.tier ?? 'unknown'}). ${capital(approverWords(g.approvers))} approves it by adding the label zforge:${doc}-approved. Approve with the label, not with a pull request review: a review does not move zforge. To have it redrafted instead, comment \`/zforge revise\` with what to change.${old}${q === '' ? '' : `\n\n${q}`}`);
      await ignored();
      return 'posted';
    }
    case 'review-ready': {
      const key = reviewKey(g.code ?? 'unknown');
      if (has(key)) return 'skipped';
      const failed = await askReview();
      const next = g.stage === 'deploy' ? 'It is ready for review; the deploy job runs next.'
        : g.stage === 'await-deploy-approval' ? 'It is ready for review; the deploy waits for its approval (see the comment that follows).'
          : g.stage === 'done' && g.deployed !== undefined
            ? `It is ready for review and merge. The deployed code is older: commit ${g.deployed.slice(0, 12)} was deployed, and the code changed after that (a fix, or a merge of the default branch). A change deploys once, so the code verified here is not deployed. If a fix made after the deploy must be deployed, open a follow-up ticket.`
          : 'Nothing else waits on zforge: it is ready for review and merge.';
      const over = g.overridden === true ? ' The AI review did not approve this code: a person overrode it with the label zforge:ai-review-override (the history of this pull request shows who), so its open findings still stand. They are in its last comment.' : '';
      const line = g.stage !== 'done' || g.mergeLine !== true ? '' : g.inTurn === true
        ? ' You need not comment again: it is in the merge line, and zforge goes on with its turn.'
        : ' Comment `/zforge merge` and zforge merges it in its turn, tested with everything merged before it; you can also merge it yourself, but a change that has its turn in the line at that moment is then tested again from the start.';
      const checks = g.stage !== 'done' || g.checksOn === undefined ? '' : `\n\n${requiredChecksNote(g.checksOn)}`;
      return post(`${key}\nChange verified (code ${g.code ?? 'unknown'}). ${next}${line}${over}${failed}${checks}`);
    }
    case 'await-review': {
      const asking = (g.changes ?? []).filter((l) => LOGIN_RE.test(l));
      if (asking.length > 0) {
        // F12: said once for this code and these people.
        const mark = `<!-- zforge:deploy-held ${g.code ?? 'unknown'} ${asking.join(',')} -->`;
        const who = asking.map((l) => `\`${l}\``).join(', ');
        if (has(mark)) return stillWaits(asking.join(','), `${who} ${asking.length === 1 ? 'requests' : 'request'} changes, and that is still open. After the approval or dismissal of that review, comment \`/zforge\` again.`);
        return post(`<!-- zforge:await-review -->\n${mark}\nZforge holds the deploy: ${who} ${asking.length === 1 ? 'requests' : 'request'} changes. Nothing is deployed until ${asking.length === 1 ? 'that review is' : 'those reviews are'} dismissed or replaced by an approval; then comment \`/zforge\`. To have the points worked on, comment \`/zforge fix\`.`);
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
        return stillWaits('approval', `This high-risk change still waits for the approval of a configured reviewer (${reviewers.join(',')}) on this pull request. After it, comment \`/zforge\` again.`);
      }
      const failed = await askReview();
      const lost = g.lost === undefined ? '' : `${lostMark}\nThe approval of \`${g.lost.login}\` no longer counts: ${g.lost.dismissed
        ? 'the review was dismissed'
        : 'it was given on other code (somebody pushed, or the default branch was merged in), or before the AI reviewer last passed the change'}. To go on: a configured reviewer (${reviewers.join(',')}) approves this pull request again, then comment \`/zforge\`.${g.mergeLine === true ? ' A change in the merge line then goes back to it by itself; after a push by a person comment `/zforge merge` again.' : ''}`;
      if (!first) return post(`${key}\n${lost === '' ? `Change verified again (code ${g.code ?? 'unknown'}): a configured reviewer approves it again; then comment /zforge.` : lost}${failed}`);
      const step = g.deployApproval === 'label'
        ? 'a person with write access adds the label zforge:deploy-approved (zforge resumes on it; it counts only when added after the current code was verified, so a label added before that must be removed and added again)'
        : 'approve the protected environment for the deploy';
      return post(`<!-- zforge:await-review -->\n${key}\nHigh-risk change verified. Remaining human steps: (1) a configured reviewer (${reviewers.join(',')}) approves this pull request; (2) comment /zforge to resume; (3) ${step}. An approval counts only for the code it was given on: any new code push needs a new approval (evidence-only zforge commits do not).${lost === '' ? '' : `\n\n${lost}`}${failed}`);
    }
    case 'deploy-approval': {
      const code = /^[0-9a-f]{64}$/.test(g.code ?? '') ? g.code! : 'unknown';
      const since = g.since !== undefined && /^[0-9A-Za-z:.+-]{1,40}$/.test(g.since) ? g.since : undefined;
      const key = since === undefined ? `code ${code}, verification time unknown)` : `code ${code}, approvals after ${since})`;
      if (has('<!-- zforge:await-deploy-approval -->', key)) return 'skipped';
      const text = since === undefined
        // No verification time: no approval can count (fail closed), so the label is not asked for.
        ? `Change verified (${key}, but the time of that verification could not be read from zforge/${g.id ?? 'the change'}, so no deploy approval can count and nothing will be deployed. Adding zforge:deploy-approved does not help yet: comment /zforge to read it again, and if this persists check the workflow logs and the commit dates on that branch.`
        : `Change verified (${key}. Remaining human step: a person with write access adds the label zforge:deploy-approved (zforge resumes on it). An approval counts only when it was given after this verification: if the label is already on this pull request it is stale, so remove it and add it again.`;
      return post(`<!-- zforge:await-deploy-approval -->\n${text}`);
    }
    case 'deploy-wait': {
      const key = `<!-- zforge:deploy-wait ${g.code ?? 'unknown'} -->`;
      if (has(key)) return 'skipped';
      const name = `"${inert(g.environment ?? '', g.secrets ?? [], 100)}"`;
      const where = `${g.run ?? 'the newest zforge run in the Actions tab'}`;
      const text = g.deployApproval === 'label'
        ? `The deploy job runs next, in ${where}. If the GitHub environment ${name} has required reviewers, it waits there until one of them approves it ("Review deployments").`
        : `The deploy waits until a required reviewer of the GitHub environment ${name} approves it: open ${where} and choose "Review deployments".`;
      return post(`${key}\n${text} While a deploy request is open, runs for newer pushes to this change wait behind it: rejecting it frees them. If that run has ended, look for the newest zforge run in the Actions tab.`);
    }
    case 'ci': {
      const ci = g.ci;
      // Green on the re-read (the checks finished while the run was ending): nothing to say, nothing to wait for.
      if (ci === undefined || ci.state === 'green') return 'skipped';
      const code = /^[0-9a-f]{64}$/.test(g.code ?? '') ? g.code! : 'unknown';
      const names = (list: readonly CiCheck[]): string => list.map((c) => inert(c.name, g.secrets ?? [], 120)).join(', ');
      let kind: string;
      let text: string;
      if (ci.noCommits === true) {
        kind = 'no-commits';
        text = 'Verified, but no commit of this pull request carries the verified code, so no check can count; comment `/zforge` and zforge looks at the commits again.';
      } else if (ci.state === 'unknown') {
        kind = 'unreadable';
        text = '`ci.enabled` is on, but the required checks could not be read. Set `ci.requiredChecks` in `zforge.yaml` to the names your branch requires (the job token may not be allowed to read the branch rules). Then comment `/zforge`.';
      } else if (ci.state === 'failed') {
        const list = ci.checks.filter((c) => c.result === 'fail').map((c) => `${inert(c.name, g.secrets ?? [], 120)}: ${inert(c.conclusion, g.secrets ?? [], 40)}`).join('; ');
        const round = ci.rounds + 1;
        if (ci.noTime === true && !ci.local && ci.rounds < CI_FIX_ROUNDS) {
          kind = 'fix-later';
          text = `Your CI failed on the verified code: ${list}. This run has too little time left to fix it, and no fix round was spent. Comment \`/zforge\`: the next run starts fix round ${round} of ${CI_FIX_ROUNDS}.`;
        } else if (!ci.local && ci.rounds < CI_FIX_ROUNDS) {
          kind = `fix-${round}`;
          text = `Your CI failed on the verified code: ${list}. The builder gets fix round ${round} of ${CI_FIX_ROUNDS} with the check names, results and annotations (no logs).`;
        } else {
          kind = 'failed';
          text = `Your CI failed on the verified code: ${list}. zforge does not try again by itself. A person decides: comment \`/zforge fix <what to do>\`, or push a fix (re-running the check on the same commit does not clear it; a new commit is needed). A commit whose subject starts \`zforge: \` or \`format: \`, or that has a \`Zforge-*\` line, counts as zforge's and does not clear it either.`;
        }
      } else if (ci.state === 'pending') {
        kind = 'running';
        text = `The required checks ${names(ci.checks.filter((c) => c.result !== 'pass'))} have not finished (zforge's run waits at most ${ci.waitMinutes} minutes for them). Comment \`/zforge\` when they have finished.`;
      } else {
        kind = 'not-started';
        text = `Verified. Waiting for your own CI: the required checks ${names(ci.checks.filter((c) => c.result === 'missing'))} have not started on this code. zforge's pushes do not start GitHub Actions workflows: push an empty commit to this branch, or close and reopen the pull request (${DOCS}/guides/your-ci.md#start-your-checks); the run that push starts reads the checks. If your CI is another system, comment \`/zforge\` when it has finished. A check whose workflow runs only for certain paths never starts when the change touches none of them: leave such a check out of \`ci.requiredChecks\`.`;
      }
      const key = `<!-- zforge:await-ci ${code} ${kind} -->`;
      if (has(key)) return 'skipped';
      return post(`${key}\n${text}`);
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

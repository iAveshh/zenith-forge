/**
 * What the approval of a spec settles (documentation standard 3): a person who approves has answered each open question
 * with a default that they were shown. Trusted: only numbers, a login, times and booleans come out. Fail closed: what
 * cannot be read, was not shown whole, or has no form is not settled, and the reviewer asks as before.
 */
import { specPlanApprovers, type Tier, type ZforgeConfig } from '../config/schema.js';
import { shownQuestions } from '../evidence/document.js';
import { scrubSecrets } from '../evidence/scrub.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { approvalsFromEvents, type GithubClient, type IssueComment, type ReviewComment } from '../github/client.js';
import { saidInWindow, type ReviewBody } from '../github/command.js';
import { identityOf, isZforge, WORKFLOW_BOT } from '../github/identity.js';
import { LOGIN_RE } from '../github/ticket.js';
import { authorisedOrThrow } from '../road/road.js';
import { countingApprovals, requiredGates, type RunFacts, type SpecQuestions } from './gates.js';

export type SpecApprovalClient = Pick<GithubClient, 'labelEvents' | 'permission'> & {
  issueComments(n: number): Promise<IssueComment[]>;
  permissionStrict?(login: string): Promise<string | null>;
  listReviewComments(pr: number): Promise<ReviewComment[]>;
  reviewBodies(pr: number): Promise<ReviewBody[]>;
};

/** The marker of the "Spec ready" comment, with the time of the text it showed (postGate). */
const READY = /^<!-- zforge:spec-ready (\S+) -->/;

/**
 * `questions` with `approved` and `settled` filled. `specAt`: when this text reached GitHub (a commit date can be set
 * back); `specWrittenAt`: when it was written, the marker of its "Spec ready" comment. Neither raised by a revocation.
 * Never throws: a failed read settles nothing, with a warning.
 */
export async function settleQuestions(o: {
  spec: string; questions: SpecQuestions; facts: RunFacts; config: ZforgeConfig; tier: Tier; gh: SpecApprovalClient; pr: number; issue?: number | undefined;
  specAt?: string | undefined; specWrittenAt?: string | undefined; warn?: ((m: string) => void) | undefined;
}): Promise<SpecQuestions> {
  const { gh, pr, specAt, specWrittenAt } = o;
  const none = o.questions;
  const gates = requiredGates(o.config, o.tier);
  // Once deployed nothing is left that an approval could answer, so nothing is read for it.
  if (o.facts.deployed || !gates.includes('spec') || none.needsAnswer.length > 0 || specAt === undefined || specWrittenAt === undefined) return none;
  const warn = o.warn ?? ((m: string): void => void process.stderr.write(`::warning::${m}\n`));
  const failed = (e: unknown): void => warn(`what the approval of the spec settles could not be read (${(e as Error).message.split('\n', 1)[0]}); nothing counts as settled`);
  const permission = (login: string): Promise<string | null> => (gh.permissionStrict === undefined ? gh.permission(login) : gh.permissionStrict(login));
  let approved: NonNullable<SpecQuestions['approved']>;
  try {
    const events = approvalsFromEvents(await gh.labelEvents(pr));
    const counting = async (gate: 'spec' | 'plan') =>
      (await authorisedOrThrow(countingApprovals(gate, events, [WORKFLOW_BOT], o.facts), permission, specPlanApprovers(o.config)))[0];
    const a = await counting('spec');
    if (a?.at === undefined || !LOGIN_RE.test(a.actor)) return none;
    // Where the words end: the plan approval (where none is asked, the plan), without a plan the verification of the current code.
    const end = !o.facts.planDrafted ? o.facts.deployUpdatedAt : gates.includes('plan') ? (await counting('plan'))?.at : o.facts.planWrittenAt;
    const until = Math.max(Date.parse(a.at), end === undefined ? Date.now() : Date.parse(end));
    // `words` stays true until the texts were read.
    approved = { by: a.actor, at: new Date(a.at).toISOString(), since: new Date(specWrittenAt).toISOString(), until: new Date(until).toISOString(), words: true };
  } catch (e) {
    failed(e);
    return none;
  }
  const unread: SpecQuestions = { ...none, approved, settled: [] };
  const who = identityOf(o.config);
  // The comment scrubs secrets, so a question that holds one was not shown as it is written.
  const secrets = secretValuesFrom();
  const defaults = shownQuestions(o.spec).filter((q) => q.form === 'default' && scrubSecrets(q.text, secrets) === q.text).map((q) => q.n);
  if (defaults.length === 0) return unread;
  try {
    const comments = await gh.issueComments(pr);
    // The comment of this very text, posted after the text was there and before the approval.
    const shown = comments.some((c) => {
      const marked = isZforge(c, who) ? READY.exec(c.body)?.[1] : undefined;
      return marked !== undefined && Date.parse(marked) === Date.parse(specWrittenAt) && Date.parse(c.at) >= Date.parse(specAt) && Date.parse(c.at) <= Date.parse(approved.at);
    });
    if (!shown) return unread;
    const words = await saidInWindow({
      comments, issueComments: o.issue === undefined ? [] : await gh.issueComments(o.issue),
      reviewComments: await gh.listReviewComments(pr), reviews: await gh.reviewBodies(pr),
    }, { since: approved.since, until: approved.until }, permission, who);
    return { ...none, approved: { ...approved, words }, settled: defaults };
  } catch (e) {
    failed(e);
    return unread;
  }
}

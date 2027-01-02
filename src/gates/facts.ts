import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { specPlanApprovers, type ZforgeConfig, type Tier } from '../config/schema.js';
import { checkDocument, docOpts, questionFacts } from '../evidence/document.js';
import { folderDocStandard, type EvidenceFolder } from '../evidence/folder.js';
import { verifyEvidence } from '../evidence/verify.js';
import { CHECKS_RECORD_MAX, checksFact, parseChecksRecord, type ChecksRecord } from '../checks/record.js';
import { readCi } from '../checks/read.js';
import type { CiCommit } from '../checks/state.js';
import { approvalsFromEvents, approverCheck, reviewApproved, WORKFLOW_BOT, type BranchPush, type ChecksClient, type GithubClient, type IssueComment, type LabelEvent, type Review, type ReviewClient } from '../github/client.js';
import type { RunGit } from '../git/branch-update.js';
import { acceptable, acceptedOnGitHub, AI_REVIEW_OVERRIDE, newestOverride } from '../review/accepted.js';
import { changeRequesters } from '../line/reviews.js';
import { answeredIds, descriptionRepaired, readDecisions, readReplies, readReviewRecord, reviewerOwed, startBlocked, waitingFindings, REVIEWER_OWED_IDS, type Decisions, type Replies, type ReviewRecord } from '../review/records.js';
import { fingerprint, noProgress } from '../review/findings.js';
import { acceptedAsBuilt, authorisedOrThrow, decideRoad, measureChange, smallLabel, type RoadFacts, type SmallLabel } from '../road/road.js';
import { parseScanRecord, presentModes, SCAN_RECORD_MAX, scanFact, type ScanRecord } from '../scan/record.js';
import { countingApprovals, requiredGates, type AiReviewFacts, type Approval, type CiFacts, type RunFacts } from './gates.js';
import { settleQuestions, type SpecApprovalClient } from './spec-approval.js';
import { issueNumberOf } from '../change-id.js';

function nonBlank(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).size > 0 && readFileSync(path, 'utf8').trim() !== '';
  } catch {
    return false;
  }
}

/**
 * A non-blank spec.md; for a change opened under the documentation standard (meta.json docStandard: 1 or later) it must also
 * be well-formed (with the Jira id in its title when the trusted config sets jira.projectKey).
 */
function specDrafted(folder: EvidenceFolder, jiraKey: string | undefined, tickets = false): boolean {
  const path = join(folder.root, 'spec.md');
  if (!nonBlank(path)) return false;
  if (folderDocStandard(folder) === 0) return true;
  try {
    return checkDocument('spec', readFileSync(path, 'utf8'), docOpts(jiraKey, folder.changeId, tickets)).length === 0;
  } catch {
    return false;
  }
}

/** The spec whose open questions count: under documentation standard 3 only. */
function askingSpec(folder: EvidenceFolder): string | undefined {
  const path = join(folder.root, 'spec.md');
  return folderDocStandard(folder) >= 3 && nonBlank(path) ? readFileSync(path, 'utf8') : undefined;
}

export function later(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

export interface FactsInput {
  folder: EvidenceFolder;
  /** The effective tier (already raised over meta.json's). */
  tier: Tier;
  config: ZforgeConfig;
  /** Trusted: the newest Zforge-Verified-Code trailer equals the CODE SIG of the tip. */
  codeVerified: boolean;
  specUpdatedAt?: string | undefined;
  planUpdatedAt?: string | undefined;
  /** The commit times of spec and plan, when the times above are later ones (docTimes); never for an approval. */
  specWrittenAt?: string | undefined;
  planWrittenAt?: string | undefined;
  /** Trusted: when the current code was verified (verified_since). */
  codeVerifiedAt?: string | undefined;
  /** With a PR: the review state, counting only reviews on commits whose CODE SIG equals the tip's. */
  /** `reviews`: the PR reviews when the caller already read them (else read here). */
  review?: { gh: GithubClient; pr: number; currentCommits: ReadonlySet<string>; reviews?: Review[] | undefined } | undefined;
  /** Trusted: the CODE SIG of the tip (the AI review records must be bound to it). */
  code?: string | undefined;
  /** Trusted: the live ticket differs from the snapshot taken at the spec (Zforge-Ticket-Sig); the issue's updatedAt. */
  ticketChangedAt?: string | undefined;
  /** The client's CI: the commits whose CODE SIG is the verified one (newest first), the fix rounds spent, and whether the wait ran. */
  ci?: { gh: ChecksClient; commits: readonly (string | CiCommit)[]; rounds: number; waited: boolean } | undefined;
  /** The lint and type checks: the record file and the CODE SIG of the tip ('' when unknown); absent: no `checks` fact. */
  checks?: { record: string | undefined; code: string } | undefined;
  /**
   * The key scan record file and whether it covers the tip; absent: no `scan` fact, so that a workflow rendered by an
   * older zforge, which scans nothing, keeps working.
   */
  scan?: {
    record?: string | undefined;
    covered: boolean;
    /** On a member's computer: a part that the record does not have holds nothing here. */
    presentOnly?: boolean;
  } | undefined;
  /** The road of a small ticket (see roadFacts); absent: no `road` fact, the normal road. */
  road?: RoadInput | undefined;
  /** The change's branch to read, with its history, at `tip`; absent: nothing a person accepted stays accepted. */
  branch?: { git: RunGit; tip: string; sleep?: ((ms: number) => Promise<void>) | undefined; warn?: ((m: string) => void) | undefined } | undefined;
}

export interface RoadInput {
  /** The `Zforge-Road:` lines of the change's own trusted commits. */
  lines: readonly ('short' | 'full')[];
  /** The time of the record of the stop for the present code. */
  stopAt?: string | undefined;
  /** With the line full: the time of the stop record before it. */
  fullStopAt?: string | undefined;
  /** false: none of the change's own commits ever touched its plan.md. Absent counts as true. */
  planned?: boolean | undefined;
  /** The diff of the change (ROAD_DIFF_ARGS); null: not given or not readable, an error once the size is needed. */
  diff: string | null;
  /** For the label events; absent without a pull request and a ticket. */
  gh?: (Pick<GithubClient, 'labelEvents'> & Pick<ReviewClient, 'permissionStrict' | 'issueComments'>) | undefined;
  pr?: number | undefined;
  issue?: number | undefined;
}

/**
 * The road from the trusted inputs and the labels as GitHub has them now. `facts` must hold the times that make an
 * approval stale (revocations included). A read that fails throws: the run can be started again, while a road picked
 * from half of the facts would last.
 */
async function roadFacts(o: FactsInput, road: RoadInput, facts: RunFacts): Promise<RoadFacts> {
  const approvers = specPlanApprovers(o.config);
  const full = road.lines.includes('full') && road.gh !== undefined && road.pr !== undefined
    && acceptedAsBuilt({ lines: road.lines, stopAt: road.fullStopAt, events: await road.gh.labelEvents(road.pr), comments: await road.gh.issueComments(road.pr) });
  const lines = full ? (['full'] as const) : road.lines.filter((l) => l !== 'full');
  const built = !full && road.lines.includes('short');
  let label: SmallLabel = { on: false, adds: [] };
  let approval: { at?: string | undefined } | undefined;
  let planApprovedAt: (string | undefined)[] = [];
  const planned = road.planned !== false || existsSync(join(o.folder.root, 'plan.md'));
  const gates = requiredGates(o.config, o.tier);
  // With the line full nothing can change the road. With the setting off only a change built short still needs its
  // labels read: a plan approval accepts it.
  const gh = !full && (o.config.smallTickets.enabled || built) ? road.gh : undefined;
  if (gh !== undefined) {
    // Where the road is closed whatever GitHub says, the label only words a comment: a failed read is then no error.
    // It is read all the same, also once a plan exists: the design promises that comment for a label that came too late.
    const decided = !built && (planned || o.tier === 'high' || !o.config.aiReview.enabled || !gates.includes('spec'));
    const events = async (n: number | undefined): Promise<LabelEvent[]> =>
      n === undefined ? [] : decided ? gh.labelEvents(n).catch(() => []) : gh.labelEvents(n);
    const permission = (login: string): Promise<string | null> =>
      decided ? gh.permissionStrict(login).catch(() => null) : gh.permissionStrict(login);
    const pr = await events(road.pr);
    label = await smallLabel([pr, await events(road.issue)], permission, approvers);
    // As for the stage: approvals are the pull request's. Only those that count by their time are looked up, and only
    // where one can change the road: a change without the label looks nobody up.
    const approvals = approvalsFromEvents(pr);
    const counting = (gate: 'spec' | 'plan'): Promise<Approval[]> => authorisedOrThrow(countingApprovals(gate, approvals, [WORKFLOW_BOT], facts), permission, approvers);
    if (label.adds.length > 0) approval = (await counting('spec'))[0];
    if (built) planApprovedAt = (await counting('plan')).map((a) => a.at);
  }
  const out = decideRoad({
    config: o.config.smallTickets, aiReview: o.config.aiReview.enabled, tier: o.tier, gates,
    lines, label, approval, planDrafted: planned,
    change: built ? measureChange(road.diff, o.config.smallTickets, o.folder.changeId) : null,
    planApprovedAt, stopAt: road.stopAt,
  });
  // The builder's check ran after all: the texts for the person who merges must not say otherwise.
  if (out.road === 'short' && existsSync(join(o.folder.root, 'review.md'))) out.checked = true;
  return out;
}

/** The CI fact: absent with ci off; `unknown` (never green) without input, without a commit or when a read fails. */
export async function ciFacts(config: ZforgeConfig, input: FactsInput['ci']): Promise<CiFacts | undefined> {
  if (!config.ci.enabled) return undefined;
  if (input === undefined || input.commits.length === 0) return { enabled: true, state: 'unknown', fixRounds: input?.rounds ?? 0, waited: input?.waited ?? false };
  const report = await readCi(input.gh, config, input.commits);
  return { enabled: true, state: report.state, fixRounds: input.rounds, waited: input.waited };
}

/** The checks record of a file; null for none and for anything that is not a plain, readable record. */
function checksRecord(path: string | undefined): ChecksRecord | null {
  if (path === undefined) return null;
  try {
    const st = lstatSync(path);
    return st.isFile() && st.size <= CHECKS_RECORD_MAX ? parseChecksRecord(readFileSync(path, 'utf8')) : null;
  } catch {
    return null;
  }
}

/** The key scan record; null when there is none that can be used. */
export function scanRecord(path: string | undefined): ScanRecord | null {
  try {
    if (path === undefined) return null;
    const st = statSync(path);
    return st.isFile() && st.size <= SCAN_RECORD_MAX ? parseScanRecord(readFileSync(path, 'utf8')) : null;
  } catch {
    return null;
  }
}

/** A JSON object from an evidence file, or null when it is missing or not an object. */
function jsonRecord(path: string): Record<string, unknown> | null {
  try {
    const o = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return typeof o === 'object' && o !== null && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export { AI_REVIEW_OVERRIDE };

const ms = (s: string | undefined): number => (s === undefined ? NaN : Date.parse(s));

/**
 * True when the override label is on (its last event is an add) and that add was made by a person with write access
 * after the latest record, a record for the tip's code: any later code change needs a fresh review (or stillAccepted).
 */
async function overrideAdded(events: LabelEvent[], rec: ReviewRecord, isPerson: (login: string) => Promise<boolean>): Promise<boolean> {
  const last = newestOverride(events);
  if (last === undefined || last.action !== 'labeled' || !(ms(last.createdAt) > ms(rec.at))) return false;
  return isPerson(last.actor);
}

/**
 * The criteria a person accepted that still hold for this record (stillAccepted). Needs the branch to read, the pushes
 * and the comments: without one of them nothing is accepted. A lookup that fails must reject here, as a `/zforge fix`
 * would be lost to it.
 */
async function acceptedFor(o: FactsInput, rec: ReviewRecord, events: LabelEvent[]): Promise<number[] | null> {
  const { branch, review } = o;
  if (branch === undefined || review === undefined) return null;
  const answered = answeredIds(readDecisions(o.folder.root) ?? {}, [...rec.findings, ...rec.bodyOnly]);
  if (acceptable(rec, answered, events) === null) return null;
  const warn = branch.warn ?? ((m: string): void => void process.stderr.write(`::warning::${m}\n`));
  const gh = review.gh as GithubClient & Partial<Pick<ReviewClient, 'permissionStrict' | 'issueComments'> & { branchActivity(branch: string): Promise<BranchPush[]> }>;
  const unreadable = (): Promise<never> => Promise.reject(new Error('not readable here'));
  return acceptedOnGitHub(
    {
      git: branch.git, labelEvents: events, warn, sleep: branch.sleep ?? ((t) => new Promise((r) => setTimeout(r, t))),
      comments: async () => (gh.issueComments === undefined || gh.branchActivity === undefined ? unreadable() : gh.issueComments(review.pr)),
      pushes: () => gh.branchActivity!(`zforge/${o.folder.changeId}`),
      role: (login) => (gh.permissionStrict === undefined ? gh.permission(login) : gh.permissionStrict(login)),
    },
    { rec, answered, tip: branch.tip, changeId: o.folder.changeId },
  );
}

/** The time of the newest `/zforge` comment by a person with write access, or undefined. */
async function latestResume(comments: { login: string; at: string }[], isPerson: (login: string) => Promise<boolean>): Promise<string | undefined> {
  const newestFirst = comments.filter((c) => !Number.isNaN(ms(c.at))).sort((a, b) => ms(b.at) - ms(a.at));
  for (const c of newestFirst) if (await isPerson(c.login)) return c.at;
  return undefined;
}

/** The AI reviewer's facts from its records, bound to the tip's CODE SIG (`code`; none: nothing counts as reviewed); `rec` is the latest record. */
export function aiReviewFacts(root: string, rec: ReviewRecord | null, code: string | undefined, resumeAt?: string, resumeBefore?: string): AiReviewFacts {
  // A corrupt replies or decisions record reads as empty: green comes only from the record, so this never makes it green.
  if (rec === null) return aiReviewFactsOf(null, {}, {}, code);
  const out = aiReviewFactsOf(rec, readReplies(root) ?? {}, readDecisions(root) ?? {}, code, resumeAt, resumeBefore);
  // A repaired description is as new as a reply: the next round reviews it, on the same code (W29).
  if (descriptionRepaired(root, rec)) out.repliesNewer = true;
  return out;
}

/**
 * The AI reviewer's facts from the latest record and its replies and decision answers, bound to the tip's CODE SIG
 * (`code`); labels and comments (override, resume) are left false for the caller. `resumeAt`: the newest `/zforge` of
 * a person with write access; the no-progress pause ignores the rounds before it (a resumed review starts afresh).
 * After a dismissal `greenAt` is the later of the record's time, the newest `dismissed.at` and the `at` of the reply
 * of every low closed by a reply; the pause leaves the fingerprints of dismissed findings and of lows closed by a reply
 * out of the history (not rewritten), except one a still open finding also has.
 * `resumeBefore`: the newest such `/zforge` not after the record; the rounds before it are already answered.
 */
export function aiReviewFactsOf(rec: ReviewRecord | null, replies: Replies, decisions: Decisions, code: string | undefined, resumeAt?: string, resumeBefore?: string): AiReviewFacts {
  const reviewedCode = rec !== null && code !== undefined && rec.codeSig === code;
  const out: AiReviewFacts = {
    enabled: true, reviewedCode, green: false, repliesNewer: false, onlyDecisionsOpen: false, onlyAnsweredDecisions: false, fixNoop: false,
    resumeRequested: false, paused: false, overridden: false,
  };
  if (rec === null) return out;
  if (reviewedCode && rec.green) {
    out.green = true;
    out.greenAt = rec.at;
    // A dismissal turns the record green at the comment's time: an approval must be newer than the latest one.
    for (const f of [...rec.findings, ...rec.bodyOnly]) {
      const at = f.dismissed?.at;
      if (at !== undefined && !Number.isNaN(ms(at)) && ms(at) > ms(out.greenAt)) out.greenAt = at;
      // A low closed by a builder reply turns the record green when it was closed (`closedAt`, else the reply's time), too.
      const r = f.closedBy === 'reply' ? (f.closedAt !== undefined && !Number.isNaN(ms(f.closedAt)) ? f.closedAt : Object.hasOwn(replies, f.id) ? replies[f.id]?.at : undefined) : undefined;
      if (r !== undefined && !Number.isNaN(ms(r)) && ms(r) > ms(out.greenAt)) out.greenAt = r;
    }
  }
  const answers = [...Object.values(replies), ...Object.values(decisions)].map((x) => ms(x.at));
  out.repliesNewer = answers.some((t) => t > ms(rec.at));
  const all = [...rec.findings, ...rec.bodyOnly];
  const answered = answeredIds(decisions, all);
  // What waits for an answer is not the builder's yet; beside it, nor are the findings only the reviewer can clear.
  const waiting = waitingFindings(all, answered);
  const restDone = all.every((f) => f.severity === 'decision' || (f.severity === 'low' ? f.status !== 'open' : f.status === 'fixed')
    || waiting.has(f) || (waiting.size > 0 && REVIEWER_OWED_IDS.includes(f.id)));
  out.onlyDecisionsOpen = restDone && all.some((f) => f.severity === 'decision' && !answered.has(f.id));
  const asked = all.filter((f) => f.severity === 'decision');
  out.onlyAnsweredDecisions = reviewedCode && !rec.green && restDone && asked.length > 0 && asked.every((f) => answered.has(f.id));
  out.fixNoop = reviewedCode && !rec.green && rec.fixNoop?.codeSig === code;
  out.reviewerOwed = reviewedCode && !rec.green && reviewerOwed(rec);
  const since = ms(resumeAt);
  const rounds = Number.isNaN(since) ? rec.history : rec.history.filter((h) => ms(h.at) > since);
  // Dismissed findings and lows closed by a reply do not count as stuck: leave their fingerprints out, unless a still open finding shares one.
  const openPrints = new Set(all.filter((f) => f.status === 'open').map(fingerprint));
  const dismissed = new Set(all.filter((f) => f.dismissed !== undefined || f.closedBy === 'reply').map(fingerprint).filter((x) => !openPrints.has(x)));
  const stuck = (hs: typeof rec.history): boolean =>
    noProgress(dismissed.size === 0 ? hs : hs.map((h) => ({ ...h, open: h.open.filter((x) => !dismissed.has(x)), serious: h.serious.filter((x) => !dismissed.has(x)) })));
  out.paused = !rec.green && stuck(rounds);
  // A /zforge newer than the record empties the window above, so the pause it answers is read from the rounds since
  // the last /zforge before the record.
  const unanswered = (): typeof rec.history => rec.history.filter((h) => resumeBefore === undefined || ms(h.at) > ms(resumeBefore));
  if (reviewedCode && !rec.green && startBlocked(rec) && (out.fixNoop || out.paused || (since > ms(rec.at) && stuck(unanswered())))) out.rerunReviewOnResume = true;
  return out;
}

/** The run facts from the evidence folder and the trusted inputs (shared by `facts` and the local run). */
export async function deriveFacts(o: FactsInput): Promise<RunFacts> {
  const p = (n: string): string => join(o.folder.root, n);
  let deployed = false;
  try {
    deployed = (JSON.parse(readFileSync(p('deploy.json'), 'utf8')) as { success?: unknown } | null)?.success === true;
  } catch {
    /* missing or unreadable: not deployed */
  }
  const jiraKey = o.config.jira?.projectKey;
  const facts: RunFacts = {
    specDrafted: specDrafted(o.folder, jiraKey, o.config.jira?.tickets === true),
    planDrafted: nonBlank(p('plan.md')),
    built: nonBlank(p('test-output.txt')),
    // Filled below: what the evidence must hold depends on the road.
    verified: false,
    deployed,
  };
  // Before the road is read: an approval of a spec with a question that needs an answer counts for nothing there too.
  const spec = askingSpec(o.folder);
  if (spec !== undefined) facts.specQuestions = questionFacts(spec);
  if (o.specUpdatedAt !== undefined) facts.specUpdatedAt = o.specUpdatedAt;
  if (o.planUpdatedAt !== undefined) facts.planUpdatedAt = o.planUpdatedAt;
  const specWritten = o.specWrittenAt ?? o.specUpdatedAt;
  const planWritten = o.planWrittenAt ?? o.planUpdatedAt;
  if (specWritten !== undefined) facts.specWrittenAt = specWritten;
  if (planWritten !== undefined) facts.planWrittenAt = planWritten;
  if (o.codeVerifiedAt !== undefined) facts.deployUpdatedAt = o.codeVerifiedAt;
  if (o.ticketChangedAt !== undefined) facts.ticketChangedAt = o.ticketChangedAt;
  // Informational facts for the agent's prompt (records the trusted run-tests writes; never a gate).
  if (jsonRecord(p('test-result.json'))?.['flaky'] === true) facts.testsFlaky = true;
  const base = jsonRecord(p('baseline.json'));
  if (base?.['measured'] === true && base['exitCode'] !== 0) facts.baselineRed = true;
  let ai: AiReviewFacts | undefined;
  if (o.config.aiReview.enabled) {
    const rec = readReviewRecord(o.folder.root);
    const first = rec?.history[0]?.at;
    if (first !== undefined) facts.aiFirstReviewAt = first;
    // Labels and comments need the pull request: without one nothing is overridden or resumed.
    const r = o.review;
    if (r !== undefined && rec !== null) {
      const isPerson = approverCheck((l) => r.gh.permission(l));
      const comments = await r.gh.zforgeComments(r.pr);
      const resumeAt = await latestResume(comments, isPerson);
      // Needed only when a newer /zforge asks about a record with a start finding.
      const resumeBefore = ms(resumeAt) > ms(rec.at) && startBlocked(rec) ? await latestResume(comments.filter((c) => ms(c.at) <= ms(rec.at)), isPerson) : undefined;
      ai = aiReviewFacts(o.folder.root, rec, o.code, resumeAt, resumeBefore);
      const events = ai.reviewedCode ? await r.gh.labelEvents(r.pr) : [];
      ai.overridden = ai.reviewedCode && (await overrideAdded(events, rec, isPerson));
      // An answer, reply or repaired description that no review has read is reviewed first.
      if (!ai.overridden && ai.reviewedCode && !ai.repliesNewer) {
        const criteria = await acceptedFor(o, rec, events);
        if (criteria !== null) {
          ai.overridden = true;
          ai.accepted = { criteria, at: rec.at };
        }
      }
      // A resume asks for one more fix only when it came after the record and after the last fix that did nothing.
      const after = Math.max(ms(rec.at), ms(rec.fixNoop?.at) || 0);
      ai.resumeRequested = resumeAt !== undefined && ms(resumeAt) > after;
    } else ai = aiReviewFacts(o.folder.root, rec, o.code);
    facts.aiReview = ai;
  }
  if (o.review !== undefined) {
    const { gh, pr, currentCommits } = o.review;
    let reviews = o.review.reviews ?? (await gh.reviews(pr));
    // F12: read before approvals are filtered by time, so a later approval still replaces the person's own request.
    const strict = (gh as Partial<Pick<ReviewClient, 'permissionStrict'>>).permissionStrict;
    const asking = await changeRequesters(reviews, (l) => (strict === undefined ? gh.permission(l) : strict.call(gh, l)));
    if (asking.length > 0) facts.changesRequested = asking;
    // With the AI reviewer on (not overridden), an approval counts only when submitted after the green record; after
    // the record of accepted criteria likewise.
    if (ai !== undefined && (!ai.overridden || ai.accepted !== undefined)) {
      const greenAt = ms(ai.accepted?.at ?? ai.greenAt);
      reviews = reviews.filter((r) => r.state.toUpperCase() !== 'APPROVED' || ms(r.submittedAt) > greenAt);
    }
    // Trusted review state for the high-tier human reviewer (A4): only configured, non-bot reviewers count.
    facts.reviewApproved = reviewApproved(reviews, o.config.reviewers, currentCommits);
    // Durable fail-closed revocation (m-1): every approval older than the newest workflow revocation comment is stale,
    // whatever happened to the labels. A read failure throws (fail closed).
    const rev = (await gh.revocations(pr)).map((t) => new Date(Date.parse(t)).toISOString()).sort();
    const newest = rev[rev.length - 1];
    if (newest !== undefined) {
      facts.specUpdatedAt = later(facts.specUpdatedAt, newest);
      facts.planUpdatedAt = later(facts.planUpdatedAt, newest);
      facts.specWrittenAt = later(facts.specWrittenAt, newest);
      if (specWritten !== undefined && facts.specWrittenAt !== specWritten) facts.specUnraisedAt = specWritten;
      facts.planWrittenAt = later(facts.planWrittenAt, newest);
      if (planWritten !== undefined && facts.planWrittenAt !== planWritten) facts.planUnraisedAt = planWritten;
      // Only raise an existing verification time: a revocation alone must not make a deploy approvable.
      if (facts.deployUpdatedAt !== undefined) facts.deployUpdatedAt = later(facts.deployUpdatedAt, newest);
    }
  }
  // After the revocations: an approval older than one settles nothing.
  if (spec !== undefined && o.review !== undefined) {
    facts.specQuestions = await settleQuestions({
      spec, questions: facts.specQuestions!, facts, config: o.config, tier: o.tier, gh: o.review.gh as unknown as SpecApprovalClient, pr: o.review.pr,
      issue: issueNumberOf(o.folder.changeId) ?? undefined, specAt: o.specUpdatedAt, specWrittenAt: specWritten, warn: o.branch?.warn,
    });
  }
  if (o.road !== undefined) {
    facts.road = await roadFacts(o, o.road, facts);
    // The override of the AI review does not count on the short road.
    if (facts.road.road === 'short' && facts.aiReview !== undefined) {
      facts.aiReview.overridden = false;
      delete facts.aiReview.accepted;
    }
  }
  // codeVerified (workflow, trusted): the newest Zforge-Verified-Code trailer on the remote branch equals the
  // CODE SIG of its tip, i.e. this exact code passed a trusted verify-stage test run. Evidence files alone never
  // suffice: without the flag, verified is false (fail closed). A STOP does not undo the verification (verifying the
  // same code again changes nothing): `checkpoint stops` holds back what follows it.
  facts.verified = verifyEvidence(o.folder, o.tier, requiredGates(o.config, o.tier), { exclude: ['deploy.json'], jiraKey, jiraTickets: o.config.jira?.tickets === true, stopsAnswer: true, ...(facts.road === undefined ? {} : { road: facts.road.road }) }).complete && o.codeVerified;
  const ci = await ciFacts(o.config, o.ci);
  if (ci !== undefined) facts.ci = ci;
  if (o.scan !== undefined) {
    const record = scanRecord(o.scan.record);
    const modes = o.scan.presentOnly ? presentModes(record, o.config.securityScan) : o.config.securityScan;
    const scan = scanFact(record, { modes, covered: o.scan.covered, change: o.folder.changeId });
    if (scan !== undefined) facts.scan = scan;
  }
  if (o.checks !== undefined) {
    const { lintCommand: lint, typeCommand: types } = o.config.stack;
    const checks = checksFact(checksRecord(o.checks.record), {
      commands: { ...(lint === undefined ? {} : { lint }), ...(types === undefined ? {} : { types }) },
      codeSig: o.checks.code,
    });
    if (checks !== undefined) facts.checks = checks;
  }
  return facts;
}

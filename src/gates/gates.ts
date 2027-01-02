import type { ZforgeConfig, Gate, Tier } from '../config/schema.js';
import { CI_FIX_ROUNDS, type CiState } from '../checks/state.js';
import { CHECKS_FIX_ROUNDS, type ChecksFact } from '../checks/record.js';
import { SCAN_FIX_ROUNDS, type ScanFact } from '../scan/record.js';
import type { RoadFacts } from '../road/road.js';

export interface Approval {
  gate: Gate;
  actor: string;
  /** ISO timestamp of the approval; compared against the artifact's updatedAt. */
  at?: string;
}

export interface RunFacts {
  specDrafted: boolean;
  planDrafted: boolean;
  built: boolean;
  verified: boolean;
  deployed: boolean;
  /** ISO time the spec/plan was last (re)drafted; approvals older than this are stale. */
  specUpdatedAt?: string;
  planUpdatedAt?: string;
  /** The commit times of spec and plan: for the comments written since, and the ready comment's marker, not approvals. */
  specWrittenAt?: string;
  planWrittenAt?: string;
  /** planWrittenAt before a revocation raised it: the answers of people are read from here (people.md). */
  planUnraisedAt?: string;
  /** The same for specWrittenAt. */
  specUnraisedAt?: string;
  /** When the first round of the AI reviewer was recorded. */
  aiFirstReviewAt?: string;
  /**
   * ISO time the ticket's title or body (as snapshotted at the spec, Zforge-Ticket-Sig) was found changed: the issue's
   * updatedAt. A spec approval must be later than it, as for a redraft of the spec.
   */
  ticketChangedAt?: string;
  /** The trusted test record of the current code says the test command failed once and passed on its retry (informational). */
  testsFlaky?: boolean;
  /** The baseline (tests on the branch before the first build) failed: those failures are not the change's (informational). */
  baselineRed?: boolean;
  /** ISO time the current code was first verified (or approvals last revoked); a deploy approval must be later. */
  deployUpdatedAt?: string;
  /** A configured human reviewer approved the PR (trusted, from the PR reviews). Required for the high tier. */
  reviewApproved?: boolean;
  /** With a PR: who has write access and requests changes now (F12); the deploy waits for them. */
  changesRequested?: string[] | undefined;
  /** The AI reviewer's state for the tip (trusted, from the review records); absent or disabled: no review stages. */
  aiReview?: AiReviewFacts;
  /** The client's own CI checks on the verified code (trusted, read by the CLI); absent or disabled: no ci stages. */
  ci?: CiFacts;
  /** The key scan (trusted, scanFact); absent: warn, off, or a workflow without it. */
  scan?: ScanFact;
  /** The lint and type checks (trusted, checksFact); absent: no command is set, or a workflow without them. */
  checks?: ChecksFact;
  /** The road of a small ticket (trusted, decideRoad); absent: the normal road. */
  road?: RoadFacts;
  /** The spec's open questions (trusted: numbers, never their words); absent under standards 0 to 2 and without a spec. */
  specQuestions?: SpecQuestions;
}

export interface SpecQuestions {
  /** How many open questions, and the numbers of those that need an answer first. */
  count: number;
  needsAnswer: number[];
  /** The approval that counts for this text (only where the spec gate is required). */
  /**
   * `since`: when the spec was written. `until`: what people wrote up to then is read with the approval, since they may
   * write after it and before the work starts (the plan approval; without a plan the verification of the current code); never before `at`.
   */
  approved?: { by: string; at: string; since: string; until: string; words: boolean };
  /** The numbers of the defaults that approval settled. */
  settled: number[];
}

export interface CiFacts {
  enabled: boolean;
  state: CiState;
  /** ci-fix rounds already spent on this change. */
  fixRounds: number;
  /** The bounded wait in the ci stage has already run once for the current code. */
  waited: boolean;
}

export interface AiReviewFacts {
  enabled: boolean;
  /** The latest review record is bound to the CODE SIG of the tip. */
  reviewedCode: boolean;
  /** That record is green (never true for a stale record). */
  green: boolean;
  /** The green record's time: deploy and high-tier review approvals must be later. */
  greenAt?: string;
  /** A reply or decision answer is newer than the record (code unchanged): review again. */
  repliesNewer: boolean;
  /** Nothing is open but at least one unanswered decision. */
  onlyDecisionsOpen: boolean;
  /**
   * Nothing is open but decisions, every one of them answered, and yet the record is not green: the answers came after
   * the record was computed, so the next round (not a fix) makes it green.
   */
  onlyAnsweredDecisions: boolean;
  /** The latest ai-fix run on the reviewed code changed no code and wrote no replies: waiting for a person, not fixing again. */
  fixNoop: boolean;
  /**
   * A person with write access commented `/zforge` after the latest record (and after the last fix that changed
   * nothing): at a pause it asks for one more fix (or, see reviewerOwed and rerunReviewOnResume, one more review);
   * elsewhere it changes nothing.
   */
  resumeRequested: boolean;
  /** The no-progress pause fired on the record history since the latest `/zforge` resume. */
  paused: boolean;
  /** A person with write access added zforge:ai-review-override after the latest record, which is for the tip's code. */
  overridden: boolean;
  /**
   * With `overridden`: the label was added before the latest record and counts for it (stillAccepted). `criteria` were
   * not checked again; `at` is the record's time, which approvals must be later than, as after a green record.
   */
  accepted?: { criteria: number[]; at: string };
  /**
   * The latest record is for the tip's code, not green, and its only blocking findings are the reviewer's own omissions
   * (findings-dropped, criteria-unverified): a person decides, and a person's /zforge runs the reviewer again.
   * Optional: absent counts as false (the old rule).
   */
  reviewerOwed?: boolean;
  /**
   * What blocks is a start finding (with reviewer-owed ones at most): the app could not be tried, so a person's /zforge
   * runs the reviewer again. Holds at a pause (no progress, or fixNoop) and just after the `/zforge` that ends it.
   * Optional: absent counts as false.
   */
  rerunReviewOnResume?: boolean;
}

export const STAGES = [
  'draft-spec',
  'await-spec-approval',
  // A question of the spec needs an answer: no approval counts, and a person answers it (also without the spec gate).
  'await-spec-answer',
  'draft-plan',
  'await-plan-approval',
  'build',
  // A found key: the builder takes it out, then a person settles it.
  'scan-fix',
  'await-scan',
  // A new lint or type problem: the builder repairs it, then a person decides.
  'checks-fix',
  'await-checks',
  'verify',
  'ai-review',
  'ai-fix',
  // The merge line: the builder solves text conflicts in a turn. Only the run job's loop runs it; never a next stage.
  'resolve',
  'await-decision',
  'await-ai-review-help',
  'ci',
  'ci-fix',
  'await-ci',
  'await-review',
  'await-deploy-approval',
  'deploy',
  'done',
] as const;
export type Stage = (typeof STAGES)[number];

export function requiredGates(config: ZforgeConfig, tier: Tier): Gate[] {
  return [...config.gates[tier]];
}

export function humanReviewerRequired(tier: Tier): boolean {
  return tier === 'high';
}

/** The numbers of the spec's questions that hold the change until a person answers them. */
export const unanswered = (facts: Pick<RunFacts, 'specQuestions'>): number[] => facts.specQuestions?.needsAnswer ?? [];

/** The approvals of `gate` that count now: by a person, and later than what they approve. */
export function countingApprovals(gate: Gate, approvals: Approval[], botActors: string[], facts: RunFacts): Approval[] {
  // Nobody can approve a spec past a question that needs an answer, whatever label is on.
  if (gate === 'spec' && unanswered(facts).length > 0) return [];
  const bots = new Set(botActors.map((b) => b.toLowerCase()));
  const ai = facts.aiReview?.enabled === true ? facts.aiReview : undefined;
  const updatedAt = { spec: laterOf(facts.specUpdatedAt, facts.ticketChangedAt), plan: facts.planUpdatedAt, deploy: deployAfter(facts.deployUpdatedAt, ai) }[gate];
  return approvals.filter((a) => {
    if (a.gate !== gate || bots.has(a.actor.toLowerCase()) || /\[bot\]$/i.test(a.actor)) return false;
    // A deploy approval needs a verification time to post-date: without one it never counts (fail closed).
    if (updatedAt === undefined) return gate !== 'deploy';
    // Fail closed: an approval with no timestamp cannot prove it post-dates the redraft. Approval and commit times
    // have one-second resolution, so an approval in the SAME second as the redraft is stale (strictly later only).
    return a.at !== undefined && Date.parse(a.at) > Date.parse(updatedAt);
  });
}

export function nextStage(
  required: Gate[],
  approvals: Approval[],
  botActors: string[],
  facts: RunFacts,
  tier?: Tier,
  deployApproval: 'environment' | 'label' = 'environment',
): Stage {
  const road = facts.road?.road ?? 'normal';
  const reviewed = facts.aiReview?.enabled === true ? facts.aiReview : undefined;
  // The override does not count on the short road: nobody but the builder would have looked at the code.
  let ai = reviewed;
  if (reviewed !== undefined && road === 'short') {
    const { accepted: _, ...rest } = reviewed;
    ai = { ...rest, overridden: false };
  }
  const approved = (gate: Gate): boolean => countingApprovals(gate, approvals, botActors, { ...facts, ...(ai === undefined ? {} : { aiReview: ai }) }).length > 0;

  if (!facts.specDrafted) return 'draft-spec';
  // With or without the spec gate, on every road, and whatever was built for the text before.
  if (unanswered(facts).length > 0) return 'await-spec-answer';
  if (required.includes('spec') && !approved('spec')) return 'await-spec-approval';
  // Too large for the short road: a person accepts the change (the plan approval) before anything goes on.
  if (road === 'over') return 'await-plan-approval';
  // short has no plan; full was accepted as built.
  if (road === 'normal') {
    if (!facts.planDrafted) return 'draft-plan';
    if (required.includes('plan') && !approved('plan')) return 'await-plan-approval';
  }
  if (!facts.built) return 'build';
  const scan = facts.scan;
  if (scan !== undefined && scan.state !== 'clean') return scan.state === 'fix' && scan.rounds < SCAN_FIX_ROUNDS ? 'scan-fix' : 'await-scan';
  const checks = facts.checks;
  if (checks !== undefined && checks.state !== 'clean') return checks.state === 'fix' && checks.rounds < CHECKS_FIX_ROUNDS ? 'checks-fix' : 'await-checks';
  if (!facts.verified) return 'verify';
  if (ai !== undefined && !ai.overridden && !ai.green) {
    // A pushed fix, or a reply or answer, resumes a paused review.
    // Every decision answered and nothing else open: only a new round can turn it green (never an ai-fix).
    if (!ai.reviewedCode || ai.repliesNewer || ai.onlyAnsweredDecisions) return 'ai-review';
    // Only the reviewer's own omissions open: the builder cannot fix them, so never an ai-fix. A person decides, and a
    // person's /zforge runs the reviewer again on the same code.
    if (ai.reviewerOwed === true) return ai.resumeRequested ? 'ai-review' : 'await-ai-review-help';
    // The app could not be tried and the person has removed the cause: only a new round can close the start finding.
    if (ai.rerunReviewOnResume === true && ai.resumeRequested) return 'ai-review';
    // No progress, or a fix that did nothing: a person decides (never another ai-fix on its own, never a restart). A
    // person's /zforge there asks for one more builder attempt at the open findings.
    if (ai.paused || ai.fixNoop) return ai.resumeRequested ? 'ai-fix' : 'await-ai-review-help';
    return ai.onlyDecisionsOpen ? 'await-decision' : 'ai-fix';
  }
  // The client's own CI: after the AI review is green, before the human review and the deploy.
  const ci = facts.ci?.enabled === true ? facts.ci : undefined;
  if (ci !== undefined && ci.state !== 'green') {
    if (ci.state === 'failed') return ci.fixRounds < CI_FIX_ROUNDS ? 'ci-fix' : 'await-ci';
    if (ci.state === 'unknown') return 'await-ci';
    return ci.waited ? 'await-ci' : 'ci';
  }
  // High tier: a configured human reviewer must approve the verified change before deploy or done.
  if (tier !== undefined && humanReviewerRequired(tier) && facts.reviewApproved !== true) return 'await-review';
  if (required.includes('deploy') && !facts.deployed) {
    // F12: a person with write access requests changes: nothing is deployed, on any tier.
    if ((facts.changesRequested?.length ?? 0) > 0) return 'await-review';
    // 'environment': the CI environment protection rule enforces the gate. 'label': this stage machine does.
    return deployApproval === 'label' && !approved('deploy') ? 'await-deploy-approval' : 'deploy';
  }
  return 'done';
}

/** The later of two ISO times (either may be absent; an unparseable one is kept, so the approval check fails closed). */
function laterOf(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (Number.isNaN(Date.parse(b))) return b;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/**
 * The time a deploy approval must post-date: the verification time, and with the AI reviewer on (not overridden) also
 * the green record's time, or that of the record of accepted criteria. A fact without a valid time never lets an
 * approval count (fail closed).
 */
function deployAfter(deployUpdatedAt: string | undefined, ai: AiReviewFacts | undefined): string | undefined {
  if (ai === undefined || (ai.overridden && ai.accepted === undefined) || deployUpdatedAt === undefined) return deployUpdatedAt;
  const at = ai.accepted?.at ?? ai.greenAt;
  if (at === undefined || Number.isNaN(Date.parse(at))) return undefined;
  return Date.parse(at) > Date.parse(deployUpdatedAt) ? at : deployUpdatedAt;
}

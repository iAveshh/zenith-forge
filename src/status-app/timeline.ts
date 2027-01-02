import type { Stage } from '../gates/gates.js';
import { approvalsFromEvents, isBotLogin, limitApprovals, type LabelEvent, type RestReview } from '../github/client.js';
import { commitsListing, currentCodeCommits, type EvidenceCommit } from './trailers.js';

/** What readChange reads from GitHub's runs and comments lists. */
export type Login = { login?: string; id?: number } | null;
export type RawRun = {
  id: number;
  status: string;
  conclusion: string | null;
  updated_at: string;
  run_started_at?: string;
  triggering_actor?: Login;
  actor?: Login;
};
export type RawComment = { id?: number; body?: string; created_at: string; updated_at?: string; user?: Login; html_url?: string; author_association?: string };

/** `limited`: the newest run paused at a Claude usage limit; a person starts it again after the reset. */
export type Status = 'agent' | 'waiting' | 'limited' | 'failed' | 'done';
export type ViewStage = Stage | 'pending-deployment';

export const MARKERS: Partial<Record<Stage, string>> = {
  'await-review': '<!-- zforge:await-review',
  'await-deploy-approval': '<!-- zforge:await-deploy-approval',
  // The client's CI: the comment the wait for its required checks starts at.
  'await-ci': '<!-- zforge:await-ci',
  'await-scan': '<!-- zforge:await-scan',
  'await-checks': '<!-- zforge:await-checks',
};

export type Row = 'spec' | 'plan' | 'build' | 'verify' | 'review' | 'deploy';
export interface Span {
  from: string;
  to: string;
  /** Still under way: `to` is only when this was read, so a view measures to its own clock. */
  open?: true;
}
export interface TimelineEntry {
  row: Row;
  state: 'done' | 'current' | 'todo' | 'not-needed';
  /** The agent's runs on this stage (a running run ends now and is `open`). */
  agent: Span[];
  /** Waits on the gate after this stage (an open wait ends now and is `open`). */
  wait: Span[];
  /** The person whose approval, as the stage machine counts it, let this stage's gate pass; null when none did. */
  approvedBy: string | null;
  /** The change runs locally and this stage, done or under way, has no CI run. */
  local: boolean;
}
export interface Current {
  /** `ai-review`: the AI reviewer runs in CI; `waiting-decision`: the review waits on a person's decision. */
  kind: 'agent-ci' | 'agent-local' | 'ai-review' | 'waiting' | 'waiting-decision' | 'waiting-local' | 'limited' | 'failed' | 'done';
  since: string | null;
}

/** Every row; a change whose repository has the AI reviewer off has no `review` row (see buildTimeline). */
export const ROWS: readonly Row[] = ['spec', 'plan', 'build', 'verify', 'review', 'deploy'];
const EVIDENCE: Record<Row, string> = { spec: 'spec.md', plan: 'plan.md', build: 'test-output.txt', verify: 'review.md', review: 'ai-review.json', deploy: 'deploy.json' };
/** The bot's evidence push can land just after the run ends. */
export const GRACE = 2 * 60_000;
export const ROW_OF_STAGE: Record<ViewStage, Row | null> = {
  'draft-spec': 'spec',
  'await-spec-approval': 'spec',
  'await-spec-answer': 'spec',
  'draft-plan': 'plan',
  'await-plan-approval': 'plan',
  build: 'build',
  'scan-fix': 'verify',
  'await-scan': 'verify',
  'checks-fix': 'verify',
  'await-checks': 'verify',
  verify: 'verify',
  // The view keeps its own copy of this map (src/status-app/view/timeline.tsx): keep the two in step.
  'ai-review': 'review',
  'ai-fix': 'review',
  // The builder solving text conflicts (the merge line).
  resolve: 'build',
  'await-decision': 'review',
  'await-ai-review-help': 'review',
  'await-review': 'verify',
  ci: 'verify',
  'ci-fix': 'verify',
  'await-ci': 'verify',
  'await-deploy-approval': 'deploy',
  deploy: 'deploy',
  'pending-deployment': 'deploy',
  done: null,
};

const t = (s: string | null | undefined): number => (s ? Date.parse(s) : NaN);
const valid = (s: string | null | undefined): s is string => !Number.isNaN(t(s));
const byFrom = (a: Span, b: Span): number => t(a.from) - t(b.from);

/** Each start paired with the first end after it; starts that share an end count once (the earliest). */
export function pair(starts: string[], ends: string[]): Span[] {
  const ordered = (xs: string[]) => xs.filter((x) => !Number.isNaN(t(x))).sort((a, b) => t(a) - t(b));
  const e = ordered(ends);
  const out = new Map<string, Span>();
  for (const from of ordered(starts)) {
    const to = e.find((x) => t(x) > t(from));
    if (to !== undefined && !out.has(to)) out.set(to, { from, to });
  }
  return [...out.values()];
}

/**
 * The row of a finished run: the latest stage with a commit listing its evidence file inside the run's window (its
 * start to its end plus the grace). Any such commit counts, not only the change's earliest one, so each re-run of a
 * stage (after a revoked approval) gets its own span. A local run's commit (a `Zforge-Local-Run:` line) is left out.
 */
export function rowOfRun(run: { from: string; to: string }, cs: EvidenceCommit[]): Row | null {
  let found: Row | null = null;
  for (const row of ROWS) {
    // A local run's commit is not what a CI run wrote: it never places a run.
    if (commitsListing(cs, EVIDENCE[row]).some((c) => !c.localRun && t(c.at) >= t(run.from) && t(c.at) <= t(run.to) + GRACE)) found = row;
  }
  return found;
}

/**
 * The finished run, mapped to `row`, only checked a local run's commit: a commit with a `Zforge-Local-Run:` line
 * listing the row's evidence file is the newest such commit before the run started, and came after the last evidence
 * of every earlier row (the same pass through the stage). Such a run is not agent time.
 */
export function checksLocalCommit(run: { from: string; to: string }, row: Row, cs: EvidenceCommit[]): boolean {
  const start = t(run.from);
  const before = (c: EvidenceCommit): boolean => t(c.at) < start;
  const own = commitsListing(cs, EVIDENCE[row]).filter(before).pop();
  if (own === undefined || !own.localRun) return false;
  const earlier = ROWS.slice(0, ROWS.indexOf(row)).flatMap((r) => commitsListing(cs, EVIDENCE[r]).filter(before).map((c) => t(c.at)));
  return earlier.every((at) => at < t(own.at));
}

/** The row of a finished run that was agent time: null for a run that maps to no row or only checked a local commit. */
export function agentRowOfRun(run: { from: string; to: string }, cs: EvidenceCommit[]): Row | null {
  const row = rowOfRun(run, cs);
  return row !== null && !checksLocalCommit(run, row, cs) ? row : null;
}

/** A run a person started: the empty runs of zforge's own pushes say nothing about the change. */
export const humanRun = (r: RawRun): boolean => !isBotLogin(r.triggering_actor?.login ?? r.actor?.login ?? '');

/**
 * The configured reviewer whose approval the stage machine counts (as `reviewApproved`: each reviewer's last
 * approve, changes-requested or dismiss decides, and any changes-requested blocks); the latest such approver, or null.
 * An approval on a commit outside `current` (code was pushed after it) is stale and ignored, as there.
 */
function reviewApprover(reviews: RestReview[], reviewers: string[], current: ReadonlySet<string>): string | null {
  const allowed = new Set(reviewers.map((r) => r.toLowerCase()));
  const last = new Map<string, { state: string; login: string; order: number }>();
  const ordered = reviews
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      const ta = t(a.r.submitted_at);
      const tb = t(b.r.submitted_at);
      return !Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb ? ta - tb : a.i - b.i;
    });
  ordered.forEach(({ r }, order) => {
    const login = r.user?.login ?? '';
    const st = String(r.state ?? '').toUpperCase();
    if (login === '' || isBotLogin(login) || !allowed.has(login.toLowerCase())) return;
    if (st === 'APPROVED' && !(typeof r.commit_id === 'string' && current.has(r.commit_id))) return;
    if (st === 'APPROVED' || st === 'CHANGES_REQUESTED' || st === 'DISMISSED') last.set(login.toLowerCase(), { state: st, login, order });
  });
  const states = [...last.values()];
  if (states.some((s) => s.state === 'CHANGES_REQUESTED')) return null;
  return states.filter((s) => s.state === 'APPROVED').sort((a, b) => a.order - b.order).pop()?.login ?? null;
}

/** The stages of one change, each with its agent time and the wait on the gate after it, and what is happening now. */
export function buildTimeline(i: {
  commits: EvidenceCommit[];
  runs: RawRun[];
  labelEvents: LabelEvent[];
  reviews: RestReview[];
  comments: RawComment[];
  stage: ViewStage;
  status: Status;
  /** The card's waiting time (readChange's rule): the start of the open wait. */
  waitingSince: string | null;
  /** With a status read from a comment (stopOf in change.ts): that comment's time, when the state began. */
  stoppedAt?: string | undefined;
  /** The configured human reviewers: only their reviews end the review wait. */
  reviewers: string[];
  /** specPlanApprovers: with it, only their spec and plan labels end a wait or name an approver. */
  approvers?: string[] | undefined;
  needed: Set<Row>;
  /** The row the change is on, when it is not the stage's own. */
  at?: Row | undefined;
  local: boolean;
  /** The pull request's last update: when a local wait has no earlier stage end to date from. */
  updatedAt: string;
  now: number;
}): { timeline: TimelineEntry[]; current: Current } {
  const nowIso = new Date(i.now).toISOString();
  const curRow = i.at ?? ROW_OF_STAGE[i.stage];
  // The review row exists only for a repository with the AI reviewer on (it is then needed): off, the five rows of old.
  const rows = ROWS.filter((r) => r !== 'review' || i.needed.has('review'));
  const curIdx = curRow === null ? rows.length : rows.filter((r) => ROWS.indexOf(r) < ROWS.indexOf(curRow)).length;
  const humans = i.runs.filter(humanRun);
  // The API lists runs newest first.
  const latest = humans[0];
  const running = latest !== undefined && (latest.status === 'in_progress' || latest.status === 'queued') ? latest : undefined;

  const agent = new Map<Row, Span[]>(ROWS.map((r) => [r, []]));
  for (const r of humans) {
    if (r.status !== 'completed' || !valid(r.run_started_at) || t(r.updated_at) < t(r.run_started_at)) continue;
    const span = { from: r.run_started_at, to: r.updated_at };
    const row = agentRowOfRun(span, i.commits);
    if (row !== null) agent.get(row)!.push(span);
  }
  // The run at work: a listed one, or one a /zforge comment started (GitHub does not list it under the branch).
  const startedAt = running ? running.run_started_at : i.stoppedAt;
  if (i.status === 'agent' && curRow !== null && valid(startedAt)) {
    agent.get(curRow)!.push({ from: startedAt, to: nowIso, open: true });
  }

  const humanLabeled = (label: string, by?: string[]): string[] => {
    const allowed = by === undefined ? undefined : new Set(by.map((r) => r.toLowerCase()));
    return i.labelEvents
      .filter((e) => e.label === label && e.action === 'labeled' && e.actor !== '' && !isBotLogin(e.actor) && valid(e.createdAt) && (allowed === undefined || allowed.has(e.actor.toLowerCase())))
      .map((e) => e.createdAt!);
  };
  const marked = (marker: string): string[] => i.comments.filter((m) => m.body?.includes(marker) && valid(m.created_at)).map((m) => m.created_at);
  const commitTimes = (row: Row): string[] => commitsListing(i.commits, EVIDENCE[row]).map((c) => c.at);
  const allowed = new Set(i.reviewers.map((r) => r.toLowerCase()));
  const reviewerApprovals = i.reviews
    .filter((r) => r.state === 'APPROVED' && r.user?.login && !isBotLogin(r.user.login) && allowed.has(r.user.login.toLowerCase()) && valid(r.submitted_at))
    .map((r) => r.submitted_at!);

  /** Each row's gate: what starts a wait and what ends it. */
  const gates: Partial<Record<Row, { starts: string[]; ends: string[] }>> = {
    spec: { starts: commitTimes('spec'), ends: humanLabeled('zforge:spec-approved', i.approvers) },
    plan: { starts: commitTimes('plan'), ends: humanLabeled('zforge:plan-approved', i.approvers) },
    verify: { starts: marked(MARKERS['await-review']!), ends: reviewerApprovals },
    deploy: { starts: marked(MARKERS['await-deploy-approval']!), ends: humanLabeled('zforge:deploy-approved') },
  };
  // The label approvals the stage machine counts: each gate label's last event, still labeled, by a person.
  const inEffect = new Map(limitApprovals(approvalsFromEvents(i.labelEvents), i.approvers).filter((a) => !isBotLogin(a.actor)).map((a) => [a.gate, a.actor]));
  const approverOf: Record<Row, () => string | null> = {
    spec: () => inEffect.get('spec') ?? null,
    plan: () => inEffect.get('plan') ?? null,
    build: () => null,
    verify: () => reviewApprover(i.reviews, i.reviewers, currentCodeCommits(i.commits)),
    // The AI review's gate passes on green (or an override label), never on a person's approval of the row.
    review: () => null,
    // A deployment approved in the GitHub environment has no label: no name to show.
    deploy: () => inEffect.get('deploy') ?? null,
  };

  const timeline: TimelineEntry[] = rows.map((row, idx) => {
    const state: TimelineEntry['state'] = !i.needed.has(row) ? 'not-needed' : idx < curIdx ? 'done' : idx === curIdx ? 'current' : 'todo';
    const gate = gates[row];
    let wait = gate ? pair(gate.starts, gate.ends) : [];
    if (state === 'current' && i.status === 'waiting' && i.waitingSince !== null) {
      const since = i.waitingSince;
      // A wait "ended" by an approval that no longer counts (removed or revoked) is still open: the open wait replaces it.
      wait = [...wait.filter((w) => t(w.to) <= t(since)), { from: since, to: nowIso, open: true }];
    }
    const spans = agent.get(row)!.sort(byFrom);
    return {
      row,
      state,
      agent: spans,
      wait: wait.sort(byFrom),
      // Only a gate that is past has an approver.
      approvedBy: state === 'done' ? approverOf[row]() : null,
      // A row whose evidence a local run committed is local even without the label (or a progress file).
      local: (i.local || commitsListing(i.commits, EVIDENCE[row]).some((c) => c.localRun)) && spans.length === 0 && (state === 'done' || state === 'current'),
    };
  });

  let current: Current;
  if (i.status === 'failed' || i.status === 'limited') {
    current = { kind: i.status, since: i.stoppedAt ?? humans.find((r) => r.status === 'completed' && r.conclusion === 'failure')?.updated_at ?? null };
  } else if (i.status === 'done') {
    current = { kind: 'done', since: null };
  } else if (i.status === 'waiting') {
    current = { kind: i.stage === 'await-decision' ? 'waiting-decision' : 'waiting', since: i.waitingSince };
  } else if (running || i.stoppedAt !== undefined) {
    current = { kind: i.stage === 'ai-review' ? 'ai-review' : 'agent-ci', since: valid(startedAt) ? startedAt : null };
  } else if (i.local) {
    // The previous stage's end: a CI run's end, an approval, or (for a stage run locally) its evidence commit.
    const ends = [
      ...timeline.slice(0, curIdx).flatMap((e) => [...e.agent, ...e.wait].map((s) => s.to)),
      ...rows.slice(0, curIdx).flatMap(commitTimes),
    ];
    const prev = ends.filter(valid).sort((a, b) => t(a) - t(b)).pop();
    current = { kind: 'waiting-local', since: prev ?? i.updatedAt };
  } else {
    current = { kind: i.stage === 'ai-review' ? 'ai-review' : 'agent-ci', since: null };
  }
  return { timeline, current };
}

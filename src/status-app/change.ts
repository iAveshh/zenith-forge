import { isJiraChange } from '../change-id.js';
import { unsigned } from '../github/signature.js';
import { REVIEW_RUN_JOB_MINUTES } from '../ci/timeouts.js';
import { parseCost, type CostRecord } from '../evidence/cost.js';
import { nothingReported, summarize, totalOf, type Spend } from '../evidence/spend.js';
import { ConfigError, parseConfig } from '../config/load.js';
import { specPlanApprovers, type ZforgeConfig, type Tier } from '../config/schema.js';
import { AI_REVIEW_OVERRIDE, aiReviewFactsOf } from '../gates/facts.js';
import { acceptable, mergeAsked } from '../review/accepted.js';
import { nextStage, requiredGates, type AiReviewFacts } from '../gates/gates.js';
import { parseScanRecord, presentModes, scanFact } from '../scan/record.js';
import { checksFact, parseChecksRecord } from '../checks/record.js';
import { questionFacts } from '../evidence/document.js';
import { docStandardOf } from '../evidence/folder.js';
import {
  approvalsFromEvents, limitApprovals,
  isBotLogin,
  type LabelEvent,
  labelEventsFromRest,
  REVOKE_MARKER,
  reviewApproved,
  reviewsFromRest,
  type RestLabelEvent,
  type RestReview,
  type IssueComment,
} from '../github/client.js';
import { identityOf, isGateRecord, isZforge, type Identity } from '../github/identity.js';
import { parseCommand } from '../github/command.js';
import type { UsageLimit } from '../harness/types.js';
import { fingerprint, type Finding, type Severity } from '../review/findings.js';
import type { ReviewLevel } from '../review/level.js';
import { answeredIds, DECISIONS_RECORD, decisionEntry, parseIdMap, parseReviewRecord, REPLIES_RECORD, replyEntry, REVIEW_RECORD, type Decisions, type Replies, type ReviewRecord } from '../review/records.js';
import { GithubReadError, type ReadClient } from './github.js';
import { buildTimeline, GRACE, humanRun, type Current, type Login, MARKERS, type RawComment, type RawRun, type Row, type Status, type TimelineEntry, type ViewStage } from './timeline.js';
import { roadOf, type RoadView } from './road.js';
import { currentCodeCommits, factsFromCommits, parseCommits, verifiedCodeOf } from './trailers.js';

export { MARKERS, type Status } from './timeline.js';

/** What a card shows for one zforge pull request. */
export interface ChangeView {
  /** With approvals.reviewersOnly and the change waiting at its spec or plan: who alone approves. */
  approvers?: string[];
  pr: number;
  id: string;
  title: string;
  url: string;
  issue: number | null;
  issueAuthor: string | null;
  stage: ViewStage;
  status: Status;
  /** With status `limited`: the limit's name and reset time, each null when the comment does not give it. */
  limit?: UsageLimit;
  waitingSince: string | null;
  tests: 'passed' | 'failed' | 'unknown';
  verdict: string;
  costUsd: number | null;
  /** Tokens and spend for each agent and in total; null (or absent) when the agent reported nothing. */
  spend?: Spend | null;
  deployed: boolean | null;
  tier: Tier;
  branch: string;
  updatedAt: string;
  timeline: TimelineEntry[];
  current: Current;
  /** The road of a small ticket, when the branch or zforge's comments show one. */
  road?: RoadView;
  /** The ticket opener, or the pull request's author. */
  owner: string | null;
  /** When the newest workflow run a person started began; null (or absent) when there is none. */
  lastRunAt?: string | null;
  /** The repository has the AI reviewer on: the timeline, lane and stage bars then have a review row. Absent when off. */
  aiReview?: boolean;
  /** The AI review of the tip, with the reviewer on and a record at the head. Model-visible: no agent or comment text. */
  review?: ReviewView;
  /**
   * A Jira change (jira.tickets): its key, and its page on the Jira site (https://<site>/browse/<KEY>). url is null with
   * a cloudId-only config: the site name is not known without a token. Absent for other changes.
   */
  ticket?: { key: string; url: string | null };
}

/** The Jira ticket of a change id, when jira.tickets is on and the id is a key of its project. */
export function jiraTicketOf(cfg: ZforgeConfig, id: string): ChangeView['ticket'] {
  const j = cfg.jira;
  if (j?.tickets !== true || !isJiraChange(id, j.projectKey)) return undefined;
  return { key: id, url: j.site === undefined ? null : `https://${j.site}/browse/${id}` };
}

export type ReviewItemState = 'open' | 'fixed' | 'accepted' | 'dismissed' | 'not-confirmed' | 'waiting' | 'decided';

/** The AI review as a card shows it: counts, severities and validated `file:line` only (titles and bodies are in ReviewText). */
export interface ReviewView {
  round: number;
  /** The review level of the record, only when the record has one (aiReview.level or aiReview.levels is set). */
  level?: ReviewLevel;
  /** Green for the tip's code (a record for older code is never green). */
  green: boolean;
  /** Open high, medium and low findings, and decisions waiting on an answer. */
  counts: { high: number; medium: number; low: number; decision: number };
  e2e: { passed: number; failed: number };
  items: {
    /** An opaque key (the finding's place in the record): the reviewer-chosen id stays out of model-visible output. */
    key: string;
    severity: Severity;
    /** The finding's file when it is short plain text (at most 300 characters, no control characters), else "(file)". */
    file: string;
    line?: number;
    /** A decision is waiting until answered, then decided; any other finding has its record status. */
    state: ReviewItemState;
    /** The round the finding was first seen open in (the latest round when the history does not show it). */
    round: number;
    /** zforge's comment posting the finding. */
    url?: string;
  }[];
}

/** One pull request comment, for the view only: its body is untrusted text (anyone can comment). */
export interface ReviewComment {
  id: number;
  author: string;
  at: string;
  body: string;
  /** zforge: a zforge marker in a comment by the workflow or zforge's own login; person: any other comment. */
  kind: 'zforge' | 'person';
  url: string;
  /** The key of the review item the comment is about (ReviewView items). */
  findingKey?: string;
}

/**
 * The text of a change's AI review and its pull request comments: app-only (zforge_poll), never on a ChangeView.
 * `findings` maps each item key to the finding's id, title and body.
 */
export interface ReviewText {
  findings: Record<string, { id: string; title: string; body: string }>;
  comments: ReviewComment[];
}

/** A pull request review comment (on a line of the code), as `/pulls/{n}/comments` lists it. */
export type RawReviewComment = { id: number; body?: string; created_at: string; user?: Login; html_url?: string; in_reply_to_id?: number };

/** The fields of a REST pull request list item that a change needs. */
export interface PullSummary {
  number: number;
  title: string;
  html_url: string;
  head: { ref: string; sha: string; repo?: { full_name?: string } | null };
  base: { repo?: { full_name?: string } | null };
  updated_at: string;
  created_at: string;
  merged_at: string | null;
  state: string;
  labels?: { name?: string }[];
  user?: { login?: string } | null;
}

export type RawCommit = { sha: string; commit: { message: string; committer: { date: string } } };
export type { Login, RawComment, RawRun } from './timeline.js';

/** Runs looked at to find the latest one a person started (each zforge bot push adds an empty run). */
const RUNS_PAGE = 20;

const WAITING_STAGES: ReadonlySet<string> = new Set(['await-spec-approval', 'await-spec-answer', 'await-plan-approval', 'await-decision', 'await-ai-review-help', 'await-review', 'await-deploy-approval', 'ci', 'await-ci', 'await-scan', 'await-checks']);
const TIERS: readonly string[] = ['low', 'medium', 'high'];

/** An evidence file at `ref` as text: undefined when it is missing (404). */
async function evidenceText(c: ReadClient, repo: string, id: string, name: string, ref: string): Promise<string | undefined> {
  try {
    const { data } = await c.get<{ content?: string; encoding?: string }>(
      `/repos/${repo}/contents/zforge-evidence/${encodeURIComponent(id)}/${name}?ref=${encodeURIComponent(ref)}`,
    );
    if (typeof data?.content !== 'string' || data.encoding !== 'base64') return undefined;
    return Buffer.from(data.content, 'base64').toString('utf8');
  } catch (e) {
    if (e instanceof GithubReadError && e.status === 404) return undefined;
    throw e;
  }
}

/** A JSON evidence file at `ref`: undefined when it is missing (404) or not valid JSON. */
export async function evidence(c: ReadClient, repo: string, id: string, name: string, ref: string): Promise<unknown> {
  const text = await evidenceText(c, repo, id, name, ref);
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch (e) {
    if (e instanceof SyntaxError) return undefined;
    throw e;
  }
}

/**
 * The pull request's branch lives in the repository it asks to merge into: fork pull requests (and those of deleted
 * forks) are not zforge changes. Both names come from the same GitHub answer, so a renamed repository changes nothing.
 */
export const fromRepo = (pr: PullSummary): boolean => {
  const head = pr.head.repo?.full_name;
  const base = pr.base?.repo?.full_name;
  return typeof head === 'string' && typeof base === 'string' && head.toLowerCase() === base.toLowerCase();
};

/** `cost.json`'s cost: null when it is missing, not a number, damaged, or says it was not reported. */
export function costOf(cost: unknown): number | null {
  const c = cost as { costUsd?: unknown; reported?: unknown; runs?: unknown } | undefined | null;
  if (c?.reported === false) return null;
  // Runs that all gave no figure add up to 0, which is not what they cost.
  if (c?.costUsd === 0 && Array.isArray(c.runs) && c.runs.length > 0 && c.runs.every((r) => (r as { costUsd?: unknown } | null)?.costUsd === null)) return null;
  if (typeof c?.costUsd !== 'number') return null;
  try {
    return totalOf(parseCost(JSON.stringify(cost)));
  } catch {
    return null;
  }
}

/** `cost.json` as zforge reads it; null when it is missing, of another shape or damaged. */
export function costRecordOf(cost: unknown): CostRecord | null {
  if (cost === undefined) return null;
  try {
    const record = parseCost(JSON.stringify(cost));
    totalOf(record);
    return record;
  } catch {
    return null;
  }
}

/** The tokens and spend of a cost record; null when there is none or the harness reports nothing. */
export function spendOf(record: CostRecord | null): Spend | null {
  if (record === null) return null;
  let spend: Spend;
  try {
    spend = summarize(record);
  } catch {
    return null;
  }
  // Runs of a harness that reports costs are shown even without a figure: their spend is unknown.
  return nothingReported(spend) && (!spend.reported || spend.total.runs === 0) ? null : spend;
}

/** A read refused with 403 or 404 (no permission for that endpoint, or gone) gives `fallback`; any other failure is thrown. */
const refused = <T>(fallback: T) => (e: unknown): T => {
  if (e instanceof GithubReadError && (e.status === 403 || e.status === 404)) return fallback;
  throw e;
};

/** A 404 (deleted or transferred issue) reads as nothing; any other failure is thrown. */
export const notFound = (e: unknown): null => {
  if (e instanceof GithubReadError && e.status === 404) return null;
  throw e;
};

export const later = (a: string | undefined, b: string): string => (a !== undefined && Date.parse(a) >= Date.parse(b) ? a : b);

/** A REST comment's author, as identity.ts reads one. */
const authorOf = (m: { user?: Login }): { login: string; authorId?: number } =>
  ({ login: m.user?.login ?? '', ...(typeof m.user?.id === 'number' ? { authorId: m.user.id } : {}) });

/** The newest revocation of approvals: the workflow bot's own record only (an App's copy counts for nothing). */
export const newestRevocation = (comments: RawComment[]): string | null =>
  newestMarked(comments.filter((m) => isGateRecord(authorOf(m))), REVOKE_MARKER);

/** The newest of the comments that contain `marker`, optionally only those by `author`. */
export const newestMarked = (comments: RawComment[], marker: string, author?: string): string | null =>
  comments
    .filter((m) => m.body?.includes(marker) && (author === undefined || m.user?.login === author) && !Number.isNaN(Date.parse(m.created_at)))
    .map((m) => m.created_at)
    .sort((a, b) => Date.parse(a) - Date.parse(b))
    .pop() ?? null;

/** The two sentences of limitComment (src/harness/usage-limit.ts) the app reads, each on its own line; 2.x wrote them plain. */
const LIMIT = String.raw`the Claude (?:licence|account) reached its ([A-Za-z0-9][A-Za-z0-9 -]{0,30}) limit`;
const LIMIT_NAME = new RegExp(String.raw`^(?:Zforge paused at stage [a-z-]{1,40}: ${LIMIT}\. The limit is what stopped it, not this change\.|\*\*zforge stopped: ${LIMIT}\.\*\*)$`);
const LIMIT_RESETS = /^(?:> \*\*What to do:\*\* )?The limit resets (?:at|on) ((?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, (?:\d{4}, )?)?\d{1,2}(?::\d{2})?(?:am|pm) \([A-Za-z0-9_+:/-]{1,40}\))\. After that, /;

/**
 * What the workflow's comment says about `run` pausing at a usage limit; null when it did not. Only the workflow bot's
 * comment that starts with this run's marker counts, posted since the run started (a re-run keeps the id). Nothing of
 * the comment but a name and a reset time of the expected shape is returned.
 */
export function usageLimitOf(comments: RawComment[], who: Identity, run: RawRun): UsageLimit | null {
  const started = Date.parse(run.run_started_at ?? '');
  const marker = `<!-- zforge:usage-limit ${run.id} -->`;
  const body = comments.find((m) => isZforge(authorOf(m), who) && m.body?.startsWith(marker) && Date.parse(m.created_at) >= started)?.body;
  return body === undefined ? null : limitIn(body);
}

/** The limit's name and reset time, as a usage limit comment words them. */
function limitIn(body: string): UsageLimit {
  const lines = unsigned(body).split(/\r?\n/);
  // Line 1 names the limit; the reset time is on line 3 of a 2.x comment and on line 4 inside the box of a newer one.
  const m = LIMIT_NAME.exec(lines[1] ?? '');
  const name = m?.[1] ?? m?.[2] ?? null;
  // "usage limit" is what the comment says without a name.
  return { name: name === 'usage' ? null : name, resets: LIMIT_RESETS.exec(lines[3] ?? '')?.[1] ?? LIMIT_RESETS.exec(lines[4] ?? '')?.[1] ?? null };
}

/** A state a comment gives the change: `since` is that comment's time. `limit` is set only with `limited`. */
export interface Stop {
  status: 'limited' | 'failed' | 'agent';
  since: string;
  limit: UsageLimit | null;
}

const LIMIT_COMMENT = /^<!-- zforge:usage-limit \d+ -->/;
/** The hidden marker lines some of the workflow's comments start with. */
const MARKER_LINES = /^(?:<!-- zforge:[^\n]*-->\r?\n)+/;
/** The comment on the command a failed run had claimed (src/github/command.ts), as 2.x and as now. */
const COMMAND_FAILED = ['Zforge: the run for the `/zforge', '**zforge stopped: the run for `/zforge'];
/** Stops that wait for a person but are no failed run: a conflict, a paused AI review or a gate the run got to. */
const NO_FAILURE = /<!-- zforge:(?:conflict-help|resolve-help|await-deploy-approval|await-ci|await-scan|await-checks|ai-review-paused) /;
/** How the workflow's comments start when a run ended without success and a person has to act (src/ci, src/git, src/github). */
const RUN_FAILED = [
  'Zforge run failed',
  'Zforge stopped',
  '**zforge stopped',
  'Zforge iteration cap reached',
  ...COMMAND_FAILED,
  'Zforge: the deploy failed',
  'Zforge: the deploy ran',
];
/** The fallback text of a second stop at a usage limit, which has no marker (src/ci/script.ts). */
const PAUSED_UNMARKED = ['Zforge paused at stage', '**zforge stopped: the usage limit was reached.**'];
/** The workflow's comments that show a run got as far as a gate (src/github/gate.ts), or to a merge conflict. */
const MOVED_ON = [...Object.values(MARKERS), '<!-- zforge:spec-ready', '<!-- zforge:spec-question', '<!-- zforge:spec-still-open', '<!-- zforge:plan-ready', '<!-- zforge:conflict-help'];
/** Who the workflow starts a run for (src/ci/workflow.ts). */
const MAY_RUN: ReadonlySet<string> = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
/** A command with nothing to show for it counts no longer than the longest run job, plus a little for its start. */
const COMMAND_MS = (REVIEW_RUN_JOB_MINUTES + 10) * 60_000;

/**
 * What the comments say about an open change after a run paused at a usage limit; null when there was no pause, or
 * something moved the change on after the last stop (the pause, or a later failure or pause). GitHub lists a run started
 * by a comment under the default branch, so `runs` (the branch's runs by a person, newest first) never has a `/zforge`
 * run: only the comments tell what happened to it. With `atGate` (the stage by the facts waits for a person) a command
 * that counts no longer also resolves the stop: a run with nothing to do at a gate leaves neither a commit nor a comment.
 */
export function stopOf(comments: RawComment[], who: Identity, runs: RawRun[], newestCommit: string | null, now: number, atGate = false): Stop | null {
  const byTime = comments.filter((m) => !Number.isNaN(Date.parse(m.created_at))).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  let last: Stop | null = null;
  /** The time of the newest pause. */
  let paused = 0;
  /** After the last stop: a run got to a gate; the newest command that starts a run. */
  let moved = false;
  let command: string | null = null;
  for (const m of byTime) {
    const login = m.user?.login ?? '';
    const body = m.body ?? '';
    const since = m.created_at;
    const at = Date.parse(since);
    if (isZforge(authorOf(m), who)) {
      const text = unsigned(body).replace(MARKER_LINES, '');
      let stop: Stop | null = null;
      if (LIMIT_COMMENT.test(body)) stop = { status: 'limited', since, limit: limitIn(body) };
      // Nothing counts before the first pause.
      else if (last === null) continue;
      else if (PAUSED_UNMARKED.some((start) => text.startsWith(start))) stop = { status: 'limited', since, limit: { name: null, resets: null } };
      // The run that paused may also say that its command failed: that is the same stop.
      else if (!NO_FAILURE.test(body) && RUN_FAILED.some((start) => text.startsWith(start)) && !(COMMAND_FAILED.some((start) => text.startsWith(start)) && at - paused <= GRACE)) stop = { status: 'failed', since, limit: null };
      if (stop === null) {
        moved ||= MOVED_ON.some((mark) => body.includes(mark));
        continue;
      }
      if (stop.status === 'limited') paused = at;
      last = stop;
      moved = false;
      command = null;
    } else if (last !== null && !isBotLogin(login) && MAY_RUN.has(m.author_association ?? '') && (parseCommand(body)?.kind ?? 'unknown') !== 'unknown') {
      command = since;
    }
  }
  if (last === null || moved) return null;
  const stopped = Date.parse(last.since);
  // A listed run under way, or one started since, says more than any comment. A skipped or cancelled one says nothing:
  // any label, or an outsider's line comment, starts a skipped run.
  const real = runs.filter((r) => r.conclusion !== 'skipped' && r.conclusion !== 'cancelled');
  if (['in_progress', 'queued', 'waiting'].includes(real[0]?.status ?? '')) return null;
  if (real.some((r) => Date.parse(r.run_started_at ?? '') > stopped)) return null;
  // A failing run pushes its evidence before it comments, so a stop is moved on only by a commit after its comment.
  // The 2 minutes: zforge's own commits are pushed around its comments, with times from the runner's clock.
  if (newestCommit !== null && Date.parse(newestCommit) > stopped + GRACE) return null;
  if (command === null) return last;
  if (now - Date.parse(command) <= COMMAND_MS) return { status: 'agent', since: command, limit: null };
  // A command whose run was cancelled or timed out, or ended with no commit and no comment, counts no longer: the
  // stop before it stands, except at a gate.
  return atGate ? null : last;
}

const VERDICT = /^(APPROVE|CONCERNS|BLOCK\w*|REJECT\w*)/i;

function verdictOf(checkpoints: unknown): string {
  if (!Array.isArray(checkpoints)) return 'see review';
  // zforge's own record before the deploy of a small change is no agent's verdict.
  const entry = [...checkpoints].reverse().find((e) => (e?.id === 'pre-deploy' || e?.id === 'pre-done') && e.source !== 'zforge');
  const summary = typeof entry?.summary === 'string' ? entry.summary.trim().replace(/^Reviewer verdict\s+/i, '') : '';
  return VERDICT.exec(summary)?.[1].toUpperCase() ?? 'see review';
}

function testsOf(result: unknown): ChangeView['tests'] {
  const code = (result as { exitCode?: unknown } | undefined)?.exitCode;
  return typeof code !== 'number' ? 'unknown' : code === 0 ? 'passed' : 'failed';
}

/** zforge.yaml from the default branch. */
export async function readConfig(c: ReadClient, repo: string, defaultBranch: string): Promise<ZforgeConfig> {
  const { data } = await c.get<{ content?: unknown } | null>(`/repos/${repo}/contents/zforge.yaml?ref=${encodeURIComponent(defaultBranch)}`);
  if (typeof data?.content !== 'string') throw new ConfigError(`Cannot read config ${repo}:zforge.yaml: GitHub returned no file content`);
  return parseConfig(Buffer.from(data.content, 'base64').toString('utf8'), `${repo}:zforge.yaml`);
}

/** One zforge pull request as a card shows it: its stage by zforge's own rule, and its evidence. */
export async function readChange(c: ReadClient, repo: string, pr: PullSummary, cfg: ZforgeConfig, now: number = Date.now()): Promise<ChangeView> {
  return (await readChangeAndText(c, repo, pr, cfg, { now })).view;
}

/**
 * A change as `readChange` reads it, plus the text of its AI review and pull request comments (null with the reviewer
 * off), which only the view may get. `zforgeLogin` is the login zforge posts as in local runs.
 */
export async function readChangeAndText(c: ReadClient, repo: string, pr: PullSummary, cfg: ZforgeConfig,
  o: { now?: number; zforgeLogin?: string } = {}): Promise<{ view: ChangeView; reviewText: ReviewText | null }> {
  const now = o.now ?? Date.now();
  const base = `/repos/${repo}`;
  const n = pr.number;
  const id = pr.head.ref.replace(/^zforge\//, '');
  const issueMatch = /^issue-(\d+)$/.exec(id);
  const issue = issueMatch ? Number(issueMatch[1]) : null;
  const file = (name: string) => evidence(c, repo, id, name, pr.head.sha);

  const [rawCommits, rawEvents, rawReviews, comments, runs, meta, testResult, checkpoints, cost, deploy, issueData, ai] = await Promise.all([
    c.getAll<RawCommit>(`${base}/pulls/${n}/commits`),
    c.getAll<RestLabelEvent>(`${base}/issues/${n}/events`),
    c.getAll<RestReview>(`${base}/pulls/${n}/reviews`),
    c.getAll<RawComment>(`${base}/issues/${n}/comments`),
    c
      .get<{ workflow_runs?: RawRun[] }>(`${base}/actions/workflows/zforge.yml/runs?branch=${encodeURIComponent(pr.head.ref)}&per_page=${RUNS_PAGE}`)
      .catch(refused({ data: { workflow_runs: [] as RawRun[] } })),
    file('meta.json'),
    file('test-result.json'),
    file('checkpoints.json'),
    file('cost.json'),
    file('deploy.json'),
    issue === null ? null : c.get<{ title?: string; user?: { login?: string } | null; labels?: { name?: string }[] }>(`${base}/issues/${issue}`).catch(notFound),
    // With the reviewer off nothing more is read: the change reads exactly as before.
    cfg.aiReview.enabled ? readAi(c, base, n, file) : null,
  ]);

  const metaTier = (meta as { tier?: unknown } | undefined)?.tier;
  const tier: Tier = typeof metaTier === 'string' && TIERS.includes(metaTier) ? (metaTier as Tier) : cfg.tiers.default;
  const commits = parseCommits(rawCommits);
  const facts = factsFromCommits(commits, deploy);
  // As src/gates/facts.ts: under documentation standard 3 a question that needs an answer holds the change.
  const spec = docStandardOf(meta) === 3 ? await evidenceText(c, repo, id, 'spec.md', pr.head.sha) : undefined;
  if (spec !== undefined && spec.trim() !== '') facts.specQuestions = questionFacts(spec);
  // The key scan's record, so that a change it holds shows so; how far it covers the branch only zforge's run can tell.
  const { secrets, packages } = cfg.securityScan;
  if ((secrets === 'stop' || packages === 'stop') && facts.built) {
    const text = await evidenceText(c, repo, id, 'security-scan.json', pr.head.sha);
    const record = text === undefined ? null : parseScanRecord(text);
    const scan = record === null ? undefined : scanFact(record, { modes: presentModes(record, cfg.securityScan), covered: true, change: id });
    if (scan !== undefined) facts.scan = scan;
  }
  // The checks' record likewise: whether it is for the head's code only zforge's run can tell.
  const { lintCommand: lint, typeCommand: types } = cfg.stack;
  if ((lint !== undefined || types !== undefined) && facts.built) {
    const text = await evidenceText(c, repo, id, 'checks.json', pr.head.sha);
    const record = text === undefined ? null : parseChecksRecord(text);
    if (record !== null) {
      const checks = checksFact(record, { commands: { ...(lint === undefined ? {} : { lint }), ...(types === undefined ? {} : { types }) }, codeSig: record.codeSig });
      // `unchecked`: the record is not of the commands that are set, which says nothing about a wait.
      if (checks !== undefined && checks.state !== 'unchecked') facts.checks = checks;
    }
  }
  const labelEvents = labelEventsFromRest(rawEvents);
  const seen = reviewsFromRest(rawReviews, rawEvents);
  let reviews = seen;
  if (ai !== null) {
    facts.aiReview = await aiFacts(ai, verifiedCodeOf(commits), labelEvents, comments);
    // As src/gates/facts.ts: with the reviewer on (not overridden), an approval counts only after the green record.
    if (!facts.aiReview.overridden || facts.aiReview.accepted !== undefined) {
      const greenAt = Date.parse(facts.aiReview.accepted?.at ?? facts.aiReview.greenAt ?? '');
      reviews = reviews.filter((r) => r.state.toUpperCase() !== 'APPROVED' || Date.parse(r.submittedAt ?? '') > greenAt);
    }
  }
  // As zforge: an approval counts only on a commit that carries the head's code (no code pushed after it).
  facts.reviewApproved = reviewApproved(reviews, cfg.reviewers, currentCodeCommits(commits));
  // As src/cli/facts.ts: every approval older than the workflow's newest revocation comment is stale.
  const revoked = newestRevocation(comments);
  if (revoked !== null) {
    facts.specUpdatedAt = later(facts.specUpdatedAt, revoked);
    facts.planUpdatedAt = later(facts.planUpdatedAt, revoked);
    if (facts.deployUpdatedAt !== undefined) facts.deployUpdatedAt = later(facts.deployUpdatedAt, revoked);
  }
  const onRoad = roadOf({
    commits,
    comments,
    events: labelEvents,
    labels: [...(pr.labels ?? []), ...(issueData?.data?.labels ?? [])].map((l) => l.name ?? ''),
    who: identityOf(cfg),
    open: cfg.smallTickets.enabled && cfg.aiReview.enabled && tier !== 'high',
  });
  const road = onRoad?.view;
  if (road !== undefined) {
    const { maxLines, maxFiles } = cfg.smallTickets;
    facts.road = { road: road.state === 'stopped' ? 'over' : road.state === 'accepted' ? 'full' : 'short', maxLines, maxFiles };
  }
  const gates = requiredGates(cfg, tier);
  const approvers = specPlanApprovers(cfg);
  let stage: ChangeView['stage'] = nextStage(
    gates,
    // With approvals.reviewersOnly only a listed login's label shows as an approval. Unlike zforge, write access is not checked here.
    limitApprovals(approvalsFromEvents(labelEvents), approvers),
    [],
    facts,
    tier,
    cfg.deploy.approval,
  );

  let status: Status = WAITING_STAGES.has(stage) ? 'waiting' : stage === 'done' ? 'done' : 'agent';
  let waitingSince: string | null = null;
  let limit: UsageLimit | null = null;
  // Runs a bot triggered (the empty runs GitHub creates for zforge's own pushes) say nothing about the change.
  const personRuns = (runs.data.workflow_runs ?? []).filter(humanRun);
  const run = personRuns[0];
  const newestCommit = commits.length > 0 ? commits[commits.length - 1].at : null;
  // The run that waits for an approval: the newest, or, while the change is at deploy, an earlier one (a newer run asks
  // for no second deploy of the same code, so it succeeds and the earlier request stays open).
  const held = run?.status === 'waiting' ? run
    : stage === 'deploy' && run?.status === 'completed' && run.conclusion === 'success' ? runs.data.workflow_runs?.find((r) => r.status === 'waiting') : undefined;
  const closed = pr.state === 'closed' || pr.merged_at !== null;
  // Nothing is left to stop once the facts say done.
  const stop = closed || stage === 'done' ? null : stopOf(comments, identityOf(cfg), personRuns, newestCommit, now, WAITING_STAGES.has(stage));
  if (closed) {
    // A closed or merged change is finished: no run can make it failed or at work.
    status = 'done';
  } else if (run && (run.status === 'in_progress' || run.status === 'queued')) {
    status = 'agent';
  } else if (held && (await c.getAll<unknown>(`${base}/actions/runs/${held.id}/pending_deployments`).catch(refused([]))).length > 0) {
    stage = 'pending-deployment';
    status = 'waiting';
    waitingSince = held.updated_at;
  } else if (stop !== null) {
    ({ status, limit } = stop);
  } else if (run && run.status === 'completed' && run.conclusion === 'failure' && (newestCommit === null || Date.parse(run.updated_at) > Date.parse(newestCommit))) {
    // A run that paused at a limit left a comment, which stopOf read: with no stop here, the change has moved on.
    if (usageLimitOf(comments, identityOf(cfg), run) === null) status = 'failed';
  }

  // Only a change waiting on a person has a waiting time; a pending deployment keeps the run's.
  if (status !== 'waiting') waitingSince = null;
  else if (stage === 'await-spec-approval' || stage === 'await-spec-answer') waitingSince = facts.specUpdatedAt ?? null;
  else if (stage === 'await-plan-approval') waitingSince = road?.state === 'stopped' ? (onRoad!.stoppedAt ?? null) : (facts.planUpdatedAt ?? null);
  else if (stage === 'await-review' || stage === 'await-deploy-approval' || stage === 'await-ci' || stage === 'await-scan' || stage === 'await-checks') waitingSince = newestMarked(comments, MARKERS[stage]!);
  else if (stage === 'await-decision' || stage === 'await-ai-review-help') waitingSince = ai?.rec?.at ?? null;

  const issueInfo = issueData?.data;
  // Every change drafts a spec and a plan, builds and verifies; only a deploy gate makes the deploy stage happen.
  // A small ticket has no plan, so none is missed.
  const needed = new Set<Row>(road === undefined ? ['spec', 'plan', 'build', 'verify'] : ['spec', 'build', 'verify']);
  if (cfg.aiReview.enabled) needed.add('review');
  if (gates.includes('deploy')) needed.add('deploy');
  const { timeline, current } = buildTimeline({
    commits,
    runs: runs.data.workflow_runs ?? [],
    labelEvents,
    reviews: rawReviews.map((r, i) => ({ ...r, state: seen[i]!.state })),
    comments,
    stage,
    status,
    waitingSince,
    stoppedAt: stop?.since,
    reviewers: cfg.reviewers,
    approvers,
    needed,
    // A stop waits between the build and the full check, not at a plan.
    ...(road?.state === 'stopped' && stage === 'await-plan-approval' ? { at: 'verify' as const } : {}),
    local: pr.labels?.some((l) => l.name === 'zforge:local') ?? false,
    updatedAt: pr.updated_at,
    now,
  });
  const issueAuthor = issueInfo?.user?.login ?? null;
  const read = ai === null ? null : reviewOf(ai, facts.aiReview!, comments, identityOf(cfg), o.zforgeLogin);
  const ticket = jiraTicketOf(cfg, id);
  const view: ChangeView = {
    pr: n,
    id,
    title: (issueInfo && typeof issueInfo.title === 'string' ? issueInfo.title : null) ?? pr.title,
    url: pr.html_url,
    issue,
    issueAuthor,
    stage,
    status,
    ...(limit === null ? {} : { limit }),
    waitingSince,
    tests: testsOf(testResult),
    // On the short road the builder checks nothing itself.
    verdict: road?.state === 'short' && verdictOf(checkpoints) === 'see review' ? 'no check by the builder' : verdictOf(checkpoints),
    costUsd: costOf(cost),
    spend: spendOf(costRecordOf(cost)),
    deployed: deploy === undefined ? null : (deploy as { success?: unknown } | null)?.success === true,
    tier,
    branch: pr.head.ref,
    updatedAt: pr.updated_at,
    timeline,
    current,
    // Only a change that waits has a next step: a finished or a running one is not to be acted on.
    ...(road === undefined ? {} : { road: status === 'waiting' ? road : { state: road.state, ...(road.reason === undefined ? {} : { reason: road.reason }) } }),
    owner: issueAuthor ?? pr.user?.login ?? null,
    lastRunAt: run?.run_started_at && !Number.isNaN(Date.parse(run.run_started_at)) ? run.run_started_at : null,
    // Who is waited for, when it is not any writer.
    ...(approvers !== undefined && (stage === 'await-spec-approval' || stage === 'await-plan-approval') ? { approvers } : {}),
    ...(cfg.aiReview.enabled ? { aiReview: true } : {}),
    ...(read?.review ? { review: read.review } : {}),
    ...(ticket === undefined ? {} : { ticket }),
  };
  return { view, reviewText: read?.text ?? null };
}

/** What the AI reviewer left at the head, and the line comments of the pull request. */
interface AiRead {
  rec: ReviewRecord | null;
  replies: Replies;
  decisions: Decisions;
  lineComments: RawReviewComment[];
}

async function readAi(c: ReadClient, base: string, n: number, file: (name: string) => Promise<unknown>): Promise<AiRead> {
  const [rec, replies, decisions, lineComments] = await Promise.all([
    file(REVIEW_RECORD),
    file(REPLIES_RECORD),
    file(DECISIONS_RECORD),
    c.getAll<RawReviewComment>(`${base}/pulls/${n}/comments`).catch(refused([] as RawReviewComment[])),
  ]);
  // A corrupt replies or decisions record reads as empty, as in src/gates/facts.ts: it can never make a review green.
  return {
    rec: parseReviewRecord(rec),
    replies: (replies === undefined ? null : parseIdMap(replies, replyEntry)) ?? {},
    decisions: (decisions === undefined ? null : parseIdMap(decisions, decisionEntry)) ?? {},
    lineComments,
  };
}

/**
 * The AI reviewer's facts as the CLI derives them, with the override label read from the label events. What a person
 * accepted is shown when the record, the label and the commands allow it: no activity list and no write access is read
 * here, and the card gives no merge right.
 */
async function aiFacts(ai: AiRead, code: string | null, labelEvents: LabelEvent[], comments: RawComment[]): Promise<AiReviewFacts> {
  const out = aiReviewFactsOf(ai.rec, ai.replies, ai.decisions, code ?? undefined);
  // A person's /zforge (resume) is not read: it starts a run, which the card shows as the agent at work.
  if (ai.rec !== null && out.reviewedCode) out.overridden = overrideAdded(labelEvents, ai.rec.at);
  if (ai.rec === null || !out.reviewedCode || out.overridden) return out;
  const found = acceptable(ai.rec, answeredIds(ai.decisions, [...ai.rec.findings, ...ai.rec.bodyOnly]), labelEvents);
  if (found === null || isBotLogin(found.login)) return out;
  const writers = new Set(comments.filter((c) => MAY_RUN.has(c.author_association ?? '')).map((c) => c.user?.login ?? ''));
  const all = comments.map((c): IssueComment => ({
    ...(typeof c.id === 'number' ? { id: c.id } : {}), login: c.user?.login ?? '', at: c.created_at, body: c.body ?? '',
    ...(typeof c.updated_at === 'string' ? { updatedAt: c.updated_at } : {}),
  }));
  if ((await mergeAsked(all, found.labelAt, async (l) => writers.has(l))) !== null) {
    out.overridden = true;
    out.accepted = { criteria: found.criteria, at: ai.rec.at };
  }
  return out;
}

/** The override label is on, and its last add, by a person, came after the record (as src/gates/facts.ts, without the permission check). */
function overrideAdded(events: LabelEvent[], recAt: string): boolean {
  const ms = (s: string | undefined): number => Date.parse(s ?? '') || 0;
  const last = events
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.label === AI_REVIEW_OVERRIDE)
    .sort((a, b) => ms(a.e.createdAt) - ms(b.e.createdAt) || (a.e.id ?? 0) - (b.e.id ?? 0) || a.i - b.i)
    .pop()?.e;
  return last !== undefined && last.action === 'labeled' && !isBotLogin(last.actor) && Date.parse(last.createdAt ?? '') > Date.parse(recAt);
}

/** A finding file shown model-visible: short, one line, no control characters (an agent-chosen name otherwise). */
const shownFile = (file: string): string => (file.length <= 300 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(file) ? file : '(file)');
/** zforge's hidden markers (finding, reply, review round, status): `<!-- zforge:` and a name. */
const ZFORGE_MARKER = '<!-- zforge:';
const FINDING_MARK = /<!-- zforge:finding ([A-Za-z0-9_.-]{1,64}) -->/;
const REPLY_MARK = /<!-- zforge:reply ([A-Za-z0-9_.-]{1,64}) /;
const DECIDE = /^\/(?:decide|dismiss) ([A-Za-z0-9_.-]{1,64})\s/;
const githubUrl = (u: unknown): u is string => typeof u === 'string' && u.startsWith('https://');

/**
 * The card's review (counts, severities, `file:line`, states, links) and, apart, its text: finding titles and bodies,
 * and every pull request comment. A comment is zforge's only when it carries a zforge marker AND is by the
 * workflow or `zforgeLogin`: a marker from anyone else is a person's comment and links nothing.
 */
function reviewOf(ai: AiRead, facts: AiReviewFacts, issueComments: RawComment[], who: Identity, zforgeLogin: string | undefined):
  { review: ReviewView | null; text: ReviewText } {
  const rec = ai.rec;
  const all: Finding[] = rec === null ? [] : [...rec.findings, ...rec.bodyOnly];
  // Model-visible output names a finding only by its place in the record; the id maps to it here and in the text.
  const keyOf = new Map<string, string>();
  all.forEach((f, i) => { if (!keyOf.has(f.id)) keyOf.set(f.id, String(i)); });
  const ids = new Set(keyOf.keys());
  const trusted = (by: { login: string; authorId?: number }): boolean =>
    isZforge(by, who) || (zforgeLogin !== undefined && zforgeLogin !== '' && by.login.toLowerCase() === zforgeLogin.toLowerCase());
  const markedId = (body: string): string | undefined => {
    const id = (FINDING_MARK.exec(body) ?? REPLY_MARK.exec(body))?.[1];
    return id !== undefined && ids.has(id) ? id : undefined;
  };

  const comments: ReviewComment[] = [];
  /** The finding each zforge line comment is about, by comment id: a reply in its thread is about it too. */
  const threadOf = new Map<number, string>();
  /** The zforge comment posting each finding (the earliest). */
  const postOf = new Map<string, { at: string; url: string }>();
  const add = (raw: { id?: number; body?: string; created_at: string; user?: Login; html_url?: string }, inReplyTo?: number): void => {
    const body = typeof raw.body === 'string' ? raw.body : '';
    const author = raw.user?.login ?? '';
    if (typeof raw.id !== 'number' || !githubUrl(raw.html_url) || Number.isNaN(Date.parse(raw.created_at))) return;
    const kind = body.includes(ZFORGE_MARKER) && trusted(authorOf(raw)) ? 'zforge' : 'person';
    let findingId: string | undefined;
    if (kind === 'zforge') {
      findingId = markedId(body);
      const posted = FINDING_MARK.exec(body)?.[1];
      if (findingId !== undefined && posted === findingId) {
        const had = postOf.get(findingId);
        if (had === undefined || Date.parse(raw.created_at) < Date.parse(had.at)) postOf.set(findingId, { at: raw.created_at, url: raw.html_url });
      }
    } else if (inReplyTo !== undefined) {
      findingId = threadOf.get(inReplyTo);
    } else {
      const id = DECIDE.exec(body)?.[1];
      findingId = id !== undefined && ids.has(id) ? id : undefined;
    }
    if (kind === 'zforge' && findingId !== undefined && inReplyTo === undefined) threadOf.set(raw.id, findingId);
    const findingKey = findingId === undefined ? undefined : keyOf.get(findingId);
    comments.push({ id: raw.id, author, at: raw.created_at, body: unsigned(body), kind, url: raw.html_url, ...(findingKey === undefined ? {} : { findingKey }) });
  };
  // Thread roots before their replies, so a reply finds the finding of its root.
  const lines = [...ai.lineComments].sort((a, b) => Number(a.in_reply_to_id !== undefined) - Number(b.in_reply_to_id !== undefined));
  for (const m of lines) add(m, m.in_reply_to_id);
  for (const m of issueComments) add(m);
  comments.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id - b.id);

  const text: ReviewText = { findings: Object.fromEntries(all.map((f, i) => [String(i), { id: f.id, title: f.title, body: f.body }])), comments };
  if (rec === null) return { review: null, text };

  const answered = answeredIds(ai.decisions, all);
  const firstOpen = (f: Finding): number => rec.history.find((h) => h.open.includes(fingerprint(f)))?.round ?? rec.round;
  const items: ReviewView['items'] = all.map((f, i) => {
    const url = postOf.get(f.id)?.url;
    return {
      key: String(i),
      severity: f.severity,
      file: shownFile(f.file),
      ...(f.line === undefined ? {} : { line: f.line }),
      state: f.severity === 'decision' ? (answered.has(f.id) ? 'decided' : 'waiting') : f.closedBy === 'dismissed' ? 'dismissed' : f.closedBy === 'not-confirmed' ? 'not-confirmed' : f.status,
      round: firstOpen(f),
      ...(url === undefined ? {} : { url }),
    };
  });
  const open = (s: Severity): number => items.filter((i) => i.severity === s && i.state === 'open').length;
  return {
    review: {
      round: rec.round,
      ...(rec.level === undefined ? {} : { level: rec.level }),
      green: facts.green,
      counts: { high: open('high'), medium: open('medium'), low: open('low'), decision: items.filter((i) => i.state === 'waiting').length },
      e2e: { passed: rec.e2e.passed, failed: rec.e2e.failed },
      items,
    },
    text,
  };
}

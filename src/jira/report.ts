/**
 * What zforge tells a Jira ticket (docs/superpowers/specs/2026-12-19-jira-tickets-design.md, "Written back to
 * Jira"; batch 2 plan as corrected by Fable 5.2). A reconciler: each call works out every notice that should exist from
 * state it reads itself (the change's pull request and branch, the zforge bot's marker comments, deploy.json on the
 * branch) plus enumerated facts from the workflow (the run job's result, resolve's "delivered"), and posts the ones not
 * yet on the ticket. Nothing here takes agent-written text: no PR title or body, no spec, no free-text output.
 *
 * Every notice starts with "Zforge" (the ticket reader drops such comments) and its first line is its identity: a
 * comment by zforge's own Jira account with the same first line means it was posted.
 */
import { approverWords, capital } from '../config/schema.js';
import type { HeadPr, IssueComment } from '../github/client.js';
import { isZforge, type Identity } from '../github/identity.js';
import { adfToText } from './adf.js';
import type { JiraClient } from './client.js';
import { ROAD_REASONS, type RoadWhy } from '../road/road.js';

export interface ReportGithub {
  pullsByHead(branch: string): Promise<HeadPr[]>;
  issueComments(pr: number): Promise<IssueComment[]>;
  branchExists(branch: string): Promise<boolean>;
  /** A file's text on a branch, or null when it is not there. */
  fileOnBranch(branch: string, path: string): Promise<string | null>;
}

export interface ReportState {
  key: string;
  /** owner/name */
  repo: string;
  /** https://github.com or the server's URL. */
  server: string;
  /** This workflow run's id (digits). */
  runId: string;
  pr: { number: number; open: boolean; merged: boolean } | null;
  branchExists: boolean;
  /** Resolve refused a dispatch of a delivered ticket. */
  delivered: boolean;
  /** Marker lines of the zforge bot's comments on the pull request, oldest first. */
  markers: string[];
  /** The commit a successful deploy.json on the branch names, or null. */
  deployedCommit: string | null;
  /** The job this report follows (run or deploy) failed. */
  runFailed: boolean;
  /** This run stopped at a usage limit of the account (the workflow bot's marker with this run's id). */
  limited?: boolean;
  /** The job this report follows. */
  job: 'run' | 'deploy';
  /** With approvals.reviewersOnly: who alone approves a spec or plan. */
  approvers?: readonly string[] | undefined;
  /** The run job ended at stage deploy (the deploy job waits for its approval). */
  deployNext: boolean;
}

/** perRun: a fact of this run only (delivered, deploy started, a failure); the next report cannot post it, so it goes first. */
export interface Notice { first: string; body: string; perRun?: boolean }

/** zforge's gate markers the report turns into notices. The value is checked per kind (as gateInputProblems does). */
const MARKER_RE = /^<!-- zforge:(spec-ready|spec-question|spec-asks|plan-ready|review-ready|await-review|await-deploy-approval|ticket-changed|road-stop|road-accepted)(?: ([^ ]{1,80}))?(?: ([a-z-]{1,20}))? -->$/;
const ISO_AT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{8,15}Z$/;
/** A marker's value is one the trusted gate could have written: an ISO time, a CODE SIG or a ticket signature, or none. */
function markerValueOk(kind: string, value: string | undefined, why: string | undefined): boolean {
  // Only the stop of a small ticket says why, after its code.
  if (why !== undefined && kind !== 'road-stop') return false;
  switch (kind) {
    case 'road-stop':
    case 'road-accepted':
    case 'spec-asks': return value !== undefined && /^[0-9a-f]{64}$/.test(value);
    case 'spec-ready':
    case 'spec-question':
    case 'plan-ready': return value === 'unknown' || (value !== undefined && ISO_AT.test(value) && !Number.isNaN(Date.parse(value)));
    case 'review-ready': return value === 'unknown' || (value !== undefined && /^[0-9a-f]{64}$/.test(value));
    case 'ticket-changed': return value !== undefined && /^[0-9a-f]{64}$/.test(value);
    default: return value === undefined;
  }
}

/** At most this many notices are posted by one report; the rest wait for the next (a flood of forged markers stays small). */
export const NOTICES_PER_REPORT = 10;

/** The marker lines of zforge's comments (the workflow's bot or the project's App only). */
export function markerLines(comments: IssueComment[], who: Identity): string[] {
  const out: string[] = [];
  for (const c of comments) {
    if (!isZforge(c, who)) continue;
    for (const l of c.body.split('\n')) {
      const m = MARKER_RE.exec(l.trim());
      if (m !== null && markerValueOk(m[1]!, m[2], m[3])) out.push(l.trim());
    }
  }
  return out;
}

/** The pull request the report follows: the open one from zforge/<key> of this repository, else the newest. */
export function pickPr(prs: HeadPr[], repo: string): ReportState['pr'] {
  const own = prs.filter((p) => p.headRepo.toLowerCase() === repo.toLowerCase());
  const open = own.filter((p) => p.state === 'open').sort((a, b) => b.number - a.number)[0];
  const p = open ?? own.sort((a, b) => b.number - a.number)[0];
  return p === undefined ? null : { number: p.number, open: p.state === 'open', merged: p.merged };
}

export async function gatherState(gh: ReportGithub, o: Pick<ReportState, 'key' | 'repo' | 'server' | 'runId' | 'delivered' | 'runFailed' | 'deployNext' | 'job' | 'approvers'>, who: Identity): Promise<ReportState> {
  const branch = `zforge/${o.key}`;
  const pr = pickPr(await gh.pullsByHead(branch), o.repo);
  const branchExists = await gh.branchExists(branch);
  const comments = pr === null ? [] : await gh.issueComments(pr.number);
  const markers = markerLines(comments, who);
  const limit = `<!-- zforge:usage-limit ${o.runId} -->`;
  const limited = comments.some((c) => isZforge(c, who) && c.body.split('\n').some((l) => l.trim() === limit));
  let deployedCommit: string | null = null;
  if (branchExists) {
    const raw = await gh.fileOnBranch(branch, `zforge-evidence/${o.key}/deploy.json`);
    try {
      const d = raw === null ? null : (JSON.parse(raw) as { success?: unknown; commit?: unknown });
      if (d !== null && d.success === true && typeof d.commit === 'string' && /^[0-9a-f]{40}$/.test(d.commit)) deployedCommit = d.commit;
    } catch {
      /* not a record */
    }
  }
  return { ...o, pr, branchExists, markers, deployedCommit, limited };
}

/** Every notice the state calls for, in the order they happen. Empty without proof that the ticket is a zforge change. */
export function noticesFor(s: ReportState): Notice[] {
  // Proof rule: a dispatcher can name any key of the project, so nothing is written to a ticket zforge never ran.
  if (s.pr === null && !s.branchExists && !s.delivered) return [];
  const base = `${s.server}/${s.repo}`;
  const prUrl = s.pr === null ? null : `${base}/pull/${s.pr.number}`;
  const runUrl = `${base}/actions/runs/${s.runId}`;
  const on = s.pr === null ? '' : ` on pull request #${s.pr.number}`;
  const out: Notice[] = [];
  const add = (first: string, ...lines: string[]): void => addN(false, first, ...lines);
  const addRun = (first: string, ...lines: string[]): void => addN(true, first, ...lines);
  const addN = (perRun: boolean, first: string, ...lines: string[]): void => {
    if (!out.some((n) => n.first === first)) out.push({ first, ...(perRun ? { perRun } : {}), body: [first, '', ...lines, ...(prUrl === null ? [] : [`Pull request: ${prUrl}`]), `Run: ${runUrl}`].join('\n') });
  };
  if (s.delivered) addRun(`Zforge: ticket ${s.key} was already delivered; the dispatch did not run it again.`, 'For more work, create a new ticket.');
  /** Said where a spec asks something: an answer on the ticket would not be read as one. */
  const onlyThere = 'Answers count only on the pull request, not here.';
  for (const [i, m] of s.markers.entries()) {
    const [, kind, value, why] = MARKER_RE.exec(m)!;
    switch (kind) {
      case 'spec-ready': add(`Zforge: spec ready for approval${on} (${value ?? 'unknown'}).`, `${capital(approverWords(s.approvers))} reviews it on GitHub and adds the label zforge:spec-approved.`, ...(s.markers[i + 1]?.startsWith('<!-- zforge:spec-asks ') === true ? [onlyThere] : [])); break;
      case 'spec-question': add(`Zforge: the spec has a question that needs an answer${on} (${value ?? 'unknown'}).`, 'A person with write access answers it on the pull request on GitHub; the zforge comment there says how. No label is needed.', onlyThere); break;
      case 'plan-ready': add(`Zforge: plan ready for approval${on} (${value ?? 'unknown'}).`, `${capital(approverWords(s.approvers))} reviews it on GitHub and adds the label zforge:plan-approved.`); break;
      case 'review-ready': add(`Zforge: change verified and ready for review${on} (${(value ?? 'unknown').slice(0, 12)}).`, 'The code is built and its checks passed; the review happens on GitHub.'); break;
      case 'await-review': add(`Zforge: waiting for a reviewer's approval${on}.`, 'A configured reviewer approves the pull request on GitHub.'); break;
      case 'await-deploy-approval': add(`Zforge: deploy approval waiting${on}.`, 'The deploy waits for its approval on GitHub.'); break;
      // The reason is in the first line, which decides what is said again: the same code can stop for another one.
      case 'road-stop': add(`Zforge: the change no longer fits the short road${on} (${(value ?? 'unknown').slice(0, 12)})${why !== undefined && Object.hasOwn(ROAD_REASONS, why) ? `: ${ROAD_REASONS[why as RoadWhy]}` : ''}.`, 'It left the short road and waits. A person reads the newest zforge comment on GitHub and chooses there.'); break;
      case 'road-accepted': add(`Zforge: the change was accepted as built${on} (${(value ?? 'unknown').slice(0, 12)}).`, 'The full check runs now; nothing is needed from you.'); break;
      case 'ticket-changed': add(`Zforge: ticket changed after the spec was drafted${on} (${(value ?? 'unknown').slice(0, 12)}).`, `Any spec approval given before the change no longer counts; ${s.approvers === undefined ? 'a person' : approverWords(s.approvers)} approves the spec again on GitHub.`); break;
    }
  }
  if (s.deployNext && s.pr !== null) addRun(`Zforge: deploy job started${on} (run ${s.runId}).`, 'GitHub may ask a person to approve it before it runs.');
  if (s.deployedCommit !== null) add(`Zforge: deployed${on} (${s.deployedCommit.slice(0, 12)}).`, 'The verified change is deployed; a person merges the pull request on GitHub.');
  // A stop at the usage limit is no failure of the change: the notice says so.
  if (s.runFailed && s.limited === true) addRun(`Zforge: the usage limit was reached (run ${s.runId}).`, 'The limit is what stopped it, not this change. After the limit resets, a person comments /zforge on the pull request.');
  else if (s.runFailed && s.job === 'deploy') addRun(`Zforge: the deploy job failed or its approval was refused (run ${s.runId}).`, 'See the run on GitHub; nothing more was deployed by it.');
  else if (s.runFailed) addRun(`Zforge: a run failed (run ${s.runId}).`, s.pr === null ? 'See the run on GitHub; a person starts the run again.' : 'See the run on GitHub; a person comments /zforge on the pull request to try again.');
  return out;
}

/** The remote link's fixed title (never the PR title: that is agent text). */
export const linkTitle = (repo: string, pr: number): string => `Pull request #${pr} (${repo})`;

/**
 * Posts the notices not yet on the ticket (same first line, by zforge's own account) and the remote link to the
 * pull request. A failed write is a warning; the next call tries again. Returns how many comments were posted.
 */
export async function reconcile(jira: JiraClient, key: string, notices: Notice[], link: { url: string; title: string } | null, warn: (m: string) => void): Promise<number> {
  if (notices.length === 0 && link === null) return 0;
  const me = await jira.myself();
  const firsts = new Set((await jira.allComments(key)).filter((c) => c.author?.accountId === me.accountId).map((c) => adfToText(c.body).split('\n')[0]!.trim()));
  let posted = 0;
  // This run's facts first: a later report does not carry them, while state-based notices come back by themselves.
  const due = notices.filter((n) => !firsts.has(n.first)).sort((a, b) => Number(b.perRun === true) - Number(a.perRun === true));
  if (due.length > NOTICES_PER_REPORT) warn(`${due.length} notices are due on ${key}; ${NOTICES_PER_REPORT} are posted now and the rest by the next report`);
  for (const n of due.slice(0, NOTICES_PER_REPORT)) {
    try {
      await jira.addComment(key, n.body);
      firsts.add(n.first);
      posted++;
    } catch (e) {
      warn(`the notice "${n.first}" could not be posted on ${key}: ${e instanceof Error ? e.message : 'error'}`);
    }
  }
  if (link !== null) {
    await jira.addRemoteLink(key, link.url, link.title).catch((e: unknown) => warn(`the link to the pull request could not be added on ${key}: ${e instanceof Error ? e.message : 'error'}`));
  }
  return posted;
}

import type { Approval } from '../gates/gates.js';
import { fromCheckRun, fromStatus, type CheckReport, type RequiredCheck } from '../checks/state.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scrubSecrets } from '../evidence/scrub.js';
import { isResume } from './command.js';
import { signed } from './signature.js';
import { isGateBody, isRefusal, listensToReviews, newPostId, withoutPostId, withPostId, type Voice } from './voice.js';
import { isGateRecord, WORKFLOW_BOT } from './identity.js';
import type { RelationsClient, RelIssue } from './relations.js';

export type CommandRunner = (cmd: string, args: string[]) => Promise<{ stdout: string; exitCode: number }>;

export interface LabelEvent {
  label: string;
  actor: string;
  action: 'labeled' | 'unlabeled';
  /** ISO timestamp from the API; used to order events when present. */
  createdAt?: string;
  /** API event id; tie-breaker when createdAt is equal. */
  id?: number;
}

/** What the client's CI checks need from GitHub (a separate interface: the many fakes of GithubClient stay as they are). */
export interface ChecksClient {
  /** Check runs (paginated) and commit statuses of one commit, mapped to reports; rejects when unreadable. */
  checkReports(sha: string): Promise<CheckReport[]>;
  /** First page (at most 50) of a check run's annotations, with nothing but path, line, level and message. */
  annotations(checkRunId: number): Promise<{ path: string; line: number; level: string; message: string }[]>;
  /** The default branch's required check names (with an app where the ruleset gives one), or null when none can be read. */
  requiredChecks(branch: string): Promise<RequiredCheck[] | null>;
}

export interface GithubClient {
  labelEvents(pr: number): Promise<LabelEvent[]>;
  /** The PR's changed paths, a rename with both names; null when they cannot all be read (GitHub stops at 3000 files). */
  changedPaths(pr: number): Promise<string[] | null>;
  labels(pr: number): Promise<string[]>;
  /** Labels of the ISSUE the change came from (gh issue view). */
  issueLabels(issue: number): Promise<string[]>;
  /** The login's repository role (admin, maintain, write, triage, read, none), or null when it cannot be determined. */
  permission(login: string): Promise<string | null>;
  /** Pull request reviews, oldest first, each with the commit it was made on (REST commit_id). */
  reviews(pr: number): Promise<Review[]>;
  comment(pr: number, body: string): Promise<void>;
  /** created_at of every workflow revocation comment (REVOKE_MARKER, by github-actions[bot]) on the PR. */
  revocations(pr: number): Promise<string[]>;
  /**
   * Login and created_at of every bare `/zforge` comment on the PR (parseCommand: a resume). A subcommand such as
   * `/zforge revise` or `/zforge fix` never counts as one (M4).
   */
  zforgeComments(pr: number): Promise<{ login: string; at: string }[]>;
  /** True only when the environment has a required-reviewers protection rule that names at least one reviewer. */
  environmentHasReviewers(name: string): Promise<boolean>;
}

/** An issue (conversation) comment of a pull request, with a valid created_at; login '' when the account is gone. */
export interface IssueComment {
  /** The comment's id (REST); absent when the API gave none. */
  id?: number;
  login: string;
  /** REST user.id, when the API gave one: how zforge knows its App (identity.ts). */
  authorId?: number;
  at: string;
  body: string;
  /** REST author_association (OWNER, MEMBER, COLLABORATOR, ...), when the API gave one. */
  association?: string;
  /** REST user.type is Bot. */
  bot?: boolean;
  /** REST updated_at, when the API gave one. */
  updatedAt?: string;
  /** REST html_url, when the API gave one. */
  url?: string;
}

/** An issue as REST `GET /repos/{o}/{r}/issues/{n}` gives it, the fields zforge reads. */
export interface IssueInfo {
  number: number;
  title: string;
  body: string;
  author: string;
  labels: string[];
  assignees: string[];
  /** ISO updated_at. */
  updatedAt: string;
  state: string;
  /** The number is a pull request (REST has a pull_request key). */
  isPr: boolean;
}

/** A pull request found by its head branch (REST `GET /repos/{o}/{r}/pulls?head=...`). */
export interface HeadPr {
  number: number;
  state: string;
  merged: boolean;
  /** head.repo.full_name; '' when the head repository is gone. */
  headRepo: string;
}

/** The ticket, requester and repository-settings reads (trusted steps only). */
export interface TicketClient {
  issueInfo(n: number): Promise<IssueInfo>;
  issueComments(n: number): Promise<IssueComment[]>;
  labelEvents(n: number): Promise<LabelEvent[]>;
  permission(login: string): Promise<string | null>;
  /** Every pull request (any state) whose head is `owner:branch` of this repository. */
  pullsByHead(branch: string): Promise<HeadPr[]>;
}

/** A pull request review comment (REST `/pulls/{n}/comments`); `inReplyTo` is the root comment of its thread. */
export interface ReviewComment {
  /** REST author_association, and whether the author is a bot. */
  association?: string;
  bot?: boolean;
  id: number;
  /** The review the comment belongs to (REST pull_request_review_id). */
  reviewId?: number;
  inReplyTo?: number;
  login: string;
  authorId?: number;
  at: string;
  /** REST updated_at, when the API gave one (read it with `reviewCommentUnedited`, not on its own). */
  updatedAt?: string;
  body: string;
  path: string;
  line?: number;
}

/** A review thread (GraphQL), with the REST id of its first comment. */
export interface ReviewThread {
  id: string;
  isResolved: boolean;
  rootCommentId: number;
}

/** A review zforge submits: always a COMMENT, never APPROVE or REQUEST_CHANGES. */
export interface ReviewSubmission {
  commitId: string;
  event: 'COMMENT';
  body: string;
  comments: { path: string; line: number; side: 'RIGHT'; body: string }[];
}

/** What posting the AI review needs (`zforge review post`). */
/**
 * What the AI review's trusted post needs. Every method that posts resolves to the id GitHub gave the new review or
 * comment: zforge records those ids (ai-review-posted.json) and trusts only its own posts.
 */
export interface ReviewClient {
  permission(login: string): Promise<string | null>;
  /** Like `permission`, but null only means "this login has no access" (a 404); any other failure throws. */
  permissionStrict(login: string): Promise<string | null>;
  /** Posts an issue comment on the pull request; resolves to its id. */
  postComment(pr: number, body: string): Promise<number>;
  issueComments(pr: number): Promise<IssueComment[]>;
  /** Replaces the body of an issue comment (by id; the repository is the client's). */
  updateComment(commentId: number, body: string): Promise<void>;
  /** The pull request's head commit. */
  headSha(pr: number): Promise<string>;
  /** Id, login and body of every review on the pull request, with its state and submitted_at when the API gave them. */
  reviewBodies(pr: number): Promise<{ id: number; login: string; authorId?: number; body: string; state?: string; at?: string }[]>;
  /** Resolves to the new review's id (its inline comments carry it as reviewId). */
  createReview(pr: number, review: ReviewSubmission): Promise<number>;
  /** A file-level review comment (no line) on `path` at `commitId`; resolves to its id. */
  createFileComment(pr: number, c: { commitId: string; path: string; body: string }): Promise<number>;
  listReviewComments(pr: number): Promise<ReviewComment[]>;
  listReviewThreads(pr: number): Promise<ReviewThread[]>;
  resolveThread(threadId: string): Promise<void>;
  /** Resolves to the reply's id. */
  replyToReviewComment(pr: number, commentId: number, body: string): Promise<number>;
}

/** The id of the object a REST POST answered with; throws on any other answer. */
/** Runs `use` with `body` as JSON in a private (0600) file in a new private directory, removed afterwards. */
/** A `gh` call that failed; `status`: GitHub's HTTP status, when its answer says one. */
export class GhError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

/** The status of a failed `gh api` answer: the body's own `status`, else the last `HTTP <n>` of the text. */
function httpStatus(stdout: string): number | undefined {
  let status: unknown;
  try {
    status = (JSON.parse(stdout) as { status?: unknown } | null)?.status;
  } catch {
    status = [...stdout.matchAll(/"status"\s*:\s*"?(\d{3})\b|\bHTTP (\d{3})\b/g)].map((m) => m[1] ?? m[2]).pop();
  }
  return /^\d{3}$/.test(String(status)) ? Number(status) : undefined;
}

/** After an unclear answer to the App's post, and no way to look for it: it may be there, so nothing posts it again. */
export class PostUnclear extends Error {}

export async function withInput<T>(body: unknown, use: (file: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'zforge-api-'));
  try {
    const f = join(dir, 'input.json');
    writeFileSync(f, JSON.stringify(body), { mode: 0o600, flag: 'wx' });
    return await use(f);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** gh api printed a REST error body whose status is 404. */
export function isNotFound(stdout: string): boolean {
  try {
    const body = JSON.parse(stdout) as { status?: unknown };
    return body !== null && typeof body === 'object' && String(body.status) === '404';
  } catch {
    return false;
  }
}

function postedId(out: string): number {
  let id: unknown;
  try {
    id = (JSON.parse(out) as { id?: unknown } | null)?.id;
  } catch {
    id = undefined;
  }
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new Error('GitHub answered the post without an id');
  return id;
}

/** What a local run (`zforge run`) needs on top: labels, the ticket text and the pull request of the branch. */
export interface LocalGithubClient extends GithubClient, TicketClient {
  /** The open pull requests, for the numbers that other changes have taken; rejects when they cannot be read. */
  openPullRequests(): Promise<OpenPull[]>;
  /** As permission, but a lookup that fails rejects: the road of a small ticket is never picked on a guess. */
  permissionStrict(login: string): Promise<string | null>;
  /** Every push to the branch, newest first; rejects when it cannot be read. `onePage`: the newest 100 entries only. */
  branchActivity(branch: string, onePage?: boolean): Promise<BranchPush[]>;
  /** The blob of a file at a commit; '' when it is not there. */
  fileSha(path: string, ref: string): Promise<string>;
  /** The repository's default branch. */
  defaultBranch(): Promise<string>;
  /** Adds a label to an issue or a pull request. */
  addLabel(n: number, label: string): Promise<void>;
  issueText(n: number): Promise<{ title: string; body: string; author: string }>;
  /** Opens a pull request; resolves to its number. */
  openPr(o: { head: string; base: string; title: string; body: string }): Promise<number>;
  /** Sets the title and body of a pull request. */
  editPr(n: number, o: { title: string; body: string }): Promise<void>;
  /** The open pull request whose head is `branch`, or null. */
  prForBranch(branch: string): Promise<number | null>;
  /** People's commands (items 4 and 6): the review threads, comments and bodies a fix reads, and its replies. */
  listReviewComments(pr: number): Promise<ReviewComment[]>;
  listReviewThreads(pr: number): Promise<ReviewThread[]>;
  reviewBodies(pr: number): Promise<{ id: number; login: string; authorId?: number; body: string; state?: string; at?: string }[]>;
  replyToReviewComment(pr: number, commentId: number, body: string): Promise<number>;
}

export type Tri = 'yes' | 'no' | 'unreadable';

/** A branch's classic protection, the fields zforge reads. */
interface Protection {
  required_pull_request_reviews?: { dismiss_stale_reviews?: unknown; required_approving_review_count?: unknown; require_code_owner_reviews?: unknown } | null;
}

/** Marker of the workflow's durable approval revocation comment (see docs/workflow.md, layer 5). */
export const REVOKE_MARKER = '<!-- zforge:revoke-approvals -->';
/** An open pull request; `here`: its branch is in this repository, not in a fork. */
export interface OpenPull { number: number; branch: string; sha: string; base: string; here: boolean }
export interface ZforgeChange extends OpenPull { behind: boolean; edited: boolean; deployed: boolean }

/** One entry of a branch's repository activity: who moved it, when, from and to. `actor` null: GitHub names nobody. */
export interface BranchPush {
  actor: string | null;
  at: string;
  before: string;
  after: string;
}

export type MergeMethod = 'merge' | 'squash' | 'rebase';

/** The pull request of a branch of this repository: the open one, else the newest closed one. */
export interface BranchPull {
  number: number;
  open: boolean;
  merged: boolean;
  /** The head commit. */
  head: string;
  /** The branch it goes into. */
  base: string;
}

export class RateLimited extends Error {}
export const isRateLimit = (text: string): boolean => /rate limit/i.test(text);
const failedRead = (stdout: string, what: string): Error => (isRateLimit(stdout) ? new RateLimited(`rate limit while reading ${what}`) : new Error(`could not read ${what}`));

/** Requests that run at the same time. */
const PARALLEL = 8;

/** `f` for each item, at most PARALLEL at a time; after a failure no new one starts. */
export async function inParallel<T, R>(items: T[], f: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  let failed = false;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let i = next++; i < items.length && !failed; i = next++) {
      try {
        out[i] = await f(items[i]!, i);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  }));
  return out;
}

export { WORKFLOW_BOT };

/** `authorId` of a REST `user`, when the API gave a number. */
const authorIdOf = (user: { id?: unknown } | null | undefined): { authorId?: number } => (typeof user?.id === 'number' ? { authorId: user.id } : {});

export interface Review {
  login: string;
  authorId?: number;
  state: string;
  submittedAt?: string;
  /** The commit the review was submitted on (REST commit_id); absent when the API gave none. */
  commitId?: string;
}

/** The most files GitHub lists for a pull request: a list of this length may be cut short. */
const MAX_PR_FILES = 3000;

/*
 * gh calls used (tests assert these exact args):
 *   labelEvents:  gh api repos/<repo>/issues/<n>/events --paginate --slurp   (slurp => array of pages)
 *   changedPaths: gh api repos/<repo>/pulls/<n>/files?per_page=100 --paginate --jq <[filename, previous_filename] per line>
 *   labels:       gh pr view <n> --repo <repo> --json labels
 *   issueLabels:  gh issue view <n> --repo <repo> --json labels
 *   permission:   gh api repos/<repo>/collaborators/<login>/permission
 *   reviews:      gh api repos/<repo>/pulls/<n>/reviews --paginate --slurp   (REST: commit_id per review); with a
 *                 DISMISSED one also gh api repos/<repo>/issues/<n>/events --paginate --slurp
 *   comment:      gh pr comment <n> --repo <repo> --body <body>
 *   closeIssue:   gh api -X PATCH repos/<repo>/issues/<n> --input <private temp file>
 *   postComment:  gh api -X POST repos/<repo>/issues/<n>/comments --input <private temp file>
 *   issueComments, revocations, zforgeComments: gh api repos/<repo>/issues/<n>/comments --paginate --slurp
 *   issueComment: gh api repos/<repo>/issues/comments/<id>
 *   reviewsStartWorkflows: gh api repos/<repo>/commits/HEAD (Accept sha), gh api repos/<repo>/contents/<path>?ref=<sha>
 *   headSha:      gh pr view <n> --repo <repo> --json headRefOid
 *   reviewBodies: gh api repos/<repo>/pulls/<n>/reviews --paginate --slurp
 *   createReview: gh api -X POST repos/<repo>/pulls/<n>/reviews --input <private temp file>
 *   createFileComment: gh api -X POST repos/<repo>/pulls/<n>/comments --input <private temp file>   (subject_type: file)
 *   listReviewComments: gh api repos/<repo>/pulls/<n>/comments --paginate --slurp
 *   listReviewThreads: gh api graphql --paginate --slurp -f query=<q> -f owner=<o> -f name=<r> -F number=<n>
 *   resolveThread: gh api graphql -f query=<resolveReviewThread mutation> -f id=<thread id>
 *   replyToReviewComment: gh api -X POST repos/<repo>/pulls/<n>/comments/<id>/replies --input <private temp file>
 *   branchActivity: gh api repos/<repo>/activity?ref=refs/heads/<branch>&per_page=100 --paginate --slurp   (cursor pages)
 *   mergeMethods: gh api repos/<repo>
 *   branchPull:   gh api repos/<repo>/pulls?head=<owner>:<branch>&state=all&per_page=100 --paginate --slurp
 *   mergePull:    gh api -X PUT repos/<repo>/pulls/<n>/merge --input <private temp file>
 *   environmentHasReviewers: gh api repos/<repo>/environments/<name>   (name percent-encoded)
 *   addLabel:     gh issue edit <n> --repo <repo> --add-label <label>   (works for pull requests too)
 *   issueText:    gh issue view <n> --repo <repo> --json title,body,author
 *   openPr:       gh pr create --repo <repo> --head <h> --base <b> --title <t> --body-file <private temp file>
 *   editPr:       gh pr edit <n> --repo <repo> --title <t> --body-file <private temp file>
 *   prForBranch:  gh pr list --repo <repo> --head <branch> --state open --json number,isCrossRepository
 *   issueInfo:    gh api repos/<repo>/issues/<n>
 *   pullsByHead:  gh api repos/<repo>/pulls?head=<owner>:<branch>&state=all&per_page=100 --paginate --slurp
 *   issueParent, issueRelations: gh api graphql -f query=<q> -f owner=<o> -f name=<r> -F number=<n>   (Issue.parent,
 *                 subIssues(first: 100), blockedBy(first: 50), parent.subIssues(first: 100))
 *   prAuthor:     gh api repos/<repo>/pulls/<n>
 *   addAssignees: gh pr edit <n> --repo <repo> --add-assignee <a,b>
 *   protection:   gh api repos/<repo>/branches/<branch>/protection ; gh api repos/<repo>/rules/branches/<branch> --paginate --slurp
 */
export class GhCliClient implements ChecksClient, LocalGithubClient, ReviewClient, TicketClient, RelationsClient {
  constructor(
    private readonly run: CommandRunner,
    private readonly repo: string,
    /** The App's token, given only where zforge speaks; without it everything goes by the job token. */
    private readonly voice?: Voice,
  ) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split('/').some((p) => p === '.' || p === '..')) throw new Error(`invalid repo "${repo}", expected owner/name`);
  }

  private async gh(args: string[]): Promise<string> {
    const { stdout, exitCode } = await this.run('gh', args);
    if (exitCode !== 0) {
      // Redact the comment body so it is not echoed into error messages.
      const shown = args.map((a, i) => (args[i - 1] === '--body' ? '<redacted>' : a));
      // GitHub's answer has "status" last: it is read from the whole text, before the message is cut.
      throw new GhError(`command failed (exit ${exitCode}): gh ${shown.join(' ')}\n${scrubSecrets(stdout).slice(0, 500)}`, httpStatus(stdout));
    }
    return stdout;
  }

  async checkReports(sha: string): Promise<CheckReport[]> {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('invalid sha');
    const pages = JSON.parse(await this.gh(['api', `repos/${this.repo}/commits/${sha}/check-runs?per_page=100`, '--paginate', '--slurp'])) as unknown;
    const runs = (Array.isArray(pages) ? pages : [pages]).flatMap((p) => (Array.isArray((p as { check_runs?: unknown } | null)?.check_runs) ? (p as { check_runs: Parameters<typeof fromCheckRun>[0][] }).check_runs : []));
    const status = JSON.parse(await this.gh(['api', `repos/${this.repo}/commits/${sha}/status?per_page=100`])) as { statuses?: Parameters<typeof fromStatus>[0][] } | null;
    return [...runs.map(fromCheckRun), ...(status?.statuses ?? []).map(fromStatus)];
  }

  async annotations(checkRunId: number): Promise<{ path: string; line: number; level: string; message: string }[]> {
    if (!Number.isInteger(checkRunId) || checkRunId < 1) throw new Error('invalid check run id');
    const raw = JSON.parse(await this.gh(['api', `repos/${this.repo}/check-runs/${checkRunId}/annotations?per_page=50`])) as Array<Record<string, unknown>> | null;
    return (Array.isArray(raw) ? raw : []).slice(0, 50).map((a) => ({
      path: typeof a['path'] === 'string' ? a['path'] : '',
      line: typeof a['start_line'] === 'number' ? a['start_line'] : 0,
      level: typeof a['annotation_level'] === 'string' ? a['annotation_level'] : '',
      message: typeof a['message'] === 'string' ? a['message'] : '',
    }));
  }

  async requiredChecks(branch: string): Promise<RequiredCheck[] | null> {
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(branch)) return null;
    try {
      const found = new Map<string, number | undefined>();
      const add = (name: unknown, app: unknown): void => {
        if (typeof name !== 'string' || name === '') return;
        const id = typeof app === 'number' && app > 0 ? app : undefined;
        if (!found.has(name) || (found.get(name) === undefined && id !== undefined)) found.set(name, id);
      };
      const rules = (JSON.parse(await this.gh(['api', `repos/${this.repo}/rules/branches/${branch}`, '--paginate', '--slurp'])) as unknown[]).flat() as Array<{ type?: unknown; parameters?: { required_status_checks?: Array<{ context?: unknown; integration_id?: unknown }> } | null } | null>;
      for (const r of rules) if (r?.type === 'required_status_checks') for (const c of r.parameters?.required_status_checks ?? []) add(c?.context, c?.integration_id);
      // Classic required checks come from the branch itself (readable with a read-only token; /protection needs admin).
      // Only the explicit "Branch not protected" answer reads as absent; any other error leaves the list unknown.
      type Branch = { protected?: unknown; protection?: { required_status_checks?: { contexts?: unknown[]; checks?: Array<{ context?: unknown; app_id?: unknown }> } | null } | null } | null;
      let prot = null as NonNullable<Branch>['protection'] | null;
      try {
        const br = JSON.parse(await this.gh(['api', `repos/${this.repo}/branches/${branch}`])) as Branch;
        if (br?.protected === true) prot = br.protection;
      } catch (e) {
        if (!/Branch not protected/i.test(e instanceof Error ? e.message : '')) throw e;
      }
      for (const c of prot?.required_status_checks?.checks ?? []) add(c?.context, c?.app_id !== undefined && c.app_id !== -1 ? c.app_id : undefined);
      for (const c of prot?.required_status_checks?.contexts ?? []) add(c, undefined);
      if (found.size === 0) return null;
      return [...found].map(([name, app]) => (app === undefined ? name : { name, app }));
    } catch {
      return null;
    }
  }

  async labelEvents(pr: number): Promise<LabelEvent[]> {
    const out = await this.gh(['api', `repos/${this.repo}/issues/${pr}/events`, '--paginate', '--slurp']);
    const pages = JSON.parse(out) as unknown[];
    return labelEventsFromRest(pages.flat() as RestLabelEvent[]);
  }

  /*
   * The files API, not `gh pr diff --name-only`: that gives only the new name of a rename, quotes non-ASCII names and
   * fails above 300 files. One JSON line per file, so no name can be misread and no patch is downloaded.
   */
  async changedPaths(pr: number): Promise<string[] | null> {
    const out = await this.gh(['api', `repos/${this.repo}/pulls/${pr}/files?per_page=100`, '--paginate', '--jq', '.[] | [.filename, .previous_filename] | @json']);
    const files = out.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as [string, string | null]);
    if (files.length >= MAX_PR_FILES) return null;
    return files.flat().filter((p): p is string => typeof p === 'string' && p !== '');
  }

  async labels(pr: number): Promise<string[]> {
    const out = await this.gh(['pr', 'view', String(pr), '--repo', this.repo, '--json', 'labels']);
    return (JSON.parse(out) as { labels: { name: string }[] }).labels.map((l) => l.name);
  }

  async issueLabels(issue: number): Promise<string[]> {
    const out = await this.gh(['issue', 'view', String(issue), '--repo', this.repo, '--json', 'labels']);
    return (JSON.parse(out) as { labels: { name: string }[] }).labels.map((l) => l.name);
  }

  /** Fail closed: any error, an unexpected login or an unparseable answer yields null (never an approver). */
  async permission(login: string): Promise<string | null> {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(login)) return null;
    try {
      const out = await this.gh(['api', `repos/${this.repo}/collaborators/${login}/permission`]);
      const o = JSON.parse(out) as { permission?: unknown; role_name?: unknown } | null;
      const role = typeof o?.role_name === 'string' && o.role_name !== '' ? o.role_name : o?.permission;
      return typeof role === 'string' ? role.toLowerCase() : null;
    } catch {
      return null;
    }
  }

  /**
   * The role of a login, null when the login has no access (REST 404 or a login that is not a plain login). Any other
   * failure throws, so the caller can tell "no access" from "the lookup failed". gh api writes the error body to stdout
   * (stderr is dropped by the runner), so 404 is read from its JSON status.
   */
  async permissionStrict(login: string): Promise<string | null> {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(login)) return null;
    const { stdout, exitCode } = await this.run('gh', ['api', `repos/${this.repo}/collaborators/${login}/permission`]);
    if (exitCode !== 0) {
      if (isNotFound(stdout)) return null;
      throw new Error('the permission lookup failed');
    }
    let o: { permission?: unknown; role_name?: unknown } | null;
    try { o = JSON.parse(stdout) as typeof o; } catch { throw new Error('the permission lookup gave an unreadable answer'); }
    const role = typeof o?.role_name === 'string' && o.role_name !== '' ? o.role_name : o?.permission;
    return typeof role === 'string' ? role.toLowerCase() : null;
  }

  private async restReviews(pr: number): Promise<RestReview[]> {
    const out = await this.gh(['api', `repos/${this.repo}/pulls/${pr}/reviews`, '--paginate', '--slurp']);
    return (JSON.parse(out) as unknown[]).flat() as RestReview[];
  }

  async reviews(pr: number): Promise<Review[]> {
    const raw = await this.restReviews(pr);
    if (!raw.some((r) => r.state === 'DISMISSED')) return reviewsFromRest(raw);
    // Who dismissed is in the issue events only. Unreadable: every dismissal stands.
    let events: RestLabelEvent[] = [];
    try {
      events = (JSON.parse(await this.gh(['api', `repos/${this.repo}/issues/${pr}/events`, '--paginate', '--slurp'])) as unknown[]).flat() as RestLabelEvent[];
    } catch {
      /* as dismissed */
    }
    return reviewsFromRest(raw, events);
  }

  async reviewBodies(pr: number): Promise<{ id: number; login: string; authorId?: number; body: string; state?: string; at?: string }[]> {
    return (await this.restReviews(pr))
      .filter((r) => typeof r.id === 'number')
      .map((r) => ({
        id: r.id as number, login: r.user?.login ?? '', ...authorIdOf(r.user), body: typeof r.body === 'string' ? r.body : '',
        ...(typeof r.state === 'string' ? { state: r.state } : {}), ...(typeof r.submitted_at === 'string' && !Number.isNaN(Date.parse(r.submitted_at)) ? { at: r.submitted_at } : {}),
      }));
  }

  /** One issue or pull request comment by its id (the comment that started a run); throws when it cannot be read. */
  async issueComment(id: number): Promise<{ id: number; login: string; authorId?: number; body: string; bot: boolean }> {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('invalid comment id');
    const o = JSON.parse(await this.gh(['api', `repos/${this.repo}/issues/comments/${id}`])) as { id?: unknown; body?: unknown; user?: { login?: unknown; type?: unknown; id?: unknown } | null } | null;
    if (o?.id !== id || typeof o.body !== 'string') throw new Error(`unexpected answer for comment ${id}`);
    return { id, login: typeof o.user?.login === 'string' ? o.user.login : '', ...authorIdOf(o.user), body: o.body, bot: o.user?.type === 'Bot' };
  }

  async headSha(pr: number): Promise<string> {
    const o = JSON.parse(await this.gh(['pr', 'view', String(pr), '--repo', this.repo, '--json', 'headRefOid'])) as { headRefOid?: unknown } | null;
    const sha = o?.headRefOid;
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`no head commit for pull request ${pr}`);
    return sha;
  }

  /** Runs `gh api -X POST <path> --input <f>` with `body` as JSON (withInput). */
  private async ghPost(path: string, body: unknown, method: 'POST' | 'PATCH' = 'POST'): Promise<string> {
    return withInput(body, (f) => this.gh(['api', '-X', method, path, '--input', f]));
  }

  /** Every push to the branch, newest first; rejects when any page cannot be read. */
  async branchActivity(branch: string, onePage = false): Promise<BranchPush[]> {
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(branch)) throw new Error('invalid branch');
    const out = await this.gh(['api', `repos/${this.repo}/activity?ref=refs/heads/${branch}&per_page=100`, ...(onePage ? [] : ['--paginate', '--slurp'])]);
    return (JSON.parse(out) as unknown[]).flat().map((x) => {
      const e = x as { before?: unknown; after?: unknown; timestamp?: unknown; actor?: { login?: unknown } | null } | null;
      if (typeof e?.before !== 'string' || typeof e.after !== 'string' || typeof e.timestamp !== 'string') throw new Error('unexpected activity answer');
      return { actor: typeof e.actor?.login === 'string' ? e.actor.login : null, at: e.timestamp, before: e.before, after: e.after };
    });
  }

  /** The newest commit of `branch` that changed `path`; null when it has none. */
  async newestCommit(branch: string, path: string): Promise<string | null> {
    const out = await this.gh(['api', `repos/${this.repo}/commits?sha=${encodeURIComponent(branch)}&path=${encodeURIComponent(path)}&per_page=1`]);
    const sha = (JSON.parse(out) as { sha?: unknown }[])[0]?.sha;
    return typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  }

  /** Null when this repository's branch has no pull request. */
  async branchPull(branch: string): Promise<BranchPull | null> {
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(branch)) throw new Error('invalid branch');
    const head = encodeURIComponent(`${this.repo.split('/')[0]}:${branch}`);
    const out = await this.gh(['api', `repos/${this.repo}/pulls?head=${head}&state=all&per_page=100`, '--paginate', '--slurp']);
    const all = ((JSON.parse(out) as unknown[]).flat() as Array<{ number?: unknown; state?: unknown; merged_at?: unknown; head?: { sha?: unknown; repo?: { full_name?: unknown } | null } | null; base?: { ref?: unknown } | null }>)
      .flatMap((p): BranchPull[] => {
        if (String(p.head?.repo?.full_name).toLowerCase() !== this.repo.toLowerCase()) return [];
        if (typeof p.number !== 'number' || typeof p.head?.sha !== 'string' || typeof p.base?.ref !== 'string') throw new Error('unexpected pull request answer');
        return [{ number: p.number, open: p.state === 'open', merged: typeof p.merged_at === 'string', head: p.head.sha, base: p.base.ref }];
      })
      .sort((a, b) => Number(b.open) - Number(a.open) || b.number - a.number);
    return all[0] ?? null;
  }

  /** What the repository allows; null where GitHub does not say (it may not tell a job token). */
  async mergeMethods(): Promise<Record<MergeMethod, boolean | null>> {
    const o = JSON.parse(await this.gh(['api', `repos/${this.repo}`])) as { allow_merge_commit?: unknown; allow_squash_merge?: unknown; allow_rebase_merge?: unknown } | null;
    if (typeof o !== 'object' || o === null) throw new Error('unexpected repository answer');
    const said = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
    return { merge: said(o.allow_merge_commit), squash: said(o.allow_squash_merge), rebase: said(o.allow_rebase_merge) };
  }

  async mergePull(pr: number, o: { sha: string; method: MergeMethod }): Promise<{ merged: true; sha: string } | { merged: false; status: number; reason: string }> {
    if (!/^[0-9a-f]{40}$/.test(o.sha)) throw new Error('mergePull: sha must be a full commit sha');
    const { stdout, exitCode } = await withInput({ sha: o.sha, merge_method: o.method }, (f) => this.run('gh', ['api', '-X', 'PUT', `repos/${this.repo}/pulls/${pr}/merge`, '--input', f]));
    type Answer = { merged?: unknown; sha?: unknown; message?: unknown; status?: unknown } | null;
    let body = null as Answer;
    try {
      body = JSON.parse(stdout) as Answer;
    } catch {
      /* no answer to read */
    }
    if (exitCode === 0 && body?.merged === true && typeof body.sha === 'string' && /^[0-9a-f]{40}$/.test(body.sha)) return { merged: true, sha: body.sha };
    const message = typeof body?.message === 'string' ? body.message : '';
    if (isRateLimit(message)) throw new RateLimited('rate limit while merging');
    if (exitCode === 0 || !/^4[0-9]{2}$/.test(String(body?.status))) throw new Error(`no answer to the merge of pull request ${pr} (exit ${exitCode})`);
    const reason = scrubSecrets(message).replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim().slice(0, 300);
    return { merged: false, status: Number(body?.status), reason: reason.replace(/[\ud800-\udbff]$/, '') };
  }

  async createReview(pr: number, r: ReviewSubmission): Promise<number> {
    // zforge never approves or requests changes, whatever the caller passes.
    if (r.event !== 'COMMENT') throw new Error(`refusing to submit a ${String(r.event)} review: zforge only comments`);
    if (!/^[0-9a-f]{40}$/.test(r.commitId)) throw new Error('createReview: commitId must be a full commit sha');
    const body = { commit_id: r.commitId, event: 'COMMENT', body: signed(r.body), comments: r.comments.map((c) => ({ ...c, body: signed(c.body) })) };
    return this.speak(`repos/${this.repo}/pulls/${pr}/reviews`, body, (r) => r.reviewBodies(pr), pr);
  }

  async createFileComment(pr: number, c: { commitId: string; path: string; body: string }): Promise<number> {
    if (!/^[0-9a-f]{40}$/.test(c.commitId)) throw new Error('createFileComment: commitId must be a full commit sha');
    const body = { commit_id: c.commitId, path: c.path, body: signed(c.body), subject_type: 'file' };
    return this.speak(`repos/${this.repo}/pulls/${pr}/comments`, body, (r) => r.listReviewComments(pr), pr);
  }

  async postComment(pr: number, body: string): Promise<number> {
    return this.speak(`repos/${this.repo}/issues/${pr}/comments`, { body: signed(body) }, (r) => r.issueComments(pr));
  }

  /** An edit is made with the token that wrote the comment; the App's comment is left as it is when its token cannot. */
  async updateComment(commentId: number, body: string): Promise<void> {
    if (!Number.isSafeInteger(commentId) || commentId <= 0) throw new Error('invalid comment id');
    const path = `repos/${this.repo}/issues/comments/${commentId}`;
    const voice = this.voice;
    if (voice === undefined || (await this.issueComment(commentId)).authorId !== voice.botId) {
      await this.ghPost(path, { body: signed(body) }, 'PATCH');
      return;
    }
    if (!voice.speaks() || isGateBody(body)) throw new Error(`comment ${commentId} is the App's and its token cannot be used; it is left as it is`);
    const { exitCode } = await withInput({ body: signed(body) }, (f) => voice.run('gh', ['api', '-X', 'PATCH', path, '--input', f]));
    if (exitCode !== 0) throw new Error(`the App could not edit comment ${commentId}; it is left as it is`);
  }

  /**
   * Posts something new: by the App where there is a voice, else and after any failure of it by the job token. Each of
   * the App's posts carries its own hidden id. After a failure that is no clear no, the id is looked for among the
   * App's posts (`posted`) before anything is posted again; when that cannot be read, nothing is posted.
   * `reviewOf`: a review or review comment of this pull request, which a workflow of the project may listen to.
   */
  private async speak(path: string, body: { body: string; comments?: { body: string }[] }, posted: (reader: GhCliClient) => Promise<{ id?: number; authorId?: number; body: string }[]>, reviewOf?: number): Promise<number> {
    const voice = this.voice;
    const gate = isGateBody(body.body) || (body.comments ?? []).some((c) => isGateBody(c.body));
    if (voice !== undefined && voice.speaks() && !gate && (reviewOf === undefined || !(await this.reviewsStartWorkflows(reviewOf)))) {
      const id = newPostId();
      let answer = '';
      try {
        const r = await withInput({ ...body, body: withPostId(withoutPostId(body.body), id) }, (f) => voice.run('gh', ['api', '-X', 'POST', path, '--input', f]));
        answer = r.stdout;
        if (r.exitCode === 0) return postedId(answer);
      } catch {
        /* no answer: looked for below */
      }
      if (!isRefusal(answer)) {
        let list: { id?: number; authorId?: number; body: string }[];
        try {
          list = await posted(voice.lookup === undefined ? this : new GhCliClient(voice.lookup, this.repo));
        } catch {
          // No text of the failed read: a status in it would read as GitHub refusing the post.
          throw new PostUnclear('GitHub gave no clear answer to the post and the posts could not be read; nothing was posted again');
        }
        const found = list.find((p) => p.authorId === voice.botId && p.body.includes(id));
        if (found?.id !== undefined) return found.id;
      }
      process.stderr.write("::warning::the zforge App could not post; the workflow's token posts instead\n");
    }
    return postedId(await this.ghPost(path, body));
  }

  /** reviewsStartWorkflows' answers by commit sha. */
  private readonly listening = new Map<string, boolean>();

  /**
   * Whether a workflow of the project, on the pull request's tip or the default branch, listens to reviews. Both commits
   * are read each time; their files once per commit. What cannot be read counts as listening, and is asked again.
   */
  private async reviewsStartWorkflows(pr: number): Promise<boolean> {
    try {
      const tip = await this.headSha(pr);
      const main = (await this.gh(['api', `repos/${this.repo}/commits/HEAD`, '-H', 'Accept: application/vnd.github.sha'])).trim();
      if (!/^[0-9a-f]{40}$/.test(main)) return true;
      for (const sha of [tip, main]) {
        let listens = this.listening.get(sha);
        if (listens === undefined) {
          listens = await this.listensAt(sha);
          this.listening.set(sha, listens);
        }
        if (listens) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  /** The workflow files of one commit; rejects when they cannot be read. */
  private async listensAt(sha: string): Promise<boolean> {
    const ref = `?ref=${sha}`;
    const list = await this.run('gh', ['api', `repos/${this.repo}/contents/.github/workflows${ref}`]);
    if (list.exitCode !== 0) {
      if (isNotFound(list.stdout)) return false;
      throw new Error('could not list the workflows');
    }
    for (const f of JSON.parse(list.stdout) as { name: string; path: string; type: string }[]) {
      // zforge's own workflows: zforge.yml listens to review comments and ignores bots, zforge-alerts.yml does not listen.
      if (!/\.ya?ml$/i.test(f.name) || f.path === '.github/workflows/zforge.yml' || f.path === '.github/workflows/zforge-alerts.yml') continue;
      if (f.type !== 'file') return true;
      const path = f.path.split('/').map(encodeURIComponent).join('/');
      if (listensToReviews(await this.gh(['api', `repos/${this.repo}/contents/${path}${ref}`, '-H', 'Accept: application/vnd.github.raw+json']))) return true;
    }
    return false;
  }

  async listReviewComments(pr: number): Promise<ReviewComment[]> {
    const out = await this.gh(['api', `repos/${this.repo}/pulls/${pr}/comments`, '--paginate', '--slurp']);
    const raw = (JSON.parse(out) as unknown[]).flat() as Array<{
      id?: unknown; pull_request_review_id?: unknown; in_reply_to_id?: unknown; author_association?: unknown; user?: { login?: string; id?: unknown; type?: unknown } | null; created_at?: unknown; updated_at?: unknown; body?: unknown; path?: unknown; line?: unknown;
    }>;
    const out2: ReviewComment[] = [];
    for (const c of raw) {
      if (typeof c.id !== 'number' || typeof c.created_at !== 'string' || typeof c.body !== 'string') continue;
      const v: ReviewComment = { id: c.id, login: c.user?.login ?? '', ...authorIdOf(c.user), at: c.created_at, body: c.body, path: typeof c.path === 'string' ? c.path : '' };
      if (typeof c.updated_at === 'string') v.updatedAt = c.updated_at;
      if (typeof c.pull_request_review_id === 'number') v.reviewId = c.pull_request_review_id;
      if (typeof c.in_reply_to_id === 'number') v.inReplyTo = c.in_reply_to_id;
      if (typeof c.author_association === 'string') v.association = c.author_association;
      if (c.user?.type === 'Bot') v.bot = true;
      if (typeof c.line === 'number') v.line = c.line;
      out2.push(v);
    }
    return out2;
  }

  /** UNVERIFIED(cc-graphql-slurp): that `--slurp` returns the GraphQL pages as an array, as it does for REST. */
  async listReviewThreads(pr: number): Promise<ReviewThread[]> {
    const [owner, name] = this.repo.split('/') as [string, string];
    const q = 'query($owner: String!, $name: String!, $number: Int!, $endCursor: String) { repository(owner: $owner, name: $name) { '
      + 'pullRequest(number: $number) { reviewThreads(first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } '
      + 'nodes { id isResolved comments(first: 1) { nodes { databaseId } } } } } } }';
    const out = await this.gh(['api', 'graphql', '--paginate', '--slurp', '-f', `query=${q}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${pr}`]);
    type Page = { data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: unknown } } } } };
    const threads: ReviewThread[] = [];
    for (const page of JSON.parse(out) as Page[]) {
      const nodes = page?.data?.repository?.pullRequest?.reviewThreads?.nodes;
      if (!Array.isArray(nodes)) throw new Error('unexpected review threads answer');
      for (const t of nodes as Array<{ id?: unknown; isResolved?: unknown; comments?: { nodes?: Array<{ databaseId?: unknown }> } } | null>) {
        const root = t?.comments?.nodes?.[0]?.databaseId;
        if (typeof t?.id === 'string' && typeof root === 'number') threads.push({ id: t.id, isResolved: t.isResolved === true, rootCommentId: root });
      }
    }
    return threads;
  }

  /** One GraphQL query about issue `n` of this repository (no pagination); its `repository.issue` object. */
  private async issueGraph(n: number, fields: string): Promise<Record<string, unknown>> {
    const [owner, name] = this.repo.split('/') as [string, string];
    const q = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { ${fields} } } }`;
    const out = JSON.parse(await this.gh(['api', 'graphql', '-f', `query=${q}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${n}`])) as { data?: { repository?: { issue?: unknown } }; errors?: unknown };
    const issue = out?.data?.repository?.issue;
    if (out?.errors !== undefined || issue === null || typeof issue !== 'object') throw new Error(`unexpected answer for the relations of issue ${n}`);
    return issue as Record<string, unknown>;
  }

  /** An issue node of the relation queries; null when it is not one. `sameRepo`: its repository is this one (M8). */
  private relIssue(x: unknown): RelIssue | null {
    const o = x as { number?: unknown; title?: unknown; body?: unknown; state?: unknown; stateReason?: unknown; repository?: { nameWithOwner?: unknown } | null } | null;
    if (o === null || typeof o !== 'object' || typeof o.number !== 'number' || !Number.isSafeInteger(o.number) || o.number <= 0 || typeof o.title !== 'string') return null;
    const state = typeof o.state === 'string' ? o.state.toLowerCase() : '';
    if (state !== 'open' && state !== 'closed') return null;
    const repo = o.repository?.nameWithOwner;
    return {
      number: o.number, title: o.title, body: typeof o.body === 'string' ? o.body : '', state,
      reason: typeof o.stateReason === 'string' ? o.stateReason.toLowerCase() : null,
      sameRepo: typeof repo === 'string' && repo.toLowerCase() === this.repo.toLowerCase(),
    };
  }

  private relNodes(x: unknown): RelIssue[] {
    const nodes = (x as { nodes?: unknown } | null)?.nodes;
    if (!Array.isArray(nodes)) throw new Error('unexpected relations answer');
    return nodes.map((n) => this.relIssue(n)).filter((n): n is RelIssue => n !== null);
  }

  async issueParent(n: number): Promise<RelIssue | null> {
    const issue = await this.issueGraph(n, 'parent { number title body state stateReason repository { nameWithOwner } }');
    if (issue['parent'] === null || issue['parent'] === undefined) return null;
    const p = this.relIssue(issue['parent']);
    if (p === null) throw new Error(`unexpected parent of issue ${n}`);
    return p;
  }

  async issueRelations(n: number): Promise<{ ownParts: RelIssue[]; blockers: RelIssue[]; parentParts: RelIssue[] | null }> {
    const node = 'nodes { number title state stateReason repository { nameWithOwner } }';
    const issue = await this.issueGraph(n, `subIssues(first: 100) { ${node} } blockedBy(first: 50) { ${node} } parent { subIssues(first: 100) { ${node} } }`);
    const parent = issue['parent'] as { subIssues?: unknown } | null | undefined;
    return {
      ownParts: this.relNodes(issue['subIssues']),
      blockers: this.relNodes(issue['blockedBy']),
      parentParts: parent === null || parent === undefined ? null : this.relNodes(parent.subIssues),
    };
  }

  async resolveThread(threadId: string): Promise<void> {
    if (!/^[A-Za-z0-9_=-]{1,200}$/.test(threadId)) throw new Error('invalid review thread id');
    const m = 'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }';
    await this.gh(['api', 'graphql', '-f', `query=${m}`, '-f', `id=${threadId}`]);
  }

  async replyToReviewComment(pr: number, commentId: number, body: string): Promise<number> {
    if (!Number.isInteger(commentId) || commentId <= 0) throw new Error('invalid review comment id');
    return this.speak(`repos/${this.repo}/pulls/${pr}/comments/${commentId}/replies`, { body: signed(body) }, (r) => r.listReviewComments(pr), pr);
  }

  async comment(pr: number, body: string): Promise<void> {
    if (this.voice !== undefined && this.voice.speaks() && !isGateBody(body)) {
      await this.postComment(pr, body);
      return;
    }
    await this.gh(['pr', 'comment', String(pr), '--repo', this.repo, '--body', signed(body)]);
  }

  async addLabel(n: number, label: string): Promise<void> {
    await this.gh(['issue', 'edit', String(n), '--repo', this.repo, '--add-label', label]);
  }

  async issueText(n: number): Promise<{ title: string; body: string; author: string }> {
    const o = JSON.parse(await this.gh(['issue', 'view', String(n), '--repo', this.repo, '--json', 'title,body,author'])) as {
      title?: unknown; body?: unknown; author?: { login?: unknown } | null;
    } | null;
    return {
      title: typeof o?.title === 'string' ? o.title : '',
      body: typeof o?.body === 'string' ? o.body : '',
      author: typeof o?.author?.login === 'string' ? o.author.login : 'unknown',
    };
  }

  /**
   * Runs gh with `--body-file <f>` appended: the body goes through a private (0600) file in a new private directory,
   * removed afterwards, never as one argument (a long body would exceed the system's per-argument limit).
   */
  private async ghWithBody(args: string[], body: string): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'zforge-pr-'));
    try {
      const f = join(dir, 'body.md');
      writeFileSync(f, body, { mode: 0o600, flag: 'wx' });
      return await this.gh([...args, '--body-file', f]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async openPr(o: { head: string; base: string; title: string; body: string }): Promise<number> {
    const out = await this.ghWithBody(['pr', 'create', '--repo', this.repo, '--head', o.head, '--base', o.base, '--title', o.title], o.body);
    const m = /\/pull\/([0-9]+)\s*$/.exec(out.trim());
    if (!m) throw new Error(`gh pr create printed no pull request URL: ${scrubSecrets(out).slice(0, 200)}`);
    return Number(m[1]);
  }

  async editPr(n: number, o: { title: string; body: string }): Promise<void> {
    await this.ghWithBody(['pr', 'edit', String(n), '--repo', this.repo, '--title', o.title], o.body);
  }

  /** A pull request from a fork can carry the same head branch name: only one of this repository counts (M8). */
  async prForBranch(branch: string): Promise<number | null> {
    // --limit 1000: gh pages through the results, so open fork pull requests of the same name cannot push this one out (m8).
    const list = JSON.parse(await this.gh(['pr', 'list', '--repo', this.repo, '--head', branch, '--state', 'open', '--limit', '1000', '--json', 'number,isCrossRepository'])) as { number?: unknown; isCrossRepository?: unknown }[];
    const n = Array.isArray(list) ? list.find((p) => p?.isCrossRepository === false)?.number : undefined;
    return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
  }

  async issueInfo(n: number): Promise<IssueInfo> {
    const o = JSON.parse(await this.gh(['api', `repos/${this.repo}/issues/${n}`])) as {
      number?: unknown; title?: unknown; body?: unknown; user?: { login?: unknown } | null; labels?: unknown; assignees?: unknown;
      updated_at?: unknown; state?: unknown; pull_request?: unknown;
    } | null;
    if (o === null || typeof o !== 'object' || o.number !== n || typeof o.title !== 'string' || typeof o.updated_at !== 'string' || Number.isNaN(Date.parse(o.updated_at))) {
      throw new Error(`unexpected answer for issue ${n}`);
    }
    const names = (x: unknown, key: 'name' | 'login'): string[] =>
      Array.isArray(x) ? x.map((e) => (e as Record<string, unknown> | null)?.[key]).filter((v): v is string => typeof v === 'string') : [];
    return {
      number: n, title: o.title, body: typeof o.body === 'string' ? o.body : '',
      author: typeof o.user?.login === 'string' ? o.user.login : 'unknown',
      labels: names(o.labels, 'name'), assignees: names(o.assignees, 'login'),
      updatedAt: o.updated_at, state: typeof o.state === 'string' ? o.state : 'unknown', isPr: o.pull_request !== undefined && o.pull_request !== null,
    };
  }

  /** Closes an issue as completed. */
  async closeIssue(n: number): Promise<void> {
    await this.ghPost(`repos/${this.repo}/issues/${n}`, { state: 'closed', state_reason: 'completed' }, 'PATCH');
  }

  /** The branch exists on this repository (REST 404: it does not). Other failures throw.
   * gh api writes the error body to stdout (stderr is dropped by the runner), so 404 is read from its JSON status. */
  async branchExists(branch: string): Promise<boolean> {
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(branch)) throw new Error('invalid branch name');
    const { stdout, exitCode } = await this.run('gh', ['api', `repos/${this.repo}/branches/${encodeURIComponent(branch)}`, '--jq', '.name']);
    if (exitCode === 0) return stdout.trim() === branch;
    if (isNotFound(stdout)) return false;
    throw new Error(`the branch ${branch} could not be read`);
  }

  /** A file's text on a branch (at most 1 MiB), or null when it or the branch is not there. Other failures throw. */
  async fileOnBranch(branch: string, path: string): Promise<string | null> {
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(branch) || !/^[A-Za-z0-9._/-]{1,300}$/.test(path) || path.split('/').includes('..')) throw new Error('invalid branch or path');
    const { stdout, exitCode } = await this.run('gh', ['api', `repos/${this.repo}/contents/${path}?ref=${encodeURIComponent(branch)}`, '-H', 'Accept: application/vnd.github.raw+json']);
    if (exitCode === 0) return stdout.slice(0, 1 << 20);
    if (isNotFound(stdout)) return null;
    throw new Error(`${path} on ${branch} could not be read`);
  }

  async pullsByHead(branch: string): Promise<HeadPr[]> {
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(branch)) throw new Error('invalid branch name');
    const owner = this.repo.split('/')[0]!;
    const out = await this.gh(['api', `repos/${this.repo}/pulls?head=${owner}:${branch}&state=all&per_page=100`, '--paginate', '--slurp']);
    const raw = (JSON.parse(out) as unknown[]).flat() as Array<{ number?: unknown; state?: unknown; merged_at?: unknown; head?: { repo?: { full_name?: unknown } | null } | null } | null>;
    const prs: HeadPr[] = [];
    for (const p of raw) {
      if (typeof p?.number !== 'number' || typeof p.state !== 'string') continue;
      const repo = p.head?.repo?.full_name;
      prs.push({ number: p.number, state: p.state, merged: typeof p.merged_at === 'string' && p.merged_at !== '', headRepo: typeof repo === 'string' ? repo : '' });
    }
    return prs;
  }

  /** The login that opened the pull request. */
  /** m8: the pull request is open (REST state; an answer without a state counts as open). */
  async prOpen(pr: number): Promise<boolean> {
    const o = JSON.parse(await this.gh(['api', `repos/${this.repo}/pulls/${pr}`])) as { state?: unknown } | null;
    return o?.state !== 'closed';
  }

  async prAuthor(pr: number): Promise<string> {
    const o = JSON.parse(await this.gh(['api', `repos/${this.repo}/pulls/${pr}`])) as { user?: { login?: unknown } | null } | null;
    const l = o?.user?.login;
    if (typeof l !== 'string') throw new Error(`no author for pull request ${pr}`);
    return l;
  }

  async requestReviewers(pr: number, logins: string[]): Promise<void> {
    if (logins.length === 0) return;
    if (logins.some((l) => !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(l))) throw new Error('invalid login');
    await this.gh(['pr', 'edit', String(pr), '--repo', this.repo, '--add-reviewer', logins.join(',')]);
  }

  async addAssignees(pr: number, logins: string[]): Promise<void> {
    if (logins.length === 0) return;
    if (logins.some((l) => !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(l))) throw new Error('invalid login');
    await this.gh(['pr', 'edit', String(pr), '--repo', this.repo, '--add-assignee', logins.join(',')]);
  }

  /** The classic protection of a branch; null when it has none ("Branch not protected", which only an admin is told). */
  private async classicProtection(branch: string): Promise<Protection | null | 'unreadable'> {
    const { stdout, exitCode } = await this.run('gh', ['api', `repos/${this.repo}/branches/${branch}/protection`]);
    try {
      const o = JSON.parse(stdout) as (Protection & { message?: unknown }) | null;
      if (exitCode !== 0) return o?.message === 'Branch not protected' ? null : 'unreadable';
      return typeof o === 'object' && o !== null ? o : 'unreadable';
    } catch {
      return 'unreadable';
    }
  }

  /** The parameters of the rulesets' pull request rules on a branch. */
  private async pullRequestRules(branch: string): Promise<Record<string, unknown>[] | 'unreadable'> {
    try {
      const raw = (JSON.parse(await this.gh(['api', `repos/${this.repo}/rules/branches/${branch}`, '--paginate', '--slurp'])) as unknown[]).flat() as Array<{ type?: unknown; parameters?: Record<string, unknown> | null } | null>;
      return raw.filter((r) => r?.type === 'pull_request').map((r) => r?.parameters ?? {});
    } catch {
      return 'unreadable';
    }
  }

  private async protection(branch: string): Promise<{ classic: Protection['required_pull_request_reviews'] | 'unreadable'; rules: Record<string, unknown>[] | 'unreadable' }> {
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(branch)) throw new Error('invalid branch name');
    const classic = await this.classicProtection(branch);
    return { classic: classic === 'unreadable' ? classic : classic?.required_pull_request_reviews, rules: await this.pullRequestRules(branch) };
  }

  /**
   * Whether the default branch dismisses stale pull request approvals: in classic branch protection (needs admin to
   * read) and in the rulesets that apply to it, where dismiss_stale_reviews_on_push or require_last_push_approval
   * counts.
   */
  async staleReviewDismissal(branch: string): Promise<{ classic: Tri; rules: Tri }> {
    const { classic, rules } = await this.protection(branch);
    return {
      classic: classic === 'unreadable' ? classic : classic?.dismiss_stale_reviews === true ? 'yes' : 'no',
      rules: rules === 'unreadable' ? rules : rules.some((r) => r['dismiss_stale_reviews_on_push'] === true || r['require_last_push_approval'] === true) ? 'yes' : 'no',
    };
  }

  /**
   * Whether a pull request is required at all, with an approval, and with one of a code owner: from the same two sources.
   * A rule with 0 approvals requires a pull request too.
   */
  async approvalRules(branch: string): Promise<{ pullRequest: Tri; required: Tri; codeOwners: Tri }> {
    const { classic, rules } = await this.protection(branch);
    const either = (inClassic: (c: NonNullable<Protection['required_pull_request_reviews']>) => boolean, inRule: (r: Record<string, unknown>) => boolean): Tri => {
      if ((classic !== 'unreadable' && classic && inClassic(classic)) || (rules !== 'unreadable' && rules.some(inRule))) return 'yes';
      return classic === 'unreadable' || rules === 'unreadable' ? 'unreadable' : 'no';
    };
    const approvals = (v: unknown): boolean => typeof v === 'number' && v > 0;
    return {
      pullRequest: either(() => true, () => true),
      required: either((c) => approvals(c.required_approving_review_count), (r) => approvals(r['required_approving_review_count'])),
      codeOwners: either((c) => c.require_code_owner_reviews === true, (r) => r['require_code_owner_review'] === true),
    };
  }

  /** Like `approvalRules().pullRequest`; 'plan': GitHub's plan offers no branch rules for this repository. */
  async pullRequestRequired(branch: string): Promise<Tri | 'plan'> {
    const { pullRequest } = await this.approvalRules(branch);
    if (pullRequest !== 'unreadable') return pullRequest;
    const { stdout, exitCode } = await this.run('gh', ['api', `repos/${this.repo}/rules/branches/${branch}`]);
    return exitCode !== 0 && /upgrade to github/i.test(stdout) ? 'plan' : 'unreadable';
  }

  /** The id of folder `name` of `dir` ('' for the top) at `ref` (none: the default branch); '' when it is not there. */
  private async folderId(dir: string, name: string, ref?: string): Promise<string> {
    const at = ref === undefined ? '' : `?ref=${encodeURIComponent(ref)}`;
    const { stdout, exitCode } = await this.run('gh', ['api', `repos/${this.repo}/contents${dir === '' ? '' : `/${dir}`}${at}`]);
    if (exitCode !== 0) {
      if (isNotFound(stdout)) return '';
      throw failedRead(stdout, dir === '' ? 'the files' : dir);
    }
    const entries = JSON.parse(stdout) as { name?: unknown; sha?: unknown }[];
    const sha = entries.find((e) => e.name === name)?.sha;
    return typeof sha === 'string' ? sha : '';
  }

  /** The workflow files and zforge's own files at `ref`, as one text to compare. */
  private async zforgeFiles(ref?: string): Promise<string> {
    return `${await this.folderId('.github', 'workflows', ref)} ${await this.folderId('', '.zforge', ref)}`;
  }

  /** The open pull requests, of all pages. */
  async openPullRequests(): Promise<OpenPull[]> {
    const pages = JSON.parse(await this.gh(['api', `repos/${this.repo}/pulls?state=open&per_page=100`, '--paginate', '--slurp'])) as unknown;
    if (!Array.isArray(pages) || !pages.every((p) => Array.isArray(p))) throw new Error('could not read the pull requests');
    return (pages.flat() as { number: number; head: { ref: string; sha: string; repo: { full_name?: string } | null }; base?: { ref?: string } }[])
      .map((p) => ({ number: p.number, branch: p.head.ref, sha: p.head.sha, base: p.base?.ref ?? '', here: p.head.repo?.full_name?.toLowerCase() === this.repo.toLowerCase() }));
  }

  /** The blob of a file at a commit; '' when it is not there. */
  async fileSha(path: string, ref: string): Promise<string> {
    const { stdout, exitCode } = await this.run('gh', ['api', `repos/${this.repo}/contents/${path}?ref=${encodeURIComponent(ref)}`]);
    if (exitCode !== 0) {
      if (isNotFound(stdout)) return '';
      throw failedRead(stdout, path);
    }
    const sha = (JSON.parse(stdout) as { sha?: unknown }).sha;
    if (typeof sha !== 'string') throw new Error(`${path} cannot be read at ${ref}`);
    return sha;
  }

  /** A file of the repository as JSON; undefined when it is not there or is not JSON. */
  async jsonFile(path: string, ref: string): Promise<unknown> {
    const { stdout, exitCode } = await this.run('gh', ['api', `repos/${this.repo}/contents/${path}?ref=${encodeURIComponent(ref)}`]);
    if (exitCode !== 0) {
      if (isNotFound(stdout)) return undefined;
      throw failedRead(stdout, path);
    }
    const file = JSON.parse(stdout) as { content?: unknown };
    try {
      return JSON.parse(Buffer.from(String(file.content), 'base64').toString('utf8')) as unknown;
    } catch {
      return undefined;
    }
  }

  /** The commit where `head` left `base`. */
  private async mergeBase(base: string, head: string): Promise<string> {
    const { stdout, exitCode } = await this.run('gh', ['api', `repos/${this.repo}/compare/${base.split('/').map(encodeURIComponent).join('/')}...${head}?per_page=1`]);
    if (exitCode !== 0) throw failedRead(stdout, 'the comparison');
    const sha = (JSON.parse(stdout) as { merge_base_commit?: { sha?: unknown } }).merge_base_commit?.sha;
    if (typeof sha !== 'string') throw new Error('could not read the comparison');
    return sha;
  }

  /**
   * The open pull requests of zforge/* branches, at most `max` and one more (so a caller knows there are more), with
   * how the workflow and zforge files of each stand to the default branch `base`. Only a branch of this repository
   * whose pull request goes into `base`, and whose files differ, is looked at further: `behind` when the commit it
   * started from has other files than `base`, `edited` when the branch changed them itself, `deployed` when its
   * evidence records a deploy that passed. Rejects when something cannot be read (RateLimited for a rate limit).
   */
  async openZforgeChanges(base: string, max = 50, pulls?: OpenPull[]): Promise<ZforgeChange[]> {
    const own = (pulls ?? (await this.openPullRequests())).filter((p) => p.branch.startsWith('zforge/')).slice(0, max + 1);
    const current = own.length === 0 ? '' : await this.zforgeFiles();
    const started = new Map<string, Promise<string>>();
    return inParallel(own, async (p, i): Promise<ZforgeChange> => {
      const same = { ...p, behind: false, edited: false, deployed: false };
      if (i >= max || !p.here || p.base !== base) return same;
      const head = await this.zforgeFiles(p.sha);
      if (head === current) return same;
      const from = await this.mergeBase(base, p.sha);
      if (!started.has(from)) started.set(from, this.zforgeFiles(from));
      const at = await started.get(from)!;
      // The deploy job writes this; a change deploys once.
      const id = p.branch.slice('zforge/'.length);
      const record = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) ? await this.jsonFile(`zforge-evidence/${id}/deploy.json`, p.sha) : undefined;
      return { ...p, behind: at !== current, edited: head !== at, deployed: (record as { success?: unknown } | null | undefined)?.success === true };
    });
  }

  // ---- what `zforge settings --remote` reads: GET only, and of secrets the NAMES only ----

  /** The repository and whether an organisation owns it; null when it cannot be read (then a 404 below says nothing). */
  async repository(): Promise<{ organisation: boolean; admin: boolean } | null> {
    const { stdout, exitCode } = await this.run('gh', ['api', `repos/${this.repo}`]);
    if (exitCode !== 0) return null;
    try {
      const o = JSON.parse(stdout) as { owner?: { type?: unknown }; permissions?: { admin?: unknown } } | null;
      return { organisation: o?.owner?.type === 'Organization', admin: o?.permissions?.admin === true };
    } catch {
      return { organisation: false, admin: false };
    }
  }

  /**
   * The branches that may use an environment: every one, the protected ones, or those whose patterns are listed. null
   * when it cannot be read.
   */
  async environmentBranches(name: string): Promise<'any' | 'protected' | string[] | null> {
    const path = `repos/${this.repo}/environments/${encodeURIComponent(name)}`;
    try {
      const e = JSON.parse(await this.gh(['api', path])) as { deployment_branch_policy?: { protected_branches?: unknown } | null } | null;
      if (e === null) return null;
      if (!e.deployment_branch_policy) return 'any';
      if (e.deployment_branch_policy.protected_branches === true) return 'protected';
      const o = JSON.parse(await this.gh(['api', `${path}/deployment-branch-policies?per_page=100`])) as { branch_policies?: { name?: unknown }[] } | null;
      return Array.isArray(o?.branch_policies) ? o.branch_policies.map((b) => String(b.name)) : null;
    } catch {
      return null;
    }
  }

  /** True only when GitHub says so: a private repository whose owner's plan (Free) has no environments for it. */
  async privateWithoutEnvironments(): Promise<boolean> {
    try {
      const r = JSON.parse(await this.gh(['api', `repos/${this.repo}`])) as { private?: unknown; owner?: { type?: unknown } } | null;
      if (r?.private !== true) return false;
      const owner = this.repo.split('/')[0]!;
      const organisation = r.owner?.type === 'Organization';
      // A person's plan is told to that person only.
      const o = JSON.parse(await this.gh(['api', organisation ? `orgs/${owner}` : 'user'])) as { login?: unknown; plan?: { name?: unknown } } | null;
      return (organisation || String(o?.login).toLowerCase() === owner.toLowerCase()) && o?.plan?.name === 'free';
    } catch {
      return false;
    }
  }

  /** A workflow's state (`active`, `disabled_inactivity`, ...) and when it last ran well; null when it cannot be read. */
  async workflowReads(file: string): Promise<{ state: string; lastGood: string | null } | 'missing' | null> {
    const path = `repos/${this.repo}/actions/workflows/${file}`;
    const { stdout, exitCode } = await this.run('gh', ['api', path]);
    if (exitCode !== 0) return isNotFound(stdout) ? 'missing' : null;
    try {
      const w = JSON.parse(stdout) as { state?: unknown } | null;
      const runs = JSON.parse(await this.gh(['api', `${path}/runs?status=success&per_page=1`])) as { workflow_runs?: { created_at?: unknown }[] } | null;
      const at = runs?.workflow_runs?.[0]?.created_at;
      return typeof w?.state === 'string' && Array.isArray(runs?.workflow_runs) ? { state: w.state, lastGood: typeof at === 'string' ? at : null } : null;
    } catch {
      return null;
    }
  }

  async defaultBranch(): Promise<string> {
    const o = JSON.parse(await this.gh(['api', `repos/${this.repo}`])) as { default_branch?: unknown } | null;
    if (typeof o?.default_branch !== 'string' || o.default_branch === '') throw new Error('GitHub named no default branch');
    return o.default_branch;
  }

  /** The secret names of one list; null when it cannot be read (403 and 404: it needs admin access). */
  private async secretNames(path: string): Promise<string[] | null> {
    try {
      const { items } = pagesOf(await this.gh(['api', `repos/${this.repo}/${path}?per_page=100`, '--paginate', '--slurp']), 'secrets');
      return items.map((x) => (x as { name?: unknown } | null)?.name).filter((n): n is string => typeof n === 'string');
    } catch {
      return null;
    }
  }

  repoSecretNames(): Promise<string[] | null> {
    return this.secretNames('actions/secrets');
  }

  /** Organisation secrets shared with this repository. */
  orgSecretNames(): Promise<string[] | null> {
    return this.secretNames('actions/organization-secrets');
  }

  environmentSecretNames(environment: string): Promise<string[] | null> {
    return this.secretNames(`environments/${encodeURIComponent(environment)}/secrets`);
  }

  /**
   * `missing` only on a 404; `ok` only when GitHub answered with an object. 'other-case': GitHub's label differs in case,
   * and zforge compares names exactly.
   */
  async labelState(name: string): Promise<'ok' | 'missing' | 'unreadable' | 'other-case'> {
    const { stdout, exitCode } = await this.run('gh', ['api', `repos/${this.repo}/labels/${encodeURIComponent(name)}`]);
    if (exitCode !== 0) return isNotFound(stdout) ? 'missing' : 'unreadable';
    try {
      const label = JSON.parse(stdout) as unknown;
      if (typeof label !== 'object' || label === null) return 'unreadable';
      const found = (label as { name?: unknown }).name;
      return typeof found === 'string' && found !== name && found.toLowerCase() === name.toLowerCase() ? 'other-case' : 'ok';
    } catch {
      return 'unreadable';
    }
  }

  /** The environment and whether it names a required reviewer; `missing` only on a 404. */
  async environmentState(name: string): Promise<{ state: 'ok' | 'missing' | 'unreadable'; reviewers: boolean }> {
    const { stdout, exitCode } = await this.run('gh', ['api', `repos/${this.repo}/environments/${encodeURIComponent(name)}`]);
    if (exitCode !== 0) return { state: isNotFound(stdout) ? 'missing' : 'unreadable', reviewers: false };
    try {
      const environment = JSON.parse(stdout) as unknown;
      if (typeof environment !== 'object' || environment === null) return { state: 'unreadable', reviewers: false };
      return { state: 'ok', reviewers: hasReviewers(environment) };
    } catch {
      return { state: 'unreadable', reviewers: false };
    }
  }

  /** "Allow GitHub Actions to create and approve pull requests"; null when it cannot be read (it needs admin access). */
  async actionsMayOpenPullRequests(): Promise<boolean | null> {
    try {
      const o = JSON.parse(await this.gh(['api', `repos/${this.repo}/actions/permissions/workflow`])) as { can_approve_pull_request_reviews?: unknown } | null;
      return typeof o?.can_approve_pull_request_reviews === 'boolean' ? o.can_approve_pull_request_reviews : null;
    } catch {
      return null;
    }
  }

  /**
   * Every issue comment with a string body and a valid created_at. Fails (throws) when the comments cannot be read:
   * the caller must fail closed, never assume "none".
   */
  async issueComments(pr: number): Promise<IssueComment[]> {
    const out = await this.gh(['api', `repos/${this.repo}/issues/${pr}/comments`, '--paginate', '--slurp']);
    const raw = (JSON.parse(out) as unknown[]).flat() as Array<{ id?: unknown; body?: string; user?: { login?: string; type?: unknown; id?: unknown } | null; created_at?: string; author_association?: unknown; updated_at?: unknown; html_url?: unknown }>;
    return raw
      .filter((c) => typeof c.body === 'string' && typeof c.created_at === 'string' && !Number.isNaN(Date.parse(c.created_at)))
      .map((c) => ({
        ...(typeof c.id === 'number' ? { id: c.id } : {}), login: c.user?.login ?? '', ...authorIdOf(c.user), at: c.created_at as string, body: c.body as string,
        ...(typeof c.author_association === 'string' ? { association: c.author_association } : {}), ...(c.user?.type === 'Bot' ? { bot: true } : {}),
        ...(typeof c.updated_at === 'string' ? { updatedAt: c.updated_at } : {}), ...(typeof c.html_url === 'string' ? { url: c.html_url } : {}),
      }));
  }

  async revocations(pr: number): Promise<string[]> {
    return (await this.issueComments(pr)).filter((c) => isGateRecord(c) && c.body.includes(REVOKE_MARKER)).map((c) => c.at);
  }

  async zforgeComments(pr: number): Promise<{ login: string; at: string }[]> {
    return (await this.issueComments(pr)).filter((c) => isResume(c.body)).map((c) => ({ login: c.login, at: c.at }));
  }

  /**
   * Fails (throws) when the environment cannot be read (it does not exist, no permission, bad answer): the caller must
   * fail closed. UNVERIFIED(cc-env-rules): the `protection_rules[]` shape, and that the job token can read it.
   */
  async environmentHasReviewers(name: string): Promise<boolean> {
    return hasReviewers(JSON.parse(await this.gh(['api', `repos/${this.repo}/environments/${encodeURIComponent(name)}`])));
  }
}

/** An environment (REST) with a required-reviewers rule that names at least one reviewer. */
function hasReviewers(environment: unknown): boolean {
  const rules = (environment as { protection_rules?: unknown } | null)?.protection_rules;
  if (!Array.isArray(rules)) return false;
  return (rules as ({ type?: unknown; reviewers?: unknown } | null)[]).some(
    (r) => r?.type === 'required_reviewers' && Array.isArray(r.reviewers) && r.reviewers.length > 0,
  );
}

/**
 * The items of a `gh api --paginate --slurp` answer of the shape `{ total_count, <key>: [...] }` per page. Throws when a
 * page is not that shape or when fewer items came than `total_count` says.
 */
function pagesOf(out: string, key: string): { items: unknown[] } {
  const pages = JSON.parse(out) as unknown;
  if (!Array.isArray(pages) || pages.length === 0) throw new Error(`unexpected answer: no pages of ${key}`);
  const items: unknown[] = [];
  let total = 0;
  for (const p of pages as Array<Record<string, unknown> | null>) {
    const list = p?.[key];
    if (!Array.isArray(list) || typeof p?.['total_count'] !== 'number') throw new Error(`unexpected answer: a page has no ${key} list or total_count`);
    items.push(...list);
    total = Math.max(total, p['total_count']);
  }
  if (items.length < total) throw new Error(`the list of ${key} is cut: ${items.length} of ${total} came`);
  return { items };
}

/** A REST issue event (`/issues/{n}/events`), the fields label events and review dismissals use. */
export type RestLabelEvent = {
  event?: string; label?: { name?: string }; actor?: { login?: string } | null; created_at?: string; id?: number;
  dismissed_review?: { review_id?: number; state?: string; dismissal_commit_id?: string | null } | null;
};

/** The label events among REST issue events. */
export function labelEventsFromRest(raw: RestLabelEvent[]): LabelEvent[] {
  const events: LabelEvent[] = [];
  for (const e of raw) {
    if ((e.event === 'labeled' || e.event === 'unlabeled') && e.label?.name) {
      // A missing actor (deleted/ghost account) becomes '' and never counts as an approval.
      const ev: LabelEvent = { label: e.label.name, actor: e.actor?.login ?? '', action: e.event };
      if (e.created_at) ev.createdAt = e.created_at;
      if (typeof e.id === 'number') ev.id = e.id;
      events.push(ev);
    }
  }
  return events;
}

/** A REST pull request review (`/pulls/{n}/reviews`), the fields a Review uses. */
export type RestReview = { id?: number; user?: { login?: string; id?: unknown } | null; state?: string; submitted_at?: string; commit_id?: string | null; body?: string | null };

/**
 * A push takes approvals away where the branch rule says so, and zforge pushes to a change itself (its deploy record,
 * the merge of the default branch). zforge judges an approval by the code signature, so such an approval is given back
 * as APPROVED and then counts, like any other, only for the code it was given on. GitHub tells the two apart in the
 * issue events: `review_dismissed` carries `dismissed_review` { review_id, state, dismissal_message,
 * dismissal_commit_id }, and `dismissal_commit_id` is there only when a push dismissed the review
 * (docs.github.com, "Issue event types", review_dismissed). UNVERIFIED(cc-review-dismissed) on real GitHub.
 *
 * Only the newest dismissal of the review counts, only of an approval, and only when its reviewer did not approve,
 * request changes or get dismissed again later. Anything else, or no events: it stays dismissed.
 */
function dismissedByPush(r: RestReview, raw: RestReview[], events: RestLabelEvent[]): boolean {
  if (r.state !== 'DISMISSED' || typeof r.id !== 'number') return false;
  const last = events
    .filter((e) => e.event === 'review_dismissed' && e.dismissed_review?.review_id === r.id)
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
    .pop()?.dismissed_review;
  if (last === undefined || last === null || !/^[0-9a-f]{40}$/.test(last.dismissal_commit_id ?? '') || last.state?.toLowerCase() !== 'approved') return false;
  const mine = raw.map((x) => ({ x, login: x.user?.login ?? '', ...(x.state === undefined ? {} : { state: x.state }) })).filter((x) => x.login !== '');
  return latestDecisive(mine, (m) => m.x.submitted_at).get((r.user?.login ?? '').toLowerCase())?.x === r;
}

/** `events`: the pull request's issue events; without them a dismissed review stays dismissed. */
export function reviewsFromRest(raw: RestReview[], events: RestLabelEvent[] = []): Review[] {
  return raw.map((r) => {
    const state = dismissedByPush(r, raw, events) ? 'APPROVED' : String(r.state ?? '');
    const v: Review = { login: r.user?.login ?? '', ...authorIdOf(r.user), state };
    if (r.submitted_at) v.submittedAt = r.submitted_at;
    if (typeof r.commit_id === 'string' && /^[0-9a-f]{40}$/.test(r.commit_id)) v.commitId = r.commit_id;
    return v;
  });
}

const GATE_LABELS: Record<string, Approval['gate']> = {
  'zforge:spec-approved': 'spec',
  'zforge:plan-approved': 'plan',
  'zforge:deploy-approved': 'deploy',
};

/** Label events, oldest first: the last of a label says whether it is on, and who put it there. */
export function orderedEvents(events: LabelEvent[]): LabelEvent[] {
  // Total order: events with no createdAt sort before dated ones and keep input order
  // among themselves; dated events sort by (createdAt, id ?? 0, input index).
  return events
    .map((e, i) => ({ e, i }))
    .sort((a, b) => {
      const ca = a.e.createdAt;
      const cb = b.e.createdAt;
      if (!ca && !cb) return a.i - b.i;
      if (!ca) return -1;
      if (!cb) return 1;
      // Compare as instants (+00:00 and Z are the same time); string compare only if neither parses.
      const ta = Date.parse(ca);
      const tb = Date.parse(cb);
      if (Number.isNaN(ta) && Number.isNaN(tb)) {
        if (ca !== cb) return ca < cb ? -1 : 1;
      } else if (ta !== tb) {
        return Number.isNaN(ta) ? -1 : Number.isNaN(tb) ? 1 : ta - tb;
      }
      const ia = a.e.id ?? 0;
      const ib = b.e.id ?? 0;
      if (ia !== ib) return ia - ib;
      return a.i - b.i;
    })
    .map((x) => x.e);
}

// A label counts only if its last event is 'labeled'. The actor is preserved so
// nextStage() can discard approvals made by bot accounts (human-only approvals).
export function approvalsFromEvents(events: LabelEvent[]): Approval[] {
  const ordered = orderedEvents(events);
  const last = new Map<string, LabelEvent>();
  for (const e of ordered) if (e.label in GATE_LABELS) last.set(e.label, e);
  const approvals: Approval[] = [];
  for (const [label, e] of last) {
    // Fail closed: an approval with no known actor is never returned.
    if (e.action === 'labeled' && e.actor) {
      const a: Approval = { gate: GATE_LABELS[label]!, actor: e.actor };
      if (e.createdAt) a.at = e.createdAt;
      approvals.push(a);
    }
  }
  return approvals;
}

/** Repository roles that may approve a gate: write, maintain or admin. */
export const APPROVER_ROLES = new Set(['write', 'maintain', 'admin']);

/** True for any GitHub App / bot account login (`name[bot]`), case-insensitive. */
export function isBotLogin(login: string): boolean {
  return /\[bot\]$/i.test(login);
}

/**
 * With `approvers` (`specPlanApprovers`; undefined: no limit), drops every spec and plan approval by a login that is
 * not in the list (compared without case). A deploy approval is never limited by it.
 */
export function limitApprovals(approvals: Approval[], approvers: readonly string[] | undefined): Approval[] {
  if (approvers === undefined) return approvals;
  const allowed = new Set(approvers.map((a) => a.toLowerCase()));
  return approvals.filter((a) => a.gate === 'deploy' || allowed.has(a.actor.toLowerCase()));
}

/**
 * Drops approvals by bots (any `[bot]` login or a name in `extraBots`) and by actors whose repository role is not
 * write, maintain or admin, and spec and plan approvals that `approvers` does not list (`limitApprovals`). One
 * permission lookup per login; a failed lookup means not an approver (fail closed).
 */
export async function authorisedApprovals(
  approvals: Approval[],
  permission: (login: string) => Promise<string | null>,
  extraBots: string[] = [],
  approvers?: readonly string[],
): Promise<Approval[]> {
  const isApprover = approverCheck(permission, extraBots);
  const out: Approval[] = [];
  for (const a of limitApprovals(approvals, approvers)) if (await isApprover(a.actor)) out.push(a);
  return out;
}

/**
 * Approver authority (A6), as for approval labels: a login counts only when it is not a bot (any `[bot]` login or a
 * name in `extraBots`) and its repository role is write, maintain or admin. One permission lookup per login; a failed
 * lookup means not an approver (fail closed).
 */
export function approverCheck(permission: (login: string) => Promise<string | null>, extraBots: string[] = []): (login: string) => Promise<boolean> {
  const extra = new Set(extraBots.map((b) => b.toLowerCase()));
  const cache = new Map<string, Promise<boolean>>();
  return (login) => {
    const key = login.toLowerCase();
    if (login === '' || isBotLogin(login) || extra.has(key)) return Promise.resolve(false);
    if (!cache.has(key)) cache.set(key, permission(login).catch(() => null).then((role) => role !== null && APPROVER_ROLES.has(role)));
    return cache.get(key)!;
  };
}

/**
 * Each login's latest decisive review (APPROVED, CHANGES_REQUESTED or DISMISSED; a COMMENTED or PENDING review changes
 * nothing), by lowercase login. `reviews`: in any order when each has its time, else oldest first.
 */
export function latestDecisive<T extends { login: string; state?: string }>(reviews: readonly T[], time: (r: T) => string | undefined): Map<string, T> {
  const at = (r: T): number => Date.parse(time(r) ?? '') || 0;
  const last = new Map<string, T>();
  for (const r of [...reviews].sort((a, b) => at(a) - at(b))) {
    const st = (r.state ?? '').toUpperCase();
    if (st === 'APPROVED' || st === 'CHANGES_REQUESTED' || st === 'DISMISSED') last.set(r.login.toLowerCase(), r);
  }
  return last;
}

/**
 * True when a configured human reviewer approved: per login (non-bot, in `reviewers`, case-insensitive) the LAST
 * decisive review state counts (APPROVED, CHANGES_REQUESTED or DISMISSED; COMMENTED/PENDING ignored). Approved iff
 * at least one configured reviewer's last state is APPROVED and none is CHANGES_REQUESTED.
 *
 * `currentCommits` (the workflow passes it): the commits whose CODE SIG equals the current tip's. An APPROVED review
 * counts only when its commitId is in that set; a stale approval (other code, missing or unfetchable commit) neither
 * approves nor clears that reviewer's earlier changes-requested (it is ignored). Undefined: commits are not checked.
 */
export function reviewApproved(reviews: Review[], reviewers: string[], currentCommits?: ReadonlySet<string>): boolean {
  const allowed = new Set(reviewers.map((r) => r.toLowerCase()));
  const last = new Map<string, string>();
  const ordered = reviews
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      const ta = a.r.submittedAt ? Date.parse(a.r.submittedAt) : NaN;
      const tb = b.r.submittedAt ? Date.parse(b.r.submittedAt) : NaN;
      if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return ta - tb;
      return a.i - b.i;
    })
    .map((x) => x.r);
  for (const r of ordered) {
    const login = r.login.toLowerCase();
    if (r.login === '' || isBotLogin(r.login) || !allowed.has(login)) continue;
    const st = r.state.toUpperCase();
    // A stale approval (other code, no or unknown commit) is ignored: it neither approves nor clears the same
    // reviewer's earlier changes-requested.
    if (st === 'APPROVED' && currentCommits !== undefined && !(r.commitId !== undefined && currentCommits.has(r.commitId))) continue;
    if (st === 'APPROVED' || st === 'CHANGES_REQUESTED' || st === 'DISMISSED') last.set(login, st);
  }
  const states = [...last.values()];
  return states.includes('APPROVED') && !states.includes('CHANGES_REQUESTED');
}

/** A REST updated_at that equals created_at: the comment was never edited (issue comments, spec B4). */
export function unedited(c: { at: string; updatedAt?: string }): boolean {
  if (c.updatedAt === undefined) return false;
  const a = Date.parse(c.at);
  return !Number.isNaN(a) && Date.parse(c.updatedAt) === a;
}

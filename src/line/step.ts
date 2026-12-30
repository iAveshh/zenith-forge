/**
 * One step of the merge line (`zforge line step`, the trusted job `line`; the five points of part 4 of the design):
 * take in the run that ended, end its turn, free what is lost, merge when everything holds, give the next turn.
 *
 * The state is only a schedule. Every merge is decided from GitHub and Git, read in this step, and every read that
 * fails means no merge. Comments are posted once each (marker), so a step that is done again says nothing twice.
 */
import { unsigned } from '../github/signature.js';
import type { RunGit } from '../git/branch-update.js';
import { isGateRecord } from '../github/identity.js';
import { APPROVER_ROLES, isBotLogin, type BranchPull, type BranchPush, type IssueComment, type MergeMethod } from '../github/client.js';
import { newestCommand, openFixes, parseCommand } from '../github/command.js';
import { LOGIN_RE } from '../github/ticket.js';
import type { OpenPull } from '../github/client.js';
import { askNumbersComment, problemNumbersComment } from '../numbers/comments.js';
import { mainNumbers, noNumbers, otherChanges, planOf, type NumberFacts, type OtherChange } from '../numbers/git.js';
import { goesFirst } from '../numbers/names.js';
import { earlyComment, failedMergeComment, gaveUpComment, labelComment, lostTurnComment, mergingComment, movedComment, notFinishedComment, outComment, placeComment, refusedMergeComment, reviewComment, roadComment, scopeComment } from './comments.js';
import { offShortRoad } from './road.js';
import { issueNumberOf } from '../change-id.js';
import type { ZforgeConfig } from '../config/schema.js';
import { objection, type ReviewClientOfLine } from './reviews.js';
import { requestOf, type RequestState } from './request.js';
import { changeNumbers, comparedFrom, judgeRepair } from './judge.js';
import { sameCode } from './scope.js';
import { isTestPath } from '../evidence/test-integrity.js';
import { lineOrder, nextInLine, turnLost, type LineState } from './state.js';
import { acceptedCriteria, acceptedOnGitHub, newestOverride } from '../review/accepted.js';
import { answeredIds, DECISIONS_RECORD, parseDecisions, parseReviewRecord, REVIEW_RECORD, type ReviewRecord } from '../review/records.js';
import type { LineStore } from './store.js';

const DOCUMENT = /\.(md|mdx|txt|rst|adoc)$/i;

/** The run this step follows. `token`: the turn it was dispatched with (''), `command`: the merge comment that started it. */
export interface RunEnd {
  change: string;
  token: string;
  outcome: 'success' | 'failure' | 'cancelled';
  stage: string;
  tip: string;
  /** The default branch commit the run saw. */
  base: string;
  restarted: boolean;
  command: number | null;
  /** The run stopped at a usage limit of the account. Comes from the agent's result: it only makes zforge quieter and pauses the line. */
  limited: boolean;
  /** The run job itself (or the run it restarted from) recorded the verification of the code of `tip`. */
  verified: boolean;
  /** The AI review that this run did of the code of `tip` was green. A record on the branch never says so. */
  green: boolean;
  /** The only points that review left open: criteria that the reviewer could not check. Empty: none. */
  accepted: number[];
}

export interface LineClient extends ReviewClientOfLine {
  issueInfo(n: number): Promise<{ state: string; isPr: boolean }>;
  closeIssue(n: number): Promise<void>;
  branchPull(branch: string): Promise<BranchPull | null>;
  openPullRequests(): Promise<OpenPull[]>;
  issueComments(pr: number): Promise<IssueComment[]>;
  comment(pr: number, body: string): Promise<void>;
  branchActivity(branch: string): Promise<BranchPush[]>;
  mergeMethods(): Promise<Record<MergeMethod, boolean | null>>;
  mergePull(pr: number, o: { sha: string; method: MergeMethod }): Promise<{ merged: true; sha: string } | { merged: false; status: number; reason: string }>;
}

export interface LineDeps {
  gh: LineClient;
  /** git in a fresh bare repository whose `origin` is the repository. */
  git: RunGit;
  store: LineStore;
  dispatch(change: string, token: string): Promise<boolean>;
  token(): string;
  now(): Date;
  sleep(ms: number): Promise<void>;
}

const READ_RETRIES = 4;
const READ_PAUSE_MS = 2000;
/** GitHub refuses a merge with this while it still works out an earlier push. */
const BUSY = /^Base branch was modified/;
const BUSY_RETRIES = 2;
const BUSY_PAUSE_MS = 5000;

/**
 * `read` again, after a short pause, while it rejects or finds the request unreadable: GitHub's activity list lags
 * behind the run's own push, and one failed read would strand the change.
 */
export async function readAgain<T>(sleep: (ms: number) => Promise<void>, read: () => Promise<T>, unreadable: (t: T) => boolean): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      const t = await read();
      if (i === READ_RETRIES || !unreadable(t)) return t;
    } catch (e) {
      if (i === READ_RETRIES) throw e;
    }
    await sleep(READ_PAUSE_MS);
  }
}

/** git whose reads of the remote are tried again: one dropped connection decides nothing. */
export const patient = (git: RunGit, sleep: (ms: number) => Promise<void>): RunGit => (args) =>
  args.includes('fetch') || args.includes('ls-remote') ? readAgain(sleep, () => git(args), (r) => r.code !== 0) : git(args);

const SHA = /^[0-9a-f]{40}$/;
const branchOf = (change: string): string => `zforge/${change}`;

async function revParse(git: RunGit, what: string): Promise<string> {
  const r = await git(['rev-parse', '--verify', '-q', what]);
  if (r.code !== 0 || !SHA.test(r.stdout.trim())) throw new Error('a commit could not be read');
  return r.stdout.trim();
}

/** The present tip of a branch, fetched with its history. */
export async function fetchTip(git: RunGit, branch: string): Promise<string> {
  const ref = `refs/zforge-line/${branch}`;
  const r = await git(['fetch', '-q', '--no-tags', 'origin', `+refs/heads/${branch}:${ref}`]);
  if (r.code !== 0) throw new Error(`could not fetch ${branch}`);
  return revParse(git, `${ref}^{commit}`);
}

/** Fetches a commit that no fetched branch brought (a force push left it behind). */
export async function ensure(git: RunGit, sha: string): Promise<void> {
  if (!SHA.test(sha)) throw new Error('not a commit id');
  if ((await git(['cat-file', '-e', `${sha}^{commit}`])).code === 0) return;
  if ((await git(['fetch', '-q', '--no-tags', 'origin', sha])).code !== 0) throw new Error('a commit could not be fetched');
}

/** False also when either commit cannot be read. */
async function contains(git: RunGit, tip: string, commit: string): Promise<boolean> {
  try {
    await ensure(git, commit);
    await ensure(git, tip);
  } catch {
    return false;
  }
  return (await git(['merge-base', '--is-ancestor', commit, tip])).code === 0;
}

export interface Request {
  request: RequestState;
  /** The change's branch now. */
  tip: string;
  comments: IssueComment[];
}

/** The change's request, read now from GitHub and Git. Rejects when GitHub or the branch cannot be read. */
export async function readRequest(d: { gh: LineClient; git: RunGit }, change: string, pr: number): Promise<Request> {
  const branch = branchOf(change);
  const comments = await d.gh.issueComments(pr);
  const tip = await fetchTip(d.git, branch);
  const roles = new Map<string, Promise<boolean>>();
  // A lookup that fails rejects: a `merge off` must not be lost to it.
  const isPerson = (login: string): Promise<boolean> => {
    if (!LOGIN_RE.test(login) || isBotLogin(login)) return Promise.resolve(false);
    const key = login.toLowerCase();
    if (!roles.has(key)) roles.set(key, d.gh.permissionStrict(login).then((r) => r !== null && APPROVER_ROLES.has(r)));
    return roles.get(key)!;
  };
  const tree = async (commit: string): Promise<string> => {
    await ensure(d.git, commit);
    return revParse(d.git, `${commit}^{tree}`);
  };
  const sameTree = async (a: string, b: string): Promise<boolean> => {
    // A branch made or deleted: no files to compare with.
    if (/^0+$/.test(a) || /^0+$/.test(b)) return false;
    return (await tree(a)) === (await tree(b));
  };
  // An unreadable list is an empty one: a merge comment is then `unreadable` (and said so), a `merge off` still counts.
  const pushes = await d.gh.branchActivity(branch).catch(() => []);
  /** The ids in zforge's own markers of one kind (such a marker can only take a request away). */
  const marked = (what: string): number[] => comments.flatMap((c) => {
    const m = isGateRecord(c) ? new RegExp(`^<!-- zforge:line-${what} ([0-9]+) -->`).exec(c.body) : null;
    return m === null ? [] : [Number(m[1])];
  });
  let request = await requestOf({ comments, pushes, isPerson, sameTree, tip, early: new Set(marked('not-finished')) });
  if (request.counts) {
    const id = request.id;
    // An answered `merge off` stays one, also when its comment was edited or deleted afterwards.
    const offs = marked('off');
    const before = Math.max(request.offAt ?? 0, ...offs.filter((o) => o < id));
    request = offs.some((o) => o > id) ? { counts: false, why: 'none' } : { ...request, ...(before === 0 ? {} : { offAt: before }) };
  }
  if (request.counts) {
    const id = request.id;
    // A person's fix whose points have no answer yet (given back, not superseded by a newer command) is not merged over.
    // A merge comment answered so stays answered: it is written again once the points are dealt with.
    const open = async (): Promise<RequestState> => {
      if (marked('fix-open').includes(id)) return { counts: false, why: 'none' };
      const log = await d.git(['log', '--format=%B', '-E', '--grep=^Zforge-(Command-Handled|Usage-Limit|Fix-Unanswered): ', tip]);
      if (log.code !== 0) return { counts: false, why: 'unreadable', id };
      const fixes = openFixes(log.stdout);
      const newest = fixes.size === 0 ? null : await newestCommand(comments, isPerson);
      return newest !== null && fixes.has(newest.id) ? { counts: false, why: 'fix-open', id } : request;
    };
    request = await open().catch((): RequestState => ({ counts: false, why: 'unreadable', id }));
  }
  return { request, tip, comments };
}

/** The tip's code is the code that was there when the merge was asked for. */
export async function codeAsAsked(git: RunGit, o: { codeAt: string; tip: string; change: string }): Promise<boolean> {
  await ensure(git, o.codeAt);
  return sameCode(git, o.codeAt, o.tip, o.change);
}

class LostLease extends Error {}
const ATTEMPTS = 3;

/** `config`: the default branch's. `url`: the repository's page, for links. */
export interface StepInput { run: RunEnd | null; defaultBranch: string; protectedPaths: readonly string[]; config: ZforgeConfig; url: string }

/** Resolves to what it did, for the log. */
export async function lineStep(d: LineDeps, o: StepInput): Promise<string[]> {
  const log: string[] = [];
  for (let i = 1; ; i++) {
    try {
      await attempt({ ...d, git: patient(d.git, d.sleep) }, o, (m) => log.push(m));
      return log;
    } catch (e) {
      if (!(e instanceof LostLease)) throw e;
      if (i === ATTEMPTS) throw new Error(`refs/zforge/line could not be written: it changed during ${ATTEMPTS} attempts`);
      log.push('refs/zforge/line changed meanwhile: the step is done again');
    }
  }
}

type View = (Request & { pull: BranchPull }) | 'gone' | null;

async function attempt(d: LineDeps, o: StepInput, log: (m: string) => void): Promise<void> {
  const loaded = await d.store.load();
  const s: LineState = structuredClone(loaded.state);
  let at = loaded.at;
  let written = JSON.stringify(loaded.state);
  const save = async (state: LineState): Promise<void> => {
    const text = JSON.stringify(state);
    if (text === written) return;
    if (!(await d.store.save(state, at))) throw new LostLease();
    const now = await d.store.load();
    if (JSON.stringify(now.state) !== text) throw new LostLease();
    at = now.at;
    written = text;
  };

  const has = (change: string): boolean => Object.hasOwn(s.entries, change);
  const why = (e: unknown): string => (e as Error).message.split('\n')[0]!;
  const views = new Map<string, Promise<View>>();
  /** 'gone': no open pull request. null: it could not be read, so nothing is decided about the change. */
  const view = (change: string): Promise<View> => {
    if (!views.has(change)) {
      views.set(change, readAgain(d.sleep, async (): Promise<View> => {
        const pull = await d.gh.branchPull(branchOf(change));
        if (pull === null || !pull.open) return 'gone';
        return { ...(await readRequest(d, change, pull.number)), pull };
      }, (v) => v !== null && v !== 'gone' && !v.request.counts && v.request.why === 'unreadable').catch((e: unknown) => {
        log(`${change}: could not be read (${why(e)}); nothing is merged`);
        return null;
      }));
    }
    return views.get(change)!;
  };
  /** Posts `text` on the change's pull request unless the bot's comment with its first line is there. */
  const tell = async (change: string, text: string): Promise<void> => {
    try {
      const again = <T>(read: () => Promise<T>): Promise<T> => readAgain(d.sleep, read, () => false);
      const pull = await again(() => d.gh.branchPull(branchOf(change)));
      if (pull === null) return;
      const first = text.split('\n')[0]!;
      if ((await again(() => d.gh.issueComments(pull.number))).some((c) => isGateRecord(c) && unsigned(c.body).startsWith(first))) return;
      await d.gh.comment(pull.number, text);
    } catch (e) {
      log(`${change}: a comment could not be posted (${why(e)})`);
    }
  };
  /** A request that does not count: the entry goes (not when GitHub could not tell), and a person hears why. */
  const out = async (change: string, v: Request, finished = false): Promise<void> => {
    const r = v.request;
    if (r.counts) return;
    if (r.why !== 'unreadable' && has(change)) {
      delete s.entries[change];
      log(`${change}: taken out (${r.why})`);
    }
    if (r.why === 'early') {
      if (finished && r.id !== undefined) await tell(change, earlyComment({ id: r.id }));
    } else if (r.why !== 'none') await tell(change, outComment({ why: r.why, ...(r.id === undefined ? {} : { id: r.id }), tip: v.tip, changeId: change }));
  };

  const rules = o.config.numberedFiles;
  const opened = new Map<string, Promise<OtherChange[]>>();
  /** Every open change's numbered files, read once for each state of the default branch. Rejects when one cannot be read. */
  const openChanges = (base: string): Promise<OtherChange[]> => {
    if (!opened.has(base)) opened.set(base, otherChanges(d.git, d.gh, { self: '', base, rules }));
    return opened.get(base)!;
  };
  const numbersOf = (change: string, pr: number, tip: string, base: string): Promise<NumberFacts> =>
    changeNumbers({ gh: d.gh, git: d.git, others: () => openChanges(base) }, { change, pr, tip, base, rules });
  /** Of `change` and the changes that wait for a turn: who lands first by the numbers of their files. */
  async function firstByNumber(change: string, base: string, skip: ReadonlySet<string> = new Set()): Promise<string> {
    const waiting = Object.entries(s.entries).filter(([c, e]) => e.state === 'queued' && e.paused === undefined && !skip.has(c)).sort(lineOrder).map(([c]) => c);
    if (waiting.every((c) => c === change)) return change;
    const lowest = new Map<string, Map<string, number>>();
    const main = await mainNumbers(d.git, base, rules);
    for (const c of new Set([change, ...waiting])) {
      const open = await openChanges(base);
      const found = open.find((x) => x.change === c);
      if (found === undefined || found.files.length === 0) continue;
      if (c !== change) {
        // A change that cannot be read, or whose request does not count, holds nobody up.
        const v = await view(c);
        if (v === null || v === 'gone' || !v.request.counts) continue;
      }
      const folders = new Map<string, number>();
      // A number that will be replaced anyway (not above the default branch's, or taken by a deploy) orders nothing.
      const taken = [...main, ...open.filter((x) => x.change !== c).flatMap((x) => x.deployed.map((y) => y.file))];
      const replaced = (f: (typeof main)[number]): boolean => taken.some((t) => t.folder === f.folder && t.number === f.number) || main.some((m) => m.folder === f.folder && m.number > f.number);
      for (const f of found.files.filter((x) => !replaced(x))) folders.set(f.folder, Math.min(f.number, folders.get(f.folder) ?? f.number));
      lowest.set(c, folders);
    }
    return goesFirst(change, waiting, lowest);
  }

  const current = o.run !== null && s.turn !== null && s.turn.change === o.run.change && o.run.token !== '' && s.turn.token === o.run.token;
  // A run with another token is a second run of a turn that is over (or was given anew): it changes nothing.
  const run = o.run !== null && o.run.token !== '' && !current ? null : o.run;
  const turnRun = run !== null && current;
  // The turn's run exists, so it was started.
  if (turnRun) s.turn = { ...s.turn!, dispatched: true };
  const turnBefore = s.turn;

  // 1. Take in this run.
  if (run !== null) {
    const v = await view(run.change);
    if (v === 'gone') delete s.entries[run.change];
    else if (v !== null) {
      const finished = run.outcome === 'success' && run.stage === 'done';
      // The answer goes to the comment that started the run, and to no other.
      const early = !finished && run.outcome === 'success' && run.command !== null
        && v.comments.some((c) => c.id === run.command && c.bot !== true && parseCommand(c.body)?.kind === 'merge');
      if (early) {
        await tell(run.change, notFinishedComment({ id: run.command!, stage: run.stage }));
        views.delete(run.change);
      } else if (!v.request.counts) await out(run.change, v, finished);
      else if (finished) {
        const { id, offAt } = v.request;
        const old = has(run.change) ? s.entries[run.change]!.request : undefined;
        // The order keeps the oldest request since the last `merge off`; everything else uses the newest.
        const keep = old !== undefined && !(offAt !== undefined && offAt > old);
        s.entries[run.change] = { request: keep ? Math.min(old, id) : id, state: 'queued' };
      }
    }
  }

  // A run that ended without a usage limit: the change is no longer behind the others.
  if (run !== null && !run.limited && has(run.change)) delete s.entries[run.change]!.paused;

  // 2. The end of a turn. A restarted AI review goes on with the same turn.
  /** The turn stopped at a usage limit: every other turn would stop there too, so this step gives none. */
  let paused = false;
  if (run !== null && turnRun && !run.restarted) {
    const token = run.token;
    s.turn = null;
    const done = run.outcome === 'success' && run.stage === 'done';
    // A run that did not take the default branch in would get the next turn for ever.
    const took = done && (await contains(d.git, run.tip, run.base));
    if (!done && run.limited) {
      // Not the change's fault: it stays queued, and its own comment already says what happened.
      paused = true;
      if (has(run.change)) s.entries[run.change]!.paused = d.now().toISOString();
      log(`${run.change}: its run stopped at a usage limit; it keeps its place and no turn is given now`);
    } else if (!took && has(run.change)) {
      s.entries[run.change]!.state = 'held';
      log(`${run.change}: gave up its turn`);
      await tell(run.change, gaveUpComment({ token, changeId: run.change, outcome: run.outcome, stage: run.stage, defaultBranch: o.defaultBranch }));
    }
  }

  // 5. What is lost goes before anything else is decided: closed pull requests and an old turn.
  for (const change of new Set([...Object.keys(s.entries), ...(s.turn === null ? [] : [s.turn.change])])) {
    try {
      const pull = await d.gh.branchPull(branchOf(change));
      if (pull !== null && pull.open) continue;
    } catch (e) {
      log(`${change}: its pull request could not be read (${why(e)})`);
      continue;
    }
    delete s.entries[change];
    if (s.turn?.change === change) s.turn = null;
    log(`${change}: no open pull request, taken out`);
  }
  if (turnLost(s, d.now())) {
    const { change, token } = s.turn!;
    log(`${change}: its turn was lost and is free again`);
    s.turn = null;
    if (has(change)) await tell(change, lostTurnComment({ token, changeId: change }));
  }

  // 3. Merge this run's change.
  if (run !== null && !run.restarted && run.outcome === 'success' && run.stage === 'done' && has(run.change) && s.entries[run.change]!.state === 'queued'
    && (s.turn === null || s.turn.change === run.change)) {
    const v = await view(run.change);
    if (v !== null && v !== 'gone' && v.request.counts) await merge(run, v, v.request);
  }

  /**
   * The reviewers and the AI review's label allow it: else the change is held and told why, also when they cannot be read.
   */
  async function reviewed(change: string, key: { id: number; tip: string; pr: number; base?: string }): Promise<boolean> {
    const about = { id: key.id, tip: key.tip, changeId: change };
    let text: string;
    try {
      // A label taken off, or a setting changed, starts no run that would see it.
      const { base } = key;
      if (base !== undefined && (await readAgain(d.sleep, () => offShortRoad(d, { pr: key.pr, change, tip: key.tip, base, config: o.config }), () => false))) {
        text = roadComment(about);
        log(`${change}: not merged, held (no longer on the short road)`);
      // Before a merge only: a turn makes new code and reviews it again.
      } else if (base !== undefined && (await labelGone(change, key.tip, key.pr))) {
        text = labelComment(about);
        log(`${change}: not merged, held (the AI review is not green and the override label is off)`);
      } else {
        const found = await readAgain(d.sleep, () => objection(d, { pr: key.pr, change, tip: key.tip, config: o.config }), () => false);
        if (found === null) return true;
        text = reviewComment({ ...about, objection: found });
        log(`${change}: not merged, held (${found.why === 'changes' ? 'changes requested' : 'no approval'})`);
      }
    } catch (e) {
      text = failedMergeComment(about);
      log(`${change}: the reviews could not be read (${why(e)}); held`);
    }
    s.entries[change]!.state = 'held';
    await tell(change, text);
    return false;
  }

  async function merge(r: RunEnd, v: Request & { pull: BranchPull }, request: RequestState & { counts: true }): Promise<void> {
    const change = r.change;
    const branch = branchOf(change);
    const key = { id: request.id, tip: r.tip, changeId: change };
    const hold = async (text: string): Promise<void> => {
      s.entries[change]!.state = 'held';
      log(`${change}: not merged, held`);
      await tell(change, text);
    };
    const moved = (): void => log(`${change}: ${o.defaultBranch} or the branch moved; it stays in the line`);
    try {
      const base = await fetchTip(d.git, o.defaultBranch);
      if (v.pull.base !== o.defaultBranch) throw new Error(`its pull request does not go into ${o.defaultBranch}`);
      if (!(await contains(d.git, r.tip, base)) || v.tip !== r.tip || v.pull.head !== r.tip) return moved();
      await ensure(d.git, request.codeAt);
      const facts = rules.length === 0 ? null : await numbersOf(change, v.pull.number, r.tip, base);
      if (facts !== null) {
        // A number that is not free or not higher than the default branch's never lands, renamed or not.
        const plan = planOf(facts, { yes: false });
        if (plan.kind === 'ask') {
          return await hold(askNumbersComment({
            changeId: change, tip: `${r.tip} ${request.id}`, defaultBranch: o.defaultBranch, files: plan.files.map(({ path, ...f }) => ({ from: path, ...f })),
            environment: o.config.deploy.environment, inTurn: turnRun, mergeLine: true,
          }));
        }
        if (plan.kind === 'problem') return await hold(problemNumbersComment({ changeId: change, tip: `${r.tip} ${request.id}`, defaultBranch: o.defaultBranch, why: plan.why }));
        if (plan.kind === 'rename') {
          // Nothing of them was deployed: a turn renames. Not once more when the turn could have seen it, or it would be given for ever.
          if (turnRun && takenBefore(facts, turnBefore!.since)) {
            return await hold(gaveUpComment({ token: r.token, changeId: change, outcome: r.outcome, stage: r.stage, defaultBranch: o.defaultBranch, numbers: plan.renames.map((x) => x.from) }));
          }
          log(`${change}: not merged: a number of its files is not free; it stays in the line and a turn renames them`);
          return;
        }
        if (facts.own.length > 0 && (await firstByNumber(change, base)) !== change) {
          log(`${change}: not merged: a change in the line has a lower number and goes first`);
          return;
        }
      }
      const numbers = facts === null ? {} : { numbers: { atRequest: await numbersOf(change, v.pull.number, request.codeAt, base), atTip: facts } };
      // What a turn added besides solved conflicts lands only as a small repair that this run itself tested and reviewed.
      const proven = r.verified && (r.green || r.accepted.length > 0) && o.config.aiReview.enabled;
      const judged = await judgeRepair(d.git, {
        codeAt: request.codeAt, base, tip: r.tip, changeId: change, protectedPaths: o.protectedPaths, config: o.config, log, ...numbers,
        ...(proven ? {} : { unproven: 'this run did not test and review this code itself' }),
      });
      const { scope } = judged;
      let repaired = judged.kind === 'small' ? judged.files : null;
      let refused = judged.kind === 'ask' ? judged.why : undefined;
      // An accepted criterion was looked at by a person: only tests may differ from what that person saw.
      if (repaired !== null && !r.green) {
        // isTestPath counts whatever lies under a test folder, so documents are left out here.
        // Asked first: without a person's acceptance the reason must not claim one.
        if (!(await stillHolds(change, r, v.pull.number))) refused = 'this run did not test and review this code itself';
        else if (!repaired.every((f) => isTestPath(f.file) && !DOCUMENT.test(f.file))) refused = 'a person had accepted a criterion, and the repair touches more than tests';
        if (refused !== undefined) repaired = null;
      }
      if (!scope.ok && repaired === null) return await hold(scopeComment({ ...key, files: scope.extra, ...(scope.marked === undefined ? {} : { marked: scope.marked }), ...(scope.guarded === undefined ? {} : { guarded: scope.guarded }), ...(refused === undefined ? {} : { why: refused }), ...(scope.renumbered === undefined ? {} : { renumbered: scope.renumbered }), defaultBranch: o.defaultBranch }));
      // Code that came after the request lands only when the run that reports it verified it: a record on the branch
      // alone could be forged by an agent whose run was then killed.
      if (!r.verified && !(await codeAsAsked(d.git, { codeAt: request.codeAt, tip: r.tip, change }))) {
        // A turn verifies; one that did not is not given again and again.
        if (turnRun) return await hold(gaveUpComment({ token: r.token, changeId: change, outcome: r.outcome, stage: r.stage, defaultBranch: o.defaultBranch, unverified: true }));
        log(`${change}: this run did not verify the code that came after the request; it gets a turn`);
        return;
      }
      const review = { id: request.id, tip: r.tip, pr: v.pull.number, base };
      if (!(await reviewed(change, review))) return;
      const allowed = await readAgain(d.sleep, () => d.gh.mergeMethods(), () => false);
      // Each is safe (no change holds another open one) but for a rebase after solved conflicts. Null: GitHub did not say.
      let methods = (['merge', 'squash', 'rebase'] as const).filter((m) => allowed[m] !== false);
      const reasons: string[] = [];
      if ((scope.solved.length > 0 || repaired !== null) && methods.includes('rebase')) {
        methods = methods.filter((m) => m !== 'rebase');
        reasons.push(`rebase: not tried, it would drop the merge commit that holds ${scope.solved.length > 0 ? 'the solved conflicts' : 'the repair'}`);
      }
      if (methods.length === 0) return await hold(refusedMergeComment({ ...key, reasons: reasons.length > 0 ? reasons : ['the repository allows no merge method'] }));
      // Saved with the turn as it was, so a step that is done again still knows its turn.
      await save(turnRun ? { ...s, turn: turnBefore } : s);
      const repair = repaired === null ? {} : { repaired, compare: `${o.url}/compare/${await comparedFrom(d.git, { codeAt: request.codeAt, tree: scope.tree, tip: r.tip, repaired })}...${r.tip}` };
      const accepted = await readAgain(d.sleep, () => acceptedOf(change, r.tip, v.pull.number), () => false);
      await tell(change, mergingComment({ ...key, defaultBranch: o.defaultBranch, base, ...(await mergedIn(request.codeAt, base, r.tip, change)), solved: scope.solved, ...repair, accepted }));
      let done: { method: MergeMethod; sha: string | null } | null = null;
      for (const method of methods) {
        for (let busy = 0; done === null; busy++) {
          // Asked again right before the merge: a `merge off` since the first read counts.
          const now = await readAgain(d.sleep, () => readRequest(d, change, v.pull.number), (x) => !x.request.counts && x.request.why === 'unreadable');
          views.delete(change);
          if (!now.request.counts) {
            if (now.request.why === 'unreadable') throw new Error('the request could not be read again');
            return await out(change, now);
          }
          if (now.request.id !== request.id || now.tip !== r.tip) return moved();
          // And the reviews: "request changes" or a dismissed approval since the first read.
          if (!(await reviewed(change, review))) return;
          let answer: Awaited<ReturnType<LineClient['mergePull']>>;
          try {
            answer = await d.gh.mergePull(v.pull.number, { sha: r.tip, method });
          } catch (e) {
            // No answer: it may be merged. Read back; never just try the next method.
            if ((await d.gh.branchPull(branch))?.merged !== true) throw e;
            done = { method, sha: null };
            continue;
          }
          if (answer.merged) {
            done = { method, sha: answer.sha };
            continue;
          }
          const pull = await readAgain(d.sleep, () => d.gh.branchPull(branch), () => false);
          if (pull?.merged === true) {
            done = { method, sha: null };
            continue;
          }
          if ((await fetchTip(d.git, o.defaultBranch)) !== base || pull?.head !== r.tip) return moved();
          if (answer.status === 405 && BUSY.test(answer.reason) && busy < BUSY_RETRIES) {
            await d.sleep(BUSY_PAUSE_MS);
            continue;
          }
          reasons.push(`${method}: ${answer.reason}`);
          // Only "not allowed this way" leaves another way to try.
          if (answer.status !== 405) return await hold(refusedMergeComment({ ...key, reasons }));
          break;
        }
        if (done !== null) break;
      }
      if (done === null) return await hold(refusedMergeComment({ ...key, reasons }));
      delete s.entries[change];
      if (s.turn?.change === change) s.turn = null;
      log(`${change}: merged`);
      await closeTicket(change);
      if (done.sha !== null) await checkMerge(change, done.sha, done.method, base, r.tip);
    } catch (e) {
      if (e instanceof LostLease) throw e;
      log(`${change}: could not be checked or merged (${why(e)})`);
      // A turn that ends here would be given again and again.
      if (turnRun) await hold(failedMergeComment(key));
    }
  }

  /**
   * A number of the change was taken or late when its turn began: the default branch's (the turn has merged it in), or
   * one of a deploy recorded before `since`.
   */
  function takenBefore(f: NumberFacts, since: string): boolean {
    const deploys = f.others.flatMap((c) => c.deployed);
    return f.own.some((x) => f.main.some((m) => m.folder === x.folder && m.number >= x.number)
      || deploys.some((y) => y.file.folder === x.folder && y.file.number === x.number && !(Date.parse(y.at) >= Date.parse(since))));
  }

  /** GitHub does not close the issue for a merge by the job's token. Only an `issue-<n>` change; a failure is logged. */
  async function closeTicket(change: string): Promise<void> {
    const issue = issueNumberOf(change);
    if (issue === null) return;
    try {
      const found = await readAgain(d.sleep, () => d.gh.issueInfo(issue), () => false);
      if (found.state === 'open' && !found.isPr) await d.gh.closeIssue(issue);
    } catch (e) {
      log(`${change}: issue #${issue} could not be closed (${why(e)})`);
    }
  }

  /** The AI review record of `tip`; null when the review is off, or the record is missing or cannot be read. */
  async function recordOf(change: string, tip: string): Promise<ReviewRecord | null> {
    if (!o.config.aiReview.enabled) return null;
    const blob = await d.git(['cat-file', 'blob', `${tip}:zforge-evidence/${change}/${REVIEW_RECORD}`]);
    try {
      return parseReviewRecord(JSON.parse(blob.stdout));
    } catch {
      return null;
    }
  }

  /** The AI review of `tip` is not green and no label that counts lets it go on: for example taken off after the run ended. */
  async function labelGone(change: string, tip: string, pr: number): Promise<boolean> {
    const rec = await recordOf(change, tip);
    if (rec === null || rec.green) return false;
    const events = await readAgain(d.sleep, () => d.gh.labelEvents(pr), () => false);
    // As at the gate: only a label that a person with write access put on counts.
    const last = newestOverride(events);
    if (last?.action !== 'labeled' || !LOGIN_RE.test(last.actor) || isBotLogin(last.actor)) return true;
    const role = await readAgain(d.sleep, () => d.gh.permissionStrict(last.actor), () => false);
    return role === null || !APPROVER_ROLES.has(role);
  }

  /** The criteria the tip's review did not check and that go on because a person had accepted them. */
  async function acceptedOf(change: string, tip: string, pr: number): Promise<number[]> {
    const rec = await recordOf(change, tip);
    return rec === null || rec.green ? [] : acceptedCriteria(rec, await d.gh.labelEvents(pr));
  }

  /** The criteria of the job's own review are still accepted, by every rule of part 3, and are the same ones. */
  async function stillHolds(change: string, r: RunEnd, pr: number): Promise<boolean> {
    try {
      const rec = await recordOf(change, r.tip);
      if (rec === null) return false;
      const blob = await d.git(['cat-file', 'blob', `${r.tip}:zforge-evidence/${change}/${DECISIONS_RECORD}`]);
      const decisions = blob.code === 0 ? parseDecisions(JSON.parse(blob.stdout)) : null;
      const found = await acceptedOnGitHub(
        {
          git: d.git, sleep: d.sleep, warn: (m) => log(`${change}: ${m}`),
          labelEvents: await readAgain(d.sleep, () => d.gh.labelEvents(pr), () => false),
          comments: () => readAgain(d.sleep, () => d.gh.issueComments(pr), () => false),
          pushes: () => d.gh.branchActivity(branchOf(change)),
          role: (login) => readAgain(d.sleep, () => d.gh.permissionStrict(login), () => false),
        },
        { rec, answered: answeredIds(decisions ?? {}, [...rec.findings, ...rec.bodyOnly]), tip: r.tip, changeId: change },
      );
      return found !== null && found.join() === r.accepted.join();
    } catch (e) {
      log(`${change}: what a person accepted could not be checked (${why(e)})`);
      return false;
    }
  }

  /** What the comment before the merge says: the commits that came in since the request, and the deployed commit. */
  async function mergedIn(codeAt: string, base: string, tip: string, change: string): Promise<{ commits: string[]; deployed: string | null }> {
    const fork = (await d.git(['merge-base', codeAt, base])).stdout.trim();
    const list = SHA.test(fork) ? await d.git(['rev-list', '--first-parent', `${fork}..${base}`]) : null;
    let deployed: string | null = null;
    try {
      const record = JSON.parse((await d.git(['cat-file', 'blob', `${tip}:zforge-evidence/${change}/deploy.json`])).stdout) as { success?: unknown; commit?: unknown } | null;
      if (record?.success === true && typeof record.commit === 'string' && SHA.test(record.commit)) deployed = record.commit;
    } catch {
      /* no deploy record */
    }
    return { commits: (list?.stdout ?? '').split('\n').filter((c) => SHA.test(c)), deployed };
  }

  /** GitHub's merge takes no lease on the default branch: somebody else's merge in the same moment is noticed here. */
  async function checkMerge(change: string, merge: string, method: MergeMethod, base: string, tip: string): Promise<void> {
    try {
      await fetchTip(d.git, o.defaultBranch);
      await ensure(d.git, merge);
      // A rebase has many commits: then the files tell.
      const same = method === 'rebase' ? (await revParse(d.git, `${merge}^{tree}`)) === (await revParse(d.git, `${tip}^{tree}`)) : (await revParse(d.git, `${merge}^1`)) === base;
      if (!same) await tell(change, movedComment({ merge, defaultBranch: o.defaultBranch, base }));
    } catch (e) {
      log(`${change}: the merge could not be read back (${why(e)})`);
    }
  }

  // 4. The next turn.
  const skipped = new Set<string>();
  while (s.turn === null && !paused) {
    let change = nextInLine({ turn: null, entries: Object.fromEntries(Object.entries(s.entries).filter(([c]) => !skipped.has(c))) });
    if (change === null) break;
    if (rules.length > 0) {
      try {
        change = await firstByNumber(change, await fetchTip(d.git, o.defaultBranch), skipped);
      } catch (e) {
        // The order only chooses whose turn it is: no merge rests on it.
        log(`the numbered files could not be read (${why(e)}); the line's order decides`);
      }
    }
    skipped.add(change);
    const v = await view(change);
    if (v === null) continue;
    if (v === 'gone') delete s.entries[change];
    else if (!v.request.counts) await out(change, v);
    // No whole run on a change that cannot land.
    else if (await reviewed(change, { id: v.request.id, tip: v.tip, pr: v.pull.number })) s.turn = { change, request: v.request.id, since: d.now().toISOString(), token: d.token(), dispatched: false };
  }
  // Written before the run is started: that run reads its turn from here.
  await save(s);
  // Also a turn an earlier step saved and did not start. A second run of one token changes nothing.
  const open = s.turn;
  if (open !== null && !open.dispatched) {
    if (await d.dispatch(open.change, open.token).catch(() => false)) {
      s.turn = { ...open, dispatched: true };
      log(`${open.change}: it is its turn`);
    } else {
      s.turn = null;
      log(`${open.change}: its turn could not be started; it stays in the line`);
    }
    await save(s);
  }

  // The answer to the command: the place in the line.
  if (run !== null && run.command !== null && has(run.change) && s.entries[run.change]!.state === 'queued') {
    const queued = Object.entries(s.entries).filter(([c, e]) => e.state === 'queued' && c !== s.turn?.change).sort(lineOrder).map(([c]) => c);
    const order = [...(s.turn === null ? [] : [s.turn.change]), ...queued];
    await tell(run.change, placeComment({ id: run.command, place: order.indexOf(run.change) + 1, of: order.length, defaultBranch: o.defaultBranch }));
  }
}

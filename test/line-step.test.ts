import { signed } from '../src/github/signature.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lineProofCmd, lineStepCmd, lineWantedCmd } from '../src/cli/line.js';
import { proofNeeded } from '../src/line/proof.js';
import { codeSig } from '../src/local/trusted-facts.js';
import type { Tier } from '../src/config/schema.js';
import { bareGit, type RunGit } from '../src/git/branch-update.js';
import { GhCliClient, type BranchPull, type BranchPush, type IssueComment, type LabelEvent, type MergeMethod, type Review } from '../src/github/client.js';
import { loadConfig } from '../src/config/load.js';
import type { ZforgeConfig } from '../src/config/schema.js';
import { gaveUpComment, notFinishedComment, scopeComment } from '../src/line/comments.js';
import { objection } from '../src/line/reviews.js';
import { PROTECTED_PATHS } from '../src/install/install.js';
import type { LineState } from '../src/line/state.js';
import { lineStep, type LineClient, type RunEnd } from '../src/line/step.js';
import { gitLineStore, type LineStore } from '../src/line/store.js';

const BOT = 'github-actions[bot]';
/** The reviewer is rev1; a change under src/payments/ is high-risk. */
const config = { ...loadConfig('test/fixtures/zforge.valid.yaml'), reviewers: ['rev1'] };
let dir: string;
let origin: string;
let work: string;
let clock: number;

const env = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' });
const run = (args: string[], cwd = work): string => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const tipOf = (branch: string): string => run(['rev-parse', `refs/heads/${branch}`], origin);
const stamp = (): string => new Date(clock += 60_000).toISOString().replace(/\.\d+Z$/, 'Z');

class Hub implements LineClient {
  pulls = new Map<string, { number: number; open: boolean; merged: boolean; base: string; head?: string }>();
  comments = new Map<number, IssueComment[]>();
  pushes = new Map<string, BranchPush[]>();
  methods: Record<MergeMethod, boolean | null> = { merge: true, squash: true, rebase: true };
  merges: { pr: number; sha: string; method: MergeMethod }[] = [];
  refuse: string | null = null;
  status = 405;
  /** Methods refused (all when null). */
  refused: MergeMethod[] | null = null;
  /** The merge gives no answer: before it is made, or after. */
  silent: 'lost' | 'made' | null = null;
  /** Reads that fail, or show no activity, before they work again. */
  flaky = { comments: 0, activity: 0, pull: 0 };
  down = false;
  activityDown = false;
  /** Runs before the merge is made (somebody else merging in the same second). */
  beforeMerge: (() => void) | null = null;
  private ids = 100;

  /** By pull request, oldest first. */
  reviewed = new Map<number, Review[]>();
  /** How many reads of the reviews fail before they work again. */
  reviewsFail = 0;
  /** Runs before each read of the reviews. */
  onReviews: (() => void) | null = null;
  lookupFails = new Set<string>();
  async reviews(pr: number): Promise<Review[]> {
    this.onReviews?.();
    if (this.reviewsFail > 0 && this.reviewsFail--) throw new Error('502');
    return [...(this.reviewed.get(pr) ?? [])];
  }
  review(pr: number, login: string, state: string, commitId?: string): void {
    this.reviewed.set(pr, [...(this.reviewed.get(pr) ?? []), { login, state, submittedAt: stamp(), ...(commitId === undefined ? {} : { commitId }) }]);
  }
  async changedPaths(pr: number): Promise<string[]> {
    const [branch] = [...this.pulls].find(([, p]) => p.number === pr)!;
    return run(['diff', '--name-only', `main...${branch}`], origin).split('\n').filter(Boolean);
  }
  async labels(): Promise<string[]> {
    return [];
  }
  overrides: LabelEvent[] = [];
  async labelEvents() {
    return this.overrides;
  }
  async issueLabels(): Promise<string[]> {
    return [];
  }
  /** Issues by number: open until closed. */
  issues = new Map<number, { state: string; isPr: boolean }>();
  closed: number[] = [];
  closeFails = false;
  async issueInfo(n: number) {
    const i = this.issues.get(n) ?? { state: 'open', isPr: false };
    return { number: n, title: 't', body: '', author: 'alice', labels: [], assignees: [], updatedAt: '2026-12-24T00:00:00Z', ...i };
  }
  async closeIssue(n: number): Promise<void> {
    if (this.closeFails) throw new Error('403');
    this.closed.push(n);
    this.issues.set(n, { state: 'closed', isPr: false });
  }
  /** How often the open pull requests were listed. */
  listed = 0;
  async openPullRequests() {
    this.listed++;
    return [...this.pulls].filter(([, p]) => p.open).map(([branch, p]) => ({ number: p.number, branch, sha: tipOf(branch), base: p.base, here: true }));
  }
  async branchPull(branch: string): Promise<BranchPull | null> {
    if (this.flaky.pull > 0 && this.flaky.pull--) throw new Error('502');
    const p = this.pulls.get(branch);
    return p === undefined ? null : { number: p.number, open: p.open, merged: p.merged, base: p.base, head: p.head ?? tipOf(branch) };
  }
  async issueComments(pr: number): Promise<IssueComment[]> {
    if (this.down) throw new Error('down');
    if (this.flaky.comments > 0 && this.flaky.comments--) throw new Error('502');
    return [...(this.comments.get(pr) ?? [])];
  }
  async comment(pr: number, body: string): Promise<void> {
    this.say(pr, BOT, signed(body));
  }
  say(pr: number, login: string, body: string): number {
    const at = stamp();
    const id = this.ids++;
    this.comments.set(pr, [...(this.comments.get(pr) ?? []), { id, login, at, updatedAt: at, body, ...(login === BOT ? { bot: true } : {}) }]);
    return id;
  }
  async permissionStrict(login: string): Promise<string | null> {
    if (this.lookupFails.has(login)) throw new Error('502');
    // GitHub answers "read" for a stranger on a public repository.
    return login === 'alice' || login === 'rev1' || login === 'robot' ? 'write' : 'read';
  }
  async branchActivity(branch: string): Promise<BranchPush[]> {
    if (this.activityDown) throw new Error('403');
    if (this.flaky.activity > 0 && this.flaky.activity--) return [];
    return [...(this.pushes.get(branch) ?? [])].reverse();
  }
  moved(branch: string, before: string, actor: string = BOT): void {
    this.pushes.set(branch, [...(this.pushes.get(branch) ?? []), { actor, at: stamp(), before, after: tipOf(branch) }]);
  }
  async mergeMethods(): Promise<Record<MergeMethod, boolean | null>> {
    return this.methods;
  }
  async mergePull(pr: number, o: { sha: string; method: MergeMethod }): Promise<{ merged: true; sha: string } | { merged: false; status: number; reason: string }> {
    this.merges.push({ pr, ...o });
    this.beforeMerge?.();
    if (this.silent === 'lost') throw new Error('no answer');
    if (this.refuse !== null && (this.refused === null || this.refused.includes(o.method))) return { merged: false, status: this.status, reason: this.refuse };
    const [branch, pull] = [...this.pulls].find(([, p]) => p.number === pr)!;
    run(['fetch', '-q', 'origin']);
    run(['switch', '-q', '--detach', 'origin/main']);
    if (o.method === 'squash') {
      run(['merge', '-q', '--squash', o.sha]);
      run(['commit', '-q', '-m', 'squash']);
    } else run(['merge', '-q', '--no-ff', '--no-edit', o.sha]);
    run(['push', '-q', 'origin', 'HEAD:main']);
    Object.assign(pull, { open: false, merged: true, head: tipOf(branch) });
    if (this.silent === 'made') throw new Error('no answer');
    return { merged: true, sha: tipOf('main') };
  }
  /** The bodies zforge posted on a pull request. */
  told(pr: number): string[] {
    return (this.comments.get(pr) ?? []).filter((c) => c.login === BOT).map((c) => c.body);
  }
}

class Store implements LineStore {
  state: LineState = { turn: null, entries: {} };
  version = 0;
  /** How many saves lose their lease before one works. */
  lose = 0;
  async load() {
    return { state: structuredClone(this.state), at: String(this.version) };
  }
  async save(s: LineState, at: string | null) {
    if (this.lose > 0) {
      this.lose--;
      return false;
    }
    if (at !== String(this.version)) return false;
    this.state = structuredClone(s);
    this.version++;
    return true;
  }
}

let hub: Hub;
let store: Store;
let dispatched: [string, string][];
let dispatchWorks: boolean;
/** The configuration of the step. */
let cfg: ZforgeConfig;
let tokens: number;
let fresh: string;
let slept: number[];
/** git commands (by a part of one argument) that fail this many times before they work again. */
let gitFails: Record<string, number> = {};
const flaky = (git: RunGit): RunGit => async (args) => {
  const verb = Object.keys(gitFails).find((k) => args.some((a) => a.includes(k)));
  if (verb !== undefined && gitFails[verb]! > 0) {
    gitFails[verb]!--;
    return { stdout: '', code: 128 };
  }
  return git(args);
};

function commit(files: Record<string, string>, message = 'c'): string {
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(work, p)), { recursive: true });
    writeFileSync(join(work, p), t);
  }
  run(['add', '-A']);
  run(['commit', '-q', '--allow-empty', '-m', message]);
  return run(['rev-parse', 'HEAD']);
}
/** A finished change: its branch from the present main, pushed by the bot, with a pull request. */
function change(id: string, pr: number, files: Record<string, string>): string {
  run(['fetch', '-q', 'origin']);
  run(['switch', '-q', '-C', `zforge/${id}`, 'origin/main']);
  const tip = commit(files);
  run(['push', '-q', 'origin', `zforge/${id}`]);
  hub.pulls.set(`zforge/${id}`, { number: pr, open: true, merged: false, base: 'main' });
  hub.moved(`zforge/${id}`, '0'.repeat(40));
  return tip;
}
/** A push to main by a person. */
function onMain(files: Record<string, string>): string {
  run(['fetch', '-q', 'origin']);
  run(['switch', '-q', '--detach', 'origin/main']);
  const c = commit(files);
  run(['push', '-q', 'origin', 'HEAD:main']);
  return c;
}
/** A commit on a change's branch, recorded as pushed by `actor`. */
function onChange(id: string, files: Record<string, string>, actor = BOT): string {
  run(['fetch', '-q', 'origin']);
  run(['switch', '-q', '-C', `zforge/${id}`, `origin/zforge/${id}`]);
  const before = run(['rev-parse', 'HEAD']);
  const c = commit(files);
  run(['push', '-q', 'origin', `zforge/${id}`]);
  hub.moved(`zforge/${id}`, before, actor);
  return c;
}
/** A run of the change that ended at `done`, successfully. */
const ended = (id: string, o: Partial<RunEnd> = {}): RunEnd => ({ change: id, token: '', outcome: 'success', stage: 'done', tip: tipOf(`zforge/${id}`), base: tipOf('main'), restarted: false, command: null, limited: false, verified: true, green: false, accepted: [], ...o });
function step(r: RunEnd | null): Promise<string[]> {
  return lineStep(
    { gh: hub, git: flaky(bareGit(fresh, { name: 'zforge', email: 'zforge@zforge.invalid' })), store, dispatch: async (c, t) => (dispatched.push([c, t]), dispatchWorks), token: () => String(++tokens).padStart(32, '0'), now: () => new Date(clock), sleep: async (ms) => void slept.push(ms) },
    { run: r, defaultBranch: 'main', protectedPaths: PROTECTED_PATHS, config: cfg, url: 'https://github.com/o/r' },
  );
}
const ask = (pr: number, body = '/zforge merge'): number => hub.say(pr, 'alice', body);
const TOKEN1 = '1'.padStart(32, '0');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'line-step-'));
  origin = join(dir, 'origin.git');
  work = join(dir, 'work');
  fresh = join(dir, 'fresh.git');
  clock = Date.parse('2026-12-24T10:00:00Z');
  hub = new Hub();
  store = new Store();
  dispatched = [];
  dispatchWorks = true;
  cfg = config;
  tokens = 0;
  slept = [];
  gitFails = {};
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env: env() });
  execFileSync('git', ['config', 'uploadpack.allowAnySHA1InWant', 'true'], { cwd: origin, env: env() });
  execFileSync('git', ['clone', '-q', origin, work], { env: env(), stdio: 'ignore' });
  run(['switch', '-q', '-c', 'main']);
  commit({ 'page.txt': 'one\n', 'other.txt': 'o\n' });
  run(['push', '-q', 'origin', 'main']);
  execFileSync('git', ['init', '-q', '--bare', fresh], { env: env() });
  run(['remote', 'add', 'origin', origin], fresh);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A is finished and current, B was asked for and waits; both asked. */
function two(): { a: number; b: number } {
  change('issue-1', 1, { 'a.txt': 'a\n' });
  change('issue-2', 2, { 'b.txt': 'b\n' });
  const a = ask(1);
  const b = ask(2);
  store.state.entries = { 'issue-2': { request: b, state: 'queued' } };
  return { a, b };
}
/** issue-1 alone, asked, its turn running. */
function turn(): number {
  change('issue-1', 1, { 'a.txt': 'a\n' });
  const id = ask(1);
  store.state = { turn: { change: 'issue-1', request: id, since: new Date(clock).toISOString(), token: TOKEN1, dispatched: true }, entries: { 'issue-1': { request: id, state: 'queued' } } };
  tokens = 1;
  return id;
}

describe('lineStep', () => {
  it('merges the current finished change and gives the next one its turn', async () => {
    const { a } = two();
    const tip = tipOf('zforge/issue-1');
    await step(ended('issue-1', { command: a }));
    expect(hub.merges).toEqual([{ pr: 1, sha: tip, method: 'merge' }]);
    expect(dispatched).toEqual([['issue-2', TOKEN1]]);
    expect(store.state.turn).toMatchObject({ change: 'issue-2', token: TOKEN1 });
    expect(Object.keys(store.state.entries)).toEqual(['issue-2']);
    expect(hub.told(1)).toHaveLength(1);
    expect(hub.told(1)[0]).toContain('**zforge is merging `zforge/issue-1` into main.**');
    expect(hub.told(2)).toEqual([]);
  });

  it('the comment before the merge names the criteria that nobody checked again', async () => {
    const owed = { id: 'criteria-unverified', severity: 'high', file: 'PR description', title: 't', body: 'b', status: 'open' };
    const record = { round: 1, codeSig: 'a'.repeat(64), at: '2026-12-24T12:00:00Z', depth: 'balanced', restarts: 0, findings: [], bodyOnly: [owed], e2e: { passed: 0, failed: 0 }, green: false, history: [], criteria: [{ criterion: 3, verdict: 'unverified', evidence: 'needs a phone' }] };
    change('issue-1', 1, { 'a.txt': 'a\n', 'zforge-evidence/issue-1/ai-review.json': JSON.stringify(record) });
    ask(1);
    hub.overrides = [{ label: 'zforge:ai-review-override', actor: 'alice', action: 'labeled', createdAt: '2026-12-24T11:00:00Z' }];
    await lineStep(
      { gh: hub, git: bareGit(fresh), store, dispatch: async () => true, token: () => TOKEN1, now: () => new Date(clock), sleep: async () => {} },
      { run: ended('issue-1'), defaultBranch: 'main', protectedPaths: PROTECTED_PATHS, config: { ...config, aiReview: { ...config.aiReview, enabled: true } }, url: 'https://github.com/o/r' },
    );
    expect(hub.merges).toHaveLength(1);
    expect(hub.told(1)[0]).toContain('Nobody checked again: criterion 3. A person had accepted that with the label `zforge:ai-review-override`.');
  });

  it('the comment before the merge names what was merged in, the solved files and the deployed commit', async () => {
    change('issue-1', 1, { 'page.txt': 'mine\n', 'zforge-evidence/issue-1/deploy.json': JSON.stringify({ success: true, commit: 'd'.repeat(40) }) });
    ask(1);
    const theirs = onMain({ 'page.txt': 'theirs\n' });
    run(['switch', '-q', '-C', 'zforge/issue-1', 'origin/zforge/issue-1']);
    const before = tipOf('zforge/issue-1');
    expect(() => run(['merge', '-q', '--no-edit', theirs])).toThrow();
    commit({ 'page.txt': 'mine and theirs\n' });
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    hub.moved('zforge/issue-1', before);
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(1);
    const body = hub.told(1)[0]!;
    expect(body).toContain(theirs.slice(0, 12));
    expect(body).toContain('```text\npage.txt\n```');
    expect(body).toContain('d'.repeat(12));
  });

  it('a run of the turn change with another token does not end the turn; a restarted run keeps it', async () => {
    turn();
    onMain({ 'm.txt': 'm\n' });
    for (const r of [ended('issue-1', { token: 'f'.repeat(32) }), ended('issue-1', { token: TOKEN1, stage: 'ai-review', restarted: true })]) {
      await step(r);
      expect(store.state.turn).toMatchObject({ change: 'issue-1', token: TOKEN1 });
      expect(dispatched).toEqual([]);
      expect(store.state.entries['issue-1']!.state).toBe('queued');
    }
    expect(hub.merges).toEqual([]);
    expect(hub.told(1)).toEqual([]);
  });

  it.each([['failure', 'done'], ['cancelled', 'done'], ['success', 'await-decision']] as const)('a turn that ends with %s at %s is held, and the next starts', async (outcome, stage) => {
    const a = turn();
    change('issue-2', 2, { 'b.txt': 'b\n' });
    const b = ask(2);
    store.state.entries['issue-2'] = { request: b, state: 'queued' };
    onMain({ 'm.txt': 'm\n' });
    await step(ended('issue-1', { token: TOKEN1, outcome, stage }));
    expect(store.state.entries['issue-1']).toEqual({ request: a, state: 'held' });
    expect(dispatched).toEqual([['issue-2', '2'.padStart(32, '0')]]);
    expect(hub.told(1)).toHaveLength(1);
    expect(hub.told(1)[0]).toContain('gave up its turn');
    // Not picked again while held.
    await step(ended('issue-2', { token: '2'.padStart(32, '0'), outcome: 'failure' }));
    expect(dispatched).toHaveLength(1);
    // Finished again: its old place, before a younger request.
    await step(null);
    expect(store.state.entries['issue-1']!.state).toBe('held');
    change('issue-3', 3, { 'c.txt': 'c\n' });
    const c = ask(3);
    store.state.entries['issue-3'] = { request: c, state: 'queued' };
    onChange('issue-1', { 'a.txt': 'a2\n' });
    await step(ended('issue-1'));
    expect(store.state.entries['issue-1']).toEqual({ request: a, state: 'queued' });
    expect(dispatched.at(-1)![0]).toBe('issue-1');
  });

  it.each([['failure', 'done'], ['cancelled', 'done'], ['success', 'await-conflict-help']] as const)('a turn stopped at a usage limit (%s at %s) keeps its place, says nothing and pauses the line', async (outcome, stage) => {
    const a = turn();
    change('issue-2', 2, { 'b.txt': 'b\n' });
    const b = ask(2);
    store.state.entries['issue-2'] = { request: b, state: 'queued' };
    onMain({ 'm.txt': 'm\n' });
    const log = await step(ended('issue-1', { token: TOKEN1, outcome, stage, limited: true }));
    expect(store.state).toEqual({ turn: null, entries: { 'issue-1': { request: a, state: 'queued', paused: expect.any(String) }, 'issue-2': { request: b, state: 'queued' } } });
    expect(dispatched).toEqual([]);
    expect(hub.told(1)).toEqual([]);
    expect(hub.told(2)).toEqual([]);
    expect(log).toContain('issue-1: its run stopped at a usage limit; it keeps its place and no turn is given now');
    // Any later step gives turns again: to the others first, so that one change at the limit does not starve them.
    await step(null);
    expect(dispatched.map((d) => d[0])).toEqual(['issue-2']);
  });

  it('a limit of a run that does not have the turn changes nothing', async () => {
    turn();
    change('issue-2', 2, { 'b.txt': 'b\n' });
    store.state.entries['issue-2'] = { request: ask(2), state: 'queued' };
    const before = structuredClone(store.state);
    await step(ended('issue-2', { outcome: 'failure', limited: true }));
    expect(store.state).toEqual(before);
    // With no turn taken, such a run does not hold one back either.
    store.state.turn = null;
    await step(ended('issue-2', { outcome: 'failure', limited: true }));
    expect(dispatched.map((d) => d[0])).toEqual(['issue-1']);
  });

  it.each(['restarted', 'finished'] as const)('a limited turn run that was %s is taken as without the limit', async (what) => {
    turn();
    onChange('issue-1', { 'zforge-evidence/issue-1/x.md': 'x\n' });
    await step(ended('issue-1', { token: TOKEN1, limited: true, ...(what === 'restarted' ? { stage: 'ai-review', restarted: true } : {}) }));
    if (what === 'finished') expect(hub.merges).toHaveLength(1);
    else expect(store.state.turn).toMatchObject({ change: 'issue-1', token: TOKEN1 });
  });

  it('the default branch moved: not merged, still queued, and it gets the next turn', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    const r = ended('issue-1');
    onMain({ 'm.txt': 'm\n' });
    await step(r);
    expect(hub.merges).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('queued');
    expect(dispatched).toEqual([['issue-1', TOKEN1]]);
  });

  it('the head is not the tip the run reported: not merged', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    const r = ended('issue-1');
    onChange('issue-1', { 'zforge-evidence/issue-1/x.md': 'x\n' });
    await step(r);
    expect(hub.merges).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('queued');
  });

  it('a turn that did not take the default branch in is held, not run again and again', async () => {
    turn();
    onMain({ 'm.txt': 'm\n' });
    await step(ended('issue-1', { token: TOKEN1 }));
    expect(hub.merges).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('held');
    expect(dispatched).toEqual([]);
    expect(store.state.turn).toBeNull();
  });

  it('files changed outside the conflicts: held, the files fenced, a new /zforge merge asked for', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    onChange('issue-1', { 'other.txt': 'slipped in\n' });
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('held');
    expect(hub.told(1)).toHaveLength(1);
    expect(hub.told(1)[0]).toContain('```text\nother.txt\n```');
    expect(hub.told(1)[0]).toContain('`/zforge merge` accepts exactly this code');
    // A new request covers it.
    ask(1);
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(1);
  });

  it('after that refusal a new /zforge merge lands exactly this code with no further turn, while main has not moved', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    onChange('issue-1', { 'other.txt': 'fixed in the turn\n' });
    await step(ended('issue-1'));
    expect(hub.told(1)[0]).toContain('```text\nother.txt\n```');
    expect(hub.told(1)[0]).toContain('`/zforge merge` accepts exactly this code, and lands at once if main has not moved');
    // The merge command's own run verifies nothing.
    const tip = tipOf('zforge/issue-1');
    await step(ended('issue-1', { command: ask(1), verified: false }));
    expect(hub.merges).toEqual([{ pr: 1, sha: tip, method: 'merge' }]);
    expect(dispatched).toEqual([]);
  });

  it('conflict markers that are left in: the comment does not offer to land that code', () => {
    const text = scopeComment({ id: 1, tip: 'a'.repeat(40), changeId: 'issue-1', files: ['page.txt'], marked: ['page.txt'], defaultBranch: 'main' });
    expect(text).not.toContain('accepts exactly this code');
    expect(text).toContain('Remove the markers and push, comment `/zforge` so zforge verifies it, then comment `/zforge merge` again');
  });

  it('a protected file that differs from main: the comment does not offer to land it', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    onChange('issue-1', { 'zforge.yaml': 'slipped in\n' });
    await step(ended('issue-1'));
    expect(hub.told(1)[0]).toContain('zforge.yaml');
    expect(hub.told(1)[0]).not.toContain('accepts exactly this code');
    expect(hub.told(1)[0]).toContain('must be as on main');
    await step(ended('issue-1', { command: ask(1), verified: false }));
    expect(hub.merges).toEqual([]);
  });

  it('GitHub refuses the merge: held, with its reason made inert', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    hub.refuse = 'Waiting on review from @bob';
    await step(ended('issue-1'));
    expect(store.state.entries['issue-1']!.state).toBe('held');
    const body = hub.told(1).at(-1)!;
    expect(body).toContain('Waiting on review from @\u200bbob');
    expect(body).not.toContain('@bob');
    expect(dispatched).toEqual([]);
  });

  it('a refusal because the default branch moved keeps the change queued', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    hub.refuse = 'Base branch was modified. Review and try the merge again.';
    hub.beforeMerge = () => void onMain({ 'm.txt': 'm\n' });
    await step(ended('issue-1'));
    expect(store.state.entries['issue-1']!.state).toBe('queued');
    expect(dispatched).toHaveLength(1);
  });

  it('the pull request of the turn is closed: the turn is free and the next starts', async () => {
    turn();
    change('issue-2', 2, { 'b.txt': 'b\n' });
    store.state.entries['issue-2'] = { request: ask(2), state: 'queued' };
    hub.pulls.get('zforge/issue-1')!.open = false;
    await step(null);
    expect(Object.keys(store.state.entries)).toEqual(['issue-2']);
    expect(dispatched.map((d) => d[0])).toEqual(['issue-2']);
    expect(hub.told(1)).toEqual([]);
  });

  it('merge off while it has the turn: not merged, the entry goes, one answer', async () => {
    turn();
    const off = ask(1, '/zforge merge off');
    await step(ended('issue-1', { command: off }));
    expect(store.state.entries).toEqual({});
    await step(ended('issue-1', { token: TOKEN1 }));
    expect(store.state.turn).toBeNull();
    expect(hub.merges).toEqual([]);
    expect(dispatched).toEqual([]);
    expect(hub.told(1)).toHaveLength(1);
    expect(hub.told(1)[0]).toContain(`<!-- zforge:line-off ${off} -->`);
  });

  it('a person pushed after the comment: taken out and told once', async () => {
    turn();
    onChange('issue-1', { 'a.txt': 'mine now\n' }, 'alice');
    await step(ended('issue-1', { token: TOKEN1 }));
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
    expect(store.state.entries).toEqual({});
    expect(hub.told(1)).toHaveLength(1);
    expect(hub.told(1)[0]).toContain('pushed to `zforge/issue-1` after');
  });

  it('a merge command on a change that is not finished: one comment with the stage, no entry, and it never counts later', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    const early = ask(1);
    const r = ended('issue-1', { command: early, stage: 'await-plan-approval' });
    await step(r);
    await step(r);
    expect(store.state.entries).toEqual({});
    expect(hub.told(1)).toHaveLength(1);
    expect(hub.told(1)[0]).toContain("not finished yet** (zforge's current step: `await-plan-approval`)");
    await step(ended('issue-1'));
    await step(ended('issue-1'));
    expect(store.state.entries).toEqual({});
    expect(hub.merges).toEqual([]);
    // Told once, now that it is finished, why the early comment does not count.
    expect(hub.told(1)).toHaveLength(2);
    expect(hub.told(1)[1]).toContain(`<!-- zforge:line-early ${early} -->`);
    await step(ended('issue-1', { command: ask(1) }));
    expect(hub.merges).toHaveLength(1);
  });

  it('a turn given up says that a push needs a new /zforge merge, and a push does need one', async () => {
    turn();
    await step(ended('issue-1', { token: TOKEN1, outcome: 'failure', stage: 'verify' }));
    expect(hub.told(1)[0]).toContain('gave up its turn');
    expect(hub.told(1)[0]).toContain('goes back to its place by itself');
    expect(hub.told(1)[0]).toContain('After a push by a person, or a `/zforge fix`, `/zforge revise` or `/zforge update renumber`, it does not: comment `/zforge merge` again');
    onChange('issue-1', { 'a.txt': 'fixed\n' }, 'alice');
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
    expect(store.state.entries).toEqual({});
  });

  it('after a person pushed: the early merge comment names the next step, and they hear when it is finished', async () => {
    const id = turn();
    store.state.turn = null;
    onChange('issue-1', { 'a.txt': 'fixed\n' }, 'alice');
    const again = ask(1);
    await step(ended('issue-1', { command: again, stage: 'verify' }));
    expect(store.state.entries).toEqual({});
    expect(hub.told(1)).toHaveLength(1);
    expect(hub.told(1)[0]).toContain("not finished yet** (zforge's current step: `verify`)");
    expect(hub.told(1)[0]).toContain('comment `/zforge`');
    // The run that `/zforge` started ends finished.
    await step(ended('issue-1'));
    expect(hub.told(1)).toHaveLength(2);
    expect(hub.told(1)[1]).toContain(`<!-- zforge:line-early ${again} -->`);
    expect(hub.merges).toEqual([]);
    expect(id).toBeLessThan(again);
  });

  it.each([
    ['verify', 'comment `/zforge`'],
    ['build', 'comment `/zforge`'],
    ['ai-review', 'comment `/zforge`'],
    ['deploy', 'comment `/zforge`'],
    ['await-spec-approval', 'label `zforge:spec-approved`'],
    ['await-plan-approval', 'label `zforge:plan-approved`'],
    ['await-decision', '`/decide`'],
    ['await-review', 'a named reviewer approves this pull request, then comment `/zforge`'],
    ['await-deploy-approval', 'label `zforge:deploy-approved`'],
    ['await-conflict-help', 'solve the conflicts and push, then comment `/zforge`'],
    ['await-numbers', "do what zforge's last comment asks"],
    ['await-ai-review-help', "zforge's last comment"],
  ])('"not finished" at %s names the next step', (stage, next) => {
    const text = notFinishedComment({ id: 1, stage });
    expect(text).toContain(`(zforge's current step: \`${stage}\`)`);
    expect(text).toContain(next);
    expect(text).toContain('comment `/zforge merge` again');
  });

  it('a turn held at the pause of the AI review says that /zforge merge comes after the label', () => {
    const text = (stage: string): string => gaveUpComment({ token: TOKEN1, changeId: 'issue-1', outcome: 'success', stage, defaultBranch: 'main' });
    expect(text('await-ai-review-help')).toContain('after you add the label, comment `/zforge merge` again');
    expect(text('await-ai-review-help')).toContain('the label `zforge:ai-review-override` (it does not count on the short road)');
    expect(text('await-decision')).not.toContain('add the label');
  });

  it('the place is told once per command', async () => {
    turn();
    change('issue-2', 2, { 'b.txt': 'b\n' });
    const b = ask(2);
    const r = ended('issue-2', { command: b });
    onMain({ 'm.txt': 'm\n' });
    await step(r);
    await step(r);
    expect(store.state.entries['issue-2']).toEqual({ request: b, state: 'queued' });
    expect(hub.told(2)).toEqual([expect.stringContaining('place 2 of 2')]);
    expect(dispatched).toEqual([]);
  });

  it('a dispatch that fails frees the turn and keeps the entry queued', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    store.state.entries = { 'issue-1': { request: ask(1), state: 'queued' } };
    dispatchWorks = false;
    await step(null);
    expect(dispatched).toHaveLength(1);
    expect(store.state.turn).toBeNull();
    expect(store.state.entries['issue-1']!.state).toBe('queued');
  });

  it('a turn older than 6 hours is freed', async () => {
    turn();
    clock += 6 * 3600_000 + 1000;
    await step(null);
    expect(store.state.turn).toMatchObject({ token: '2'.padStart(32, '0') });
    expect(dispatched).toEqual([['issue-1', '2'.padStart(32, '0')]]);
  });

  it.each([
    [{ merge: true, squash: true, rebase: true }, 'merge'],
    [{ merge: false, squash: true, rebase: true }, 'squash'],
    [{ merge: false, squash: false, rebase: true }, 'rebase'],
  ] as const)('merge method with %o: %s', async (methods, method) => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    hub.methods = methods;
    await step(ended('issue-1'));
    expect(hub.merges[0]!.method).toBe(method);
    expect(hub.told(1)).toHaveLength(1);
  });

  it.each(['merge', 'squash'] as const)('somebody merged in the same second (%s): one comment says so', async (method) => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    hub.methods = { merge: method === 'merge', squash: true, rebase: true };
    hub.beforeMerge = () => void onMain({ 'm.txt': 'm\n' });
    await step(ended('issue-1'));
    expect(hub.told(1)).toHaveLength(2);
    expect(hub.told(1)[1]).toContain('in the same moment');
    expect(store.state.entries).toEqual({});
  });

  it('a `merge off` that was answered stays one when its comment is edited or deleted', async () => {
    turn();
    const off = ask(1, '/zforge merge off');
    await step(ended('issue-1', { command: off }));
    const all = hub.comments.get(1)!;
    for (const change of [all.filter((c) => c.id !== off), all.map((c) => (c.id === off ? { ...c, body: 'never mind' } : c))]) {
      hub.comments.set(1, change);
      await step(ended('issue-1'));
      expect(store.state.entries).toEqual({});
      expect(hub.merges).toEqual([]);
    }
    ask(1);
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(1);
  });

  it('a `merge off` written between the first read and the merge is obeyed', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    const post = hub.comment.bind(hub);
    // Written just as zforge says it is merging.
    hub.comment = async (pr, body) => {
      await post(pr, body);
      if (body.includes('line-merging')) ask(1, '/zforge merge off');
    };
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
    expect(store.state.entries).toEqual({});
    expect(hub.told(1).at(-1)).toContain('taken out of the merge line');
  });

  it('a newer `/zforge merge` or a push between the first read and the merge: not merged on the old one', async () => {
    for (const [n, late] of [[1, () => void ask(1)], [2, () => void onChange('issue-2', { 'zforge-evidence/issue-2/x.md': 'x\n' })]] as const) {
      change(`issue-${n}`, n, { [`${n}.txt`]: 'a\n' });
      ask(n);
      const post = hub.comment.bind(hub);
      hub.comment = async (pr, body) => {
        await post(pr, body);
        if (body.includes('line-merging')) late();
      };
      store.state = { turn: null, entries: {} };
      await step(ended(`issue-${n}`));
      hub.comment = post;
      expect(hub.merges).toEqual([]);
      expect(store.state.entries[`issue-${n}`]!.state).toBe('queued');
    }
  });

  it('a push of the state that landed and was reported as failed still counts as saved', async () => {
    const real = bareGit(fresh, { name: 'zforge-bot', email: 'f@x' });
    const s = gitLineStore(async (args) => {
      const r = await real(args);
      return args[0] === 'push' ? { ...r, code: 1 } : r;
    }, () => {});
    expect(await s.save({ turn: null, entries: {} }, null)).toBe(true);
  });

  it('a turn is saved as not started, then started, then saved as started', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    store.state.entries = { 'issue-1': { request: ask(1), state: 'queued' } };
    const seen: (boolean | undefined)[] = [];
    await lineStep(
      { gh: hub, git: bareGit(fresh), store, dispatch: async () => (seen.push(store.state.turn?.dispatched), true), token: () => TOKEN1, now: () => new Date(clock), sleep: async () => {} },
      { run: null, defaultBranch: 'main', protectedPaths: PROTECTED_PATHS, config, url: 'https://github.com/o/r' },
    );
    expect(seen).toEqual([false]);
    expect(store.state.turn).toMatchObject({ dispatched: true });
  });

  it('a turn that was saved and never started is started again with the same token', async () => {
    turn();
    store.state.turn!.dispatched = false;
    await step(null);
    expect(dispatched).toEqual([['issue-1', TOKEN1]]);
    expect(store.state.turn).toMatchObject({ token: TOKEN1, dispatched: true });
    await step(null);
    expect(dispatched).toHaveLength(1);
  });

  it('a second run of one token changes nothing', async () => {
    const a = turn();
    onMain({ 'm.txt': 'm\n' });
    await step(ended('issue-1', { token: TOKEN1, outcome: 'failure' }));
    const after = structuredClone(store.state);
    onChange('issue-1', { 'zforge-evidence/issue-1/x.md': 'x\n' });
    run(['fetch', '-q', 'origin']);
    // The duplicate ends well and current: the change stays held, nothing is merged, started or said.
    await step(ended('issue-1', { token: TOKEN1 }));
    expect(store.state).toEqual(after);
    expect(store.state.entries['issue-1']).toEqual({ request: a, state: 'held' });
    expect(dispatched).toEqual([]);
    expect(hub.merges).toEqual([]);
    expect(hub.told(1)).toHaveLength(1);
  });

  it.each(['comments', 'activity', 'pull'] as const)('a read that fails or lags is tried again: %s', async (what) => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    hub.flaky[what] = 4;
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(1);
    expect(slept).toEqual([2000, 2000, 2000, 2000]);
  });

  it('a second `/zforge merge` keeps the place; `merge off` gives it up', async () => {
    turn();
    change('issue-2', 2, { 'b.txt': 'b\n' });
    change('issue-3', 3, { 'c.txt': 'c\n' });
    const b = ask(2);
    const c = ask(3);
    store.state.entries = { ...store.state.entries, 'issue-2': { request: b, state: 'queued' }, 'issue-3': { request: c, state: 'queued' } };
    const again = ask(2);
    await step(ended('issue-2', { command: again }));
    expect(store.state.entries['issue-2']).toEqual({ request: b, state: 'queued' });
    expect(hub.told(2)).toEqual([expect.stringContaining(`<!-- zforge:line-place ${again} -->`)]);
    expect(hub.told(2)[0]).toContain('place 2 of 3');
    ask(2, '/zforge merge off');
    const fresh2 = ask(2);
    await step(ended('issue-2', { command: fresh2 }));
    expect(store.state.entries['issue-2']).toEqual({ request: fresh2, state: 'queued' });
    expect(hub.told(2).at(-1)).toContain('place 3 of 3');
  });

  it('"not finished" answers only the comment that started the run', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    const first = ask(1);
    const second = ask(1);
    await step(ended('issue-1', { command: first, stage: 'await-plan-approval' }));
    expect(hub.told(1)).toEqual([expect.stringContaining(`line-not-finished ${first} `)]);
    await step(ended('issue-1', { command: second }));
    expect(hub.merges).toHaveLength(1);
  });

  it('a marker quoted inside a comment of the bot is no marker', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    const id = ask(1);
    hub.say(1, BOT, `The agent quotes <!-- zforge:line-not-finished ${id} --> and <!-- zforge:line-off ${id + 100} -->`);
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(1);
  });

  it("a state comment of zforge's App counts for nothing: the merge line's records are the workflow bot's", async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    const id = ask(1);
    hub.say(1, 'zforge-acme[bot]', `<!-- zforge:line-not-finished ${id} -->`);
    hub.say(1, 'zforge-acme[bot]', `<!-- zforge:line-off ${id + 100} -->`);
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(1);
  });

  it('the merge comment is written once per request, not once per tip', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    const one = ask(1);
    hub.refuse = 'no';
    await step(ended('issue-1'));
    const two_ = ask(1);
    await step(ended('issue-1'));
    for (const what of ['merging', 'refused']) {
      for (const id of [one, two_]) expect(hub.told(1).filter((c) => c.startsWith(`<!-- zforge:line-${what} ${tipOf('zforge/issue-1')} ${id} -->`))).toHaveLength(1);
    }
  });

  it('methods GitHub does not name are tried in turn after a 405', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    hub.methods = { merge: null, squash: null, rebase: null };
    hub.refuse = 'Merge commits are not allowed on this repository.';
    hub.refused = ['merge'];
    await step(ended('issue-1'));
    expect(hub.merges.map((m) => m.method)).toEqual(['merge', 'squash']);
    expect(store.state.entries).toEqual({});
  });

  it('every method refused: held, with each reason', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    hub.methods = { merge: true, squash: null, rebase: true };
    hub.refuse = 'not this way';
    await step(ended('issue-1'));
    expect(hub.merges.map((m) => m.method)).toEqual(['merge', 'squash', 'rebase']);
    expect(store.state.entries['issue-1']!.state).toBe('held');
    for (const m of ['merge', 'squash', 'rebase']) expect(hub.told(1).at(-1)).toContain(`${m}: not this way`);
  });

  it('a refusal other than 405 tries no other method', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    hub.refuse = 'Resource not accessible by integration';
    hub.status = 403;
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(1);
    expect(store.state.entries['issue-1']!.state).toBe('held');
  });

  it('"Base branch was modified" is tried twice more while nothing moved', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    hub.methods = { merge: true, squash: false, rebase: false };
    hub.refuse = 'Base branch was modified. Review and try the merge again.';
    await step(ended('issue-1'));
    expect(hub.merges.map((m) => m.method)).toEqual(['merge', 'merge', 'merge']);
    expect(slept).toEqual([5000, 5000]);
    expect(store.state.entries['issue-1']!.state).toBe('held');
  });

  it.each([['lost', 'held'], ['made', undefined]] as const)('no answer to the merge (%s): read back, and no other method is tried', async (silent, state) => {
    turn();
    onChange('issue-1', { 'zforge-evidence/issue-1/x.md': 'x\n' });
    hub.silent = silent;
    await step(ended('issue-1', { token: TOKEN1 }));
    expect(hub.merges).toHaveLength(1);
    expect(store.state.entries['issue-1']?.state).toBe(state);
    expect(hub.told(1).some((c) => c.includes('could not be checked or merged'))).toBe(silent === 'lost');
  });

  it('solved conflicts are never rebased: held, and the comment says why', async () => {
    change('issue-1', 1, { 'page.txt': 'mine\n' });
    ask(1);
    const theirs = onMain({ 'page.txt': 'theirs\n' });
    run(['switch', '-q', '-C', 'zforge/issue-1', 'origin/zforge/issue-1']);
    const before = tipOf('zforge/issue-1');
    expect(() => run(['merge', '-q', '--no-edit', theirs])).toThrow();
    commit({ 'page.txt': 'both\n' });
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    hub.moved('zforge/issue-1', before);
    hub.methods = { merge: false, squash: false, rebase: true };
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('held');
    expect(hub.told(1).at(-1)).toContain('would drop the merge commit');
  });

  // Rules that must each be seen to matter.
  it('the state is saved before the merge: a step that cannot save merges nothing', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    store.lose = 3;
    await expect(step(ended('issue-1'))).rejects.toThrow(/refs\/zforge\/line/);
    expect(hub.merges).toEqual([]);
  });

  it('the save before the merge keeps the turn', async () => {
    turn();
    onChange('issue-1', { 'zforge-evidence/issue-1/x.md': 'x\n' });
    let atMerge: LineState | null = null;
    hub.beforeMerge = () => void (atMerge = structuredClone(store.state));
    // A new request, so that the save before the merge has something to write.
    ask(1);
    await step(ended('issue-1', { token: TOKEN1 }));
    expect(atMerge!.turn).toMatchObject({ change: 'issue-1', token: TOKEN1 });
  });

  it('nothing is merged while another change has the turn', async () => {
    turn();
    change('issue-2', 2, { 'b.txt': 'b\n' });
    ask(2);
    await step(ended('issue-2'));
    expect(hub.merges).toEqual([]);
    expect(store.state.turn).toMatchObject({ change: 'issue-1' });
  });

  it('a pull request into another branch is not merged', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    hub.pulls.get('zforge/issue-1')!.base = 'develop';
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
  });

  it('a failed merge in a turn holds the change', async () => {
    turn();
    onChange('issue-1', { 'zforge-evidence/issue-1/x.md': 'x\n' });
    hub.silent = 'lost';
    await step(ended('issue-1', { token: TOKEN1 }));
    expect(store.state.entries['issue-1']!.state).toBe('held');
    expect(store.state.turn).toBeNull();
    expect(dispatched).toEqual([]);
  });

  it.each([['failure', 'done'], ['success', 'await-review']] as const)('a current, asked change whose run ended %s at %s is neither queued again nor merged', async (outcome, stage) => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    const id = ask(1);
    // Held: it must not come back. Queued: it must not be merged.
    for (const state of ['held', 'queued'] as const) {
      store.state = { turn: null, entries: { 'issue-1': { request: id, state } } };
      dispatched = [];
      dispatchWorks = false;
      await step(ended('issue-1', { outcome, stage }));
      expect(hub.merges).toEqual([]);
      expect(store.state.entries['issue-1']!.state).toBe(state);
    }
  });

  it.each([['failure', 'done'], ['success', 'await-review']] as const)('a turn that ended %s at %s is held even when its tip has the default branch', async (outcome, stage) => {
    turn();
    onChange('issue-1', { 'zforge-evidence/issue-1/x.md': 'x\n' });
    await step(ended('issue-1', { token: TOKEN1, outcome, stage }));
    expect(store.state.entries['issue-1']!.state).toBe('held');
    expect(hub.merges).toEqual([]);
  });

  it('the pull request head is not the reported tip, though the branch is: not merged', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    hub.pulls.get('zforge/issue-1')!.head = tipOf('main');
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
  });

  it('what cannot be read merges nothing and drops nothing', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    const id = ask(1);
    store.state.entries = { 'issue-1': { request: id, state: 'queued' } };
    hub.down = true;
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
    expect(dispatched).toEqual([]);
    expect(store.state.entries['issue-1']).toEqual({ request: id, state: 'queued' });
  });

  it('an unreadable activity list: not merged, the entry stays, and the comment says why', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    const id = ask(1);
    store.state.entries = { 'issue-1': { request: id, state: 'queued' } };
    hub.activityDown = true;
    await step(ended('issue-1'));
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
    expect(dispatched).toEqual([]);
    expect(store.state.entries['issue-1']).toEqual({ request: id, state: 'queued' });
    expect(hub.told(1)).toEqual([expect.stringContaining('did not show what is needed (who pushed, and when)')]);
  });

  it('a lost lease redoes the step, at most 3 times, and merges nothing before the state is saved', async () => {
    two();
    store.lose = 1;
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(1);
    expect(dispatched).toHaveLength(1);
    change('issue-3', 3, { 'c.txt': 'c\n' });
    ask(3);
    store.lose = 3;
    await expect(step(ended('issue-3'))).rejects.toThrow(/refs\/zforge\/line/);
    expect(hub.merges).toHaveLength(1);
  });
});

describe('lineStep: the verification of the code that lands', () => {
  /** The change was asked for, then zforge merged the moved default branch in: a tip that the scope check allows. */
  function askedThenChanged(): number {
    change('a', 1, { 'a.txt': 'a\n' });
    const id = ask(1);
    onMain({ 'other.txt': 'new\n' });
    run(['fetch', '-q', 'origin']);
    run(['switch', '-q', '-C', 'zforge/a', 'origin/zforge/a']);
    const before = run(['rev-parse', 'HEAD']);
    run(['merge', '-q', '--no-edit', 'origin/main']);
    run(['push', '-q', 'origin', 'zforge/a']);
    hub.moved('zforge/a', before);
    return id;
  }

  it('a run that did not verify code that differs from the request does not merge: the change gets a turn', async () => {
    askedThenChanged();
    store.state = { turn: null, entries: {} };
    const log = await step(ended('a', { verified: false }));
    expect(hub.merges, log.join()).toEqual([]);
    expect(dispatched.map((d) => d[0])).toEqual(['a']);
    expect(store.state.entries['a']?.state).toBe('queued');
  });

  it('the code of the request needs no verification of this run; the change\'s evidence does not count', async () => {
    change('a', 1, { 'a.txt': 'a\n' });
    ask(1);
    onChange('a', { 'zforge-evidence/a/cost.json': '{}\n' });
    const log = await step(ended('a', { verified: false }));
    expect(hub.merges, log.join()).toHaveLength(1);
  });

  it('a turn run that did not verify changed code is held, not given its turn again and again', async () => {
    const id = askedThenChanged();
    store.state = { turn: { change: 'a', request: id, since: new Date(clock).toISOString(), token: TOKEN1, dispatched: true }, entries: { a: { request: id, state: 'queued' } } };
    const log = await step(ended('a', { token: TOKEN1, verified: false }));
    expect(hub.merges, log.join()).toEqual([]);
    expect(dispatched).toEqual([]);
    expect(store.state.entries['a']?.state).toBe('held');
  });

  it('a turn stopped at the limit goes behind the others until a run of it ends without one', async () => {
    change('a', 1, { 'a.txt': 'a\n' });
    change('b', 2, { 'b.txt': 'b\n' });
    const a = ask(1);
    const b = ask(2);
    store.state = { turn: { change: 'a', request: a, since: new Date(clock).toISOString(), token: TOKEN1, dispatched: true }, entries: { a: { request: a, state: 'queued' }, b: { request: b, state: 'queued' } } };
    await step(ended('a', { token: TOKEN1, outcome: 'failure', stage: 'verify', limited: true }));
    expect(store.state.entries['a']?.paused).toBeDefined();
    onMain({ 'other.txt': 'new\n' });
    await step(null);
    expect(dispatched.map((d) => d[0])).toEqual(['b']);
    await step(ended('a', { outcome: 'failure', stage: 'verify' }));
    expect(store.state.entries['a']?.paused).toBeUndefined();
  });

  it('a turn that ends over conflicts is named in the comment', async () => {
    change('a', 1, { 'a.txt': 'a\n' });
    const id = ask(1);
    store.state = { turn: { change: 'a', request: id, since: new Date(clock).toISOString(), token: TOKEN1, dispatched: true }, entries: { a: { request: id, state: 'queued' } } };
    await step(ended('a', { token: TOKEN1, stage: 'await-conflict-help' }));
    expect(hub.told(1).join()).toContain("its run stopped at zforge's step `await-conflict-help`");
  });
});

describe('lineStep: a small repair at a turn', () => {
  /** The change and main each have a file; the turn merged main in and then changed src/x.ts, a file of the change. */
  function repaired(files: Record<string, string> = { 'src/x.ts': 'x2\n' }): { id: number; before: string } {
    change('issue-1', 1, { 'src/x.ts': 'x\n' });
    const id = ask(1);
    onMain({ 'other.txt': 'new\n' });
    run(['fetch', '-q', 'origin']);
    run(['switch', '-q', '-C', 'zforge/issue-1', 'origin/zforge/issue-1']);
    const before = run(['rev-parse', 'HEAD']);
    run(['merge', '-q', '--no-edit', 'origin/main']);
    const merged = run(['rev-parse', 'HEAD']);
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    hub.moved('zforge/issue-1', before);
    onChange('issue-1', files);
    return { id, before: merged };
  }
  const green = (o: Partial<RunEnd> = {}): RunEnd => ended('issue-1', { green: true, ...o });
  // The fixture has the AI review off.
  const reviewing = { ...config, aiReview: { ...config.aiReview, enabled: true } };
  beforeEach(() => {
    cfg = reviewing;
  });

  it('lands a repair that this run tested and reviewed, and names it in the one comment', async () => {
    const { before } = repaired();
    const tip = tipOf('zforge/issue-1');
    await step(green());
    expect(hub.merges).toEqual([{ pr: 1, sha: tip, method: 'merge' }]);
    expect(hub.told(1)).toHaveLength(1);
    expect(hub.told(1)[0]).toContain('**zforge is merging `zforge/issue-1` into main.**');
    expect(hub.told(1)[0]).toContain('```text\nsrc/x.ts (2 lines)\n```');
    expect(hub.told(1)[0]).toContain(`(https://github.com/o/r/compare/${before}...${tip})`);
  });

  it('compares from the code of the request when no merge commit shows all of the repair', async () => {
    change('issue-1', 1, { 'src/x.ts': 'x\n' });
    ask(1);
    const asked = tipOf('zforge/issue-1');
    onChange('issue-1', { 'src/x.ts': 'x2\n' });
    await step(green());
    expect(hub.merges).toHaveLength(1);
    expect(hub.told(1)[0]).toContain(`/compare/${asked}...${tipOf('zforge/issue-1')})`);
  });

  it.each([
    ['its review was not green', { green: false }, undefined],
    ['it did not verify', { verified: false, green: true }, undefined],
    ['the AI review is off', { green: true }, { aiReview: config.aiReview }],
  ] as const)('holds the change when %s', async (_, run_, settings) => {
    repaired();
    cfg = { ...reviewing, ...settings };
    await step(ended('issue-1', run_));
    expect(hub.merges).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('held');
    expect(hub.told(1)[0]).toContain('zforge did not land this by itself: this run did not test and review this code itself.');
    expect(hub.told(1)[0]).toContain('```text\nsrc/x.ts\n```');
  });

  it('holds with the reason when small repairs are off', async () => {
    repaired();
    cfg = { ...reviewing, mergeLine: { enabled: true, repairLines: 0 } };
    await step(green());
    expect(hub.merges).toEqual([]);
    expect(hub.told(1)[0]).toContain('zforge did not land this by itself: small repairs are off (mergeLine.repairLines: 0).');
  });

  it('a high-risk change without a new approval is still held', async () => {
    change('issue-1', 1, { 'src/payments/pay.ts': 'x\n' });
    ask(1);
    onChange('issue-1', { 'src/payments/pay.ts': 'x2\n' });
    await step(green());
    expect(hub.merges).toEqual([]);
    expect(hub.told(1)[0]).toContain('needs the approval of a named reviewer');
  });

  it('markers left in and a small repair: held as without the repair', async () => {
    change('issue-1', 1, { 'page.txt': 'mine\n', 'src/x.ts': 'x\n' });
    ask(1);
    const asked = tipOf('zforge/issue-1');
    const theirs = onMain({ 'page.txt': 'theirs\n' });
    run(['fetch', '-q', 'origin']);
    run(['switch', '-q', '-C', 'zforge/issue-1', 'origin/zforge/issue-1']);
    expect(() => run(['merge', '-q', '--no-edit', 'origin/main'])).toThrow();
    commit({ 'page.txt': `<<<<<<< ${asked}\nmine\ntheirs\n>>>>>>> ${theirs}\n`, 'src/x.ts': 'x2\n' });
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    hub.moved('zforge/issue-1', asked);
    await step(green());
    expect(hub.merges).toEqual([]);
    expect(hub.told(1)[0]).toContain('conflict markers are left in');
    expect(hub.told(1)[0]).not.toContain('did not land this by itself');
  });

  it('a repair that makes the change too large for the short road is held by the road', async () => {
    change('issue-1', 1, { 'src/x.ts': 'x\n' });
    ask(1);
    onChange('issue-1', { 'src/x.ts': 'x2\n' });
    run(['switch', '-q', '-C', 'zforge/issue-1', 'origin/zforge/issue-1']);
    const before = tipOf('zforge/issue-1');
    commit({}, 'zforge: evidence for issue-1 (build)\n\nZforge-Road: short');
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    hub.moved('zforge/issue-1', before);
    await step(green());
    expect(hub.merges).toEqual([]);
    expect(hub.told(1)[0]).toContain('no longer fits the short road');
  });

  it('compares from before a repair that the newest merge commit already holds', async () => {
    const { before } = repaired({ 'src/x.ts': 'x2\n'.repeat(20) });
    onMain({ 'more.txt': 'more\n' });
    run(['fetch', '-q', 'origin']);
    run(['switch', '-q', '-C', 'zforge/issue-1', 'origin/zforge/issue-1']);
    const tip = run(['rev-parse', 'HEAD']);
    run(['merge', '-q', '--no-edit', 'origin/main']);
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    hub.moved('zforge/issue-1', tip);
    onChange('issue-1', { 'src/x.ts': `${'x2\n'.repeat(20)}one more\n` });
    await step(green());
    expect(hub.merges).toHaveLength(1);
    expect(hub.told(1)[0]).toContain(`/compare/${before}...${tipOf('zforge/issue-1')})`);
  });

  it('a repair that cannot be judged holds the change with the files and that reason', async () => {
    repaired();
    // Git older than 2.41 has no --attr-source and ends with an error.
    gitFails = { '--attr-source': 99 };
    const log = await step(green());
    expect(hub.merges).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('held');
    expect(hub.told(1)).toHaveLength(1);
    expect(hub.told(1)[0]).toContain('<!-- zforge:line-scope ');
    expect(hub.told(1)[0]).toContain('zforge did not land this by itself: the repair could not be judged.');
    expect(hub.told(1)[0]).toContain('```text\nsrc/x.ts\n```');
    expect(log.join('\n')).toContain('the repair could not be judged (git failed (exit 128))');
  });

  it('is never rebased', async () => {
    repaired();
    hub.methods = { merge: false, squash: false, rebase: true };
    await step(green());
    expect(hub.merges).toEqual([]);
    expect(hub.told(1).join()).toContain('rebase: not tried');
  });
});

describe('lineStep: the override label was taken off after the run ended', () => {
  const record = JSON.stringify({ round: 1, codeSig: 'a'.repeat(64), at: '2026-12-24T12:00:00Z', depth: 'balanced', restarts: 0, findings: [], bodyOnly: [], e2e: { passed: 0, failed: 0 }, green: false, history: [] });
  const label = (action: 'labeled' | 'unlabeled', createdAt: string): LabelEvent => ({ label: 'zforge:ai-review-override', actor: 'alice', action, createdAt });
  const added = label('labeled', '2026-12-24T12:30:00Z');
  const removed = label('unlabeled', '2026-12-24T13:00:00Z');
  beforeEach(() => {
    cfg = { ...config, aiReview: { ...config.aiReview, enabled: true } };
  });
  const asked = (files: Record<string, string> = { 'zforge-evidence/issue-1/ai-review.json': record }): void => {
    change('issue-1', 1, { 'a.txt': 'a\n', ...files });
    ask(1);
  };
  const held = (): string[] => hub.told(1).filter((b) => b.startsWith('<!-- zforge:line-label '));

  it.each([['taken off', [added, removed]], ['not there', []]] as const)('the label is %s: held with one comment', async (_, events) => {
    asked();
    hub.overrides = [...events];
    await step(ended('issue-1'));
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('held');
    expect(held()).toHaveLength(1);
    expect(held()[0]).toContain('the label `zforge:ai-review-override` is not on this pull request (it was taken off, or never added)');
    expect(held()[0]).toContain('then comment `/zforge merge` again');
  });

  it('a change that waits for a turn is not held for it: the turn reviews the new code', async () => {
    asked();
    onMain({ 'm.txt': 'm\n' });
    store.state.entries = { 'issue-1': { request: hub.comments.get(1)![0]!.id!, state: 'queued' } };
    await step(null);
    expect(dispatched.map(([c]) => c)).toEqual(['issue-1']);
    expect(held()).toEqual([]);
  });

  it('the label is on: merged', async () => {
    asked();
    hub.overrides = [removed, { ...added, createdAt: '2026-12-24T14:00:00Z' }];
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(1);
  });

  it.each([
    ['no record', {}],
    ['a record that cannot be read', { 'zforge-evidence/issue-1/ai-review.json': '{' }],
    ['a green record', { 'zforge-evidence/issue-1/ai-review.json': record.replace('"green":false', '"green":true') }],
  ])('%s: merged', async (_, files) => {
    asked(files);
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(1);
  });

  it.each([['a bot', 'zforge[bot]'], ['a person without write access', 'mallory'], ['nobody', '']])('the label was put on by %s: held', async (_, actor) => {
    asked();
    hub.overrides = [{ ...added, actor }];
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('held');
    expect(held()).toHaveLength(1);
  });

  it('the role of who put the label on cannot be read: held like the other failed reads', async () => {
    asked();
    hub.overrides = [{ ...added, actor: 'rev1' }];
    hub.lookupFails.add('rev1');
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
    expect(hub.told(1).filter((b) => b.startsWith('<!-- zforge:line-error '))).toHaveLength(1);
  });

  it('the label events cannot be read: tried again, then held like the other failed reads', async () => {
    asked();
    let reads = 0;
    hub.labelEvents = async () => {
      reads++;
      throw new Error('502');
    };
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
    expect(reads).toBeGreaterThan(1);
    expect(store.state.entries['issue-1']!.state).toBe('held');
    expect(hub.told(1).filter((b) => b.startsWith('<!-- zforge:line-error '))).toHaveLength(1);
  });
});

describe('lineStep: the reviewers', () => {
  const heldComments = (pr: number): string[] => hub.told(pr).filter((b) => b.startsWith('<!-- zforge:line-review '));
  /** issue-1, finished and asked for. */
  const asked = (files: Record<string, string> = { 'a.txt': 'a\n' }): { id: number; tip: string } => {
    const tip = change('issue-1', 1, files);
    return { id: ask(1), tip };
  };
  const merged = (): number => hub.merges.length;

  it('an open "request changes" of a person with write access holds the change, with one comment that names them', async () => {
    const { id } = asked();
    hub.review(1, 'alice', 'CHANGES_REQUESTED');
    hub.review(1, 'alice', 'COMMENTED');
    await step(ended('issue-1', { command: id }));
    expect(merged()).toBe(0);
    expect(store.state.entries['issue-1']).toMatchObject({ state: 'held' });
    expect(heldComments(1)).toHaveLength(1);
    expect(heldComments(1)[0]).toContain('`alice` requested changes');
    expect(heldComments(1)[0]).toContain('/zforge merge');
    expect(hub.told(1).some((b) => b.startsWith('<!-- zforge:line-merging '))).toBe(false);
    await step(ended('issue-1'));
    expect(heldComments(1)).toHaveLength(1);
    expect(merged()).toBe(0);
  });

  it.each(['APPROVED', 'DISMISSED'])('a later %s of the same person lifts it', async (state) => {
    asked();
    hub.review(1, 'alice', 'CHANGES_REQUESTED');
    hub.review(1, 'alice', state);
    await step(ended('issue-1'));
    expect(merged()).toBe(1);
  });

  it.each(['mallory', 'reader'])('a "request changes" of %s, who has no write access, holds nothing', async (login) => {
    asked();
    hub.review(1, login, 'CHANGES_REQUESTED');
    await step(ended('issue-1'));
    expect(merged()).toBe(1);
  });

  it('a permission that cannot be looked up: not merged, and said', async () => {
    asked();
    hub.review(1, 'rev1', 'CHANGES_REQUESTED');
    hub.lookupFails.add('rev1');
    await step(ended('issue-1'));
    expect(merged()).toBe(0);
    expect(hub.told(1).some((b) => b.startsWith('<!-- zforge:line-error '))).toBe(true);
  });

  it('reviews that cannot be read: tried again, then not merged, held and said', async () => {
    asked();
    hub.reviewsFail = 99;
    await step(ended('issue-1'));
    expect(merged()).toBe(0);
    expect(store.state.entries['issue-1']).toMatchObject({ state: 'held' });
    expect(hub.told(1).filter((b) => b.startsWith('<!-- zforge:line-error '))).toHaveLength(1);
  });

  it('one failed read of the reviews costs nothing', async () => {
    asked();
    hub.reviewsFail = 1;
    await step(ended('issue-1'));
    expect(merged()).toBe(1);
  });

  it('"request changes" written after the first read: read again right before the merge', async () => {
    asked();
    let reads = 0;
    hub.onReviews = () => void (++reads === 2 && hub.review(1, 'alice', 'CHANGES_REQUESTED'));
    await step(ended('issue-1'));
    expect(merged()).toBe(0);
    expect(heldComments(1)).toHaveLength(1);
  });

  it('and before each further attempt', async () => {
    asked();
    hub.refuse = 'Base branch was modified. Review and try the merge again.';
    hub.beforeMerge = () => void (hub.merges.length === 1 && hub.review(1, 'alice', 'CHANGES_REQUESTED'));
    await step(ended('issue-1'));
    expect(merged()).toBe(1);
    expect(heldComments(1)).toHaveLength(1);
  });

  it('a high-risk change whose approval was dismissed is held; approved for this code it is merged', async () => {
    const { tip } = asked({ 'src/payments/a.txt': 'a\n' });
    hub.review(1, 'rev1', 'APPROVED', tip);
    hub.review(1, 'rev1', 'DISMISSED', tip);
    await step(ended('issue-1'));
    expect(merged()).toBe(0);
    expect(heldComments(1)[0]).toContain('needs the approval of a named reviewer');
    hub.review(1, 'rev1', 'APPROVED', tip);
    ask(1);
    await step(ended('issue-1'));
    expect(merged()).toBe(1);
  });

  it('a change that needs no named reviewer merges with a dismissed review', async () => {
    const { tip } = asked();
    hub.review(1, 'rev1', 'DISMISSED', tip);
    await step(ended('issue-1'));
    expect(merged()).toBe(1);
  });

  it('a change with an objection gets no turn, and the next one does', async () => {
    const { a } = two();
    hub.review(1, 'alice', 'CHANGES_REQUESTED');
    store.state.entries['issue-1'] = { request: a, state: 'queued' };
    await step(null);
    expect(dispatched.map(([c]) => c)).toEqual(['issue-2']);
    expect(store.state.entries['issue-1']).toMatchObject({ state: 'held' });
    expect(heldComments(1)).toHaveLength(1);
  });

  it('the objection is found on a second page of reviews (more than 100)', async () => {
    const { tip } = asked();
    const page = (state: string, login: string, n: number) => Array.from({ length: n }, () => ({ user: { login }, state, submitted_at: '2026-12-24T09:00:00Z' }));
    const calls: string[][] = [];
    const gh = new GhCliClient(async (_c, args) => {
      calls.push(args);
      if (args[1]!.includes('/reviews')) return { stdout: JSON.stringify([page('COMMENTED', 'bob', 100), page('CHANGES_REQUESTED', 'alice', 1)]), exitCode: 0 };
      return { stdout: JSON.stringify({ permission: 'write' }), exitCode: 0 };
    }, 'o/r');
    expect(await objection({ gh, git: bareGit(fresh) }, { pr: 1, change: 'issue-1', tip, config })).toEqual({ why: 'changes', logins: ['alice'] });
    expect(calls[0]).toContain('--paginate');
  });
});

describe('lineStep: one failed read of Git or GitHub', () => {
  it.each([['the default branch', 'heads/main:', 1], ['the change', 'heads/zforge/issue-1:', 7]])('failed fetches of %s do not lose the change', async (_w, ref, n) => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    const run = ended('issue-1');
    gitFails = { [ref]: n };
    await step(run);
    expect(hub.merges).toHaveLength(1);
    expect(slept.length).toBeGreaterThan(0);
  });

  it('one failed fetch while the turn run is taken in does not hold the change', async () => {
    turn();
    gitFails = { 'heads/main:': 1 };
    await step(ended('issue-1', { token: TOKEN1, tip: tipOf('zforge/issue-1'), base: tipOf('main') }));
    expect(hub.merges).toHaveLength(1);
  });

  it('a failed read of the merge methods is tried again', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    ask(1);
    const real = hub.mergeMethods.bind(hub);
    let fail = 1;
    hub.mergeMethods = async () => {
      if (fail-- > 0) throw new Error('502');
      return real();
    };
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(1);
  });

  it('a comment is not lost to one failed read', async () => {
    turn();
    const real = hub.issueComments.bind(hub);
    let calls = 0;
    // 1: the change is taken in. 2: the look for the comment before it is posted.
    hub.issueComments = async (pr) => {
      if (++calls === 2) throw new Error('502');
      return real(pr);
    };
    await step(ended('issue-1', { token: TOKEN1, outcome: 'failure' }));
    expect(hub.told(1).some((b) => b.startsWith('<!-- zforge:line-held '))).toBe(true);
  });
});

describe('lineStep: a lost turn', () => {
  it('is said on the change once; the change keeps its place and gets a turn again', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    const id = ask(1);
    store.state = { turn: { change: 'issue-1', request: id, since: new Date(clock - 7 * 3600_000).toISOString(), token: 'a'.repeat(32), dispatched: true }, entries: { 'issue-1': { request: id, state: 'queued' } } };
    await step(null);
    await step(null);
    const lost = hub.told(1).filter((b) => b.startsWith('<!-- zforge:line-lost '));
    expect(lost).toHaveLength(1);
    expect(lost[0]).toContain('keeps its place');
    expect(dispatched.map(([c]) => c)).toEqual(['issue-1']);
  });

  it('a token that is not one of zforge never reaches the comment', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    const id = ask(1);
    store.state = { turn: { change: 'issue-1', request: id, since: 'x', token: '--> @everyone', dispatched: true }, entries: { 'issue-1': { request: id, state: 'queued' } } };
    await step(null);
    expect(hub.told(1).join('\n')).not.toContain('@everyone');
    expect(hub.told(1).some((b) => b.startsWith('<!-- zforge:line-lost '))).toBe(true);
  });
});

describe('lineStep: the ticket of a merged change', () => {
  const merge = async (id: string): Promise<string[]> => {
    change(id, 1, { 'a.txt': 'a\n' });
    ask(1);
    return step(ended(id));
  };

  it('a GitHub issue is closed after zforge merged', async () => {
    await merge('issue-7');
    expect(hub.merges).toHaveLength(1);
    expect(hub.closed).toEqual([7]);
  });

  it.each([['closed', false], ['open', true]] as const)('left alone when it is %s (a pull request: %s)', async (state, isPr) => {
    hub.issues.set(7, { state, isPr });
    await merge('issue-7');
    expect(hub.merges).toHaveLength(1);
    expect(hub.closed).toEqual([]);
  });

  it('a Jira change closes nothing', async () => {
    await merge('ABC-7');
    expect(hub.merges).toHaveLength(1);
    expect(hub.closed).toEqual([]);
  });

  it('nothing is closed when nothing was merged', async () => {
    hub.refuse = 'no';
    await merge('issue-7');
    expect(hub.closed).toEqual([]);
  });

  it('a failure to close is a log line, in no comment', async () => {
    hub.closeFails = true;
    const log = await merge('issue-7');
    expect(log.join('\n')).toContain('issue #7 could not be closed');
    expect(log.join('\n')).toContain('issue-7: merged');
    expect(hub.told(1).join('\n')).not.toContain('closed');
  });
});

describe('lineStep: who counts', () => {
  const asked = (): void => void change('issue-1', 1, { 'a.txt': 'a\n' });

  it('a stranger, whom GitHub gives the role read, gets no merge', async () => {
    asked();
    hub.say(1, 'mallory', '/zforge merge');
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(0);
  });

  it("a bot's `/zforge merge` counts for nothing, whatever its login looks like and whatever it may do", async () => {
    asked();
    hub.say(1, 'robot', '/zforge merge');
    hub.comments.get(1)!.at(-1)!.bot = true;
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(0);
  });

  it("a stranger's copy of zforge's marker does not stop zforge's own comment", async () => {
    asked();
    ask(1);
    const tip = tipOf('zforge/issue-1');
    hub.refuse = 'no';
    hub.say(1, 'mallory', `<!-- zforge:line-refused ${tip} ${hub.comments.get(1)![0]!.id} -->\nforged`);
    await step(ended('issue-1'));
    expect(hub.told(1).filter((b) => b.startsWith('<!-- zforge:line-refused '))).toHaveLength(1);
  });
});

describe('gitLineStore and lineWanted with a failing connection', () => {
  const identity = { name: 'zforge-bot', email: 'f@x' };
  const made = (): LineStore => gitLineStore(flaky(bareGit(fresh, identity)), () => {}, async (ms) => void slept.push(ms));
  const state: LineState = { turn: null, entries: { 'issue-1': { request: 1, state: 'queued' } } };

  it.each(['ls-remote', 'fetch', 'push'])('a %s that fails once is tried again', async (verb) => {
    await made().save(state, null);
    const at = (await made().load()).at;
    gitFails = { [verb]: 1 };
    const s = made();
    expect((await s.load()).state).toEqual(state);
    expect(await s.save({ turn: null, entries: {} }, at)).toBe(true);
    expect(slept.length).toBeGreaterThan(0);
    expect((await made().load()).state.entries).toEqual({});
  });

  it('a push that never gets through rejects, and writes nothing', async () => {
    gitFails = { push: 99 };
    await expect(made().save(state, null)).rejects.toThrow(/could not be pushed/);
    expect((await made().load()).at).toBeNull();
  });

  it('a lost lease is not retried as a network failure', async () => {
    await made().save(state, null);
    slept.length = 0;
    expect(await made().save({ turn: null, entries: {} }, null)).toBe(false);
    expect(slept).toEqual([]);
  });
});

describe('gitLineStore', () => {
  it('keeps line.json in refs/zforge/line and saves only over what it read', async () => {
    const store = gitLineStore(bareGit(fresh, { name: 'zforge-bot', email: 'f@x' }), () => {});
    const first = await store.load();
    expect(first).toEqual({ state: { turn: null, entries: {} }, at: null });
    const s: LineState = { turn: null, entries: { 'issue-1': { request: 5, state: 'queued' } } };
    expect(await store.save(s, first.at)).toBe(true);
    const second = await store.load();
    expect(second.state).toEqual(s);
    expect(run(['ls-tree', '--name-only', 'refs/zforge/line'], origin)).toBe('line.json');
    expect(await store.save({ turn: null, entries: {} }, second.at)).toBe(true);
    expect(await store.save(s, second.at)).toBe(false);
    expect(await store.save(s, null)).toBe(false);
  });

  it('a file that cannot be parsed counts as empty, with a warning', async () => {
    writeFileSync(join(dir, 'bad'), '{');
    const blob = run(['hash-object', '-w', join(dir, 'bad')]);
    const tree = execFileSync('git', ['mktree'], { cwd: work, env: env(), input: `100644 blob ${blob}\tline.json\n`, encoding: 'utf8' }).trim();
    run(['push', '-q', 'origin', `${run(['commit-tree', tree, '-m', 'x'])}:refs/zforge/line`]);
    const warned: string[] = [];
    const loaded = await gitLineStore(bareGit(fresh), (m) => warned.push(m)).load();
    expect(loaded.state).toEqual({ turn: null, entries: {} });
    expect(loaded.at).toMatch(/^[0-9a-f]{40}$/);
    expect(warned).toHaveLength(1);
  });

  it('an origin that cannot be read rejects', async () => {
    run(['remote', 'set-url', 'origin', join(dir, 'gone.git')], fresh);
    await expect(gitLineStore(bareGit(fresh), () => {}).load()).rejects.toThrow();
  });
});

describe('lineStep: a repair beside an accepted criterion', () => {
  const EV = 'zforge-evidence/issue-1';
  const owed = { id: 'criteria-unverified', severity: 'high', file: 'PR description', title: 'Acceptance criteria without a verdict', body: 'b', status: 'open' };
  const sigOf = (commit: string): Promise<string> => codeSig(async (a) => execFileSync('git', a, { cwd: work, env: env(), encoding: 'utf8' }), commit, 'issue-1');
  const record = async (commit: string, at: string, numbers = [2, 3]): Promise<string> => JSON.stringify({
    round: 1, codeSig: await sigOf(commit), at, depth: 'balanced', restarts: 0, findings: [], bodyOnly: [owed], e2e: { passed: 1, failed: 0 }, green: false, history: [],
    criteria: numbers.map((criterion) => ({ criterion, verdict: 'unverified', evidence: 'needs a phone' })),
  });
  const label = (action: 'labeled' | 'unlabeled', createdAt: string): LabelEvent => ({ label: 'zforge:ai-review-override', actor: 'alice', action, createdAt });
  beforeEach(() => {
    cfg = { ...config, aiReview: { ...config.aiReview, enabled: true } };
  });

  /**
   * A finished change whose criteria a person accepted and asked to merge; then the turn merged main in, changed `files`
   * and reviewed again.
   */
  async function accepted(files: Record<string, string> = { 'test/x.test.ts': 'x2\n' }, o: { numbers?: number[]; inside?: string; person?: boolean } = {}): Promise<void> {
    change('issue-1', 1, { 'src/x.ts': o.inside ?? 'x\n', 'test/x.test.ts': 'x\n', 'README.md': 'r\n', 'test/notes.md': 'n\n', 'test/manual.html': 'm0\n', 'tests/README': 'r0\n', 'e2e/prod.yaml': 'a: 0\n', [`${EV}/spec.md`]: 'spec\n' });
    const built = tipOf('zforge/issue-1');
    onChange('issue-1', { [`${EV}/ai-review.json`]: await record(built, stamp()) });
    hub.overrides = [label('labeled', stamp())];
    ask(1);
    onMain({ 'm.txt': 'm\n' });
    run(['fetch', '-q', 'origin']);
    run(['switch', '-q', '-C', 'zforge/issue-1', 'origin/zforge/issue-1']);
    const before = run(['rev-parse', 'HEAD']);
    run(['merge', '-q', '--no-edit', 'origin/main']);
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    hub.moved('zforge/issue-1', before);
    const repair = onChange('issue-1', files, o.person === true ? 'alice' : BOT);
    onChange('issue-1', { [`${EV}/ai-review.json`]: await record(repair, stamp(), o.numbers) });
  }
  const own = (o: Partial<RunEnd> = {}): RunEnd => ended('issue-1', { accepted: [2, 3], ...o });
  const reason = async (r: RunEnd): Promise<string> => {
    await step(r);
    expect(hub.merges).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('held');
    return hub.told(1).join();
  };
  const unproven = 'zforge did not land this by itself: this run did not test and review this code itself.';

  it('lands a repair of tests and names the criteria and the file', async () => {
    await accepted();
    await step(own());
    expect(hub.merges).toHaveLength(1);
    expect(hub.told(1)).toHaveLength(1);
    expect(hub.told(1)[0]).toContain('test/x.test.ts (2 lines)');
    expect(hub.told(1)[0]).toContain('Nobody checked again: criteria 2 and 3.');
  });

  it.each([
    ['product code', { 'src/x.ts': 'x2\n' }, undefined],
    ['a Markdown file', { 'README.md': 'r2\n' }, undefined],
    ['a document under a test folder', { 'test/notes.md': 'n2\n' }, undefined],
    ['a page for a manual test', { 'test/manual.html': 'm\n' }, undefined],
    ['a README without extension under tests', { 'tests/README': 'r\n' }, undefined],
    ['a config file under e2e', { 'e2e/prod.yaml': 'a: 1\n' }, undefined],
    ['a source file with tests inside', { 'src/x.ts': 'x\nimport.meta.vitest\ny\n' }, 'x\nimport.meta.vitest\n'],
    ['a test and product code', { 'test/x.test.ts': 'x2\n', 'src/x.ts': 'x2\n' }, undefined],
  ] as const)('holds a repair of %s', async (_n, files, inside) => {
    await accepted({ ...files }, inside === undefined ? {} : { inside });
    expect(await reason(own())).toContain('zforge did not land this by itself: a person had accepted a criterion, and the repair touches more than tests.');
  });

  it('holds when the run job found other criteria than the branch records', async () => {
    await accepted();
    expect(await reason(own({ accepted: [2] }))).toContain('zforge did not land this by itself: its AI review left criteria open that no person\'s label covers.');
  });

  it('holds a forged accepted record without the output of the run', async () => {
    await accepted();
    expect(await reason(own({ accepted: [] }))).toContain(unproven);
  });

  it('holds an accepted record for a run that did not verify', async () => {
    await accepted();
    expect(await reason(own({ verified: false }))).toContain(unproven);
  });

  it.each([
    ['the label was taken off', () => hub.overrides.push(label('unlabeled', stamp()))],
    ['the activity list cannot be read', () => (hub.activityDown = true)],
  ])('holds when %s', async (_n, then) => {
    await accepted();
    then();
    await step(own());
    expect(hub.merges).toEqual([]);
  });

  it('holds when a person pushed since the request', async () => {
    await accepted({ 'test/x.test.ts': 'x2\n' }, { person: true });
    await step(own());
    expect(hub.merges).toEqual([]);
  });

  it('holds when the label events cannot be read', async () => {
    await accepted();
    hub.labelEvents = async () => {
      throw new Error('502');
    };
    await step(own());
    expect(hub.merges).toEqual([]);
  });
});

describe('proofNeeded: whether a run should make the missing proof', () => {
  beforeEach(() => {
    cfg = { ...config, aiReview: { ...config.aiReview, enabled: true } };
  });
  /** A finished change that was asked for, then a turn's repair of src/x.ts. */
  function repaired(files: Record<string, string> = { 'src/x.ts': 'x2\n' }, path = 'src/x.ts'): void {
    change('issue-1', 1, { [path]: 'x\n' });
    ask(1);
    onChange('issue-1', files);
  }
  const ask_ = (o: { tier?: Tier; tip?: string; base?: string; accepted?: boolean } = {}) =>
    proofNeeded(
      { gh: hub, git: flaky(bareGit(fresh, { name: 'zforge', email: 'zforge@zforge.invalid' })), sleep: async () => {} },
      { change: 'issue-1', pr: 1, tier: o.tier ?? 'low', tip: o.tip ?? tipOf('zforge/issue-1'), base: o.base ?? tipOf('main'), protectedPaths: PROTECTED_PATHS, config: cfg, url: 'https://github.com/o/r', ...(o.accepted === undefined ? {} : { accepted: o.accepted }) },
    );

  it('with a review that is only accepted: no for a repair of product code', async () => {
    repaired();
    expect(await ask_({ accepted: true })).toBeNull();
  });

  it('with a review that is only accepted: yes for a repair of test code', async () => {
    repaired({ 'test/x.test.ts': 'x2\n' }, 'test/x.test.ts');
    expect((await ask_({ accepted: true }))?.files).toEqual([{ file: 'test/x.test.ts', lines: 2 }]);
  });

  it('yes for a small repair, with its files and the link', async () => {
    repaired();
    const found = await ask_();
    expect(found).toEqual({ files: [{ file: 'src/x.ts', lines: 2 }], compare: expect.stringMatching(/^https:\/\/github\.com\/o\/r\/compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}$/) });
    expect(found!.compare.endsWith(tipOf('zforge/issue-1'))).toBe(true);
  });

  it.each([
    ['the line is off', () => (cfg = { ...cfg, mergeLine: { enabled: false, repairLines: 40 } })],
    ['small repairs are off', () => (cfg = { ...cfg, mergeLine: { enabled: true, repairLines: 0 } })],
    ['the AI review is off', () => (cfg = { ...cfg, aiReview: config.aiReview })],
    ['the request is taken back', () => void ask(1, '/zforge merge off')],
    ['the default branch moved', () => void onMain({ 'm.txt': 'm\n' })],
  ])('no when %s', async (_n, then) => {
    repaired();
    then();
    expect(await ask_()).toBeNull();
  });

  it('rejects when the comments cannot be read', async () => {
    repaired();
    hub.down = true;
    await expect(ask_()).rejects.toThrow('down');
  });

  it('no for a high-risk change', async () => {
    repaired();
    expect(await ask_({ tier: 'high' })).toBeNull();
  });

  it('no for a tip that the branch is no longer on, or a base that main is no longer on', async () => {
    repaired();
    const tip = tipOf('zforge/issue-1');
    expect(await ask_({ base: tip })).toBeNull();
    onChange('issue-1', { 'src/x.ts': 'x3\n' });
    expect(await ask_({ tip })).toBeNull();
  });

  it('no when the branch does not hold the default branch', async () => {
    repaired();
    onMain({ 'm.txt': 'm\n' });
    expect(await ask_()).toBeNull();
  });

  it('no without a repair', async () => {
    change('issue-1', 1, { 'src/x.ts': 'x\n' });
    ask(1);
    expect(await ask_()).toBeNull();
  });

  it('no for a repair that a person must see', async () => {
    repaired({ 'new.ts': 'n\n' });
    expect(await ask_()).toBeNull();
  });

  it('no when the repair cannot be judged', async () => {
    repaired();
    gitFails = { '--attr-source': 99 };
    expect(await ask_()).toBeNull();
  });
});

describe('zforge line', () => {
  const cfg = (extra = ''): string => {
    const p = join(dir, 'zforge.yaml');
    writeFileSync(p, `${readFileSync('test/fixtures/zforge.valid.yaml', 'utf8')}${extra}`);
    return p;
  };
  /** gh as the two commands call it. */
  const gh = async (_c: string, args: string[]) => {
    const path = args[1]!;
    if (path.includes('/issues/1/comments')) return { stdout: JSON.stringify([hub.comments.get(1) ?? []].map((p) => p.map((c) => ({ id: c.id, body: c.body, user: { login: c.login }, created_at: c.at, updated_at: c.at })))), exitCode: 0 };
    if (path.includes('/activity?')) return { stdout: JSON.stringify([(await hub.branchActivity('zforge/issue-1')).map((p) => ({ before: p.before, after: p.after, timestamp: p.at, actor: { login: p.actor } }))]), exitCode: 0 };
    if (path.includes('/permission')) return { stdout: JSON.stringify({ permission: 'write' }), exitCode: 0 };
    return { stdout: '', exitCode: 1 };
  };
  const out: string[] = [];
  const wanted = async (token: string, extra = ''): Promise<string> => {
    out.length = 0;
    const argv = ['--repo', 'o/r', '--pr', '1', '--change', 'issue-1', '--token', token, '--git-dir', fresh, '--config', cfg(extra)];
    expect(await lineWantedCmd(argv, gh, (s) => out.push(s))).toBe(0);
    return out.join('').trim();
  };

  it('wanted: turn only for the change and token that have it, queue for a request that counts', async () => {
    const id = turn();
    const s = gitLineStore(bareGit(fresh, { name: 'zforge-bot', email: 'f@x' }), () => {});
    await s.save(store.state, null);
    expect(await wanted(TOKEN1)).toBe(`turn ${id}`);
    expect(await wanted('f'.repeat(32))).toBe(`queue ${id}`);
    expect(await wanted('')).toBe(`queue ${id}`);
    ask(1, '/zforge merge off');
    expect(await wanted(TOKEN1)).toBe('no off');
    expect(await wanted(TOKEN1, '\nmergeLine:\n  enabled: false\n')).toBe('no disabled');
  });

  it('wanted: a turn whose code differs from the request asks for a verification', async () => {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    const id = ask(1);
    onChange('issue-1', { 'zforge-evidence/issue-1/cost.json': '{}\n' });
    await gitLineStore(bareGit(fresh, { name: 'zforge-bot', email: 'f@x' }), () => {}).save({ turn: { change: 'issue-1', request: id, since: new Date(clock).toISOString(), token: TOKEN1, dispatched: true }, entries: {} }, null);
    expect(await wanted(TOKEN1)).toBe(`turn ${id}`);
    onChange('issue-1', { 'b.txt': 'b\n' });
    expect(await wanted(TOKEN1)).toBe(`turn ${id} verify`);
    expect(await wanted('')).toBe(`queue ${id}`);
  });

  it('proof: prints proof, or the files and the link, and nothing when a read fails', async () => {
    change('issue-1', 1, { 'src/x.ts': 'x\n' });
    ask(1);
    onChange('issue-1', { 'src/x.ts': 'x2\n' });
    const withReview = cfg().replace(/$/, '.review');
    writeFileSync(withReview, readFileSync('test/fixtures/zforge.valid.yaml', 'utf8').replace(/aiReview:\n  enabled: false/, 'aiReview:\n  enabled: true'));
    const argv = ['--repo', 'o/r', '--pr', '1', '--change', 'issue-1', '--tier', 'low', '--git-dir', fresh, '--tip', tipOf('zforge/issue-1'), '--base', tipOf('main'), '--config', withReview];
    const printed = async (more: string[], exec = gh): Promise<string> => {
      out.length = 0;
      expect(await lineProofCmd([...argv, ...more], exec, (s) => out.push(s), async () => {})).toBe(0);
      return out.join('');
    };
    expect(await printed([])).toBe('proof\n');
    const files = await printed(['--files']);
    expect(files.endsWith('}\n')).toBe(true);
    expect(JSON.parse(files)).toEqual({ files: [{ file: 'src/x.ts', lines: 2 }], compare: expect.stringContaining('/o/r/compare/') });
    expect(await printed([], async () => ({ stdout: '', exitCode: 1 }))).toBe('');
    await expect(lineProofCmd([...argv, '--tier', 'none'], gh)).rejects.toThrow(/--tier/);
    await expect(lineProofCmd([...argv, '--tip', 'main'], gh)).rejects.toThrow(/--tip/);
  });

  it.each([['yes', true], ['no', false], ['', false], ['maybe', false]])('step: --limited %j reaches the step', async (value, limited) => {
    turn();
    store.state.entries = { 'issue-1': { request: 100, state: 'queued' } };
    await gitLineStore(bareGit(fresh, { name: 'zforge-bot', email: 'f@x' }), () => {}).save(store.state, null);
    const out: string[] = [];
    const argv = ['--repo', 'o/r', '--default-branch', 'main', '--git-dir', fresh, '--config', cfg(), '--change', 'issue-1', '--token', TOKEN1, '--outcome', 'failure', '--limited', value];
    expect(await lineStepCmd(argv, async (_c, args) => ({ stdout: args[1]!.includes('/permission') ? '{"permission":"write"}' : '', exitCode: args[1]!.includes('/permission') ? 0 : 1 }), (s) => out.push(s), async () => {})).toBe(0);
    expect(out.join('').includes('usage limit')).toBe(limited);
  });

  it('step: a closed pull request that cannot be read fails nothing and writes nothing about it', async () => {
    const argv = ['--repo', 'o/r', '--default-branch', 'main', '--git-dir', fresh, '--config', cfg(), '--closed-merged', 'true', '--closed-pr', '5', '--closed-ref', 'zforge/../x', '--closed-base', 'main', '--closed-head', 'main', '--closed-merge', ''];
    const out: string[] = [];
    expect(await lineStepCmd(argv, gh, (s) => out.push(s), async () => {})).toBe(0);
    expect(out.join('')).toContain('the closed pull request could not be read; nothing is written about it');
  });

  it('step: does nothing with the line off, and refuses bad arguments', async () => {
    const protectedFile = join(dir, 'protected');
    writeFileSync(protectedFile, `${PROTECTED_PATHS.join('\0')}\0`);
    const base = ['--repo', 'o/r', '--default-branch', 'main', '--git-dir', fresh, '--protected-file', protectedFile];
    // Off in the trusted config: a workflow that still has the job changes nothing, whatever it passes.
    out.length = 0;
    const calls: string[][] = [];
    const counted = async (c: string, args: string[]) => (calls.push(args), gh(c, args));
    const done = ['--change', 'issue-1', '--outcome', 'success', '--stage', 'done', '--command', '5'];
    expect(await lineStepCmd([...base, ...done, '--config', cfg('\nmergeLine:\n  enabled: false\n')], counted, (s) => out.push(s))).toBe(0);
    expect(out.join('')).toBe('the merge line is off (mergeLine.enabled: false)\n');
    expect(calls).toEqual([]);
    await expect(lineStepCmd([...base, '--config', cfg(), '--change', 'issue-1', '--outcome', 'success', '--command', 'yes'], gh)).rejects.toThrow(/--command/);
    const s64 = 'a'.repeat(64);
    for (const bad of ['+green', `${s64}+red`, `${s64}+green+green`, `${s64}+accepted:`, `${s64}+accepted:1,`, `${s64}+accepted:1000`, `${s64}+green+accepted:1`, `${s64}+accepted:${Array(21).fill(1).join(',')}`]) await expect(lineStepCmd([...base, '--config', cfg(), '--change', 'issue-1', '--outcome', 'success', '--verified', bad], gh)).rejects.toThrow(/--verified/);
    await expect(lineStepCmd([...base, '--config', cfg(), '--change', 'issue-1', '--outcome', 'done'], gh)).rejects.toThrow(/--outcome/);
    await expect(lineStepCmd([...base, '--config', cfg(), '--change', 'issue-1', '--outcome', 'success', '--tip', 'main'], gh)).rejects.toThrow(/--tip/);
    await expect(lineStepCmd([...base, '--config', cfg(), '--change', '../x', '--outcome', 'success'], gh)).rejects.toThrow(/--change/);
  });
});

describe('a /zforge fix that is still open (W37)', () => {
  /** A trailer-only commit by the bot on issue-1, as the claim and the give-back are. */
  function trailer(line: string): void {
    run(['fetch', '-q', 'origin']);
    run(['switch', '-q', '-C', 'zforge/issue-1', 'origin/zforge/issue-1']);
    const before = run(['rev-parse', 'HEAD']);
    commit({}, `zforge\n\n${line}`);
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    hub.moved('zforge/issue-1', before);
  }
  /** A fix command claimed and then given back with `line`, and after it the merge command. */
  function open(line = 'Zforge-Fix-Unanswered'): number {
    change('issue-1', 1, { 'a.txt': 'a\n' });
    const fix = ask(1, '/zforge fix the page');
    trailer(`Zforge-Command-Handled: fix ${fix}`);
    trailer(`${line}: command ${fix}`);
    return fix;
  }

  it.each(['Zforge-Fix-Unanswered', 'Zforge-Usage-Limit'])('is not merged while the command is given back (%s); the merge is asked again afterwards', async (line) => {
    const fix = open(line);
    const id = ask(1);
    await step(ended('issue-1', { command: id }));
    expect(hub.merges).toEqual([]);
    expect(store.state.entries).toEqual({});
    expect(hub.told(1).join('\n')).toContain('a `/zforge fix` still has points without an answer');
    // Claimed again and answered: the old comment stays answered, a new one counts.
    trailer(`Zforge-Command-Handled: fix ${fix}`);
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
    ask(1);
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(1);
  });

  it('a newer command replaces it, and a used up one no longer counts', async () => {
    open();
    const next = ask(1, '/zforge fix again');
    trailer(`Zforge-Command-Handled: fix ${next}`);
    ask(1);
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(1);
  });

  it('claimed a third time, it is used up', async () => {
    const fix = open();
    trailer(`Zforge-Command-Handled: fix ${fix}`);
    ask(1);
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(1);
  });
});

describe('lineStep: the short road is looked at again before the merge', () => {
  const at = (s: number): string => new Date(Date.parse('2026-12-20T10:00:00Z') + s * 1000).toISOString();
  const labelled = (name: string, s: number) => ({ id: s, label: name, action: 'labeled' as const, actor: 'alice', createdAt: at(s) });
  /** A change built on the short road, finished and asked for; `events`: the labels of its pull request. */
  const asked = (events: unknown[], files: Record<string, string> = { 'a.txt': 'a\n' }): void => {
    change('issue-1', 1, files);
    onChange('issue-1', {});
    run(['commit', '-q', '--allow-empty', '-m', 'zforge: evidence for issue-1 (build)\n\nZforge-Road: short']);
    const before = run(['rev-parse', 'HEAD~1']);
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    hub.moved('zforge/issue-1', before);
    ask(1);
    hub.labelEvents = (async () => events) as never;
  };
  const small = [labelled('zforge:small', 1), labelled('zforge:spec-approved', 2)];
  const held = (): string[] => hub.told(1).filter((b) => b.startsWith('<!-- zforge:line-road '));
  // The short road needs the AI review.
  beforeEach(() => void (config.aiReview.enabled = true));
  afterEach(() => void (config.aiReview.enabled = false));

  it.each([
    ['the line full alone is not believed', false, 0],
    ['a change accepted as built is merged whatever its size', true, 1],
  ])('%s', async (_n, accepted, merges) => {
    change('issue-1', 1, { 'a.txt': 'a\n'.repeat(40) });
    onChange('issue-1', {});
    for (const line of ['short', `stopped ${'c'.repeat(64)}`, 'full']) run(['commit', '-q', '--allow-empty', '-m', `zforge: road for issue-1\n\nZforge-Road: ${line}`]);
    const before = run(['rev-parse', 'HEAD~3']);
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    hub.moved('zforge/issue-1', before);
    ask(1);
    const later = { id: 3, label: 'zforge:plan-approved', action: 'labeled' as const, actor: 'alice', createdAt: '2099-01-01T00:00:00Z' };
    hub.labelEvents = (async () => [...small, ...(accepted ? [later] : [])]) as never;
    if (accepted) await hub.comment(1, `<!-- zforge:road-accepted ${'c'.repeat(64)} -->\nAccepted.`);
    await step(ended('issue-1'));
    expect(hub.merges).toHaveLength(merges);
  });

  it('a change that is still small is merged', async () => {
    asked(small);
    const log = await step(ended('issue-1'));
    expect(hub.merges, log.join()).toHaveLength(1);
  });

  it.each([
    ['the change is high risk', small, { 'src/payments/a.txt': 'a\n' }, true],
    ['the AI review is switched off', small, undefined, false],
    ['the label was added after the spec was approved', [labelled('zforge:spec-approved', 2), labelled('zforge:small', 3)], undefined, true],
  ])('%s: not merged', async (_n, events, files, aiReview) => {
    config.aiReview.enabled = aiReview;
    asked(events, files);
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
    expect(held()).toHaveLength(1);
  });

  it('a label on the ticket counts as one on the pull request', async () => {
    asked([]);
    hub.pulls.get('zforge/issue-1')!.number = 9;
    ask(9);
    hub.labelEvents = (async (n: number) => (n === 1 ? [labelled('zforge:small', 1)] : [labelled('zforge:spec-approved', 2)])) as never;
    const log = await step(ended('issue-1'));
    expect(hub.merges, log.join()).toHaveLength(1);
  });

  it.each([
    ['the label was taken off', [labelled('zforge:spec-approved', 2)], undefined],
    ['the change is too large', small, { 'a.txt': 'a\n'.repeat(40) }],
  ])('%s: not merged, held, and told', async (_n, events, files) => {
    asked(events, files);
    await step(ended('issue-1'));
    expect(hub.merges).toEqual([]);
    expect(store.state.entries['issue-1']).toMatchObject({ state: 'held' });
    expect(held()).toHaveLength(1);
    expect(held()[0]).toContain('no longer fits the short road');
    expect(held()[0]).toContain('/zforge merge');
  });
});

describe('lineStep with numbered files', () => {
  const numbered = (afterDeploy: 'ask' | 'renumber' = 'ask'): void => {
    cfg = { ...config, numberedFiles: [{ files: ['migrations/*.sql'], afterDeploy }] };
  };
  beforeEach(() => numbered());
  const sql = (n: string, name: string): Record<string, string> => ({ [`migrations/${n}_${name}.sql`]: `-- ${name}\n` });
  /** A commit without files on a change's branch, as zforge writes its records; `date`: its committer date. */
  function record(id: string, message: string, date = new Date(clock).toISOString()): string {
    run(['fetch', '-q', 'origin']);
    run(['switch', '-q', '-C', `zforge/${id}`, `origin/zforge/${id}`]);
    const before = run(['rev-parse', 'HEAD']);
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', message], { cwd: work, env: { ...env(), GIT_COMMITTER_DATE: date } });
    run(['push', '-q', 'origin', `zforge/${id}`]);
    hub.moved(`zforge/${id}`, before);
    return before;
  }
  const deploy = (id: string, date?: string): string =>
    record(id, `zforge: deploy for ${id}\n\nZforge-Deploy-Began: ${tipOf(`zforge/${id}`)}`, date);
  /** The turn's run merged main in. */
  function tookMain(id: string): void {
    run(['fetch', '-q', 'origin']);
    run(['switch', '-q', '-C', `zforge/${id}`, `origin/zforge/${id}`]);
    const before = run(['rev-parse', 'HEAD']);
    run(['merge', '-q', '--no-edit', 'origin/main']);
    run(['push', '-q', 'origin', `zforge/${id}`]);
    hub.moved(`zforge/${id}`, before);
  }
  const queued = (id: string, pr: number, files: Record<string, string>): number => {
    change(id, pr, files);
    const request = ask(pr);
    store.state.entries[id] = { request, state: 'queued' };
    return request;
  };
  const merged = (): number[] => hub.merges.map((m) => m.pr);

  it('a number that main has and that was never deployed: not merged, it gets a turn of its own', async () => {
    change('issue-1', 1, sql('017', 'x'));
    ask(1);
    onMain(sql('017', 'y'));
    tookMain('issue-1');
    const log = await step(ended('issue-1'));
    expect(merged()).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('queued');
    expect(dispatched.map((d) => d[0])).toEqual(['issue-1']);
    expect(hub.told(1)).toEqual([]);
    expect(log.join('\n')).toContain('number');
  });

  it('a turn that ends with a number that main has gives its turn up, and the next starts', async () => {
    turn();
    onChange('issue-1', sql('017', 'x'));
    ask(1);
    queued('issue-2', 2, { 'b.txt': 'b\n' });
    onMain(sql('017', 'y'));
    tookMain('issue-1');
    await step(ended('issue-1', { token: TOKEN1 }));
    expect(merged()).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('held');
    expect(dispatched.map((d) => d[0])).toEqual(['issue-2']);
    expect(hub.told(1)).toHaveLength(1);
    expect(hub.told(1)[0]).toContain('gave up its turn');
    expect(hub.told(1)[0]).toContain('free numbers');
    expect(hub.told(1)[0]).toContain('```text\nmigrations/017_x.sql\n```');
    expect(hub.told(1)[0]).toContain('`/zforge update`');
  });

  it.each([['newer', 60_000, 'queued'], ['older', -60_000, 'held']] as const)('a number that another deploy took, its record %s than the turn: %s', async (_, after, state) => {
    change('issue-1', 1, sql('017', 'x'));
    const request = ask(1);
    change('issue-2', 2, sql('017', 'z'));
    deploy('issue-2', new Date(clock + after).toISOString());
    store.state = { turn: { change: 'issue-1', request, since: new Date(clock).toISOString(), token: TOKEN1, dispatched: true }, entries: { 'issue-1': { request, state: 'queued' } } };
    await step(ended('issue-1', { token: TOKEN1 }));
    expect(merged()).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe(state);
    expect(dispatched.map((d) => d[0])).toEqual(state === 'queued' ? ['issue-1'] : []);
  });

  it('a queued change whose number will be replaced anyway holds nobody up', async () => {
    onMain(sql('020', 'm'));
    change('issue-1', 1, sql('021', 'x'));
    ask(1);
    queued('issue-2', 2, sql('017', 'y'));
    tookMain('issue-1');
    await step(ended('issue-1'));
    expect(merged()).toEqual([1]);
  });

  it('nor one whose number another deploy has taken', async () => {
    change('issue-1', 1, sql('018', 'x'));
    ask(1);
    queued('issue-2', 2, sql('017', 'y'));
    change('issue-3', 3, sql('017', 'z'));
    deploy('issue-3');
    await step(ended('issue-1'));
    expect(merged()).toEqual([1]);
  });

  it('another change that renumbered its deployed file during the turn: it stays in the line', async () => {
    cfg = { ...config, numberedFiles: [{ files: ['migrations/*.sql'], afterDeploy: 'renumber' }] };
    change('issue-1', 1, sql('018', 'x'));
    const request = ask(1);
    change('issue-2', 2, sql('017', 'z'));
    deploy('issue-2', new Date(clock - 60_000).toISOString());
    run(['fetch', '-q', 'origin']);
    run(['switch', '-q', '-C', 'zforge/issue-2', 'origin/zforge/issue-2']);
    const before = run(['rev-parse', 'HEAD']);
    run(['mv', 'migrations/017_z.sql', 'migrations/018_z.sql']);
    execFileSync('git', ['commit', '-q', '-am', 'zforge: renumber for issue-2\n\nZforge-Renumbered: {"from":"migrations/017_z.sql","to":"migrations/018_z.sql"}\nZforge-Verified-Code: none'], { cwd: work, env: { ...env(), GIT_COMMITTER_DATE: new Date(clock + 60_000).toISOString() } });
    run(['push', '-q', 'origin', 'zforge/issue-2']);
    hub.moved('zforge/issue-2', before);
    store.state = { turn: { change: 'issue-1', request, since: new Date(clock).toISOString(), token: TOKEN1, dispatched: true }, entries: { 'issue-1': { request, state: 'queued' } } };
    await step(ended('issue-1', { token: TOKEN1 }));
    expect(merged()).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('queued');
  });

  /** issue-1 was deployed with 017, and main has a higher number by now. */
  function deployedAndLate(): void {
    change('issue-1', 1, sql('017', 'x'));
    deploy('issue-1');
    ask(1);
    onMain(sql('018', 'y'));
    tookMain('issue-1');
  }

  it('a deployed file that is late: held with the question, once, and the next change gets the turn', async () => {
    deployedAndLate();
    queued('issue-2', 2, { 'b.txt': 'b\n' });
    store.lose = 1;
    await step(ended('issue-1'));
    expect(merged()).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('held');
    expect(dispatched.map((d) => d[0])).toEqual(['issue-2']);
    expect(hub.told(1)).toHaveLength(1);
    expect(hub.told(1)[0]).toContain('deployed');
    expect(hub.told(1)[0]).toContain('migrations/017_x.sql would become migrations/019_x.sql');
    expect(hub.told(1)[0]).toContain('`/zforge update renumber`');
    // A new merge comment on the same code is answered too.
    store.state.turn = null;
    ask(1);
    await step(ended('issue-1'));
    expect(merged()).toEqual([]);
    expect(hub.told(1)).toHaveLength(2);
  });

  it('where the rule renumbers deployed files nobody is asked: it gets a turn', async () => {
    numbered('renumber');
    deployedAndLate();
    await step(ended('issue-1'));
    expect(merged()).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('queued');
    expect(hub.told(1)).toEqual([]);
  });

  it.each([['a person\'s yes', 'alice', 'merged'], ['a yes of somebody without write access', 'mallory', 'held']] as const)('a deployed file that zforge renamed with %s', async (_, login, outcome) => {
    change('issue-1', 1, sql('017', 'x'));
    deploy('issue-1');
    const yes = hub.say(1, login, '/zforge update renumber');
    onChange('issue-1', { ...sql('019', 'x') });
    run(['rm', '-q', 'migrations/017_x.sql']);
    run(['commit', '-q', '-m', `zforge: renumber for issue-1\n\nZforge-Renumbered: ${JSON.stringify({ from: 'migrations/017_x.sql', to: 'migrations/019_x.sql', by: yes })}\nZforge-Verified-Code: none`]);
    const before = tipOf('zforge/issue-1');
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    hub.moved('zforge/issue-1', before);
    ask(1);
    await step(ended('issue-1'));
    expect(merged()).toEqual(outcome === 'merged' ? [1] : []);
    if (outcome === 'held') {
      expect(store.state.entries['issue-1']!.state).toBe('held');
      expect(hub.told(1).at(-1)).toContain('migrations/017_x.sql is gone');
    }
  });

  it('a deployed file that an agent renamed is not merged', async () => {
    change('issue-1', 1, sql('017', 'x'));
    deploy('issue-1');
    onChange('issue-1', sql('019', 'x'));
    run(['rm', '-q', 'migrations/017_x.sql']);
    run(['commit', '-q', '-m', 'agent']);
    const before = tipOf('zforge/issue-1');
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    hub.moved('zforge/issue-1', before);
    ask(1);
    await step(ended('issue-1'));
    expect(merged()).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('held');
  });

  it('another change that cannot be read: no merge, and a turn is not given again and again', async () => {
    const request = queued('issue-1', 1, sql('017', 'x'));
    change('issue-2', 2, { 'b.txt': 'b\n' });
    gitFails = { 'refs/zforge-numbers/': 100, 'ls-remote': 100 };
    const log = await step(ended('issue-1'));
    expect(merged()).toEqual([]);
    expect(log.join('\n')).toContain('could not be checked or merged');
    store.state = { turn: { change: 'issue-1', request, since: new Date(clock).toISOString(), token: TOKEN1, dispatched: true }, entries: { 'issue-1': { request, state: 'queued' } } };
    await step(ended('issue-1', { token: TOKEN1 }));
    expect(merged()).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('held');
  });

  /** issue-1 (018) is finished; issue-2 (017) waits in the line. */
  function higherFirst(): void {
    change('issue-1', 1, sql('018', 'x'));
    ask(1);
    queued('issue-2', 2, sql('017', 'y'));
  }

  it('a finished change waits for a queued change with a lower number, which gets the turn', async () => {
    higherFirst();
    await step(ended('issue-1'));
    expect(merged()).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('queued');
    expect(dispatched.map((d) => d[0])).toEqual(['issue-2']);
    // Its own turn lands it, and then the higher one is next.
    await step(ended('issue-2', { token: TOKEN1 }));
    expect(merged()).toEqual([2]);
    expect(dispatched.map((d) => d[0])).toEqual(['issue-2', 'issue-1']);
  });

  it('the lower number gets the turn also before an older request', async () => {
    queued('issue-1', 1, sql('018', 'x'));
    queued('issue-2', 2, sql('017', 'y'));
    await step(null);
    expect(dispatched.map((d) => d[0])).toEqual(['issue-2']);
  });

  it.each(['held', 'paused', 'taken out', 'without a counting request', 'in another folder'] as const)('a lower number that is %s holds nobody up', async (what) => {
    higherFirst();
    if (what === 'held') store.state.entries['issue-2']!.state = 'held';
    if (what === 'paused') store.state.entries['issue-2']!.paused = new Date(clock).toISOString();
    if (what === 'taken out') delete store.state.entries['issue-2'];
    if (what === 'without a counting request') ask(2, '/zforge merge off');
    if (what === 'in another folder') cfg = { ...config, numberedFiles: [{ files: ['migrations/*.sql', 'seed/*.sql'], afterDeploy: 'ask' }] };
    if (what === 'in another folder') {
      run(['fetch', '-q', 'origin']);
      run(['switch', '-q', '-C', 'zforge/issue-2', 'origin/zforge/issue-2']);
      mkdirSync(join(work, 'seed'), { recursive: true });
      run(['mv', 'migrations/017_y.sql', 'seed/017_y.sql']);
      run(['commit', '-q', '-m', 'moved']);
      const before = tipOf('zforge/issue-2');
      run(['push', '-q', 'origin', 'zforge/issue-2']);
      hub.moved('zforge/issue-2', before);
      store.state.entries['issue-2'] = { request: ask(2), state: 'queued' };
    }
    await step(ended('issue-1'));
    expect(merged()).toEqual([1]);
  });

  it('a circle over two folders ends: the line\'s order decides', async () => {
    cfg = { ...config, numberedFiles: [{ files: ['migrations/*.sql', 'seed/*.sql'], afterDeploy: 'ask' }] };
    queued('issue-1', 1, { ...sql('018', 'x'), 'seed/001_x.sql': 'x\n' });
    queued('issue-2', 2, { ...sql('017', 'y'), 'seed/002_y.sql': 'y\n' });
    await step(null);
    expect(dispatched.map((d) => d[0])).toEqual(['issue-1']);
    await step(ended('issue-1', { token: TOKEN1 }));
    expect(merged()).toEqual([1]);
  });

  it('a turn whose run stopped for the numbers: held, one comment that points to the question', async () => {
    turn();
    queued('issue-2', 2, { 'b.txt': 'b\n' });
    hub.say(1, BOT, '<!-- zforge:numbers-ask abc -->\nquestion');
    await step(ended('issue-1', { token: TOKEN1, stage: 'await-numbers' }));
    expect(store.state.entries['issue-1']!.state).toBe('held');
    expect(dispatched.map((d) => d[0])).toEqual(['issue-2']);
    expect(hub.told(1)).toHaveLength(2);
    expect(hub.told(1)[1]).toContain('`await-numbers`');
    expect(hub.told(1)[1]).toContain('comment about the numbered files');
  });

  it('a renaming that zforge cannot accept by itself: held, and a new /zforge merge lands it', async () => {
    change('issue-1', 1, sql('017', 'x'));
    ask(1);
    onChange('issue-1', sql('9999', 'x'));
    run(['rm', '-q', 'migrations/017_x.sql']);
    run(['commit', '-q', '-m', 'agent']);
    const before = tipOf('zforge/issue-1');
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    hub.moved('zforge/issue-1', before);
    await step(ended('issue-1', { green: true }));
    expect(merged()).toEqual([]);
    expect(store.state.entries['issue-1']!.state).toBe('held');
    expect(hub.told(1)[0]).toContain('higher than the next free number');
    expect(hub.told(1)[0]).toContain('migrations/9999_x.sql');
    ask(1);
    await step(ended('issue-1'));
    expect(merged()).toEqual([1]);
  });

  it('without the setting the open pull requests are not listed', async () => {
    cfg = config;
    two();
    await step(ended('issue-1'));
    expect(merged()).toEqual([1]);
    expect(hub.listed).toBe(0);
  });
});

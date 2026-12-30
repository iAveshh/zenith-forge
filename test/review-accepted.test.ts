import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { parseFacts } from '../src/cli/stage.js';
import { deriveFacts, type FactsInput } from '../src/gates/facts.js';
import { nextStage } from '../src/gates/gates.js';
import { bareGit, type RunGit } from '../src/git/branch-update.js';
import { ROAD_DIFF_ARGS } from '../src/road/road.js';
import type { BranchPush, IssueComment, LabelEvent, Review } from '../src/github/client.js';
import { codeSig, type Git } from '../src/local/trusted-facts.js';
import { acceptedText, stillAccepted } from '../src/review/accepted.js';
import { fingerprint } from '../src/review/findings.js';
import type { ReviewRecord } from '../src/review/records.js';
import type { CriterionVerdict } from '../src/review/criteria.js';

const BOT = 'github-actions[bot]';
const ID = 'issue-1';
const EV = `zforge-evidence/${ID}`;
const at = (s: number): string => new Date(Date.UTC(2026, 11, 28, 10, 0, 0) + s * 1000).toISOString().replace('.000Z', 'Z');

let dir: string;
let work: string;
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' };
const out = (...args: string[]): string => execFileSync('git', args, { cwd: work, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const run = (...args: string[]): string => out(...args).trim();
const git = (): RunGit => bareGit(join(work, '.git'));
const sig = (commit: string): Promise<string> => {
  const g: Git = async (args) => {
    const r = await git()(args);
    if (r.code !== 0) throw new Error('git failed');
    return r.stdout;
  };
  return codeSig(g, commit, ID);
};
function commit(files: Record<string, string>): string {
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(work, p)), { recursive: true });
    writeFileSync(join(work, p), t);
  }
  run('add', '-A');
  run('commit', '-q', '--allow-empty', '-m', 'c');
  return run('rev-parse', 'HEAD');
}

const unverified = (criterion: number, o: Partial<CriterionVerdict> = {}): CriterionVerdict => ({ criterion, verdict: 'unverified', evidence: 'needs a real phone', ...o });
const met: CriterionVerdict = { criterion: 1, verdict: 'met', evidence: 'ran the test', by: 'test' };
const owed = { id: 'criteria-unverified', severity: 'high' as const, file: 'PR description', title: 'Acceptance criteria without a verdict', body: 'b', status: 'open' as const };
const record = (code: string, s: number, o: Partial<ReviewRecord> = {}): ReviewRecord => ({
  round: 1, codeSig: code, at: at(s), depth: 'balanced', restarts: 0, findings: [], bodyOnly: [owed], e2e: { passed: 1, failed: 0 }, green: false,
  history: [], criteria: [met, unverified(2), unverified(3)], ...o,
});

/** A change as a person saw it, its label, the request, and what zforge made then. */
interface Story {
  /** The commit the label was given on, and the one after zforge's turn. */
  seen: string;
  tip: string;
  rec: ReviewRecord;
  pushes: BranchPush[];
  events: LabelEvent[];
  comments: IssueComment[];
}
const push = (actor: string | null, s: number, before: string, after: string): BranchPush => ({ actor, at: at(s), before, after });
const say = (id: number, login: string, s: number, body: string, o: Partial<IssueComment> = {}): IssueComment => ({ id, login, at: at(s), updatedAt: at(s), body, ...o });
const label = (actor: string, s: number, action: 'labeled' | 'unlabeled' = 'labeled'): LabelEvent => ({ label: 'zforge:ai-review-override', actor, action, createdAt: at(s) });

interface Turn {
  old?: Partial<ReviewRecord>;
  now?: Partial<ReviewRecord>;
  /** Files of zforge's commit after the request. */
  after?: Record<string, string>;
}
async function story(o: Turn = {}): Promise<Story> {
  const start = commit({ 'page.txt': 'one\n' });
  const built = commit({ 'a.txt': 'a\n', [`${EV}/spec.md`]: 'spec\n', [`${EV}/meta.json`]: '{}' });
  const seen = commit({ [`${EV}/ai-review.json`]: JSON.stringify(record(await sig(built), 50, o.old)) });
  const merged = commit(o.after ?? { 'from-main.txt': 'm\n' });
  const rec = record(await sig(merged), 250, o.now);
  const tip = commit({ [`${EV}/ai-review.json`]: JSON.stringify(rec) });
  return {
    seen, tip, rec,
    pushes: [push(BOT, 260, merged, tip), push(BOT, 240, seen, merged), push(BOT, 60, built, seen), push(BOT, 40, start, built)],
    events: [label('alice', 100)],
    comments: [say(10, 'alice', 200, '/zforge merge')],
  };
}

let warned: string[];
let slept: number[];
const people = async (l: string): Promise<boolean> => l === 'alice' || l === 'bob';
const held = (s: Story, o: { pushes?: () => Promise<BranchPush[]>; isPerson?: (l: string) => Promise<boolean>; answered?: ReadonlySet<string> } = {}) =>
  stillAccepted(
    { git: git(), labelEvents: s.events, comments: s.comments, pushes: o.pushes ?? (async () => s.pushes), isPerson: o.isPerson ?? people, sleep: async (ms) => void slept.push(ms), warn: (m) => warned.push(m) },
    { rec: s.rec, answered: o.answered ?? new Set(), tip: s.tip, changeId: ID },
  );

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'accepted-'));
  work = join(dir, 'work');
  mkdirSync(work);
  run('init', '-q', '-b', 'main');
  warned = [];
  slept = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('stillAccepted', () => {
  it('holds for code zforge made after the request, when the same criteria are still unchecked', async () => {
    expect(await held(await story())).toEqual([2, 3]);
    expect(warned).toEqual([]);
    expect(slept).toEqual([]);
  });

  it('holds with fewer unchecked criteria, with a second /zforge merge and with unknown commands', async () => {
    const s = await story({ now: { criteria: [met, { ...met, criterion: 2 }, unverified(3)] } });
    s.comments.push(say(11, 'bob', 270, '/zforge merge'), say(12, 'bob', 280, '/zforge dance'), say(13, 'mallory', 281, '/zforge fix'), say(14, 'alice', 282, '/zforge'));
    expect(await held(s)).toEqual([3]);
  });

  it('is ended by /zforge update renumber after the label, not by a plain update', async () => {
    const s = await story();
    s.comments.push(say(11, 'bob', 270, '/zforge update'), say(12, 'mallory', 271, '/zforge update renumber'));
    expect(await held(s)).toEqual([2, 3]);
    s.comments.push(say(13, 'bob', 280, '/zforge update renumber'));
    expect(await held(s)).toBeNull();
  });

  const breaks: [string, Turn, (s: Story) => void][] = [
    ['another finding is open', { now: { bodyOnly: [owed, { ...owed, id: 'f-1', severity: 'medium' }] } }, () => {}],
    ['a criterion is not met', { now: { criteria: [met, unverified(2), { criterion: 3, verdict: 'not-met', evidence: 'x' }] } }, () => {}],
    ['a criterion has no reason', { now: { criteria: [met, unverified(2), unverified(3, { evidence: ' ' })] } }, () => {}],
    ['a proof failed', { now: { criteria: [met, unverified(2), unverified(3, { proofFailed: true })] } }, () => {}],
    ['there are no criteria', { now: { criteria: undefined } }, () => {}],
    ['nothing is unchecked', { now: { criteria: [met] } }, () => {}],
    ['another criterion is unchecked now', { now: { criteria: [met, unverified(2), unverified(4)] }, old: { criteria: [met, unverified(2), unverified(3)] } }, () => {}],
    ['the criterion was met when the person accepted', { old: { criteria: [met, unverified(2), { ...met, criterion: 3 }] } }, () => {}],
    ['the proof had failed when the person accepted', { old: { criteria: [met, unverified(2), unverified(3, { proofFailed: true })] } }, () => {}],
    ['the accepted record had no reason', { old: { criteria: [met, unverified(2), unverified(3, { evidence: '' })] } }, () => {}],
    ['the accepted record was green', { old: { green: true } }, () => {}],
    ['the accepted record was for other code', { old: { codeSig: 'f'.repeat(64) } }, () => {}],
    ['the record was written after the label', { old: { at: at(101) } }, () => {}],
    ['the spec changed', { after: { [`${EV}/spec.md`]: 'another spec\n' } }, () => {}],
    ['the label is off', {}, (s) => void s.events.push(label('alice', 300, 'unlabeled'))],
    ['there is no label', {}, (s) => void (s.events = [])],
    ['the label is of a person without write access', {}, (s) => void (s.events = [label('mallory', 100)])],
    ['there is no /zforge merge', {}, (s) => void (s.comments = [])],
    ['the /zforge merge came before the label', {}, (s) => void (s.comments = [say(10, 'alice', 90, '/zforge merge')])],
    ['the /zforge merge was edited', {}, (s) => void (s.comments = [say(10, 'alice', 200, '/zforge merge', { updatedAt: at(201) })])],
    ['the /zforge merge is of a bot', {}, (s) => void (s.comments = [say(10, BOT, 200, '/zforge merge', { bot: true })])],
    ['/zforge fix after the label', {}, (s) => void s.comments.push(say(9, 'bob', 150, '/zforge fix the text'))],
    ['/zforge revise after the merge', {}, (s) => void s.comments.push(say(11, 'bob', 270, '/zforge revise'))],
    ['/zforge merge off', {}, (s) => void s.comments.push(say(11, 'bob', 270, '/zforge merge off'))],
    ['/zforge merge off and merge again', {}, (s) => void s.comments.push(say(11, 'bob', 270, '/zforge merge off'), say(12, 'bob', 280, '/zforge merge'))],
    ['/zforge merge off that zforge answered and that was deleted', {}, (s) => void s.comments.push(say(20, BOT, 270, '<!-- zforge:line-off 11 -->\n**This change was taken out of the merge line.**', { bot: true }))],
    ['the code changed between the label and the request', {}, (s) => void (s.comments = [say(10, 'alice', 255, '/zforge merge')])],
    ['a person pushed code after the request', {}, (s) => void (s.pushes[1] = push('carol', 240, s.seen, s.pushes[1]!.after))],
    ['a push is in the second of the label', {}, (s) => void (s.pushes[2] = { ...s.pushes[2]!, at: at(100) })],
    ['a push is in the second of the request', {}, (s) => void (s.pushes[2] = { ...s.pushes[2]!, at: at(200) })],
    ['a push time cannot be read', {}, (s) => void (s.pushes[3] = { ...s.pushes[3]!, at: 'soon' })],
    ['the list does not reach back to the label', {}, (s) => void s.pushes.splice(2)],
  ];
  it.each(breaks)('does not hold when %s', async (_name, turn, change) => {
    const s = await story(turn);
    change(s);
    expect(await held(s)).toBeNull();
  });

  it('does not take a record that is not for the code of the tip', async () => {
    const s = await story();
    s.rec = { ...s.rec, codeSig: 'f'.repeat(64) };
    expect(await held(s)).toBeNull();
  });

  it('only the newest add of the label counts, with the code of that moment', async () => {
    const s = await story();
    s.events = [label('alice', 100), label('alice', 105, 'unlabeled'), label('alice', 245)];
    s.comments.push(say(11, 'alice', 255, '/zforge merge'));
    // At 245 the record of the tip then was still the one of the code before zforge's commit.
    expect(await held(s)).toBeNull();
  });

  it('a person pushing no file after the request changes nothing', async () => {
    const s = await story();
    s.pushes.unshift(push('carol', 270, s.tip, s.tip));
    expect(await held(s)).toEqual([2, 3]);
  });

  it('reads the activity list again while it lags behind, and gives up after 20 seconds', async () => {
    const s = await story();
    let reads = 0;
    expect(await held(s, { pushes: async () => (++reads < 3 ? s.pushes.slice(1) : s.pushes) })).toEqual([2, 3]);
    expect(slept).toEqual([2000, 2000]);
    slept = [];
    expect(await held(s, { pushes: async () => s.pushes.slice(1) })).toBeNull();
    expect(slept.reduce((a, b) => a + b, 0)).toBe(20_000);
    expect(warned).toHaveLength(1);
  });

  it('never rejects: what cannot be read is no acceptance, with a warning', async () => {
    const s = await story();
    const fail = async (): Promise<never> => { throw new Error('down\nsecond line'); };
    expect(await held(s, { pushes: fail })).toBeNull();
    expect(await held(s, { isPerson: fail })).toBeNull();
    expect(await held({ ...s, tip: 'e'.repeat(40) })).toBeNull();
    expect(warned).toHaveLength(3);
    expect(warned[0]).not.toContain('\n');
  });

  it('a change without the label costs no read of the pushes', async () => {
    const s = await story();
    s.events = [];
    expect(await held(s, { pushes: async () => { throw new Error('asked'); } })).toBeNull();
    expect(warned).toEqual([]);
  });

  it('words the criteria', () => {
    expect(acceptedText([3])).toBe('Nobody checked again: criterion 3. A person had accepted that with the label `zforge:ai-review-override`.');
    expect(acceptedText([1, 3, 4])).toContain('criteria 1, 3 and 4.');
  });
});

describe('deriveFacts with what a person accepted', () => {
  const config = { ...loadConfig('test/fixtures/zforge.valid.yaml'), reviewers: ['rev1'] };
  const reviewing = { ...config, aiReview: { ...config.aiReview, enabled: true }, smallTickets: { ...config.smallTickets, enabled: true }, gates: { ...config.gates, low: ['spec' as const] } };

  async function facts(s: Story, o: { reviews?: Review[]; gh?: Record<string, unknown>; road?: FactsInput['road']; tier?: 'low' | 'high'; branch?: boolean } = {}) {
    run('switch', '-q', '--detach', s.tip);
    const gh = {
      reviews: async () => o.reviews ?? [], revocations: async () => [], zforgeComments: async () => [], labelEvents: async () => s.events,
      permission: async (l: string) => ((await people(l)) || l === 'rev1' ? 'write' : 'read'), permissionStrict: async (l: string) => ((await people(l)) || l === 'rev1' ? 'write' : 'read'),
      issueComments: async () => s.comments, branchActivity: async () => s.pushes, ...o.gh,
    };
    return deriveFacts({
      folder: { root: join(work, EV), changeId: ID }, tier: o.tier ?? 'low', config: reviewing, codeVerified: true, code: await sig(s.tip), codeVerifiedAt: at(245),
      review: { gh: gh as never, pr: 1, currentCommits: new Set([s.tip]) }, ...(o.road === undefined ? {} : { road: o.road }),
      ...(o.branch === false ? {} : { branch: { git: git(), tip: s.tip, sleep: async () => {}, warn: (m: string) => warned.push(m) } }),
    });
  }
  const stageOf = (f: Awaited<ReturnType<typeof facts>>, approvals: Parameters<typeof nextStage>[1] = [], deploy = false) =>
    nextStage(deploy ? ['deploy'] : [], approvals, [BOT], f, 'low', 'label');

  it('says accepted, and the change goes on as with the label', async () => {
    const f = await facts(await story());
    expect(f.aiReview).toMatchObject({ green: false, overridden: true, accepted: { criteria: [2, 3], at: at(250) } });
    expect(parseFacts(JSON.stringify({ ...f, verified: true, built: true, specDrafted: true, planDrafted: true })).aiReview?.accepted).toEqual({ criteria: [2, 3], at: at(250) });
    expect(stageOf({ ...f, specDrafted: true, planDrafted: true, built: true, verified: true })).toBe('done');
  });

  it('an answer given after the record is reviewed first, then the acceptance holds again', async () => {
    const q = { id: 'd1', severity: 'decision' as const, file: 'PR description', title: 'Which?', body: 'b', status: 'open' as const };
    const s = await story({ now: { bodyOnly: [owed, q] } });
    const answer = (sec: number): void => writeFileSync(join(work, EV, 'ai-review-decisions.json'), JSON.stringify({ d1: { login: 'alice', at: at(sec), text: 'b) change it', fingerprint: fingerprint(q) } }));
    const done = { specDrafted: true, planDrafted: true, built: true, verified: true };
    answer(260);
    const newer = await facts(s);
    expect(newer.aiReview).toMatchObject({ overridden: false, repliesNewer: true });
    expect(newer.aiReview?.accepted).toBeUndefined();
    expect(stageOf({ ...newer, ...done })).toBe('ai-review');
    // The review that read the answer is newer than it.
    answer(249);
    const f = await facts(s);
    expect(f.aiReview).toMatchObject({ overridden: true, accepted: { criteria: [2, 3] } });
    expect(stageOf({ ...f, ...done })).toBe('done');
  });

  it('asks a person as before without it: no branch to read, no list of pushes, no comments', async () => {
    const s = await story();
    for (const o of [{ branch: false }, { gh: { branchActivity: undefined } }, { gh: { issueComments: undefined } }]) {
      const f = await facts(s, o);
      expect(f.aiReview?.overridden, JSON.stringify(o)).toBe(false);
      expect(f.aiReview?.accepted).toBeUndefined();
      expect(stageOf({ ...f, specDrafted: true, planDrafted: true, built: true, verified: true })).toBe('await-ai-review-help');
    }
  });

  it('an approval must be newer than the new record, of a deploy and of a reviewer', async () => {
    const s = await story();
    const review = (sec: number): Review => ({ login: 'rev1', state: 'APPROVED', submittedAt: at(sec), commitId: s.tip });
    const done = { specDrafted: true, planDrafted: true, built: true, verified: true };
    const old = await facts(s, { reviews: [review(249)] });
    expect(old.reviewApproved).toBe(false);
    expect((await facts(s, { reviews: [review(251)] })).reviewApproved).toBe(true);
    expect(stageOf({ ...old, ...done }, [{ gate: 'deploy', actor: 'alice', at: at(249) }], true)).toBe('await-deploy-approval');
    expect(stageOf({ ...old, ...done }, [{ gate: 'deploy', actor: 'alice', at: at(251) }], true)).toBe('deploy');
  });

  it('does not count on the short road', async () => {
    const s = await story();
    s.events.push({ label: 'zforge:small', actor: 'alice', action: 'labeled', createdAt: at(5) });
    const f = await facts(s, { road: { lines: ['short'], diff: out(...ROAD_DIFF_ARGS, `${s.tip}~4`, s.tip), planned: false, pr: 1,
      gh: { labelEvents: async () => s.events, permissionStrict: async () => 'write', issueComments: async () => s.comments },
    } });
    expect(f.road).toMatchObject({ road: 'short' });
    expect(f.aiReview?.overridden).toBe(false);
    expect(f.aiReview?.accepted).toBeUndefined();
  });

  it('a label added after the record counts as before, without the word accepted', async () => {
    const s = await story();
    s.events = [label('alice', 300)];
    const f = await facts(s);
    expect(f.aiReview?.overridden).toBe(true);
    expect(f.aiReview?.accepted).toBeUndefined();
  });
});

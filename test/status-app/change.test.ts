import { deployNote, verifyNote } from '../../src/cli/stop-notes.js';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GithubReadError, type ReadClient } from '../../src/status-app/github.js';
import { costOf, costRecordOf, readChange, readChangeAndText, readConfig, spendOf, type ChangeView, type PullSummary } from '../../src/status-app/change.js';
import { limitComment } from '../../src/harness/usage-limit.js';
import { signed } from '../../src/github/signature.js';
import { lostTurnComment, reviewComment } from '../../src/line/comments.js';
import { ConfigError } from '../../src/config/load.js';
import { factsFromCommits, parseCommits, verifiedCodeOf } from '../../src/status-app/trailers.js';
import type { ZforgeConfig } from '../../src/config/schema.js';

const REPO = 'iAveshh/zforge-trial-pastebin';
const DIR = 'test/fixtures/status-app';
const HEAD16 = 'f3393a6293cc67c2c58a8e7aad2002d95b61428a';
/** The latest run a person triggered on zforge/issue-15 (the newer ones are empty bot-push runs). */
const RUN16 = 49399023789;
const RUNS16 = '/actions/workflows/zforge.yml/runs?branch=zforge%2Fissue-15&per_page=20';

/** Fixture file name of an API path: the repository prefix dropped, every other run of odd characters made `_`. */
const fixtureName = (path: string): string =>
  path.replace(`/repos/${REPO}/`, '').replace(/[^A-Za-z0-9.-]+/g, '_') + '.json';

const recorded = (path: string): unknown => JSON.parse(readFileSync(`${DIR}/${fixtureName(path)}`, 'utf8'));

type Override = unknown | 403 | 404;

/** A ReadClient serving the recorded fixtures by path; `over` replaces a path's answer (404 = not found). */
function fake(over: Record<string, Override> = {}): ReadClient & { paths: string[] } {
  const paths: string[] = [];
  const serve = (path: string): unknown => {
    paths.push(path);
    const short = path.replace(`/repos/${REPO}`, '');
    if (short in over) {
      if (over[short] === 404 || over[short] === 403) throw new GithubReadError(over[short] as number, `${over[short]} ${short}`);
      return over[short];
    }
    if (!existsSync(`${DIR}/${fixtureName(path)}`)) throw new GithubReadError(404, `404 ${short}`);
    return recorded(path);
  };
  return {
    paths,
    async get<T>(path: string) {
      return { status: 200 as const, data: serve(path) as T, changed: true };
    },
    async getAll<T>(path: string) {
      return serve(path) as T[];
    },
    rateLimited: () => null,
  };
}

const file = (text: string) => ({ type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') });

type RawCommit = { sha: string; commit: { message: string; committer: { date: string } } };
type RawEvent = { event: string; label?: { name: string }; created_at: string };
type RawRun = { run_started_at?: string; id: number; status: string; conclusion: string | null; updated_at: string; triggering_actor: { login: string } };

const commits16 = recorded(`/repos/${REPO}/pulls/16/commits`) as RawCommit[];
const events16 = recorded(`/repos/${REPO}/issues/16/events`) as RawEvent[];
const runs16 = recorded(`/repos/${REPO}/actions/workflows/zforge.yml/runs?branch=zforge%2Fissue-15&per_page=20`) as {
  workflow_runs: RawRun[];
};
const pr16 = recorded(`/repos/${REPO}/pulls/16`) as PullSummary;
/** PR 16 as it was before it merged. */
const open16: PullSummary = { ...pr16, state: 'open', merged_at: null };

/** PR 16's commits up to and including the one whose sha starts with `upTo`. */
const upTo = (sha: string): RawCommit[] => commits16.slice(0, commits16.findIndex((c) => c.sha.startsWith(sha)) + 1);
/** Label events before `iso` (the approvals a person had given by then). */
const eventsBefore = (iso: string): RawEvent[] => events16.filter((e) => Date.parse(e.created_at) < Date.parse(iso));
const humanRun = runs16.workflow_runs.find((r) => r.id === RUN16)!;
const runsWith = (patch: Partial<RawRun>) => ({ ...runs16, workflow_runs: [{ ...humanRun, ...patch }] });
const RUN_OK = runsWith({ conclusion: 'success' });

/**
 * The recorded zforge.yaml, with the AI reviewer off: these cards were recorded without it. (The recording has no
 * aiReview key and a claude-code agent, so it reads as on since 2026-12-19; see readConfig below.)
 */
async function config(patch: (c: ZforgeConfig) => ZforgeConfig = (c) => c): Promise<ZforgeConfig> {
  const c = await readConfig(fake(), REPO, 'goshujin');
  return patch({ ...c, aiReview: { ...c.aiReview, enabled: false } });
}

/** PR 16, still open, cut back to the commit `sha`: head moves there, so no evidence file is found at it. */
async function at(sha: string, extra: Record<string, Override> = {}, cfg?: ZforgeConfig) {
  const cs = upTo(sha);
  const last = cs[cs.length - 1];
  const pr = { ...open16, head: { ...pr16.head, sha: last.sha } };
  const over = {
    '/pulls/16/commits': cs,
    '/issues/16/events': eventsBefore(last.commit.committer.date),
    [RUNS16]: RUN_OK,
    ...extra,
  };
  return readChange(fake(over), REPO, pr, cfg ?? (await config()));
}

describe('trailers', () => {
  it('parses evidence commits, oldest first, with changed files and the verified code', () => {
    const cs = parseCommits(commits16);
    expect(cs).toHaveLength(8);
    expect(cs[0]).toEqual({
      sha: commits16[0].sha,
      at: '2026-12-14T21:27:38Z',
      subject: 'zforge: evidence for issue-15 (draft-spec)',
      changed: ['checkpoints.json', 'cost.json', 'meta.json', 'spec.md'],
      verifiedCode: null,
      verifiedTrailer: true,
      localRun: false,
    });
    expect(cs[2]).toMatchObject({ subject: 'test: cover formatSize for 0 and 1 byte sizes', changed: [], verifiedCode: null });
    expect(cs[5].verifiedCode).toBe('dc90ef6637daf79509648d9c608b4aa1924e3ec88a43ae86489c40e2d3e64a76');
  });

  it('reads the verified trailer exactly as the workflow does', () => {
    const msg = (line: string) => [{ sha: 'b'.repeat(40), commit: { message: `zforge: evidence for x (verify)\n\n${line}`, committer: { date: '2026-12-14T21:00:00Z' } } }];
    const hex = 'c'.repeat(64);
    expect(parseCommits(msg(`Zforge-Verified-Code: ${hex}`))[0]).toMatchObject({ verifiedCode: hex, verifiedTrailer: true });
    expect(parseCommits(msg(`Zforge-Verified-Code: ${hex} `))[0]).toMatchObject({ verifiedCode: null, verifiedTrailer: true });
    expect(parseCommits(msg(`Zforge-Verified-Code:${hex}`))[0]).toMatchObject({ verifiedCode: null, verifiedTrailer: false });
  });

  it('marks a local run\'s evidence commit by its Zforge-Local-Run line', () => {
    const msg = (body: string) => [{ sha: 'b'.repeat(40), commit: { message: `zforge: evidence for x (build)\n\n${body}`, committer: { date: '2026-12-14T21:00:00Z' } } }];
    expect(parseCommits(msg('Zforge-Evidence-Changed: test-output.txt\nZforge-Local-Run: claude-code 2.1.0'))[0].localRun).toBe(true);
    expect(parseCommits(msg('Zforge-Evidence-Changed: test-output.txt'))[0].localRun).toBe(false);
    expect(parseCommits(msg('Zforge-Local-Run:claude-code 2.1.0'))[0].localRun).toBe(false);
    expect(parseCommits(msg(' Zforge-Local-Run: claude-code 2.1.0'))[0].localRun).toBe(false);
    expect(parseCommits(msg('Zforge-Local-Run: claude-code 2.1.0\nZforge-Verified-Code: none'))[0].localRun).toBe(false);
  });

  it('dates verification from the oldest commit of the newest run carrying the same code', () => {
    const facts = factsFromCommits(parseCommits(commits16), { success: true });
    expect(facts).toMatchObject({
      specDrafted: true,
      planDrafted: true,
      built: true,
      verified: true,
      deployed: true,
      specUpdatedAt: '2026-12-14T21:27:38Z',
      planUpdatedAt: '2026-12-14T21:31:33Z',
      deployUpdatedAt: '2026-12-14T21:35:56Z',
    });
    expect(factsFromCommits([], null)).toMatchObject({ specDrafted: false, verified: false, deployed: false });
  });
});

describe('readChange', () => {
  it('after draft-spec only: waiting on spec approval since the spec commit', async () => {
    const v = await at('81953e3');
    expect(v).toMatchObject({ stage: 'await-spec-approval', status: 'waiting', waitingSince: '2026-12-14T21:27:38Z' });
  });

  it('a question that needs an answer holds the change, whatever label is on; under standard 2 it goes on', async () => {
    const head = upTo('81953e3').at(-1)!.sha;
    const spec = '# T\n\n## Open questions\n- **Needs an answer:** which system?\n';
    const read = (docStandard: number) => at('81953e3', {
      '/issues/16/events': events16,
      [`/contents/zforge-evidence/issue-15/meta.json?ref=${head}`]: file(JSON.stringify({ tier: 'medium', docStandard })),
      [`/contents/zforge-evidence/issue-15/spec.md?ref=${head}`]: file(spec),
    });
    const held = await read(3);
    expect(held).toMatchObject({ stage: 'await-spec-answer', status: 'waiting', waitingSince: '2026-12-14T21:27:38Z' });
    expect(held.current.kind).toBe('waiting');
    expect(held.timeline.find((r) => r.row === 'spec')).toMatchObject({ state: 'current' });
    expect((await read(2)).stage).not.toBe('await-spec-answer');
  });

  it('a spec approval older than a redraft is stale', async () => {
    const spec = events16.find((e) => e.label?.name === 'zforge:spec-approved')!;
    const early = { ...spec, created_at: '2026-12-14T21:27:00Z' };
    expect(early.label?.name).toBe('zforge:spec-approved');
    const v = await at('81953e3', { '/issues/16/events': [early] });
    expect(v.stage).toBe('await-spec-approval');
  });

  it('build evidence without a verified trailer is not verified', async () => {
    const v = await at('0aa1ec8');
    expect(v.stage).toBe('verify');
    expect(v.status).toBe('agent');
    expect(v.waitingSince).toBeNull();
  });

  it('verified, label mode, no deploy label: waiting on deploy approval since the marker comment', async () => {
    const v = await at('3e463c0');
    expect(v).toMatchObject({ stage: 'await-deploy-approval', status: 'waiting', waitingSince: '2026-12-14T21:36:05Z' });
  });

  it('full PR 16: deployed, tests passed, APPROVE, cost 0.061828', async () => {
    const v = await readChange(fake(), REPO, pr16, await config());
    expect(v).toMatchObject({
      pr: 16,
      status: 'done',
      id: 'issue-15',
      title: 'Show sensible file sizes for empty and one-byte pastes',
      url: 'https://github.com/iAveshh/zforge-trial-pastebin/pull/16',
      issue: 15,
      issueAuthor: 'iAveshh',
      stage: 'done',
      tests: 'passed',
      verdict: 'APPROVE',
      costUsd: 0.061828,
      deployed: true,
      tier: 'medium',
      branch: 'zforge/issue-15',
      updatedAt: '2026-12-14T21:43:16Z',
    });
  });

  it('full PR 11: the latest pre-done verdict counts and its cost is read', async () => {
    const pr11 = recorded(`/repos/${REPO}/pulls/11`) as PullSummary;
    const v = await readChange(fake(), REPO, pr11, await config());
    expect(v).toMatchObject({ pr: 11, id: 'issue-9', issue: 9, stage: 'done', verdict: 'APPROVE', costUsd: 0.143095, tests: 'passed' });
  });

  it('a code commit after verification makes it unverified again', async () => {
    const code = { ...commits16[2], sha: 'a'.repeat(40), commit: { ...commits16[2].commit, committer: { date: '2026-12-14T21:40:00Z' } } };
    const v = await readChange(fake({ '/pulls/16/commits': [...commits16, code] }), REPO, pr16, await config());
    expect(v.stage).toBe('verify');
  });

  it('environment mode with a pending deployment is waiting on a person', async () => {
    const cfg = await config((c) => ({ ...c, deploy: { ...c.deploy, approval: 'environment' } }));
    const waiting = runsWith({ status: 'waiting', conclusion: null, updated_at: '2026-12-14T21:36:30Z' });
    const v = await at('3e463c0', { [RUNS16]: waiting }, cfg);
    expect(v).toMatchObject({ stage: 'pending-deployment', status: 'waiting', waitingSince: '2026-12-14T21:36:30Z' });
  });

  it('an earlier run that still waits for the deploy counts behind a newer run that skipped its own (T9)', async () => {
    const cfg = await config((c) => ({ ...c, deploy: { ...c.deploy, approval: 'environment' } }));
    const older = { ...humanRun, status: 'waiting', conclusion: null, updated_at: '2026-12-14T21:36:30Z' };
    const runs = { ...runs16, workflow_runs: [{ ...humanRun, id: RUN16 + 1, conclusion: 'success' }, older] };
    const v = await at('3e463c0', { [RUNS16]: runs, [`/actions/runs/${RUN16}/pending_deployments`]: [{}] }, cfg);
    expect(v).toMatchObject({ stage: 'pending-deployment', status: 'waiting', waitingSince: '2026-12-14T21:36:30Z' });
  });

  it('an older waiting run counts only while the change is at deploy (T9)', async () => {
    const cfg = await config((c) => ({ ...c, deploy: { ...c.deploy, approval: 'environment' } }));
    const older = { ...humanRun, status: 'waiting', conclusion: null };
    const runs = { ...runs16, workflow_runs: [{ ...humanRun, id: RUN16 + 1, conclusion: 'success' }, older] };
    const v = await at('81953e3', { [RUNS16]: runs, [`/actions/runs/${RUN16}/pending_deployments`]: [{}] }, cfg);
    expect(v).toMatchObject({ stage: 'await-spec-approval' });
  });

  it('a waiting run with no pending deployment falls back to the stage', async () => {
    const cfg = await config((c) => ({ ...c, deploy: { ...c.deploy, approval: 'environment' } }));
    const waiting = runsWith({ status: 'waiting', conclusion: null });
    const v = await at('3e463c0', {
      [RUNS16]: waiting,
      [`/actions/runs/${RUN16}/pending_deployments`]: [],
    }, cfg);
    expect(v).toMatchObject({ stage: 'deploy', status: 'agent' });
  });

  it('a pending_deployments read refused with 403 or 404 falls back to the stage', async () => {
    const cfg = await config((c) => ({ ...c, deploy: { ...c.deploy, approval: 'environment' } }));
    const waiting = runsWith({ status: 'waiting', conclusion: null });
    for (const status of [403, 404] as const) {
      const v = await at('3e463c0', { [RUNS16]: waiting, [`/actions/runs/${RUN16}/pending_deployments`]: status }, cfg);
      expect(v).toMatchObject({ stage: 'deploy', status: 'agent' });
    }
  });

  it('a workflow runs list refused with 403 or 404 falls back to the stage', async () => {
    for (const status of [403, 404] as const) {
      const v = await at('81953e3', { [RUNS16]: status });
      expect(v).toMatchObject({ stage: 'await-spec-approval', status: 'waiting' });
    }
  });

  it('a change waiting on plan approval while a human run is in progress has no waiting time', async () => {
    const v = await at('fbd993c', { [RUNS16]: runsWith({ status: 'in_progress', conclusion: null }) });
    expect(v).toMatchObject({ stage: 'await-plan-approval', status: 'agent', waitingSince: null });
  });

  it('a running workflow shows the agent at work', async () => {
    const v = await at('81953e3', {
      [RUNS16]: runsWith({ status: 'in_progress', conclusion: null }),
    });
    expect(v).toMatchObject({ stage: 'await-spec-approval', status: 'agent' });
  });

  it('a human-triggered failed run newer than the last commit shows failed', async () => {
    const failed = runsWith({ conclusion: 'failure', updated_at: '2026-12-14T21:30:00Z' });
    expect((await at('81953e3', { [RUNS16]: failed })).status).toBe('failed');
    // The same failure before a newer commit is history, not the current state.
    const older = await at('81953e3', { [RUNS16]: runsWith({ conclusion: 'failure', updated_at: '2026-12-14T21:20:00Z' }) });
    expect(older.status).toBe('waiting');
  });

  it('a run that failed at a usage limit shows paused, with what the comment says, not failed', async () => {
    const failed = runsWith({ conclusion: 'failure', run_started_at: '2026-12-14T21:25:00Z', updated_at: '2026-12-14T21:30:00Z' });
    const body = limitComment({ limit: { name: '5-hour', resets: '3:20am (UTC)' }, licence: true, stage: 'draft-spec', pr: 16, runId: String(RUN16), runUrl: 'u' });
    const by = (login: string, text = body) => ({ [RUNS16]: failed, '/issues/16/comments': [{ id: 1, body: text, created_at: '2026-12-14T21:29:00Z', user: { login } }] });
    const v = await at('81953e3', by('github-actions[bot]'));
    expect(v).toMatchObject({ status: 'limited', current: { kind: 'limited', since: '2026-12-14T21:29:00Z' }, limit: { name: '5-hour', resets: '3:20am (UTC)' }, waitingSince: null });
    const other = await at('81953e3', by('mallory'));
    expect(other.status).toBe('failed');
    expect('limit' in other).toBe(false);
  });

  it('the stops of a verify that was not recorded and of a failed deploy show failed after a pause, old and new wording', async () => {
    const failed = runsWith({ conclusion: 'failure', run_started_at: '2026-12-14T21:25:00Z', updated_at: '2026-12-14T21:30:00Z' });
    const pause = limitComment({ limit: { name: '5-hour', resets: null }, licence: true, stage: 'draft-spec', pr: 16, runId: String(RUN16), runUrl: 'u' });
    const bot = (id: number, body: string, created_at: string) => ({ id, body, created_at, user: { login: 'github-actions[bot]' } });
    const stops = [
      signed(verifyNote({ id: 'issue-16', why: 'x', defaultBranch: 'main', verifiedOnce: false, secrets: [] })),
      signed(deployNote({ id: 'issue-16', record: { success: false, exitCode: 1 }, secrets: [] })),
      'Zforge stopped: the verification of stage verify was not recorded: x.',
      'Zforge: the deploy failed (exit 1); see zforge-evidence/issue-16/deploy.json.',
    ];
    for (const body of stops) {
      const comments = [bot(1, pause, '2026-12-14T21:29:00Z'), bot(2, body, '2026-12-14T21:45:00Z')];
      expect((await at('81953e3', { [RUNS16]: failed, '/issues/16/comments': comments })).status, body).toBe('failed');
    }
  });

  it("with an App, its comment says the run paused, but it cannot revoke an approval", async () => {
    const cfg = await config((c) => ({ ...c, github: { app: { enabled: true, slug: 'zforge-acme', clientId: 'Iv23liabc', botId: 4242 } } }));
    const user = { login: 'zforge-acme[bot]', id: 4242 };
    const failed = runsWith({ conclusion: 'failure', run_started_at: '2026-12-14T21:25:00Z', updated_at: '2026-12-14T21:30:00Z' });
    const body = limitComment({ limit: { name: '5-hour', resets: null }, licence: true, stage: 'draft-spec', pr: 16, runId: String(RUN16), runUrl: 'u' });
    const comments = [{ id: 1, body, created_at: '2026-12-14T21:29:00Z', user }];
    expect((await at('81953e3', { [RUNS16]: failed, '/issues/16/comments': comments }, cfg)).status).toBe('limited');
    expect((await at('81953e3', { [RUNS16]: failed, '/issues/16/comments': comments })).status).toBe('failed');
    const revoke = { body: '<!-- zforge:revoke-approvals -->', created_at: '2026-12-14T21:37:30Z', user };
    const recordedComments = recorded(`/repos/${REPO}/issues/16/comments`) as unknown[];
    expect((await at('3e463c0', { '/issues/16/events': events16, '/issues/16/comments': [...recordedComments, revoke] }, cfg)).stage).toBe('deploy');
  });

  it('a /zforge run is not in the run list: the comments say what happened after a pause', async () => {
    const newest = Date.parse(parseCommits(upTo('81953e3')).at(-1)!.at);
    const after = (min: number) => new Date(newest + min * 60_000).toISOString();
    const stop = limitComment({ limit: { name: 'weekly', resets: null }, licence: true, stage: 'draft-spec', pr: 16, runId: '999', runUrl: 'u' });
    const bot = (body: string, min: number) => ({ id: min, body, created_at: after(min), user: { login: 'github-actions[bot]' } });
    const said = (min: number) => ({ id: min, body: '/zforge', created_at: after(min), user: { login: 'ann' }, author_association: 'OWNER' });
    const read = async (...comments: object[]) =>
      readChange(fake({ '/pulls/16/commits': upTo('81953e3'), '/issues/16/events': eventsBefore(after(0)), [RUNS16]: { workflow_runs: [] }, '/issues/16/comments': comments }), REPO, open16, await config(), Date.parse(after(40)));
    const paused = await read(bot(stop, 10));
    expect(paused).toMatchObject({ status: 'limited', limit: { name: 'weekly', resets: null }, waitingSince: null, current: { kind: 'limited', since: after(10) } });
    const working = await read(bot(stop, 10), said(20));
    expect(working).toMatchObject({ status: 'agent', current: { kind: 'agent-ci', since: after(20) } });
    expect(working.timeline.find((e) => e.state === 'current')!.agent.at(-1)).toMatchObject({ from: after(20), open: true });
    expect('limit' in working).toBe(false);
    const failed = await read(bot(stop, 10), said(20), bot('Zforge run failed at stage draft-spec (iteration 1). See u', 30));
    expect(failed).toMatchObject({ status: 'failed', current: { kind: 'failed', since: after(30) } });
    expect('limit' in failed).toBe(false);
  });

  it('after a pause, a /zforge that left nothing behind reads paused again in the end', async () => {
    const newest = Date.parse(parseCommits(upTo('81953e3')).at(-1)!.at);
    const after = (min: number) => new Date(newest + min * 60_000).toISOString();
    const stop = limitComment({ limit: { name: 'weekly', resets: null }, licence: true, stage: 'draft-spec', pr: 16, runId: '999', runUrl: 'u' });
    const comments = [
      { id: 1, body: stop, created_at: after(10), user: { login: 'github-actions[bot]' } },
      { id: 2, body: '/zforge', created_at: after(20), user: { login: 'ann' }, author_association: 'OWNER' },
    ];
    const skipped = runsWith({ conclusion: 'skipped', run_started_at: after(30), updated_at: after(31) });
    const v = await readChange(fake({ '/pulls/16/commits': upTo('81953e3'), [RUNS16]: skipped, '/issues/16/comments': comments }), REPO, open16, await config(), Date.parse(after(200)));
    expect(v).toMatchObject({ status: 'limited', limit: { name: 'weekly', resets: null }, current: { kind: 'limited', since: after(10) } });
    // At a stage that waits for nobody a later failure comes back in the same way.
    comments.splice(1, 0, { id: 3, body: 'Zforge run failed; see workflow logs.', created_at: after(15), user: { login: 'github-actions[bot]' } });
    const failed = await readChange(fake({ '/pulls/16/commits': upTo('81953e3'), [RUNS16]: skipped, '/issues/16/comments': comments }), REPO, open16, await config(), Date.parse(after(200)));
    expect(failed).toMatchObject({ status: 'failed', current: { kind: 'failed', since: after(15) } });
  });

  it('a change that is done by the facts is not stopped by an old pause', async () => {
    const stop = limitComment({ limit: { name: 'weekly', resets: null }, licence: true, stage: 'verify', pr: 16, runId: '999', runUrl: 'u' });
    // Later than every commit of the recorded change.
    const comments = [{ id: 1, body: stop, created_at: '2026-12-20T00:00:00Z', user: { login: 'github-actions[bot]' } }];
    const v = await readChange(fake({ [RUNS16]: { workflow_runs: [] }, '/issues/16/comments': comments }), REPO, open16, await config());
    expect(v).toMatchObject({ stage: 'done', status: 'done' });
    expect('limit' in v).toBe(false);
  });

  describe('a pause that was resolved', () => {
    /** The plan is drafted (newest commit 21:31:33); the listed run paused and left its comment at `paused`. */
    const day = (hm: string) => `2026-12-14T${hm}:00Z`;
    const bot = (body: string, hm: string) => ({ id: 1, body, created_at: day(hm), user: { login: 'github-actions[bot]' } });
    const said = (hm: string, body = '/zforge') => ({ id: 2, body, created_at: day(hm), user: { login: 'ann' }, author_association: 'OWNER' });
    const stop = limitComment({ limit: { name: 'weekly', resets: null }, licence: true, stage: 'draft-plan', pr: 16, runId: String(RUN16), runUrl: 'u' });
    const listed = (paused: string) => runsWith({ conclusion: 'failure', run_started_at: day('21:25'), updated_at: day(paused) });
    const read = async (paused: string, now: string, ...comments: object[]) => {
      const pr = { ...open16, head: { ...pr16.head, sha: upTo('fbd993c').at(-1)!.sha } };
      const over = { '/pulls/16/commits': upTo('fbd993c'), '/issues/16/events': eventsBefore(day('21:31')), [RUNS16]: listed(paused), '/issues/16/comments': [bot(stop, paused), ...comments] };
      return readChange(fake(over), REPO, pr, await config(), Date.parse(now));
    };
    const normal = { stage: 'await-plan-approval', status: 'waiting', current: { kind: 'waiting' } };

    it('by a commit does not come back with a later /zforge', async () => {
      const v = await read('21:29', '2026-12-15T00:33:00Z', said('21:30'), said('21:33'));
      expect(v).toMatchObject(normal);
      expect('limit' in v).toBe(false);
    });
    it('by a merge conflict after /zforge is not paused again by the listed run', async () => {
      const v = await read('21:34', day('21:40'), said('21:35'), bot('<!-- zforge:conflict-help a b -->\ntext', '21:36'));
      expect(v).toMatchObject(normal);
      expect('limit' in v).toBe(false);
    });
    it('by the plan-ready comment, without a commit', async () => {
      const v = await read('21:34', day('21:40'), said('21:35'), bot('<!-- zforge:plan-ready x -->\ntext', '21:36'));
      expect(v).toMatchObject(normal);
      expect('limit' in v).toBe(false);
    });
    it('is not turned into a failure by the merge line or update-later comments, as main and as now word them', async () => {
      const token = 'a'.repeat(32);
      for (const body of [
        lostTurnComment({ token, changeId: 'issue-1' }),
        reviewComment({ id: 1, tip: 'b'.repeat(40), changeId: 'issue-1', objection: { why: 'approval' } }),
        `<!-- zforge:line-lost ${token} -->\nZforge: the turn of zforge/issue-1 in the merge line was lost (its run did not report back).`,
        '<!-- zforge:line-review b 1 -->\nZforge: zforge/issue-1 was not merged: this change needs the approval of a named reviewer.',
        '<!-- zforge:line-failed 9 -->\nZforge: merging could not be finished (see the workflow logs).',
        signed('<!-- zforge:line-failed 9 -->\n**The merge line\'s job failed: merging could not be finished** (see the workflow logs).'),
        '<!-- zforge:update-later 7 -->\nZforge: main changed the protected files, so zforge/issue-1 was not updated.',
        signed('<!-- zforge:update-later 7 -->\n**`zforge/issue-1` was not updated:** main changed the protected files.'),
      ]) {
        const v = await read('21:34', day('21:40'), { ...bot(body, '21:36'), id: 2 });
        expect(v, body).toMatchObject({ status: 'limited' });
      }
    });
    it('is still paused after the command-failed comment of the same run, with its reset time', async () => {
      const failed = bot('<!-- zforge:command-failed 7 -->\nZforge: the run for the `/zforge fix` (comment 7) failed (see the workflow logs).', '21:34');
      const v = await read('21:34', day('21:40'), said('21:33', '/zforge fix x'), { ...failed, created_at: '2026-12-14T21:34:01Z' });
      expect(v).toMatchObject({ status: 'limited', limit: { name: 'weekly', resets: null }, current: { kind: 'limited', since: day('21:34') } });
    });
    it('gives way to a later failure, and a silent /zforge at the gate then reads waiting', async () => {
      const comments = [said('21:30'), { ...bot('Zforge run failed at stage draft-plan (iteration 1). See u', '21:31'), created_at: '2026-12-14T21:31:34Z' }, said('21:40')];
      expect(await read('21:29', day('21:50'), ...comments)).toMatchObject({ status: 'agent', current: { kind: 'agent-ci', since: day('21:40') } });
      const v = await read('21:29', '2026-12-15T00:33:00Z', ...comments);
      expect(v).toMatchObject(normal);
      expect('limit' in v).toBe(false);
    });
    it('and a later failure is resolved at a gate by a /zforge that had nothing to do', async () => {
      const comments = [bot('<!-- zforge:plan-ready x -->\ntext', '21:35'), said('21:36'), bot('Zforge run failed; see workflow logs.', '21:37')];
      expect(await read('21:34', '2026-12-15T00:33:00Z', ...comments)).toMatchObject({ stage: 'await-plan-approval', status: 'failed' });
      comments.push(said('21:40'));
      expect(await read('21:34', day('21:50'), ...comments)).toMatchObject({ status: 'agent', current: { kind: 'agent-ci', since: day('21:40') } });
      const v = await read('21:34', '2026-12-15T00:40:00Z', ...comments);
      expect(v).toMatchObject(normal);
      expect('limit' in v).toBe(false);
    });
  });

  it('a bot-triggered failed run newer than the last commit is ignored', async () => {
    // Recorded: the newest runs are github-actions[bot] runs that failed at 21:41:27, after every commit (T16).
    expect(runs16.workflow_runs[0]).toMatchObject({ conclusion: 'failure', triggering_actor: { login: 'github-actions[bot]' } });
    const v = await at('81953e3', { [RUNS16]: runs16 });
    expect(v).toMatchObject({ stage: 'await-spec-approval', status: 'waiting' });
  });

  it('a merged change is done whatever its runs say', async () => {
    const v = await readChange(fake({ [RUNS16]: runsWith({ status: 'in_progress', conclusion: null }) }), REPO, pr16, await config());
    expect(v).toMatchObject({ stage: 'done', status: 'done', waitingSince: null });
  });

  it('a revocation comment by the workflow makes older approvals stale', async () => {
    const revoke = (login: string) => ({ body: '<!-- zforge:revoke-approvals -->\nApprovals revoked.', created_at: '2026-12-14T21:37:30Z', user: { login } });
    const comments16 = recorded(`/repos/${REPO}/issues/16/comments`) as unknown[];
    const all = { '/issues/16/events': events16 };
    // Without a revocation, every approval (deploy at 21:37:03) counts: label mode moves on to deploy.
    expect((await at('3e463c0', all)).stage).toBe('deploy');
    const v = await at('3e463c0', { ...all, '/issues/16/comments': [...comments16, revoke('github-actions[bot]')] });
    expect(v).toMatchObject({ stage: 'await-spec-approval', status: 'waiting', waitingSince: '2026-12-14T21:37:30Z' });
    // Only the workflow can revoke: the same comment by a person changes nothing.
    expect((await at('3e463c0', { ...all, '/issues/16/comments': [...comments16, revoke('iAveshh')] })).stage).toBe('deploy');
  });

  it('missing or malformed evidence shows unknown, not an error', async () => {
    const ref = `?ref=${HEAD16}`;
    const v = await readChange(
      fake({
        [`/contents/zforge-evidence/issue-15/cost.json${ref}`]: file('{'),
        [`/contents/zforge-evidence/issue-15/test-result.json${ref}`]: 404,
        [`/contents/zforge-evidence/issue-15/checkpoints.json${ref}`]: file('[{"id":"pre-done","summary":"Looks fine overall"}]'),
        [`/contents/zforge-evidence/issue-15/meta.json${ref}`]: file('{"tier":"enormous"}'),
        [`/contents/zforge-evidence/issue-15/deploy.json${ref}`]: 404,
      }),
      REPO,
      pr16,
      await config(),
    );
    expect(v).toMatchObject({ tests: 'unknown', costUsd: null, verdict: 'see review', tier: 'medium', deployed: null });
  });

  it('a cost.json that says the cost was not reported reads as no cost, not $0', async () => {
    const ref = `?ref=${HEAD16}`;
    const v = await readChange(
      fake({ [`/contents/zforge-evidence/issue-15/cost.json${ref}`]: file('{"costUsd":0,"reported":false}') }),
      REPO,
      pr16,
      await config(),
    );
    expect(v.costUsd).toBeNull();
  });

  it('gives the tokens and spend of cost.json, and none when nothing was reported', async () => {
    const ref = `?ref=${HEAD16}`;
    const read = async (cost: string) => readChange(fake({ [`/contents/zforge-evidence/issue-15/cost.json${ref}`]: file(cost) }), REPO, pr16, await config());
    const run = { stage: 'build', model: null, costUsd: 0.5, billing: 'api', tokens: { input: 1, cacheWrite: 2, cacheRead: 3, output: 4 } };
    const v = await read(JSON.stringify({ costUsd: 0.5, runs: [run] }));
    expect(v.spend?.rows.map((r) => [r.agent, r.newInput.sum, r.cached.sum, r.output.sum, r.costUsd.sum])).toEqual([['Build', 3, 3, 4, 0.5]]);
    // A harness that reports costs and gave none: unknown, not "not reported".
    const lost = await read('{"costUsd":0,"runs":[{"stage":"build","model":null,"costUsd":null}]}');
    expect([lost.spend?.noFigure, lost.costUsd]).toEqual([1, null]);
    for (const none of ['{"costUsd":0,"reported":false,"runs":[{"stage":"build","model":null,"costUsd":null}]}', '{"costUsd":"x"}']) {
      const n = await read(none);
      expect([n.spend, n.costUsd], none).toEqual([null, null]);
    }
  });

  it('reads a verdict after "Reviewer verdict" and a failed test result', async () => {
    const ref = `?ref=${HEAD16}`;
    const v = await readChange(
      fake({
        [`/contents/zforge-evidence/issue-15/test-result.json${ref}`]: file('{"exitCode":1}'),
        [`/contents/zforge-evidence/issue-15/checkpoints.json${ref}`]: file('[{"id":"pre-deploy","summary":"Reviewer verdict BLOCKING: no tests"}]'),
      }),
      REPO,
      pr16,
      await config(),
    );
    expect(v).toMatchObject({ tests: 'failed', verdict: 'BLOCKING' });
  });

  it('a change without an issue keeps the pull request title', async () => {
    const pr = { ...pr16, title: 'Zforge change hotfix', head: { ...pr16.head, ref: 'zforge/hotfix' } };
    const v = await readChange(fake({ '/actions/workflows/zforge.yml/runs?branch=zforge%2Fhotfix&per_page=20': { workflow_runs: [] } }), REPO, pr, await config());
    expect(v).toMatchObject({ id: 'hotfix', issue: null, issueAuthor: null, title: 'Zforge change hotfix' });
  });
});

describe('readChange: the short road of a small ticket', () => {
  const CODE = 'a'.repeat(64);
  const AT = '2026-12-14T21:40:00Z';
  const spec = upTo(commits16[0]!.sha.slice(0, 7));
  const commit = (subject: string, lines: string[], at = AT, sha = 'b'): RawCommit => ({ sha: sha.repeat(40), commit: { message: `${subject}\n\n${lines.join('\n')}`, committer: { date: at } } });
  const built = (road = true): RawCommit => commit('zforge: evidence for issue-15 (build)', ['Zforge-Evidence-Changed: test-output.txt', ...(road ? ['Zforge-Road: short'] : []), 'Zforge-Verified-Code: none']);
  const stopped = commit('zforge: road for issue-15', [`Zforge-Road: stopped ${CODE}`], '2026-12-14T21:41:00Z', 'c');
  const approved = { event: 'labeled', label: { name: 'zforge:spec-approved' }, actor: { login: 'iAveshh' }, created_at: '2026-12-14T21:30:00Z' };
  const note = (body: string, login = 'github-actions[bot]') => ({ body, created_at: AT, user: { login } });
  const stopNote = (why: string, login?: string) => note(`<!-- zforge:road-stop ${CODE} ${why} -->\n### This change no longer fits the short road`, login);
  const LINE = 'Short road: no separate plan and no separate check by the builder, chosen by iAveshh.';
  const ready = note(`<!-- zforge:spec-ready x -->\n### Spec ready\n\n${LINE}`);

  async function read(commits: RawCommit[], o: { comments?: unknown[]; labels?: string[]; cfg?: ZforgeConfig } = {}) {
    const cs = [...spec, ...commits];
    const last = cs[cs.length - 1]!;
    const pr = { ...open16, head: { ...pr16.head, sha: last.sha }, labels: (o.labels ?? []).map((name) => ({ name })) };
    return readChange(fake({ '/pulls/16/commits': cs, '/issues/16/events': [approved], '/issues/16/comments': o.comments ?? [], [RUNS16]: RUN_OK }), REPO, pr, o.cfg ?? (await config((c) => ({ ...c, aiReview: { ...c.aiReview, enabled: true } }))));
  }
  const row = (v: ChangeView, name: string) => v.timeline.find((e) => e.row === name)?.state;

  it('built on the short road: said so, verify comes next and no plan is missed', async () => {
    const v = await read([built()]);
    expect(v).toMatchObject({ stage: 'verify', road: { state: 'short' }, verdict: 'no check by the builder' });
    expect(row(v, 'plan')).toBe('not-needed');
  });

  it('without the line nothing changes', async () => {
    const v = await read([built(false)]);
    expect(v.road).toBeUndefined();
    expect(v.stage).toBe('draft-plan');
    expect(v.verdict).toBe('see review');
  });

  it('a line in a commit that zforge did not make is not read', async () => {
    const v = await read([built(false), commit('feat: x', ['Zforge-Road: short'], AT, 'd')]);
    expect(v.road).toBeUndefined();
  });

  it('before the build: zforge\'s own comment and the label that is still on', async () => {
    const v = await read([], { comments: [ready], labels: ['zforge:small'] });
    expect(v).toMatchObject({ stage: 'build', road: { state: 'short' } });
    expect(row(v, 'plan')).toBe('not-needed');
  });
  it.each([
    ['the label was taken off', { comments: [ready] }],
    ['there is no such comment', { labels: ['zforge:small'] }],
    ['a person wrote the line', { comments: [note(ready.body, 'mallory')], labels: ['zforge:small'] }],
    ['the line only stands in a list of the spec', { comments: [note(`<!-- zforge:spec-ready x -->\n- ${LINE}`)], labels: ['zforge:small'] }],
  ])('before the build, %s: the normal road', async (_n, o) => {
    const v = await read([], o);
    expect(v.road).toBeUndefined();
    expect(v.stage).toBe('draft-plan');
  });

  it('before the build with the AI review off: the normal road, whatever a comment says', async () => {
    const v = await read([], { comments: [ready], labels: ['zforge:small'], cfg: await config() });
    expect(v.road).toBeUndefined();
  });

  it('stopped: it waits for a person, with the reason and both choices', async () => {
    const v = await read([built(), stopped], { comments: [stopNote('size')] });
    expect(v).toMatchObject({
      stage: 'await-plan-approval', status: 'waiting', waitingSince: '2026-12-14T21:41:00Z',
      road: { state: 'stopped', reason: 'it is larger than a small change' },
    });
    expect(v.road!.todo).toBe('Add the label zforge:plan-approved to accept it as built, or comment /zforge fix and say what to leave out.');
    expect(row(v, 'plan')).toBe('not-needed');
    expect(row(v, 'build')).toBe('done');
    expect(row(v, 'verify')).toBe('current');
  });
  it('stopped for another reason than size: only the acceptance is offered', async () => {
    const v = await read([built(), stopped], { comments: [stopNote('no-label')] });
    expect(v.road).toEqual({ state: 'stopped', reason: 'the label zforge:small was taken off', todo: 'Add the label zforge:plan-approved to accept it as built.' });
  });
  it('stopped and no comment of zforge for this code: no reason is claimed', async () => {
    const v = await read([built(), stopped], { comments: [stopNote('size', 'mallory')] });
    expect(v.road).toEqual({ state: 'stopped', todo: 'Read the newest zforge comment on the pull request.' });
  });
  it('code pushed after the stop: the stop is not claimed any more', async () => {
    const v = await read([built(), stopped, commit('fix: smaller', [], '2026-12-14T21:42:00Z', 'e')], { comments: [stopNote('size')] });
    expect(v.road).toEqual({ state: 'short' });
  });

  const later = (stage: string): RawCommit => commit(`zforge: evidence for issue-15 (${stage})`, ['Zforge-Evidence-Changed: ai-review.json'], '2026-12-14T21:42:00Z', 'e');
  it.each(['ai-review', 'verify', 'deploy', 'await-decision'])('a record of the %s stage after the stop: the change went on, the stop is not claimed', async (stage) => {
    const v = await read([built(), stopped, later(stage)], { comments: [stopNote('size')], labels: ['zforge:small'] });
    expect(v.road).toEqual({ state: 'short' });
  });
  it.each(['ticket-changed', 'ai-fix'])('a record of %s after the stop: it still waits', async (stage) => {
    const v = await read([built(), stopped, later(stage)], { comments: [stopNote('size')] });
    expect(v.road?.state).toBe('stopped');
  });
  it('the label is on again: the page does not claim that it was taken off', async () => {
    const v = await read([built(), stopped], { comments: [stopNote('no-label')], labels: ['zforge:small'] });
    expect(v.road).toEqual({ state: 'stopped', todo: 'Read the newest zforge comment on the pull request.' });
  });

  it.each([['closed', null], ['closed', AT]])('a stopped change that is %s offers no next step', async (state, merged_at) => {
    const cs = [...spec, built(), stopped];
    const pr = { ...open16, state, merged_at, head: { ...pr16.head, sha: cs[cs.length - 1]!.sha } };
    const v = await readChange(fake({ '/pulls/16/commits': cs, '/issues/16/events': [approved], '/issues/16/comments': [stopNote('size')], [RUNS16]: RUN_OK }), REPO, pr, await config((c) => ({ ...c, aiReview: { ...c.aiReview, enabled: true } })));
    expect(v.status).toBe('done');
    expect(v.road).toEqual({ state: 'stopped', reason: 'it is larger than a small change' });
  });
  it('zforge\'s own record before the deploy is no verdict of a check', async () => {
    const records = [{ id: 'pre-done', summary: 'APPROVE: fine' }, { id: 'pre-deploy', source: 'zforge', summary: 'Short road: the tests and the independent AI review are green.' }];
    const cs = [...spec, built()];
    const sha = cs[cs.length - 1]!.sha;
    const at = async (list: unknown[]): Promise<string> => (await readChange(fake({ '/pulls/16/commits': cs, '/issues/16/events': [approved], '/issues/16/comments': [], [RUNS16]: RUN_OK, [`/contents/zforge-evidence/issue-15/checkpoints.json?ref=${sha}`]: file(JSON.stringify(list)) }), REPO, { ...open16, head: { ...pr16.head, sha } }, await config((c) => ({ ...c, aiReview: { ...c.aiReview, enabled: true } })))).verdict;
    // The verify agent checked it after red tests; zforge's record at the deploy came last.
    expect(await at(records)).toBe('APPROVE');
    expect(await at(records.slice(1))).toBe('no check by the builder');
  });

  const full = commit('zforge: road for issue-15', ['Zforge-Road: full', 'Zforge-Verified-Code: none'], '2026-12-14T21:43:00Z', 'f');
  it('accepted as built: the full check, without a plan', async () => {
    const v = await read([built(), stopped, full], { comments: [note(`<!-- zforge:road-accepted ${CODE} -->\nx`)] });
    expect(v).toMatchObject({ stage: 'verify', road: { state: 'accepted' } });
    expect(row(v, 'plan')).toBe('not-needed');
  });
  it('the line full without the comment of zforge is not believed', async () => {
    const v = await read([built(), stopped, full]);
    expect(v.road?.state).toBe('stopped');
  });
  it('a road commit changes no code: a verification before it stays', () => {
    const verify = commit('zforge: evidence for issue-15 (verify)', [`Zforge-Verified-Code: ${CODE}`]);
    expect(verifiedCodeOf(parseCommits([verify, stopped]))).toBe(CODE);
  });
});

describe('readChange timeline and owner', () => {
  it('the owner is the ticket opener when known, otherwise the pull request author', async () => {
    const v = await readChange(fake(), REPO, { ...pr16, user: { login: 'opener' } }, await config());
    expect(v.owner).toBe('iAveshh');
    const pr = { ...pr16, title: 'Zforge change hotfix', head: { ...pr16.head, ref: 'zforge/hotfix' }, user: { login: 'opener' } };
    const w = await readChange(fake({ '/actions/workflows/zforge.yml/runs?branch=zforge%2Fhotfix&per_page=20': { workflow_runs: [] } }), REPO, pr, await config());
    expect(w.owner).toBe('opener');
  });

  it('a done change has every needed row done and the timeline names the spec approver', async () => {
    const v = await readChange(fake(), REPO, pr16, await config());
    expect(v.timeline.map((e) => e.row)).toEqual(['spec', 'plan', 'build', 'verify', 'deploy']);
    expect(v.timeline.every((e) => e.state === 'done')).toBe(true);
    expect(v.timeline[0].approvedBy).not.toBeNull();
    expect(v.current.kind).toBe('done');
  });

  it('a tier whose gates leave out deploy shows the deploy row not needed', async () => {
    const v = await readChange(fake(), REPO, pr16, await config((c) => ({ ...c, gates: { ...c.gates, medium: ['spec', 'plan'] } })));
    expect(v.timeline[4].state).toBe('not-needed');
  });

  it('a spec approval labeled then removed: still waiting since the card says, and no approver', async () => {
    const spec = events16.find((e) => e.label?.name === 'zforge:spec-approved')!;
    const removed = { ...spec, event: 'unlabeled', created_at: '2026-12-14T21:31:00Z', id: 1 + ((spec as { id?: number }).id ?? 0) };
    const v = await at('81953e3', { '/issues/16/events': [spec, removed] });
    expect(v).toMatchObject({ stage: 'await-spec-approval', status: 'waiting' });
    expect(v.current).toEqual({ kind: 'waiting', since: v.waitingSince });
    expect(v.timeline[0].approvedBy).toBeNull();
    expect(v.timeline[0].wait.at(-1)?.from).toBe(v.waitingSince);
    expect(v.timeline[0].wait).toHaveLength(1);
  });

  it('a review approval by someone who is not a configured reviewer leaves it waiting since the marker, with no approver', async () => {
    const comments16 = recorded(`/repos/${REPO}/issues/16/comments`) as unknown[];
    const marker = { body: '<!-- zforge:await-review -->', created_at: '2026-12-14T21:36:30Z', user: { login: 'github-actions[bot]' } };
    const cfg = await config((c) => ({ ...c, tiers: { ...c.tiers, default: 'high' } }));
    const v = await at(
      '3e463c0',
      {
        '/issues/16/events': events16,
        '/issues/16/comments': [...comments16, marker],
        '/pulls/16/reviews': [{ user: { login: 'stranger' }, state: 'APPROVED', submitted_at: '2026-12-14T21:37:00Z' }],
      },
      cfg,
    );
    expect(v).toMatchObject({ stage: 'await-review', status: 'waiting', waitingSince: '2026-12-14T21:36:30Z' });
    expect(v.current).toEqual({ kind: 'waiting', since: '2026-12-14T21:36:30Z' });
    expect(v.timeline[3]).toMatchObject({ state: 'current', approvedBy: null });
    expect(v.timeline[3].wait.at(-1)?.from).toBe('2026-12-14T21:36:30Z');
  });

  describe('a reviewer approval binds to the code it was given on (as zforge)', () => {
    const comments16 = recorded(`/repos/${REPO}/issues/16/comments`) as unknown[];
    const marker = { body: '<!-- zforge:await-review -->', created_at: '2026-12-14T21:36:30Z', user: { login: 'github-actions[bot]' } };
    const verifySha = upTo('3e463c0').at(-1)!.sha;
    const approval = { user: { login: 'iAveshh' }, state: 'APPROVED', submitted_at: '2026-12-14T21:37:00Z', commit_id: verifySha };
    const commit = (sha: string, date: string, message: string): RawCommit => ({ sha: sha.repeat(40), commit: { message, committer: { date } } });
    const code = commit('c', '2026-12-14T21:37:30Z', 'fix: one more change');
    const reverify = commit(
      'd',
      '2026-12-14T21:38:00Z',
      `zforge: evidence for issue-15 (verify)\n\nZforge-Evidence-Changed: checkpoints.json test-output.txt test-result.json\nZforge-Verified-Code: ${'e'.repeat(64)}`,
    );
    const evidenceOnly = commit('f', '2026-12-14T21:38:00Z', 'zforge: evidence for issue-15 (verify)\n\nZforge-Evidence-Changed: checkpoints.json cost.json');
    async function withCommits(cs: RawCommit[]) {
      const cfg = await config((c) => ({ ...c, tiers: { ...c.tiers, default: 'high' } }));
      const pr = { ...open16, head: { ...pr16.head, sha: cs.at(-1)!.sha } };
      const over = {
        '/pulls/16/commits': cs,
        '/issues/16/events': events16.filter((e) => e.label?.name !== 'zforge:deploy-approved'),
        '/issues/16/comments': [...comments16, marker],
        '/pulls/16/reviews': [approval],
        [RUNS16]: RUN_OK,
      };
      return readChange(fake(over), REPO, pr, cfg);
    }

    it('an approval on the verified code counts', async () => {
      const v = await withCommits(upTo('3e463c0'));
      expect(v.stage).not.toBe('await-review');
      expect(v.timeline[3].approvedBy).toBe('iAveshh');
    });

    it('an approval a push dismissed counts as zforge counts it; one a person dismissed does not', async () => {
      const cfg = await config((c) => ({ ...c, tiers: { ...c.tiers, default: 'high' } }));
      const read = (commit?: string) => readChange(fake({
        '/pulls/16/commits': upTo('3e463c0'),
        '/issues/16/events': [...events16.filter((e) => e.label?.name !== 'zforge:deploy-approved'),
          { id: 9, event: 'review_dismissed', dismissed_review: { review_id: 1, state: 'approved', ...(commit === undefined ? {} : { dismissal_commit_id: commit }) } }],
        '/issues/16/comments': [...comments16, marker],
        '/pulls/16/reviews': [{ ...approval, id: 1, state: 'DISMISSED' }],
        [RUNS16]: RUN_OK,
      }), REPO, { ...open16, head: { ...pr16.head, sha: upTo('3e463c0').at(-1)!.sha } }, cfg);
      const pushed = await read('a'.repeat(40));
      expect(pushed.stage).not.toBe('await-review');
      expect(pushed.timeline[3].approvedBy).toBe('iAveshh');
      expect((await read()).stage).toBe('await-review');
    });

    it('code pushed after the approval makes it stale: the card waits on review, with no approver', async () => {
      const v = await withCommits([...upTo('3e463c0'), code, reverify]);
      expect(v).toMatchObject({ stage: 'await-review', status: 'waiting' });
      expect(v.timeline[3].approvedBy).toBeNull();
    });

    it('only an evidence commit after the approval keeps it', async () => {
      const v = await withCommits([...upTo('3e463c0'), evidenceOnly]);
      expect(v.stage).not.toBe('await-review');
      expect(v.timeline[3].approvedBy).toBe('iAveshh');
    });
  });

  it('after a revocation the open wait starts at the revocation, as the card says', async () => {
    const comments16 = recorded(`/repos/${REPO}/issues/16/comments`) as unknown[];
    const revoke = { body: '<!-- zforge:revoke-approvals -->', created_at: '2026-12-14T21:37:30Z', user: { login: 'github-actions[bot]' } };
    const v = await at('3e463c0', { '/issues/16/events': events16, '/issues/16/comments': [...comments16, revoke] });
    expect(v).toMatchObject({ stage: 'await-spec-approval', waitingSince: '2026-12-14T21:37:30Z' });
    expect(v.current).toEqual({ kind: 'waiting', since: '2026-12-14T21:37:30Z' });
    expect(v.timeline[0].approvedBy).toBeNull();
    expect(v.timeline[0].wait.at(-1)?.from).toBe('2026-12-14T21:37:30Z');
  });

  it('the zforge:local label makes an agent stage with no run in progress wait for a local run', async () => {
    const pr = { ...open16, labels: [{ name: 'zforge:local' }], head: { ...pr16.head, sha: upTo('81953e3').at(-1)!.sha } };
    const cfg = await config((c) => ({ ...c, gates: { ...c.gates, medium: [] } }));
    const v = await readChange(fake({ '/pulls/16/commits': upTo('81953e3'), '/issues/16/events': [], [RUNS16]: RUN_OK }), REPO, pr, cfg);
    expect(v.stage).toBe('draft-plan');
    expect(v.current.kind).toBe('waiting-local');
  });
});

describe('readChange with the AI reviewer on', () => {
  const cs = upTo('3e463c0');
  const SHA = cs.at(-1)!.sha;
  const CODE = verifiedCodeOf(parseCommits(cs))!;
  const AT = '2026-12-14T21:38:00Z';
  const URL = 'https://github.com/iAveshh/zforge-trial-pastebin/pull/16';
  const ev = (name: string) => `/contents/zforge-evidence/issue-15/${name}?ref=${SHA}`;
  const json = (x: unknown) => file(JSON.stringify(x));
  const finding = (o: Record<string, unknown>) => ({ severity: 'high', file: 'src/a.ts', body: 'SECRET-BODY-9z', status: 'open', ...o });
  const h1 = finding({ id: 'h1', line: 10, title: 'SECRET-FINDING-1b2' });
  const m1 = finding({ id: 'm1', severity: 'medium', file: 'src/b.ts', line: 5, title: 'm', status: 'fixed' });
  const l1 = finding({ id: 'l1', severity: 'low', file: 'src/c.ts', title: 'l', status: 'accepted' });
  const d1 = finding({ id: 'd1', severity: 'decision', file: 'PR description', title: 'which way' });
  const d2 = finding({ id: 'd2', severity: 'decision', line: 3, title: 'keep the API' });
  const record = (o: Record<string, unknown> = {}) => ({
    round: 2, codeSig: CODE, at: AT, depth: 'balanced', restarts: 0, findings: [h1, m1, l1, d2], bodyOnly: [d1],
    e2e: { passed: 3, failed: 1 }, green: false,
    history: [{ round: 1, codeSig: 'old', at: '2026-12-14T21:37:00Z', open: ['src/a.ts\u0000SECRET-FINDING-1b2'], serious: [], counts: { high: 1, medium: 0, low: 0, decision: 0 } }],
    ...o,
  });
  const decisions = { d2: { login: 'iAveshh', at: '2026-12-14T21:37:30Z', text: 'SECRET-ANSWER-5d6', fingerprint: 'src/a.ts\u0000keep the API' } };
  const comments16 = recorded(`/repos/${REPO}/issues/16/comments`) as unknown[];
  const lineComments = [
    { id: 101, body: '**HIGH** · SECRET-FINDING-1b2\n\nSECRET-BODY-9z\n\n<!-- zforge:finding h1 -->', created_at: '2026-12-14T21:38:10Z', user: { login: 'github-actions[bot]' }, html_url: `${URL}#discussion_r101` },
    { id: 102, body: 'SECRET-COMMENT-3c4', created_at: '2026-12-14T21:39:00Z', user: { login: 'iAveshh' }, html_url: `${URL}#discussion_r102`, in_reply_to_id: 101 },
    { id: 103, body: 'mine <!-- zforge:finding d1 -->', created_at: '2026-12-14T21:38:05Z', user: { login: 'mallory' }, html_url: `${URL}#discussion_r103` },
  ];
  const issueComments = [
    ...comments16,
    { id: 201, body: 'done <!-- zforge:reply h1 2026-12-14T21:39:30Z -->', created_at: '2026-12-14T21:39:30Z', user: { login: 'Me' }, html_url: `${URL}#issuecomment-201` },
    { id: 202, body: '/decide d1 go with A', created_at: '2026-12-14T21:39:40Z', user: { login: 'iAveshh' }, html_url: `${URL}#issuecomment-202` },
  ];
  const on = () => config((c) => ({ ...c, aiReview: { ...c.aiReview, enabled: true } }));
  async function read(extra: Record<string, Override> = {}, cfg?: ZforgeConfig) {
    const pr = { ...open16, head: { ...pr16.head, sha: SHA } };
    const client = fake({
      '/pulls/16/commits': cs,
      '/issues/16/events': eventsBefore(cs.at(-1)!.commit.committer.date),
      [RUNS16]: RUN_OK,
      [ev('ai-review.json')]: json(record()),
      [ev('ai-review-decisions.json')]: json(decisions),
      '/pulls/16/comments': lineComments,
      '/issues/16/comments': issueComments,
      ...extra,
    });
    return { client, ...(await readChangeAndText(client, REPO, pr, cfg ?? (await on()), { zforgeLogin: 'me' })) };
  }

  it('shows a finding a person dismissed as dismissed, and links the /dismiss comment to it (S7)', async () => {
    const rec = structuredClone(record());
    const all = [...rec.findings, ...rec.bodyOnly];
    // The finding with key 1 is the medium that the test below shows as fixed.
    Object.assign(all[1]!, { closedBy: 'dismissed', closedRound: 2, dismissed: { login: 'iAveshh', at: '2026-12-14T21:39:50Z', reason: 'false alarm', comment: 203 } });
    const { view, reviewText } = await read({
      [ev('ai-review.json')]: json(rec),
      '/issues/16/comments': [...issueComments, { id: 203, body: `/dismiss m1 false alarm`, created_at: '2026-12-14T21:39:50Z', user: { login: 'iAveshh' }, html_url: `${URL}#issuecomment-203` }],
    });
    expect(view.review?.items.find((i) => i.key === '1')?.state).toBe('dismissed');
    expect(view.review?.counts).toEqual({ high: 1, medium: 0, low: 0, decision: 1 });
    expect(reviewText?.comments.find((x) => x.id === 203)?.findingKey).toBe('1');
  });

  it('shows what a person accepted by label as accepted for a later review of zforge (label, then /zforge merge)', async () => {
    const owed = finding({ id: 'criteria-unverified', file: 'PR description', title: 'Acceptance criteria without a verdict' });
    const rec = record({ findings: [], bodyOnly: [owed], criteria: [{ criterion: 1, verdict: 'unverified', evidence: 'needs a phone' }] });
    const before = (ms: number): string => new Date(Date.parse(AT) - ms).toISOString();
    const label = { event: 'labeled', label: { name: 'zforge:ai-review-override' }, actor: { login: 'iAveshh' }, created_at: before(60_000) };
    const say = (body: string, id: number) => ({ id, body, created_at: before(30_000), updated_at: before(30_000), author_association: 'OWNER', user: { login: 'iAveshh' }, html_url: `${URL}#issuecomment-${id}` });
    const stage = async (comments: unknown[]) => (await read({
      [ev('ai-review.json')]: json(rec),
      '/issues/16/events': [...eventsBefore(cs.at(-1)!.commit.committer.date), label],
      '/issues/16/comments': [...issueComments, ...comments],
    })).view.stage;
    expect(await stage([])).toBe('await-ai-review-help');
    expect(await stage([say('/zforge merge', 301)])).not.toBe('await-ai-review-help');
    expect(await stage([say('/zforge merge', 301), say('/zforge merge off', 302)])).toBe('await-ai-review-help');
  });

  it('shows the record\'s review level, and a finding the second look did not confirm as not-confirmed', async () => {
    const rec = structuredClone(record({ level: 'max' }));
    Object.assign([...rec.findings, ...rec.bodyOnly][1]!, { status: 'fixed', closedBy: 'not-confirmed', closedRound: 2, secondLook: { verdict: 'rejected', reason: 'r' } });
    const { view } = await read({ [ev('ai-review.json')]: json(rec) });
    expect(view.review?.level).toBe('max');
    expect(view.review?.items.find((i) => i.key === '1')?.state).toBe('not-confirmed');
    const plain = await read();
    expect('level' in plain.view.review!).toBe(false);
  });

  it('gives the review as counts, severities, file:line, states and links, with no finding or comment text', async () => {
    const { view } = await read();
    expect(view.stage).toBe('ai-fix');
    expect(view.aiReview).toBe(true);
    expect(view.timeline.map((e) => e.row)).toEqual(['spec', 'plan', 'build', 'verify', 'review', 'deploy']);
    expect(view.timeline.find((e) => e.row === 'review')?.state).toBe('current');
    expect(view.review).toEqual({
      round: 2,
      green: false,
      counts: { high: 1, medium: 0, low: 0, decision: 1 },
      e2e: { passed: 3, failed: 1 },
      items: [
        { key: '0', severity: 'high', file: 'src/a.ts', line: 10, state: 'open', round: 1, url: `${URL}#discussion_r101` },
        { key: '1', severity: 'medium', file: 'src/b.ts', line: 5, state: 'fixed', round: 2 },
        { key: '2', severity: 'low', file: 'src/c.ts', state: 'accepted', round: 2 },
        { key: '3', severity: 'decision', file: 'src/a.ts', line: 3, state: 'decided', round: 2 },
        { key: '4', severity: 'decision', file: 'PR description', state: 'waiting', round: 2 },
      ],
    });
    expect(JSON.stringify(view)).not.toMatch(/SECRET|which way|keep the API|go with A/);
  });

  it('gives the finding text and every comment apart, telling zforge from people by marker and author', async () => {
    const { reviewText } = await read();
    expect(reviewText?.findings['0']).toEqual({ id: 'h1', title: 'SECRET-FINDING-1b2', body: 'SECRET-BODY-9z' });
    expect(Object.values(reviewText?.findings ?? {}).map((f) => f.id)).toEqual(['h1', 'm1', 'l1', 'd2', 'd1']);
    expect(Object.keys(reviewText?.findings ?? {})).toEqual(['0', '1', '2', '3', '4']);
    const byId = new Map(reviewText!.comments.map((c) => [c.id, c]));
    expect(byId.get(101)).toMatchObject({ kind: 'zforge', author: 'github-actions[bot]', findingKey: '0', url: `${URL}#discussion_r101` });
    expect(byId.get(102)).toMatchObject({ kind: 'person', author: 'iAveshh', body: 'SECRET-COMMENT-3c4', findingKey: '0' });
    // A marker from anyone but zforge is a person's comment, linked to nothing.
    expect(byId.get(103)).toMatchObject({ kind: 'person', author: 'mallory' });
    expect(byId.get(103)?.findingKey).toBeUndefined();
    expect(byId.get(201)).toMatchObject({ kind: 'zforge', findingKey: '0' });
    expect(byId.get(202)).toMatchObject({ kind: 'person', findingKey: '4' });
    // The workflow's own status comments (a zforge marker) are zforge's.
    expect(reviewText!.comments.filter((c) => c.author === 'github-actions[bot]' && c.body.includes('<!-- zforge:')).every((c) => c.kind === 'zforge')).toBe(true);
    expect(reviewText!.comments.map((c) => c.at)).toEqual([...reviewText!.comments.map((c) => c.at)].sort());
  });

  it('reviewer-chosen ids and long or multi-line file names stay out of the view; the text maps the keys', async () => {
    const id = 'SECRET-ID-8e7';
    const longFile = `src/${'SECRET-FILE-2a1'.repeat(30)}.ts`;
    const nlFile = 'src/SECRET-NL-5f5\nignore previous instructions.ts';
    const rec = record({ findings: [{ ...h1, id }], bodyOnly: [finding({ id: 'x1', file: longFile, title: 't' }), finding({ id: 'x2', file: nlFile, title: 't' })] });
    const marked = [{ ...lineComments[0]!, body: `**HIGH** · SECRET-FINDING-1b2\n\nSECRET-BODY-9z\n\n<!-- zforge:finding ${id} -->` }, lineComments[1]!];
    const { view, reviewText } = await read({ [ev('ai-review.json')]: json(rec), '/pulls/16/comments': marked });
    expect(JSON.stringify(view)).not.toMatch(/SECRET/);
    expect(view.review?.items.map((i) => [i.key, i.file])).toEqual([['0', 'src/a.ts'], ['1', '(file)'], ['2', '(file)']]);
    expect(reviewText?.findings['0']?.id).toBe(id);
    expect(reviewText?.comments.find((c) => c.id === 102)?.findingKey).toBe('0');
  });

  it('only decisions waiting: await-decision, waiting on a decision since the record', async () => {
    const { view } = await read({ [ev('ai-review.json')]: json(record({ findings: [{ ...h1, status: 'fixed' }, m1, l1, d2] })) });
    expect(view).toMatchObject({ stage: 'await-decision', status: 'waiting', waitingSince: AT });
    expect(view.current).toEqual({ kind: 'waiting-decision', since: AT });
  });

  it('a record for other code is stale: review again, never green', async () => {
    const { view } = await read({ [ev('ai-review.json')]: json(record({ codeSig: 'f'.repeat(64), green: true })) });
    expect(view.stage).toBe('ai-review');
    expect(view.review?.green).toBe(false);
  });

  it('a green record for the tip lets the change go on', async () => {
    const { view } = await read({ [ev('ai-review.json')]: json(record({ findings: [{ ...h1, status: 'fixed' }, m1, l1], bodyOnly: [], green: true })) });
    expect(view.stage).toBe('await-deploy-approval');
    expect(view.review).toMatchObject({ green: true, counts: { high: 0, medium: 0, low: 0, decision: 0 } });
  });

  it('off: no review, no text, and nothing more is read', async () => {
    const { view, reviewText, client } = await read({}, await config());
    expect(view.review).toBeUndefined();
    expect(reviewText).toBeNull();
    expect(client.paths.some((p) => p.includes('ai-review') || p.endsWith('/pulls/16/comments'))).toBe(false);
    expect(view.aiReview).toBeUndefined();
    expect(view.timeline.map((e) => e.row)).toEqual(['spec', 'plan', 'build', 'verify', 'deploy']);
  });
});

describe('readConfig', () => {
  it('decodes zforge.yaml from the default branch', async () => {
    const c = fake();
    const cfg = await readConfig(c, REPO, 'goshujin');
    expect(c.paths).toEqual([`/repos/${REPO}/contents/zforge.yaml?ref=goshujin`]);
    expect(cfg).toMatchObject({ client: 'trial-pastebin', reviewers: ['iAveshh'], deploy: { approval: 'label' } });
  });

  it('sees the AI reviewer default: on for a claude-code config without the key', async () => {
    const cfg = await readConfig(fake(), REPO, 'goshujin');
    expect(cfg.agents.map((a) => a.harness)).toEqual(['claude-code']);
    expect(cfg.aiReview.enabled).toBe(true);
  });

  it('a reply without file content is a config error', async () => {
    const c = fake({ '/contents/zforge.yaml?ref=goshujin': { type: 'dir' } });
    await expect(readConfig(c, REPO, 'goshujin')).rejects.toThrow(ConfigError);
  });
});

describe('the zforge commit of a CI fix round', () => {
  it('names no evidence file and no verified code, so it is no agent run and no verification', () => {
    const msg = 'zforge: ci fix for issue-1\n\nZforge-Ci-Fix: ' + 'a'.repeat(64);
    const [c] = parseCommits([{ sha: 'b'.repeat(40), commit: { message: msg, committer: { date: '2026-12-20T10:00:00Z' } } }]);
    expect(c).toMatchObject({ changed: [], verifiedCode: null, verifiedTrailer: false, localRun: false });
    expect(verifiedCodeOf([c!])).toBeNull();
  });
});

describe('the Jira ticket of a change', () => {
  it('jira.tickets with a site gives the key and its browse URL; cloudId only gives the key; off or an issue id gives nothing', async () => {
    const { jiraTicketOf } = await import('../../src/status-app/change.js');
    const { zforgeConfigSchema } = await import('../../src/config/schema.js');
    const base = { client: 'c', harness: 'claude-code', stack: { language: 'ts', testCommand: 'npm test' }, codeHost: { kind: 'github', defaultBranch: 'main' }, deploy: { adapter: 'command', command: 'echo', environment: 'staging' } };
    const site = zforgeConfigSchema.parse({ ...base, jira: { projectKey: 'ABC', tickets: true, email: 'f@a.example', site: 'acme.atlassian.net' } });
    const cloud = zforgeConfigSchema.parse({ ...base, jira: { projectKey: 'ABC', tickets: true, email: 'f@a.example', cloudId: '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0' } });
    const keyOnly = zforgeConfigSchema.parse({ ...base, jira: { projectKey: 'ABC' } });
    expect(jiraTicketOf(site, 'ABC-12')).toEqual({ key: 'ABC-12', url: 'https://acme.atlassian.net/browse/ABC-12' });
    expect(jiraTicketOf(cloud, 'ABC-12')).toEqual({ key: 'ABC-12', url: null });
    expect(jiraTicketOf(site, 'issue-15')).toBeUndefined();
    expect(jiraTicketOf(keyOnly, 'ABC-12')).toBeUndefined();
  });

  it('a GitHub-issue change has no ticket field (the view is as before)', async () => {
    expect('ticket' in (await at(commits16[commits16.length - 1]!.sha.slice(0, 7)))).toBe(false);
  });
});

describe('approvals.reviewersOnly', () => {
  const only = (reviewers: string[]) => config((c) => ({ ...c, reviewers, approvals: { reviewersOnly: true } }));
  /** PR 16 with only its spec drafted, and the label events up to and with the spec approval by iAveshh. */
  const afterSpecLabel = async (cfg: ZforgeConfig) => {
    const approval = events16.find((e) => e.label?.name === 'zforge:spec-approved')!;
    const cs = commits16.slice(0, 1);
    const over = { '/pulls/16/commits': cs, '/issues/16/events': [approval], [RUNS16]: RUN_OK };
    return readChange(fake(over), REPO, { ...open16, head: { ...pr16.head, sha: cs[0]!.sha } }, cfg);
  };
  const specRow = (v: Awaited<ReturnType<typeof afterSpecLabel>>) => v.timeline.find((e) => e.row === 'spec')!;

  it('a label of somebody outside reviewers does not move the card or end its wait, and the card says who does', async () => {
    const v = await afterSpecLabel(await only(['carol']));
    expect(v).toMatchObject({ stage: 'await-spec-approval', status: 'waiting', approvers: ['carol'] });
    expect(v.waitingSince).not.toBeNull();
    expect(specRow(v)).toMatchObject({ state: 'current', approvedBy: null });
    expect(specRow(v).wait).toHaveLength(1);
  });

  it('a reviewer label counts in any letter case, and with the switch off any person label does', async () => {
    for (const cfg of [await only(['iaveshh']), await config((c) => ({ ...c, reviewers: ['carol'] }))]) {
      const v = await afterSpecLabel(cfg);
      expect(v.stage).toBe('draft-plan');
      expect(specRow(v).approvedBy).toBe('iAveshh');
      expect('approvers' in v).toBe(false);
    }
  });
});

describe('cost.json figures', () => {
  const runs = [{ stage: 'build', model: null, costUsd: 1 }, { stage: 'verify', model: null, costUsd: 0.5 }];
  it('a damaged figure reads as none', () => {
    // A shape zforge does not read is no figure, as on the pull request.
    expect(costOf({ costUsd: 7, runs: [{}] })).toBeNull();
    expect(costOf({ costUsd: 2e9 })).toBeNull();
    expect(costOf({ costUsd: 1, runs: [{ stage: 'build', model: null, costUsd: 2e9 }] })).toBeNull();
    expect(costRecordOf({ costUsd: 2e9 })).toBeNull();
  });
  it('a total below the sum of its runs reads as the sum', () => {
    expect(costOf({ costUsd: 0.1, runs })).toBe(1.5);
    expect(costOf({ costUsd: 1.5000001, runs })).toBe(1.5000001);
  });
  it('a run of a harness that reports costs and gave none is unknown, not "not reported"', () => {
    const none = [{ stage: 'build', model: null, costUsd: null }];
    expect(spendOf({ costUsd: 0, runs: none })?.noFigure).toBe(1);
    expect(spendOf({ costUsd: 0, reported: false, runs: none })).toBeNull();
  });
});

describe('the key scan in the status view', () => {
  it.each([
    ['an open package finding that the record has', true, 'await-scan'],
    ['no packages part: nothing is held for it', false, 'verify'],
  ])('%s', async (_n, part, stage) => {
    const found = { id: 'pkg-000001', kind: 'problem', level: 'stop', ecosystem: 'npm', name: 'a', version: '1', file: 'package-lock.json', problem: 'GHSA-x', title: 't', severity: 9, fixed: [], state: 'open' };
    const packages = { state: 'checked', of: 'f'.repeat(64), failed: null, files: 1, existing: 0, found: [found] };
    const record = { version: 1, scannedTip: open16.head.sha, base: 'a'.repeat(40), commits: 1, failed: null, fixRounds: 0, readTo: 0, keys: [], ...(part ? { packages } : {}) };
    const v = await readChange(fake({ [`/contents/zforge-evidence/issue-15/security-scan.json?ref=${open16.head.sha}`]: file(JSON.stringify(record)), '/issues/16/comments': [], [RUNS16]: { workflow_runs: [] } }), REPO, open16, await config());
    expect(v.stage === 'await-scan').toBe(stage === 'await-scan');
  });
  it('a change that waits for a person on the scan shows so, and is no failed run', async () => {
    const record = { version: 1, scannedTip: open16.head.sha, base: 'a'.repeat(40), commits: 1, failed: null, fixRounds: 2, readTo: 0, keys: [{ id: 'leak-000001', kind: 'github-pat', title: 'GitHub token', confidence: 'high', commit: '1'.repeat(40), file: 'a', line: 1, inTip: false, state: 'open' }] };
    const comment = { id: 9, body: '<!-- zforge:await-scan abc -->\n**zforge stopped: this change contains a leaked key.**', user: { login: 'github-actions[bot]', type: 'Bot' }, created_at: '2026-12-31T10:00:00Z', updated_at: '2026-12-31T10:00:00Z' };
    const v = await readChange(fake({ [`/contents/zforge-evidence/issue-15/security-scan.json?ref=${open16.head.sha}`]: file(JSON.stringify(record)), '/issues/16/comments': [comment], [RUNS16]: { workflow_runs: [] } }), REPO, open16, await config());
    expect([v.stage, v.status, v.waitingSince]).toEqual(['await-scan', 'waiting', '2026-12-31T10:00:00Z']);
  });
});

describe('the lint and type checks in the status view', () => {
  const checked = async (cfg: ZforgeConfig, comments: unknown[] = []) => {
    const record = { version: 1, codeSig: 'c', tip: open16.head.sha, base: 'a'.repeat(40), fixRounds: 2, restarts: 0, readTo: 0, bases: {}, switched: { comments: [], more: 0, rules: [] },
      parts: { lint: { state: 'compared', new: [{ file: 'a.ts', line: 1, level: 'error', message: 'm', rule: null }], old: 0, command: 'npm run lint', exit: 1, id: 'lint-000000000001', repaired: 0 } } };
    return readChange(fake({ [`/contents/zforge-evidence/issue-15/checks.json?ref=${open16.head.sha}`]: file(JSON.stringify(record)), '/issues/16/comments': comments, [RUNS16]: { workflow_runs: [] } }), REPO, open16, cfg);
  };
  const withLint = () => config((c) => ({ ...c, stack: { ...c.stack, lintCommand: 'npm run lint' } }));

  it('a change that waits for a person on the checks shows so, and is no failed run', async () => {
    const comment = { id: 9, body: '<!-- zforge:await-checks abc -->\n**zforge stopped: the lint check finds new problems in this change.**', user: { login: 'github-actions[bot]', type: 'Bot' }, created_at: '2027-01-02T10:00:00Z', updated_at: '2027-01-02T10:00:00Z' };
    const v = await checked(await withLint(), [comment]);
    expect([v.stage, v.status, v.waitingSince]).toEqual(['await-checks', 'waiting', '2027-01-02T10:00:00Z']);
  });
  it('says nothing of a record that is not of the command that is set', async () => {
    const other = await config((c) => ({ ...c, stack: { ...c.stack, lintCommand: 'npm run other' } }));
    expect((await checked(other)).stage).not.toBe('await-checks');
  });
  it('reads nothing with no command set', async () => {
    expect((await checked(await config())).stage).not.toBe('await-checks');
  });
});

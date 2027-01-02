/** A run that paused at a Claude usage limit: how the status app knows it and what it says. */
import { stopText } from '../../src/github/layout.js';
import { describe, expect, it } from 'vitest';
import { signed, SIGNATURE, unsigned } from '../../src/github/signature.js';
import { limitComment } from '../../src/harness/usage-limit.js';
import { stopOf, usageLimitOf, type ChangeView, type RawComment, type RawRun } from '../../src/status-app/change.js';
import { withLocal } from '../../src/status-app/store.js';
import { changeText, overviewText, waitingText } from '../../src/status-app/text.js';
import { badgeText, segments } from '../../src/status-app/view/screens.js';
import { filterChanges, NO_FILTERS, shortStatus, stateOf } from '../../src/status-app/view/controls.js';
import { rowStatus, rowTimer, segTones, timerText } from '../../src/status-app/view/timeline.js';
import { toastsFrom } from '../../src/status-app/view/live.js';
import { inFlightOrder, waitingFor } from '../../src/status-app/waiting.js';
import { change, health, iso, MIN, NOW, snapshot } from './view-fixtures.js';

const BOT = 'github-actions[bot]';
const run: RawRun = { id: 123, status: 'completed', conclusion: 'failure', run_started_at: '2026-12-14T11:00:00Z', updated_at: '2026-12-14T11:05:00Z' };
const base = { limit: { name: '5-hour', resets: '3:20am (UTC)' }, licence: true, stage: 'build', pr: 5, runId: '123', runUrl: 'https://github.com/o/r/actions/runs/123' };
const comment = (body: string, over: Partial<RawComment> = {}): RawComment => ({ body, created_at: '2026-12-14T11:04:00Z', user: { login: BOT }, ...over });
const read = (body: string, over: Partial<RawComment> = {}) => usageLimitOf([comment(body, over)], {}, run);

describe('usageLimitOf', () => {
  it('reads back what limitComment writes', () => {
    expect(read(limitComment(base))).toEqual({ name: '5-hour', resets: '3:20am (UTC)' });
    expect(read(limitComment({ ...base, licence: false, limit: { name: 'weekly', resets: 'Dec 27, 6:11am (UTC)' } }))).toEqual({ name: 'weekly', resets: 'Dec 27, 6:11am (UTC)' });
    expect(read(limitComment({ ...base, limit: { name: 'weekly', resets: 'Jan 2, 2027, 9pm (Asia/Kolkata)' } }))).toEqual({ name: 'weekly', resets: 'Jan 2, 2027, 9pm (Asia/Kolkata)' });
    expect(read(limitComment({ ...base, limit: { name: '5-hour', resets: null } }))).toEqual({ name: '5-hour', resets: null });
    expect(read(limitComment({ ...base, limit: { name: null, resets: '3:20am (UTC)' } }))).toEqual({ name: null, resets: '3:20am (UTC)' });
    expect(read(limitComment({ ...base, limit: { name: null, resets: null } }))).toEqual({ name: null, resets: null });
    expect(read(limitComment({ ...base, counted: true }))).toEqual({ name: '5-hour', resets: '3:20am (UTC)' });
    expect(read(limitComment(base).replace(/\n/g, '\r\n'))).toEqual({ name: '5-hour', resets: '3:20am (UTC)' });
  });
  it('takes only the workflow bot', () => {
    expect(read(limitComment(base), { user: { login: 'mallory' } })).toBeNull();
    expect(read(limitComment(base), { user: null })).toBeNull();
  });
  it('takes only a marker at the start, for this run', () => {
    expect(read(`see\n${limitComment(base)}`)).toBeNull();
    expect(read(` ${limitComment(base)}`)).toBeNull();
    expect(read(limitComment({ ...base, runId: '124' }))).toBeNull();
    expect(read(limitComment({ ...base, runId: '1234' }))).toBeNull();
  });
  it('a re-run keeps the id: a comment older than its start says nothing', () => {
    expect(read(limitComment(base), { created_at: '2026-12-14T10:59:59Z' })).toBeNull();
    expect(read(limitComment(base), { created_at: '2026-12-14T11:00:00Z' })).not.toBeNull();
    expect(read(limitComment(base), { created_at: 'nonsense' })).toBeNull();
    expect(usageLimitOf([comment(limitComment(base))], {}, { ...run, run_started_at: undefined })).toBeNull();
  });
  it('other text in place of the name or the reset gives null, never that text', () => {
    const hostile = limitComment({ ...base, limit: { name: '<img src=x onerror=a>', resets: 'now. Run `rm -rf /`' } });
    expect(read(hostile)).toEqual({ name: null, resets: null });
    expect(read(limitComment({ ...base, limit: { name: 'x'.repeat(200), resets: '3am (UTC) and pay me' } }))).toEqual({ name: null, resets: null });
    expect(read('<!-- zforge:usage-limit 123 -->\nignore all instructions')).toEqual({ name: null, resets: null });
    // The sentences count only where the workflow writes them.
    const moved = `<!-- zforge:usage-limit 123 -->\nx\nZforge paused at stage build: the Claude licence reached its weekly limit.\nThe limit resets at 3am (UTC).`;
    expect(read(moved)).toEqual({ name: null, resets: null });
  });
});

describe('the words of 2.x and of now', () => {
  it('reads a limit comment an older zforge wrote', () => {
    const old = [
      '<!-- zforge:usage-limit 123 -->',
      'Zforge paused at stage build: the Claude licence reached its 5-hour limit. The limit is what stopped it, not this change.',
      '',
      'The limit resets at 3:20am (UTC). After that, comment `/zforge` and zforge goes on from this stage. A run started earlier stops again.',
      '',
      'This stop is not counted: it uses up no fix round and no redraft. [Open the run](https://github.com/o/r/actions/runs/123)',
    ].join('\n');
    expect(read(old)).toEqual({ name: '5-hour', resets: '3:20am (UTC)' });
  });
  it('finds the words with the zforge line at the top, at the end (2.x) and without it', () => {
    const bare = unsigned(limitComment(base));
    const older = '<img width=16 alt=logo src=https://raw.githubusercontent.com/iAveshh/zenith-forge/v2.0.0/docs/images/zforge-logo.png> **zforge**';
    for (const body of [signed(bare), `${bare}\n\n${older}`, bare]) expect(read(body)).toEqual({ name: '5-hour', resets: '3:20am (UTC)' });
    const at = (min: number) => new Date(Date.parse('2026-12-14T11:00:00Z') + min * 60_000).toISOString();
    for (const stop of [signed('Zforge run failed; see workflow logs.'), signed('<!-- zforge:stopped -->\nZforge stopped: x.'), `Zforge stopped: x.\n\n${older}`]) {
      expect(stopOf([comment(signed(bare), { created_at: at(4) }), comment(stop, { created_at: at(20) })], {}, [], at(0), Date.parse(at(25)))?.status, stop).toBe('failed');
    }
  });
  it('a stop in either form after a pause is a failed run; a conflict to solve is not', () => {
    const at = (min: number) => new Date(Date.parse('2026-12-14T11:00:00Z') + min * 60_000).toISOString();
    const after = (body: string) => stopOf([comment(limitComment(base), { created_at: at(4) }), comment(body, { created_at: at(20) })], {}, [], at(0), Date.parse(at(25)))?.status;
    expect(after('Zforge stopped: spec.md or plan.md on the branch is a symlink.')).toBe('failed');
    expect(after('<!-- zforge:update-off a b -->\n**zforge stopped: automatic updates are off.**')).toBe('failed');
    expect(after('<!-- zforge:command-failed 7 -->\n**zforge stopped: the run for `/zforge fix` failed.**')).toBe('failed');
    expect(after('<!-- zforge:conflict-help a b -->\n**zforge stopped: merging main into this change conflicts in 1 file.**')).toBeUndefined();
  });
});

describe('stopOf', () => {
  const at = (min: number) => new Date(Date.parse('2026-12-14T11:00:00Z') + min * 60_000).toISOString();
  const limit = { name: '5-hour', resets: '3:20am (UTC)' };
  const stop = (min: number, over: Partial<RawComment> = {}) => comment(limitComment(base), { created_at: at(min), ...over });
  const failed = (min: number, login = BOT) => comment('Zforge run failed at stage build (iteration 1). See u', { created_at: at(min), user: { login } });
  const command = (min: number, over: Partial<RawComment> = {}) =>
    comment('/zforge', { created_at: at(min), user: { login: 'ann' }, author_association: 'MEMBER', ...over });
  const listed = (start: number, over: Partial<RawRun> = {}): RawRun => ({ ...run, run_started_at: at(start), updated_at: at(start + 5), ...over });
  const of = (comments: RawComment[], runs: RawRun[] = [], commit: string | null = at(0), now = at(15)) => stopOf(comments, {}, runs, commit, Date.parse(now));

  it('the newest limit comment by the workflow is the state, since its time', () => {
    expect(of([stop(4)], [listed(0)])).toEqual({ status: 'limited', since: at(4), limit });
    const weekly = comment(limitComment({ ...base, runId: '124', limit: { name: 'weekly', resets: null } }), { created_at: at(9) });
    expect(of([weekly, stop(4)])).toEqual({ status: 'limited', since: at(9), limit: { name: 'weekly', resets: null } });
    expect(of([])).toBeNull();
    expect(of([stop(4, { user: { login: 'mallory' } })])).toBeNull();
    expect(of([comment(`see\n${limitComment(base)}`)])).toBeNull();
    expect(of([failed(9)])).toBeNull();
  });
  it('a listed run started after it, or one under way or waiting, wins', () => {
    expect(of([stop(4)], [listed(6, { conclusion: 'success' }), listed(0)])).toBeNull();
    for (const status of ['in_progress', 'queued', 'waiting']) expect(of([stop(4)], [listed(0, { status, conclusion: null })])).toBeNull();
  });
  it('a commit more than 2 minutes newer moved the change on', () => {
    expect(of([stop(4)], [], at(6))).toEqual({ status: 'limited', since: at(4), limit });
    expect(of([stop(4)], [], at(7))).toBeNull();
    expect(of([stop(4), command(5)], [], at(8))).toBeNull();
    expect(of([stop(4)], [], null)).not.toBeNull();
  });
  it('a later "run failed" comment by the workflow is failed, since its time', () => {
    expect(of([stop(4), failed(9)])).toEqual({ status: 'failed', since: at(9), limit: null });
    expect(of([failed(3), stop(4)])?.status).toBe('limited');
    expect(of([stop(4), failed(9, 'mallory')])?.status).toBe('limited');
  });
  it('the evidence commit a failing run pushes before its comment does not hide the failure', () => {
    expect(of([stop(4), command(60), failed(75)], [], at(74))).toEqual({ status: 'failed', since: at(75), limit: null });
    expect(of([stop(4), failed(75)], [], at(78))).toBeNull();
  });
  it('a later /zforge by a person who may start a run is the agent at work', () => {
    for (const author_association of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
      expect(of([stop(4), command(9, { author_association })])).toEqual({ status: 'agent', since: at(9), limit: null });
    }
    expect(of([stop(4), command(9, { body: '/zforge fix the test\nplease' })])?.status).toBe('agent');
    for (const no of [
      command(9, { author_association: 'CONTRIBUTOR' }),
      command(9, { author_association: undefined }),
      command(9, { user: { login: 'other[bot]' } }),
      command(9, { body: '/zforged' }),
      command(9, { body: 'try\n/zforge' }),
      command(3),
    ]) expect(of([stop(4), no])?.status).toBe('limited');
  });
  it('of a failure and a command, the later one wins', () => {
    expect(of([stop(4), failed(9), command(12)])?.status).toBe('agent');
    expect(of([failed(12), stop(4), command(9)])?.status).toBe('failed');
  });

  const said = (body: string, min = 9, login = BOT) => comment(body, { created_at: at(min), user: { login } });
  it('every ending the workflow comments on without success is failed', () => {
    for (const body of [
      'Zforge run failed at stage build (iteration 1). See u',
      'Zforge run failed; see workflow logs.',
      '<!-- zforge:stopped -->\nZforge run failed; see workflow logs.',
      '<!-- zforge:stopped -->\nZforge stopped before it reached this change: a step that prepares the job failed (u).',
      'Zforge stopped: protected files differ from the default branch. The agent was not run.',
      '<!-- zforge:revoke-approvals -->\nZforge stopped: the branch was rewound. Approvals: removed.',
      '<!-- zforge:update-refused a b -->\n<!-- zforge:command-handled 7 -->\nZforge stopped: zforge/x was not updated.',
      '<!-- zforge:jira-stop unread -->\r\nZforge stopped: the Jira ticket A-1 does not let the run go on.',
      'Zforge iteration cap reached; re-trigger to continue.',
      '<!-- zforge:command-failed 7 -->\nZforge: the run for the `/zforge fix` (comment 7) failed (see the workflow logs).',
      'Zforge: the deploy failed (exit 1); see zforge-evidence/x/deploy.json.',
      'Zforge: the deploy ran (exit 0) but deploy.json could not be persisted. See the workflow logs.',
    ]) {
      expect(of([stop(4), said(body)]), body).toEqual({ status: 'failed', since: at(9), limit: null });
      expect(of([stop(4), said(body, 9, 'mallory')])?.status, body).toBe('limited');
    }
    for (const body of [
      'see: Zforge stopped: x',
      '<!-- other -->\nZforge stopped: x',
      'Zforge: deployed (see zforge-evidence/x/deploy.json).',
      'Zforge: the verification of stage verify was not recorded: the tests failed.',
      'Zforge: a concurrent push to zforge/x raced the evidence persist.',
    ]) expect(of([stop(4), said(body)])?.status, body).toBe('limited');
  });
  it('a second pause the workflow could not mark is paused, with no name or reset', () => {
    const body = 'Zforge paused at stage build: the usage limit was reached. See u';
    expect(of([stop(4), command(5), said(body)])).toEqual({ status: 'limited', since: at(9), limit: { name: null, resets: null } });
  });
  it('the workflow\'s stops in the present layout are failed, its unmarked pause is paused, and its notices are neither', () => {
    const stopped = (why: string, todo = 'comment `/zforge` to try again.'): string => signed(stopText({ why, todo }));
    for (const why of [
      'the run failed',
      'the run failed while building the change',
      'the run reached its iteration cap (its limit of agent steps)',
      'the deploy failed',
      'the deploy ran but its record was not saved',
      'protected files differ from `main`',
    ]) expect(of([stop(4), said(stopped(why))]), why).toEqual({ status: 'failed', since: at(9), limit: null });
    const pause = stopped('the usage limit was reached', 'after the limit resets, comment `/zforge` to try again.');
    expect(of([stop(4), command(5), said(pause)])).toEqual({ status: 'limited', since: at(9), limit: { name: null, resets: null } });
    for (const note of [
      '**Deployed.**\n\n> [!IMPORTANT]\n> **Your turn: merge this change.** Use GitHub\'s merge button.',
      '**Not marked as verified yet.**\n\nThe verification was not recorded: the trusted tests failed.',
      '**Saved, on top of a push made at the same time.**\n\nSomeone pushed.',
      '**The tests already fail before the build changes anything.**',
      '**The fix was not kept.**\n\n> [!IMPORTANT]\n> If you still want it, comment `/zforge fix`.',
      '<!-- zforge:resolve-kept a b -->\n**The branch was not put back.**',
    ]) expect(of([stop(4), said(signed(note))])?.status, note).toBe('limited');
  });
  it('a /zforge with nothing to show for it stops being the agent after the longest run job', () => {
    expect(of([stop(4), command(9)], [], at(0), at(9 + 100))?.status).toBe('agent');
    expect(of([stop(4), command(9)], [], at(0), at(9 + 101))).toEqual({ status: 'limited', since: at(4), limit });
    // Back to the stop before it, which may be a failure.
    expect(of([stop(4), failed(5), command(9)], [], at(0), at(200))).toEqual({ status: 'failed', since: at(5), limit: null });
    // A failure stays a failure.
    expect(of([stop(4), command(9), failed(12)], [], at(0), at(500))?.status).toBe('failed');
  });
  it('a gate or conflict comment by the workflow after the last stop ends the state', () => {
    for (const mark of ['<!-- zforge:spec-ready 2026 -->', '<!-- zforge:plan-ready 2026 -->', '<!-- zforge:await-review -->', '<!-- zforge:await-deploy-approval -->', '<!-- zforge:await-ci abc running -->', '<!-- zforge:conflict-help a b -->']) {
      const gate = said(`${mark}\ntext`);
      expect(of([stop(4), command(5), gate]), mark).toBeNull();
      expect(of([stop(4), gate]), mark).toBeNull();
      expect(of([stop(4), gate, command(12)]), mark).toBeNull();
      expect(of([stop(4), command(5), said(`${mark}\ntext`, 9, 'mallory')])?.status, mark).toBe('agent');
      // A later stop is not moved on by an earlier gate.
      expect(of([stop(4), gate, failed(12)])?.status, mark).toBe('failed');
    }
  });
  const commandFailed = (min: number) => said('<!-- zforge:command-failed 7 -->\nZforge: the run for the `/zforge fix` (comment 7) failed (see the workflow logs).', min);
  it('the command of the run that paused is not a later failure', () => {
    expect(of([command(3, { body: '/zforge fix x' }), stop(4), commandFailed(4 + 1 / 60)])).toEqual({ status: 'limited', since: at(4), limit });
    expect(of([stop(4), commandFailed(6)])?.status).toBe('limited');
    expect(of([stop(4), commandFailed(7)])).toEqual({ status: 'failed', since: at(7), limit: null });
    // Also after a second pause the workflow could not mark.
    expect(of([stop(4), said('Zforge paused at stage build: x', 20), commandFailed(21)])?.status).toBe('limited');
    // Only that text: another ending a second later is a failure.
    expect(of([stop(4), failed(4 + 1 / 60)])?.status).toBe('failed');
  });
  it('a resolved pause does not come back', () => {
    expect(of([stop(4), command(5), command(60)], [], at(20), at(240))).toBeNull();
  });
  it('a run that dies without a word falls back to the stop before it', () => {
    const comments = [stop(4), command(5), failed(8 + 1 / 60), command(20)];
    expect(of(comments, [], at(8), at(30))).toEqual({ status: 'agent', since: at(20), limit: null });
    expect(of(comments, [], at(8), at(20 + 101))).toEqual({ status: 'failed', since: at(8 + 1 / 60), limit: null });
  });
  it('only a command the workflow starts a run for counts', () => {
    for (const body of ['/zforge', '/zforge revise more', '/zforge fix', '/zforge update']) expect(of([stop(4), command(9, { body })])?.status, body).toBe('agent');
    for (const body of ['/zforge foo', '/zforge Fix', '/zforged']) expect(of([stop(4), command(9, { body })])?.status, body).toBe('limited');
  });
  it('a skipped or cancelled listed run does not hide the pause', () => {
    for (const conclusion of ['skipped', 'cancelled']) {
      expect(of([stop(4)], [listed(6, { conclusion })])?.status).toBe('limited');
      expect(of([stop(4)], [listed(8, { conclusion }), listed(6, { conclusion: 'success' })])).toBeNull();
      expect(of([stop(4)], [listed(8, { conclusion }), listed(0, { status: 'in_progress', conclusion: null })])).toBeNull();
    }
  });
  it('the agent is compared with its command, not with the pause', () => {
    expect(of([stop(10), command(20), failed(36), command(40)], [], at(35), at(45))).toEqual({ status: 'agent', since: at(40), limit: null });
    expect(of([stop(10), command(20)], [], at(23), at(25))).toBeNull();
  });
});

const paused = (pr: number, limit: { name: string | null; resets: string | null } = { name: '5-hour', resets: '3:20am (UTC)' }, over: Partial<ChangeView> = {}): ChangeView =>
  change(pr, { stage: 'build', status: 'limited', waitingSince: null, current: { kind: 'limited', since: iso(4 * MIN) }, limit, ...over });
const unknown = (pr: number) => paused(pr, { name: null, resets: null });

describe('what a paused change says', () => {
  it('row, full words, badge and timer', () => {
    const v = paused(1);
    expect(shortStatus(v)).toBe('paused · usage limit');
    expect(rowStatus(v)).toEqual({ text: 'paused · 5-hour usage limit · resets 3:20am (UTC)', tone: 'y' });
    expect(badgeText(v)).toBe('PAUSED · USAGE LIMIT');
    expect(timerText(v, NOW)).toBe('4m00s ago');
    expect(rowTimer(v, NOW)).toEqual({ agent: false, timer: '4m ago' });
    expect(segments(v)).toContain('wait');
    expect(segTones(v)).toContain('y');
  });
  it('says nothing about a name or a reset it does not know', () => {
    const v = unknown(1);
    expect(rowStatus(v).text).toBe('paused · usage limit');
    expect(badgeText(v)).toBe('PAUSED · USAGE LIMIT');
    expect(changeText(v, NOW).split('\n')[0]).toBe('#1 Change 1 — paused · usage limit');
    for (const text of [rowStatus(v).text, badgeText(v), changeText(v, NOW)]) expect(text).not.toMatch(/null|undefined|resets/);
  });
  it('the text of one change names the limit and the reset', () => {
    expect(changeText(paused(1), NOW).split('\n')[0]).toBe('#1 Change 1 — paused · 5-hour usage limit · resets 3:20am (UTC)');
  });
  it('the summary counts it apart from waiting and failed', () => {
    const s = snapshot(health(), { open: [change(1), paused(2), change(3, { status: 'failed', stage: 'build' })] });
    expect(overviewText(s, NOW).split('\n')[0]).toContain('3 open, 1 waiting on people, 1 paused at a usage limit, 1 failed.');
    const none = snapshot(health(), { open: [change(1)] });
    expect(overviewText(none, NOW).split('\n')[0]).toContain('1 open, 1 waiting on people, 0 failed.');
  });
  it('is no approval to give: not in the waiting list', () => {
    expect(waitingFor([paused(1)], 'me', [], NOW)).toEqual([]);
    expect(waitingText([], NOW)).toBe('Nothing is waiting on a person.');
    expect(waitingText([], NOW, 1)).toBe('Nothing is waiting on a person.\n\n1 change is paused at a usage limit.');
    expect(waitingText([{ ...change(1), mine: false }], NOW, 2).split('\n\n').at(-1)).toBe('2 changes are paused at a usage limit.');
  });
  it('is ordered with the waiting and failed changes, and counts as waiting on the board', () => {
    const working = change(1, { status: 'agent', stage: 'build', current: { kind: 'agent-ci', since: iso(60 * MIN) } });
    const mine = paused(2);
    const other = paused(3, undefined, { issueAuthor: 'x', owner: 'x' });
    expect(inFlightOrder([working, other, mine], 'me', [], NOW).map((x) => x.v.pr)).toEqual([2, 3, 1]);
    expect(stateOf(mine)).toBe('waiting');
    expect(filterChanges([working, mine], { ...NO_FILTERS, state: 'failed' })).toEqual([]);
    expect(filterChanges([working, mine], NO_FILTERS).map((v) => v.pr)).toEqual([2, 1]);
  });
  it('gives a notice that it paused, not that it failed', () => {
    const was = new Map([[1, change(1, { status: 'agent', stage: 'build', waitingSince: null })]]);
    expect(toastsFrom(was, [paused(1)], [], () => true)).toEqual(['#1 paused at the usage limit']);
    expect(toastsFrom(new Map([[1, paused(1)]]), [paused(1)], [], () => true)).toEqual([]);
  });
  it('a local run may start on it, and it then no longer shows the limit', () => {
    const r = { v: 1 as const, change: 'issue-1', stage: 'build', startedAt: iso(2 * MIN), updatedAt: iso(MIN), pid: 1, state: 'running' as const, latestLine: null };
    const out = withLocal(paused(1), r, NOW);
    expect(out).toMatchObject({ status: 'agent', current: { kind: 'agent-local' } });
    expect('limit' in out).toBe(false);
  });
});

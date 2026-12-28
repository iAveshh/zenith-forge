import { describe, expect, it } from 'vitest';
import type { ChangeView } from '../../src/status-app/change.js';
import type { Health } from '../../src/status-app/health.js';
import type { Snapshot } from '../../src/status-app/store.js';
import { ageText, changeText, inFlightText, overviewText, waitingText } from '../../src/status-app/text.js';
import { summarize } from '../../src/evidence/spend.js';
import { inFlightOrder } from '../../src/status-app/waiting.js';

const NOW = Date.parse('2026-12-14T12:12:00Z');
const view = (o: Partial<ChangeView> = {}): ChangeView => ({
  pr: 16, id: 'issue-15', title: 'Show sensible file sizes for empty and one-byte pastes',
  url: 'https://github.com/iAveshh/zforge-trial-pastebin/pull/16', issue: 15, issueAuthor: 'me',
  stage: 'await-deploy-approval', status: 'waiting', waitingSince: '2026-12-14T12:00:00Z',
  tests: 'passed', verdict: 'APPROVE', costUsd: 0.055, deployed: null, tier: 'low', branch: 'zforge/issue-15',
  updatedAt: '2026-12-14T12:00:00Z', timeline: [], current: { kind: 'waiting', since: '2026-12-14T12:00:00Z' }, owner: 'me', ...o,
});
const health = (o: Partial<Health> = {}): Health => ({
  windowDays: 14, merged: 0, mergedPrior: 0, medianTicketToMergeMs: null, waitingShare: null, costTotal: 0,
  costPerChange: null, costMissing: 0, topSpend: [], costPartial: 0, splitLeftOut: 0, closedLeftOut: 0, enoughHistory: false, cleanShare: null, avgReviewRounds: null, approvalWaits: [], extraRuns: null,
  trends: { merged: [], leadMs: [], waitingShare: [], cleanShare: [], spend: [], reviewRounds: [] }, prior: { leadMs: null, waitingShare: null, cleanShare: null }, recent: [], recentTotal: 0,
  medianStageMs: { spec: 180_000, plan: 180_000, build: 180_000, verify: 180_000, review: 180_000, deploy: 180_000 }, ...o,
});
const snap = (o: Partial<Snapshot> = {}): Snapshot => ({
  repo: 'iAveshh/x', login: 'me', reviewers: [], open: [], health: health(), updatedAt: NOW, paused: false, error: null, ...o,
});

describe('text answers', () => {
  it('changeText for a waiting change', () => {
    expect(changeText(view(), NOW)).toBe('#16 Show sensible file sizes for empty and one-byte pastes — waiting on deploy approval for 12m\ntests passed · review APPROVE · $0.055 · https://github.com/iAveshh/zforge-trial-pastebin/pull/16');
  });
  it('state texts', () => {
    expect(changeText(view({ stage: 'await-spec-approval' }), NOW)).toContain('waiting on spec approval for');
    expect(changeText(view({ ticket: { key: 'ABC-12', url: 'https://acme.atlassian.net/browse/ABC-12' } }), NOW)).toMatch(/pull\/16 · Jira ABC-12 https:\/\/acme\.atlassian\.net\/browse\/ABC-12$/);
    expect(changeText(view({ ticket: { key: 'ABC-12', url: null } }), NOW)).toMatch(/pull\/16 · Jira ABC-12$/);
    expect(changeText(view({ stage: 'await-plan-approval' }), NOW)).toContain('waiting on plan approval for');
    expect(changeText(view({ stage: 'await-review' }), NOW)).toContain('waiting on the high-risk review for');
    expect(changeText(view({ stage: 'pending-deployment' }), NOW)).toContain('waiting on deploy approval for');
    expect(changeText(view({ stage: 'await-ci' }), NOW)).toContain('waiting on your CI for 12m');
    expect(changeText(view({ stage: 'ci' }), NOW)).toContain('waiting on your CI for 12m');
  });
  it('a change on the short road says so', () => {
    expect(changeText(view({ stage: 'await-spec-approval', road: { state: 'short' } }), NOW).split('\n')[0]).toContain('waiting on spec approval for 12m · short road');
    expect(changeText(view({ status: 'done', road: { state: 'accepted' } }), NOW).split('\n')[0]).toMatch(/ — done · accepted as built after the short road$/);
  });
  it('a stop says why and what a person can do', () => {
    const t = changeText(view({ stage: 'await-plan-approval', road: { state: 'stopped', reason: 'it is larger than a small change', todo: 'Add the label x.' } }), NOW).split('\n');
    expect(t[0]).toContain('no longer fits the short road: it is larger than a small change');
    expect(t[0]).not.toContain('plan approval');
    expect(t).toContain('What you can do: Add the label x.');
  });
  it('non-waiting states and missing cost', () => {
    expect(changeText(view({ status: 'agent', stage: 'implement' as never, costUsd: null, tests: 'unknown' }), NOW)).toBe(
      '#16 Show sensible file sizes for empty and one-byte pastes — agent working (implement)\ntests unknown · review APPROVE · cost not reported · https://github.com/iAveshh/zforge-trial-pastebin/pull/16');
    expect(changeText(view({ status: 'failed' }), NOW).split('\n')[0]).toMatch(/ — failed$/);
    expect(changeText(view({ status: 'done' }), NOW).split('\n')[0]).toMatch(/ — done$/);
  });
  it('a cost of 0 without a run is not a figure', () => {
    for (const spend of [undefined, null]) expect(changeText(view({ costUsd: 0, spend }), NOW)).toContain(' · cost not reported · ');
  });
  const spend = summarize({ costUsd: 1.4, runs: [{ stage: 'build', model: null, costUsd: 1.4, billing: 'licence', tokens: { input: 1, cacheWrite: 1199, cacheRead: 2000, output: 30 } }] });
  it('changeText of a run that gave no figure says unknown', () => {
    const t = changeText(view({ costUsd: null, spend: summarize({ costUsd: 0, runs: [{ stage: 'build', model: null, costUsd: null }] }) }), NOW);
    expect(t).toContain(' · unknown; 1 run gave no figure · ');
    expect(t).not.toContain('not reported');
  });
  it('changeText says who is billed and lists each agent', () => {
    const t = changeText(view({ spend }), NOW).split('\n');
    expect(t[1]).toContain(' · worth about $1.40 at API prices, on a Claude licence (an estimate, not a bill) · ');
    expect(t.slice(2)).toEqual(['| Agent | Runs | New input | Cached input | Output | At API prices |', '|---|---:|---:|---:|---:|---:|', '| Build | 1 | 1.2k | 2.0k | 30 | $1.40 |', '| **Total** | 1 | 1.2k | 2.0k | 30 | **$1.40** |']);
    expect(waitingText([{ ...view({ spend }), mine: true }], NOW)).not.toContain('| Agent |');
  });
  it('overviewText lists each agent over the merged changes', () => {
    const t = overviewText(snap({ open: [view()], health: health({ merged: 2, costTotal: 1.4, spend }) }), NOW);
    expect(t).toContain('By agent, at API prices (merged, last 14 days):\n- Build: 1 run, 3.2k tokens, $1.40\n');
    expect(t).not.toContain('spent');
  });
  it('waitingText', () => {
    expect(waitingText([])).toBe('Nothing is waiting on a person.');
    const t = waitingText([{ ...view(), mine: true }, { ...view({ pr: 17, title: 'B' }), mine: false }], NOW);
    expect(t).toContain('#16 Show sensible file sizes for empty and one-byte pastes (yours) — waiting');
    expect(t).toContain('#17 B — waiting');
  });
  it('ageText', () => {
    expect(ageText(12 * 60_000)).toBe('12m');
    expect(ageText(3 * 3600_000)).toBe('3h');
    expect(ageText(26 * 3600_000)).toBe('1d 2h');
  });
  it('overviewText', () => {
    expect(overviewText(snap())).toBe('iAveshh/x: no zforge changes yet.');
    const few = overviewText(snap({ open: [view()], health: health({ merged: 2, costTotal: 0.5 }) }));
    expect(few).toContain('not enough history yet');
    expect(few).toContain('Last 14 days: 2 merged, $0.50 at API prices;');
    const full = overviewText(snap({
      open: [view(), view({ pr: 3, title: 'Broken', status: 'failed', issueAuthor: 'other' })], paused: true, error: 'rate limited',
      health: health({ merged: 5, mergedPrior: 3, medianTicketToMergeMs: 26 * 3600_000, waitingShare: 0.62, cleanShare: 0.8, costTotal: 1.234, costPerChange: 0.247, enoughHistory: true,
        approvalWaits: [{ kind: 'spec', medianMs: 2 * 3600_000, changes: 5 }, { kind: 'review', medianMs: 12 * 60_000, changes: 1 }], extraRuns: { total: 7, changes: 4 } }),
    }), NOW);
    const out = full.split('\n');
    expect(out[0]).toBe('rate limited');
    expect(out[1]).toBe('iAveshh/x: 2 open, 1 waiting on people, 1 failed. (updates paused)');
    expect(out.slice(2, 10)).toEqual([
      'Last 14 days:',
      '- merged: 5 (3 before)',
      '- ticket to merge: 1d 2h',
      '- time waiting on people: 62% of tracked time (vs agent work)',
      '- median wait at each approval: spec 2h (5 changes), review 12m (1 change)',
      '- merged without a failed run: 80%',
      '- extra agent runs: at least 7 over 4 changes (a stage run again, or a fix run; a run that left no commit is not seen)',
      '- spend: $1.23 at API prices ($0.247 per change)',
    ]);
    expect(out.slice(10)).toEqual([
      'Open changes:',
      '#16 Show sensible file sizes for empty and one-byte pastes (yours) — waiting on deploy approval for 12m',
      '#3 Broken — failed',
    ]);
    expect(full).not.toContain('tests passed');
  });
  it('overviewText says "at least" and how many changes gave no full figure', () => {
    const t = overviewText(snap({ health: health({ merged: 5, medianTicketToMergeMs: 3600_000, enoughHistory: true, costTotal: 1.234, costPerChange: 0.247, costPartial: 2 }) }));
    expect(t).toContain('- spend: at least $1.23 at API prices (at least $0.247 per change); 2 changes gave no full figure');
    // The average leaves a change without any cost out, so it is no lower bound.
    const missing = overviewText(snap({ health: health({ merged: 5, medianTicketToMergeMs: 3600_000, enoughHistory: true, costTotal: 1.234, costPerChange: 0.247, costPartial: 1, costMissing: 1 }) }));
    expect(missing).toContain('at least $1.23 at API prices (about $0.247 per change)');
    const few = overviewText(snap({ health: health({ merged: 1, costTotal: 0, costPartial: 1, costMissing: 1 }) }));
    expect(few).toContain('Last 14 days: 1 merged, spend not reported; not enough history yet');
    const all = overviewText(snap({ health: health({ merged: 5, medianTicketToMergeMs: 3600_000, enoughHistory: true, costTotal: 0, costPerChange: null, costPartial: 5, costMissing: 5 }) }));
    expect(all).toContain('- spend: not reported');
    expect(all).not.toContain('$0.00');
  });
  it('overviewText lists the merged changes with the highest spend after the agents', () => {
    const topSpend = [{ pr: 12, title: 'Big one', costUsd: 1.4 }, { pr: 11, title: 'Partial', costUsd: 0.5, partial: true as const }];
    const lines = overviewText(snap({ health: health({ merged: 2, topSpend }) })).split('\n');
    const at = lines.indexOf('Highest spend (merged, last 14 days):');
    expect(lines.slice(at + 1, at + 3)).toEqual(['- #12 Big one: $1.40', '- #11 Partial: $0.50+']);
    expect(overviewText(snap({ health: health({ merged: 2 }) }))).not.toContain('Highest spend');
  });
  it('overviewText leaves out approvals without data and says when extra runs could not be counted', () => {
    const t = overviewText(snap({ health: health({ merged: 5, medianTicketToMergeMs: 3600_000, enoughHistory: true }) }));
    expect(t).not.toContain('median wait');
    expect(t).toContain('- extra agent runs: not measured (the evidence commits could not be counted)');
    const none = overviewText(snap({ health: health({ merged: 5, medianTicketToMergeMs: 3600_000, enoughHistory: true, extraRuns: { total: 0, changes: 5 } }) }));
    expect(none).toContain('- extra agent runs: none seen over 5 changes (');
  });
  it('overviewText says how many closed changes could not be read', () => {
    expect(overviewText(snap({ health: health({ merged: 2, closedLeftOut: 1 }) }))).toContain('1 closed change could not be read.');
    expect(overviewText(snap({ health: health({ closedLeftOut: 3 }) }))).toBe('iAveshh/x: no zforge changes yet.\n3 closed changes could not be read.');
    expect(overviewText(snap({ health: health({ merged: 2 }) }))).not.toContain('could not be read');
  });
  it('overviewText with too little history still lists every open change', () => {
    const t = overviewText(snap({ open: [view({ status: 'agent', stage: 'build', current: { kind: 'agent-local', since: null } })], health: health({ merged: 1 }) }), NOW);
    expect(t).toContain('not enough history yet');
    expect(t.split('\n').slice(-2)).toEqual(['Open changes:', '#16 Show sensible file sizes for empty and one-byte pastes (yours) — agent working locally (build)']);
  });
  it('a change waiting for a local run says so', () => {
    expect(changeText(view({ status: 'agent', stage: 'build', current: { kind: 'waiting-local', since: null } }), NOW).split('\n')[0]).toMatch(/ — waiting for a local run \(build\)$/);
  });
  it('inFlightText: one line per change, in inFlightOrder', () => {
    expect(inFlightText([])).toBe('No open zforge changes.');
    const ago = (m: number) => new Date(NOW - m * 60_000).toISOString();
    const working = view({ pr: 1, title: 'W', status: 'agent', stage: 'build', waitingSince: null, issueAuthor: 'other', current: { kind: 'agent-ci', since: ago(10) } });
    const waitLong = view({ pr: 2, title: 'L', issueAuthor: 'other', waitingSince: ago(120), current: { kind: 'waiting', since: ago(120) } });
    const failed = view({ pr: 3, title: 'F', status: 'failed', stage: 'build', waitingSince: null, issueAuthor: 'other', current: { kind: 'failed', since: ago(30) } });
    const mineShort = view({ pr: 4, title: 'M', waitingSince: ago(5), current: { kind: 'waiting', since: ago(5) } });
    const list = inFlightOrder([working, waitLong, failed, mineShort], 'me', [], NOW);
    expect(list.map((x) => [x.v.pr, x.mine])).toEqual([[4, true], [2, false], [3, false], [1, false]]);
    expect(inFlightText(list, NOW).split('\n')).toEqual([
      '#4 M (yours) — waiting on deploy approval for 5m',
      '#2 L — waiting on deploy approval for 2h',
      '#3 F — failed',
      '#1 W — agent working (build)',
    ]);
  });
  it('inFlightOrder: working changes longest-running first; a review is yours when you are a reviewer', () => {
    const ago = (m: number) => new Date(NOW - m * 60_000).toISOString();
    const a = view({ pr: 1, status: 'agent', issueAuthor: 'x', current: { kind: 'agent-ci', since: ago(5) } });
    const b = view({ pr: 2, status: 'agent', issueAuthor: 'x', current: { kind: 'agent-local', since: ago(50) } });
    const r = view({ pr: 3, stage: 'await-review', issueAuthor: 'x', waitingSince: ago(1) });
    expect(inFlightOrder([a, b, r], 'Me', ['me'], NOW).map((x) => [x.v.pr, x.mine])).toEqual([[3, true], [2, false], [1, false]]);
  });
  it('inFlightOrder: a change waiting for a local run groups with the waiting changes, not the working ones', () => {
    const ago = (m: number) => new Date(NOW - m * 60_000).toISOString();
    const working = view({ pr: 1, status: 'agent', issueAuthor: 'x', waitingSince: null, current: { kind: 'agent-ci', since: ago(90) } });
    const local = view({ pr: 2, status: 'agent', stage: 'build', issueAuthor: 'x', waitingSince: null, current: { kind: 'waiting-local', since: ago(10) } });
    const waiting = view({ pr: 3, issueAuthor: 'x', waitingSince: ago(5), current: { kind: 'waiting', since: ago(5) } });
    const mineLocal = view({ pr: 4, status: 'agent', stage: 'build', issueAuthor: 'me', waitingSince: null, current: { kind: 'waiting-local', since: ago(1) } });
    expect(inFlightOrder([working, local, waiting, mineLocal], 'me', [], NOW).map((x) => x.v.pr)).toEqual([4, 2, 3, 1]);
  });
});

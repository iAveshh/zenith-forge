import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { limitComment } from '../../src/harness/usage-limit.js';
import type { ChangeView } from '../../src/status-app/change.js';
import type { PullSummary } from '../../src/status-app/change.js';
import type { ReadClient } from '../../src/status-app/github.js';
import { GithubReadError } from '../../src/status-app/github.js';
import { type ApprovalKind, computeHealth, mergedChanges, type ClosedChange } from '../../src/status-app/health.js';
import { readClosed } from '../../src/status-app/health.js';
import { extraRunsOf, parseCommits } from '../../src/status-app/trailers.js';
import { waitingFor } from '../../src/status-app/waiting.js';

const H = 3600_000;
const D = 24 * H;
const now = Date.parse('2026-12-14T12:00:00Z');
const ago = (ms: number): string => new Date(now - ms).toISOString();

const view = (o: Partial<ChangeView> & { pr: number }): ChangeView => ({
  id: `issue-${o.pr}`,
  title: `t${o.pr}`,
  url: '',
  issue: o.pr,
  issueAuthor: 'bob',
  stage: 'await-spec-approval',
  status: 'waiting',
  waitingSince: null,
  tests: 'unknown',
  verdict: 'see review',
  costUsd: null,
  deployed: null,
  tier: 'medium',
  branch: `zforge/issue-${o.pr}`,
  updatedAt: ago(0),
  timeline: [],
  current: { kind: 'waiting', since: null },
  owner: 'bob',
  ...o,
});

const closed = (pr: number, mergedAgo: number | null, o: Partial<ClosedChange> = {}): ClosedChange => ({
  pr,
  title: `t${pr}`,
  url: `https://github.com/o/r/pull/${pr}`,
  owner: 'bob',
  failedRun: false,
  stageMs: {},
  mergedAt: mergedAgo === null ? null : ago(mergedAgo),
  ticketAt: ago((mergedAgo ?? 0) + H),
  costUsd: null,
  waits: [],
  agentRuns: [],
  ...o,
});
const span = (ms: number, kind: ApprovalKind = 'spec') => ({ kind, from: '2026-12-01T00:00:00Z', to: new Date(Date.parse('2026-12-01T00:00:00Z') + ms).toISOString() });

describe('waitingFor', () => {
  it('marks mine first, then the longest wait', () => {
    const A = view({ pr: 1, waitingSince: ago(3 * H), issueAuthor: 'bob' });
    const B = view({ pr: 2, waitingSince: ago(D), issueAuthor: 'me' });
    const C = view({ pr: 3, stage: 'await-review', tier: 'high', waitingSince: ago(10 * 60_000) });
    const Dd = view({ pr: 4, status: 'agent', stage: 'build' as never });
    expect(waitingFor([A, B, C, Dd], 'me', ['me'], now).map((x) => [x.pr, x.mine])).toEqual([[2, true], [3, true], [1, false]]);
  });
  it('a review wait is not mine when I am not a reviewer', () => {
    const C = view({ pr: 3, stage: 'await-review', waitingSince: ago(H) });
    expect(waitingFor([C], 'me', ['you'], now)[0].mine).toBe(false);
  });
});

describe('computeHealth', () => {
  it('counts merged in the window and the window before; closed unmerged never counts', () => {
    const h = computeHealth(
      [closed(1, 1 * D), closed(2, 5 * D), closed(3, 13 * D), closed(4, 20 * D), closed(5, 30 * D), closed(6, null), closed(7, 2 * D, { mergedAt: null })],
      [],
      now,
    );
    expect(h).toMatchObject({ windowDays: 14, merged: 3, mergedPrior: 1 });
  });
  it('median ticket to merge', () => {
    const h = computeHealth([closed(1, D, { ticketAt: ago(D + H) }), closed(2, D, { ticketAt: ago(D + 2 * H) }), closed(3, D, { ticketAt: ago(D + 10 * H) })], [], now);
    expect(h.medianTicketToMergeMs).toBe(2 * H);
    expect(h.enoughHistory).toBe(true);
  });
  it('waiting share = waits / (waits + agent runs), leaving out changes without times', () => {
    const h = computeHealth(
      [
        closed(1, D, { waits: [span(5 * H)], agentRuns: [span(3 * H)] }),
        closed(2, D, { waits: [span(3 * H)], agentRuns: [span(2 * H)] }),
        closed(3, D, { waits: [span(H)], agentRuns: [] }),
        closed(4, 20 * D, { waits: [span(H)], agentRuns: [span(H)] }),
      ],
      [],
      now,
    );
    expect(h.waitingShare).toBeCloseTo(8 / 13, 2);
    expect(h.splitLeftOut).toBe(1);
  });
  it('totals tokens and spend for each agent over the merged changes of the window', () => {
    const record = (stage: string, costUsd: number) => ({ costUsd, runs: [{ stage, model: null, costUsd, tokens: { input: 1, cacheWrite: 2, cacheRead: 3, output: 4 } }] });
    const h = computeHealth([closed(1, D, { cost: record('build', 0.5) }), closed(2, D, { cost: record('build', 0.25) }), closed(3, D, { cost: { costUsd: 1 } }), closed(4, 20 * D, { cost: record('verify', 9) })], [], now);
    expect(h.spend?.rows.map((r) => [r.agent, r.runs, r.costUsd.sum])).toEqual([['Build', 2, 0.75], ['Earlier runs', null, 1]]);
    expect(h.spend?.total.output).toMatchObject({ sum: 8, unknown: true });
    expect('spend' in computeHealth([closed(1, D)], [], now)).toBe(false);
  });
  it('counts the merged changes that gave no full figure', () => {
    const partial = { costUsd: 0.5, runs: [{ stage: 'build', model: null, costUsd: 0.5 }, { stage: 'verify', model: null, costUsd: null }] };
    const h = computeHealth([closed(1, D, { costUsd: 0.5, cost: partial }), closed(2, D, { costUsd: 0.44 }), closed(3, D), closed(4, 20 * D)], [], now);
    expect(h).toMatchObject({ costPartial: 2, costTotal: 0.94 });
    expect(h.spend?.total.costUsd.unknown).toBe(true);
    expect(computeHealth([closed(1, D, { costUsd: 0.5 })], [], now).costPartial).toBe(0);
  });
  it('a change without a readable cost marks the tokens of the total too, not only the dollars', () => {
    const cost = { costUsd: 0.5, runs: [{ stage: 'build', model: null, costUsd: 0.5, tokens: { input: 1, cacheWrite: 2, cacheRead: 3, output: 4 } }] };
    const total = computeHealth([closed(1, D, { costUsd: 0.5, cost }), closed(2, D)], [], now).spend?.total;
    for (const k of ['newInput', 'cached', 'output', 'costUsd'] as const) expect(total?.[k], k).toMatchObject({ unknown: true, none: false });
  });
  it('a record total below the sum of its runs is not lost when the changes are added up', () => {
    const low = { costUsd: 0, runs: [{ stage: 'build', model: null, costUsd: 5 }] };
    const h = computeHealth([closed(1, D, { cost: low }), closed(2, D, { cost: { costUsd: 3 } })], [], now);
    expect(h.spend?.total.costUsd.sum).toBe(8);
  });
  it('cost total and per change, counting changes without a cost', () => {
    const h = computeHealth([closed(1, D, { costUsd: 0.5 }), closed(2, D, { costUsd: 0.44 }), closed(3, D), closed(4, 20 * D, { costUsd: 9 })], [], now);
    expect(h).toMatchObject({ costTotal: 0.94, costMissing: 1 });
    expect(h.costPerChange).toBeCloseTo(0.47, 5);
  });
  it('fewer than 3 merged: not enough history, figures null', () => {
    const h = computeHealth([closed(1, D, { waits: [span(H)], agentRuns: [span(H)] }), closed(2, D)], [], now);
    expect(h).toMatchObject({ enoughHistory: false, medianTicketToMergeMs: null, waitingShare: null });
  });
  it('cleanShare is the share merged without a failed run', () => {
    const h = computeHealth([closed(1, D), closed(2, 2 * D), closed(3, 3 * D), closed(4, 4 * D, { failedRun: true }), closed(5, 5 * D)], [], now);
    expect(h.cleanShare).toBe(0.8);
    expect(h.trends.cleanShare[13]).toBe(0.8);
  });
  it('trends have 14 points; merged ends at the count; a window under 3 is a gap', () => {
    const h = computeHealth([closed(1, D / 2, { costUsd: 1 }), closed(2, 1.5 * D, { costUsd: 2 }), closed(3, 2.5 * D, { costUsd: 3 })], [], now);
    expect(h.trends.merged).toHaveLength(14);
    expect(h.trends.merged[13]).toBe(h.merged);
    expect(h.trends.merged[12]).toBe(2);
    expect(h.trends.leadMs[12]).toBeNull();
    expect(h.trends.leadMs[13]).toBe(h.medianTicketToMergeMs);
  });
  it('spend is cumulative and ends at costTotal', () => {
    const h = computeHealth([closed(1, D / 2, { costUsd: 1 }), closed(2, 1.5 * D, { costUsd: 2 }), closed(3, 2.5 * D, { costUsd: 3 })], [], now);
    expect(h.trends.spend[11]).toBe(3);
    expect(h.trends.spend[12]).toBe(5);
    expect(h.trends.spend[13]).toBe(h.costTotal);
    expect(h.costTotal).toBe(6);
  });
  it('prior holds the figures of the window 14 days ago', () => {
    const h = computeHealth([closed(1, 15 * D, { ticketAt: ago(15 * D + H) }), closed(2, 16 * D, { ticketAt: ago(16 * D + 3 * H) }), closed(3, 17 * D, { ticketAt: ago(17 * D + 2 * H), failedRun: true })], [], now);
    expect(h.prior).toMatchObject({ leadMs: 2 * H, cleanShare: 2 / 3 });
    expect(computeHealth([closed(1, D)], [], now).prior).toEqual({ leadMs: null, waitingShare: null, cleanShare: null });
  });
  it('recent holds merges of the last 7 days, newest first, at most 8', () => {
    const many = Array.from({ length: 10 }, (_, i) => closed(i + 1, (i + 1) * 0.5 * D));
    const h = computeHealth([...many, closed(50, 8 * D)], [], now);
    expect(h.recent.map((r) => r.pr)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(h.recent[0]).toEqual({ pr: 1, title: 't1', leadMs: H });
    expect(computeHealth([closed(1, 8 * D)], [], now).recent).toEqual([]);
  });

  it('recent is the newest by merge time, however the changes come, and recentTotal counts all of the 7 days', () => {
    // As GitHub lists them: by last update, which is not the order they merged in. #3 and #4 merged at the same time.
    const hours = [5, 11, 2, 2, 9, 1, 12, 7, 3, 10];
    const list = [...hours.map((h, i) => closed(i + 1, h * H)), closed(20, 8 * D), closed(21, null)];
    const h = computeHealth(list, [], now);
    expect(h.recent.map((r) => r.pr)).toEqual([6, 4, 3, 9, 1, 8, 5, 10]);
    expect(h.recentTotal).toBe(10);
    // The same order as the merged changes the card lists under "Show all".
    expect(h.recent.map((r) => r.pr)).toEqual(mergedChanges(list, now).slice(0, 8).map((m) => m.pr));
  });
  it('medianStageMs is the median with 3 or more samples, else 180000', () => {
    const c = (pr: number, build: number[]) => closed(pr, D, { stageMs: { build } });
    expect(computeHealth([c(1, [1000, 9000]), c(2, [5000])], [], now).medianStageMs).toMatchObject({ build: 5000, spec: 180000 });
    expect(computeHealth([c(1, [1000, 9000])], [], now).medianStageMs.build).toBe(180000);
  });
  it('fewer than 3 merged: every trend is all null', () => {
    const h = computeHealth([closed(1, D), closed(2, 2 * D)], [], now);
    for (const k of ['merged', 'leadMs', 'waitingShare', 'cleanShare', 'spend'] as const) expect(h.trends[k]).toEqual(Array(14).fill(null));
  });
});

describe('computeHealth: wait per approval', () => {
  it('is the median over the changes that waited there, in gate order, with how many they are; a kind nobody waited at is left out', () => {
    const h = computeHealth(
      [
        closed(1, D, { waits: [span(H, 'spec'), span(4 * H, 'plan')] }),
        closed(2, D, { waits: [span(3 * H, 'spec'), span(2 * H, 'plan')] }),
        closed(3, D, { waits: [span(10 * H, 'spec'), span(H / 2, 'deploy')] }),
        closed(4, 20 * D, { waits: [span(99 * H, 'spec'), span(99 * H, 'review')] }),
        closed(5, null, { waits: [span(99 * H, 'review')] }),
      ],
      [],
      now,
    );
    expect(h.approvalWaits).toEqual([
      { kind: 'spec', medianMs: 3 * H, changes: 3 },
      { kind: 'plan', medianMs: 3 * H, changes: 2 },
      { kind: 'deploy', medianMs: H / 2, changes: 1 },
    ]);
  });
  it('a change that waited twice at one approval counts once, with the sum', () => {
    const h = computeHealth([closed(1, D, { waits: [span(H, 'deploy'), span(2 * H, 'deploy')] }), closed(2, D), closed(3, D)], [], now);
    expect(h.approvalWaits).toEqual([{ kind: 'deploy', medianMs: 3 * H, changes: 1 }]);
  });
  it('fewer than 3 merged: none', () => {
    expect(computeHealth([closed(1, D, { waits: [span(H)] }), closed(2, D, { waits: [span(H)] })], [], now).approvalWaits).toEqual([]);
  });
});

describe('computeHealth: extra agent runs', () => {
  it('is the total over the merged changes whose runs could be counted; a counted zero is a zero', () => {
    const h = computeHealth([closed(1, D, { extraRuns: 2 }), closed(2, D, { extraRuns: 0 }), closed(3, D, { extraRuns: null }), closed(4, 20 * D, { extraRuns: 9 })], [], now);
    expect(h.extraRuns).toEqual({ total: 2, changes: 2 });
    expect(computeHealth([1, 2, 3].map((n) => closed(n, D, { extraRuns: 0 })), [], now).extraRuns).toEqual({ total: 0, changes: 3 });
  });
  it('null with fewer than 3 merged, or when no change could be counted', () => {
    expect(computeHealth([closed(1, D, { extraRuns: 2 }), closed(2, D, { extraRuns: 1 })], [], now).extraRuns).toBeNull();
    expect(computeHealth([closed(1, D), closed(2, D), closed(3, D)], [], now).extraRuns).toBeNull();
  });
});

describe('extraRunsOf', () => {
  const ID = 'issue-9';
  const V = 'Zforge-Verified-Code: none';
  const L = 'Zforge-Local-Run: claude-code 2.1.0';
  const ev = (stage: string, files = 'cost.json', trailer = V, id = ID) => `zforge: evidence for ${id} (${stage})\n\n${files === '' ? '' : `Zforge-Evidence-Changed: ${files}\n`}${trailer}`;
  const count = (...messages: string[]) =>
    extraRunsOf(parseCommits(messages.map((message, i) => ({ sha: String(i), commit: { message, committer: { date: new Date(now + i * 60_000).toISOString() } } }))), ID);
  const once = [ev('draft-spec'), ev('draft-plan'), 'feat: x', ev('build'), ev('verify')];

  it('one run of each stage is no extra run; a first AI review is not extra either', () => {
    expect(count(...once)).toBe(0);
    expect(count(...once, ev('ai-review'))).toBe(0);
  });
  it('each repeat of a stage counts, and every fix run (AI or asked for by a person) from the first', () => {
    expect(count(ev('draft-spec'), ...once, ev('verify'))).toBe(2);
    expect(count(...once, ev('ai-review'), 'fix: y', ev('ai-fix'), ev('verify'), ev('ai-review'))).toBe(3);
    expect(count(...once, `zforge: command for ${ID}\n\nZforge-Command-Handled: fix 7`, 'fix: z', ev('ai-fix'))).toBe(1);
  });
  it('zforge\'s own records are no agent runs: ticket, baseline, decisions, updates, the deploy step', () => {
    const own = [ev('ticket'), ev('ticket-changed'), ev('ticket-changed'), ev('baseline'), ev('await-decision'), ev('await-decision'), `zforge: stamp for ${ID}`, `zforge: update zforge/${ID} from main\n\n${V}`];
    expect(count(...once, ...own)).toBe(0);
    expect(count(...once, ev('deploy', 'checkpoints.json cost.json'), ev('deploy', 'deploy.json test-output.txt'))).toBe(0);
    expect(count(...once, ev('deploy', 'checkpoints.json cost.json'), ev('deploy', 'test-output.txt'), ev('deploy', 'cost.json'), ev('deploy', 'deploy.json'))).toBe(1);
  });
  it('a local run and the commits CI makes when it checks it are one run', () => {
    expect(count(ev('draft-spec', 'spec.md', L), ev('draft-plan', 'plan.md', L), ev('build', 'x.md', L), ev('build', 'test-output.txt'), ev('verify', 'review.md', L), ev('verify', 'test-output.txt'))).toBe(0);
    expect(count(...once, ev('ai-fix', 'review-replies-input.json', L), ev('ai-fix', 'ai-review-replies.json'), ev('ai-fix', ''))).toBe(1);
    // Run again locally, and later by CI itself (it then records its cost).
    expect(count(ev('build', 'x.md', L), ev('build', 'test-output.txt'), ev('build', 'x.md', L), ev('build', 'test-output.txt'), ev('build', 'cost.json test-output.txt'))).toBe(2);
  });
  it('not counted (null): no evidence commit of this change, or a list GitHub may have cut at 250 commits', () => {
    expect(count('feat: x', ev('build', 'cost.json', V, 'issue-99'))).toBeNull();
    expect(count(...once, ...Array(245).fill('fix: y'))).toBeNull();
    expect(count(...once, ...Array(244).fill('fix: y'))).toBe(0);
  });
  it('a local key fix run counts as a fix run; the scan\'s own records do not', () => {
    expect(count(...once, ev('scan', 'security-scan.json'), ev('scan-fix', 'cost.json', L), ev('scan', 'security-scan.json'))).toBe(1);
  });
  it('the recorded trial changes: none for issue 15; for issue 9 a second verify after an update', () => {
    const rec = (n: number) => parseCommits(JSON.parse(readFileSync(`test/fixtures/status-app/pulls_${n}_commits.json`, 'utf8')));
    expect(extraRunsOf(rec(16), 'issue-15')).toBe(0);
    expect(extraRunsOf(rec(11), 'issue-9')).toBe(1);
  });
});

describe('computeHealth: AI review rounds', () => {
  it('avgReviewRounds is the mean of merged changes\' last rounds, leaving out changes without a review', () => {
    const cs = [
      closed(1, D, { reviewRounds: 1 }),
      closed(2, 2 * D, { reviewRounds: 2 }),
      closed(3, 3 * D, { reviewRounds: 4 }),
      closed(4, 4 * D, { reviewRounds: null }),
      closed(5, 5 * D),
      closed(6, null, { reviewRounds: 9 }),
    ];
    const h = computeHealth(cs, [], now, 0, { aiReview: true });
    expect(h.avgReviewRounds).toBeCloseTo(7 / 3);
    expect(h.trends.reviewRounds).toHaveLength(14);
    expect(h.trends.reviewRounds!.at(-1)).toBeCloseTo(7 / 3);
    expect(h.medianStageMs.review).toBe(180000);
  });

  it('fewer than 3 merged changes with a review: null, and the trend point is a gap', () => {
    const h = computeHealth([closed(1, D, { reviewRounds: 1 }), closed(2, 2 * D, { reviewRounds: 3 }), closed(3, 3 * D)], [], now, 0, { aiReview: true });
    expect(h.avgReviewRounds).toBeNull();
    expect(h.trends.reviewRounds!.every((x) => x === null)).toBe(true);
  });

  it('off: the figures have exactly the shape they had before the AI reviewer', () => {
    const h = computeHealth([closed(1, D, { reviewRounds: 1 }), closed(2, 2 * D), closed(3, 3 * D)], [], now);
    expect('avgReviewRounds' in h).toBe(false);
    expect(Object.keys(h.trends).sort()).toEqual(['cleanShare', 'leadMs', 'merged', 'spend', 'waitingShare']);
    expect(Object.keys(h.medianStageMs).sort()).toEqual(['build', 'deploy', 'plan', 'spec', 'verify']);
  });
});

describe('spend of merged changes', () => {
  const record = (costUsd: number) => ({ costUsd, runs: [{ stage: 'build', model: null, costUsd }] });
  it('lists those merged in the last 28 days, newest first, each with its spend', () => {
    const list = mergedChanges(
      [closed(1, 20 * D, { cost: record(1), costUsd: 1 }), closed(2, D), closed(3, 29 * D), closed(4, null), closed(5, 27 * D, { owner: null })],
      now,
    );
    expect(list.map((m) => m.pr)).toEqual([2, 1, 5]);
    expect(list[1]).toMatchObject({ title: 't1', url: 'https://github.com/o/r/pull/1', owner: 'bob', mergedAt: ago(20 * D), costUsd: 1 });
    expect(list[1]?.spend?.total.costUsd.sum).toBe(1);
    expect(list[0]).toMatchObject({ costUsd: null, spend: null });
    expect(list[2]?.owner).toBeNull();
  });
  it('topSpend: the window’s merged changes with a cost above 0, highest first, at most 5', () => {
    const paid = [3, 1, 7, 5, 2, 6].map((c, i) => closed(i + 1, D, { costUsd: c, cost: record(c) }));
    const h = computeHealth([...paid, closed(7, D, { costUsd: 0 }), closed(8, D), closed(9, 20 * D, { costUsd: 99 })], [], now);
    expect(h.topSpend).toEqual([
      { pr: 3, title: 't3', costUsd: 7 }, { pr: 6, title: 't6', costUsd: 6 }, { pr: 4, title: 't4', costUsd: 5 },
      { pr: 1, title: 't1', costUsd: 3 }, { pr: 5, title: 't5', costUsd: 2 },
    ]);
  });
  it('topSpend marks a change with a run that gave no figure', () => {
    const cost = { costUsd: 1, runs: [{ stage: 'build', model: null, costUsd: 1 }, { stage: 'verify', model: null, costUsd: null }] };
    expect(computeHealth([closed(1, D, { costUsd: 1, cost })], [], now).topSpend).toEqual([{ pr: 1, title: 't1', costUsd: 1, partial: true }]);
  });
});

describe('readClosed (recorded trial repository)', () => {
  const REPO = 'iAveshh/zforge-trial-pastebin';
  const DIR = 'test/fixtures/status-app';
  const rec = (f: string): any => JSON.parse(readFileSync(`${DIR}/${f}.json`, 'utf8'));
  const pr16 = rec('pulls_16') as PullSummary;
  const serve = (path: string): unknown => {
    const p = path.replace(`/repos/${REPO}`, '');
    if (p.startsWith('/pulls?')) {
      const page = Number(/[?&]page=(\d+)/.exec(p)?.[1] ?? 1);
      return page === 1 ? [pr16, { ...pr16, number: 99, head: { ref: 'feature/x', sha: 'a' } }] : [];
    }
    if (p === '/pulls/16/commits') return rec('pulls_16_commits');
    if (p === '/issues/16/events') return rec('issues_16_events');
    if (p === '/pulls/16/reviews') return rec('pulls_16_reviews');
    if (p === '/issues/16/comments') return rec('issues_16_comments');
    if (p === '/issues/15') return rec('issues_15');
    if (p.startsWith('/actions/workflows/zforge.yml/runs?branch=zforge%2Fissue-15')) return rec('actions_workflows_zforge.yml_runs_branch_zforge_2Fissue-15_per_page_20');
    if (p === '/contents/zforge-evidence/issue-15/cost.json?ref=' + pr16.head.sha) return rec('contents_zforge-evidence_issue-15_cost.json_ref_f3393a6293cc67c2c58a8e7aad2002d95b61428a');
    throw new GithubReadError(404, `404 ${p}`);
  };
  it('a run that paused at a usage limit is not a failed run', async () => {
    const runs = rec('actions_workflows_zforge.yml_runs_branch_zforge_2Fissue-15_per_page_20') as { workflow_runs: any[] };
    const failed = { ...runs.workflow_runs.find((r) => r.id === 49399023789), conclusion: 'failure' };
    const body = limitComment({ limit: { name: null, resets: null }, licence: true, stage: 'build', pr: 16, runId: String(failed.id), runUrl: 'u' });
    const serving = (comments: unknown[]): ReadClient => {
      const data = (path: string) => (path.includes('/comments') ? comments : path.includes('/runs?') ? { workflow_runs: [failed] } : serve(path));
      return { get: async <T>(path: string) => ({ status: 200 as const, data: data(path) as T, changed: true }), getAll: async <T>(path: string) => data(path) as T[], rateLimited: () => null };
    };
    const of = async (comments: unknown[]) => (await readClosed(serving(comments), REPO, '2026-12-01T00:00:00Z', { who: {} })).changes[0]!.failedRun;
    expect(await of([])).toBe(true);
    expect(await of([{ id: 1, body, created_at: failed.updated_at, user: { login: 'github-actions[bot]' } }])).toBe(false);
  });
  it('takes the link from the pull request and the owner from the ticket, else from the pull request', async () => {
    const first = (await readClosed(client, REPO, '2026-12-01T00:00:00Z', { who: {} })).changes[0]!;
    expect(first.url).toBe(pr16.html_url);
    expect(first.owner).toBe(rec('issues_15').user.login);
    const noAuthor: ReadClient = {
      ...client,
      async get<T>(path: string) {
        if (path.endsWith('/issues/15')) return { status: 200 as const, data: { ...rec('issues_15'), user: null } as T, changed: true };
        return client.get<T>(path);
      },
    };
    expect((await readClosed(noAuthor, REPO, '2026-12-01T00:00:00Z', { who: {} })).changes[0]?.owner).toBe(pr16.user?.login ?? null);
  });

  const client: ReadClient = {
    async get<T>(path: string) {
      return { status: 200 as const, data: serve(path) as T, changed: true };
    },
    async getAll<T>(path: string) {
      return serve(path) as T[];
    },
    rateLimited: () => null,
  };

  const withOver = (over: (p: string) => unknown | undefined): ReadClient => ({
    async get<T>(path: string) {
      const o = over(path.replace(`/repos/${REPO}`, ''));
      return { status: 200 as const, data: (o === undefined ? serve(path) : o) as T, changed: true };
    },
    async getAll<T>(path: string) {
      return serve(path) as T[];
    },
    rateLimited: () => null,
  });

  it('a cost.json that says the cost was not reported reads as no cost and counts as missing', async () => {
    const unreported = { type: 'file', encoding: 'base64', content: Buffer.from('{"costUsd":0,"reported":false}').toString('base64') };
    const { changes: got } = await readClosed(withOver((p) => (p.startsWith('/contents/zforge-evidence/issue-15/cost.json') ? unreported : undefined)), REPO, '2026-12-01T00:00:00Z', { who: {} });
    expect(got[0].costUsd).toBeNull();
    const h = computeHealth(got.map((c) => ({ ...c, mergedAt: ago(D) })), [], now);
    expect(h).toMatchObject({ costTotal: 0, costMissing: 1, costPerChange: null });
  });

  it('with the AI reviewer on, reads the last round of the review record at the head; off, does not read it', async () => {
    const record = { round: 3, codeSig: 'c', at: '2026-12-14T21:40:00Z', depth: 'balanced', restarts: 0, findings: [], bodyOnly: [], e2e: { passed: 0, failed: 0 }, green: true, history: [] };
    const asked: string[] = [];
    const over = withOver((p) => {
      if (!p.startsWith('/contents/zforge-evidence/issue-15/ai-review.json')) return undefined;
      asked.push(p);
      return { type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify(record)).toString('base64') };
    });
    expect((await readClosed(over, REPO, '2026-12-01T00:00:00Z', { who: {}, aiReview: true })).changes[0].reviewRounds).toBe(3);
    expect(asked).toEqual([`/contents/zforge-evidence/issue-15/ai-review.json?ref=${pr16.head.sha}`]);
    expect('reviewRounds' in (await readClosed(over, REPO, '2026-12-01T00:00:00Z', { who: {} })).changes[0]!).toBe(false);
    expect(asked).toHaveLength(1);
  });

  it('leaves out pull requests from forks and from deleted forks', async () => {
    const fork = { ...pr16, number: 97, head: { ...pr16.head, repo: { full_name: 'someone/fork' } } };
    const gone = { ...pr16, number: 98, head: { ...pr16.head, repo: null } };
    const same = { ...pr16, head: { ...pr16.head, repo: { full_name: REPO.toUpperCase() } } };
    // The head is the repository asked for, the base another: the pull request itself decides.
    const elsewhere = { ...pr16, number: 96, base: { ...pr16.base, repo: { full_name: 'someone/other' } } };
    const noBase = { ...pr16, number: 95, base: undefined };
    const { changes: got } = await readClosed(withOver((p) => (p.startsWith('/pulls?') ? (p.includes('page=1') ? [same, fork, gone, elsewhere, noBase] : []) : undefined)), REPO, '2026-12-01T00:00:00Z', { who: {} });
    expect(got.map((c) => c.pr)).toEqual([16]);
  });

  it('keeps a merged change asked for by the old name of a renamed repository', async () => {
    const renamed = { full_name: 'iAveshh/renamed' };
    const moved = { ...pr16, head: { ...pr16.head, repo: renamed }, base: { ...pr16.base, repo: renamed } };
    const { changes: got } = await readClosed(withOver((p) => (p.startsWith('/pulls?') ? (p.includes('page=1') ? [moved] : []) : undefined)), REPO, '2026-12-01T00:00:00Z', { who: {} });
    expect(got.map((c) => c.pr)).toEqual([16]);
  });

  it('reads waits, agent runs, ticket time and cost of a merged change', async () => {
    const { changes: got, leftOut } = await readClosed(client, REPO, '2026-12-01T00:00:00Z', { who: {} });
    expect(got).toHaveLength(1);
    expect(leftOut).toBe(0);
    const c = got[0];
    expect(c).toMatchObject({ pr: 16, mergedAt: '2026-12-14T21:43:16Z', ticketAt: '2026-12-14T21:26:26Z', costUsd: 0.061828 });
    expect(c.waits.map((w) => w.to)).toEqual(['2026-12-14T21:30:07Z', '2026-12-14T21:32:43Z', '2026-12-14T21:37:03Z']);
    expect(c.waits.map((w) => w.from)).toEqual(['2026-12-14T21:27:38Z', '2026-12-14T21:31:33Z', '2026-12-14T21:36:05Z']);
    expect(c.waits.map((w) => w.kind)).toEqual(['spec', 'plan', 'deploy']);
    expect(c.extraRuns).toBe(0);
    // Runs a person started only: the bot-triggered ones say nothing about the agent's work.
    expect(c.agentRuns).toEqual([
      { from: '2026-12-14T21:30:10Z', to: '2026-12-14T21:31:42Z' },
      { from: '2026-12-14T21:32:46Z', to: '2026-12-14T21:36:12Z' },
      { from: '2026-12-14T21:37:06Z', to: '2026-12-14T21:39:18Z' },
    ]);
    expect(Object.keys(c.stageMs).sort()).toEqual(['deploy', 'plan', 'verify']);
  });

  describe('reads several closed changes at a time', () => {
    const NUMBERS = Array.from({ length: 14 }, (_, i) => 101 + i);
    /** Fourteen copies of PR 16; each one's commits are held until the test lets them go. */
    const held = () => {
      const started: number[] = [];
      const waiting = new Map<number, { resolve(): void; reject(e: unknown): void }>();
      const c: ReadClient = {
        async get<T>(path: string) {
          const p = path.replace(`/repos/${REPO}`, '');
          if (p.startsWith('/pulls?')) return { status: 200 as const, data: (p.includes('page=1') ? NUMBERS.map((number) => ({ ...pr16, number })) : []) as T, changed: true };
          return client.get<T>(path);
        },
        async getAll<T>(path: string) {
          const n = Number(/\/(?:pulls|issues)\/(\d+)\//.exec(path)![1]);
          if (path.endsWith('/commits')) {
            started.push(n);
            await new Promise<void>((resolve, reject) => waiting.set(n, { resolve, reject }));
          }
          return serve(path.replace(`/${n}/`, '/16/')) as T[];
        },
        rateLimited: () => null,
      };
      const settle = () => new Promise((r) => setTimeout(r, 0));
      const take = (n: number) => {
        const w = waiting.get(n)!;
        waiting.delete(n);
        return w;
      };
      return { c, started, waiting, settle, take };
    };

    it('at most 6 at once, in the list order, with the unreadable ones counted', async () => {
      const h = held();
      const done = readClosed(h.c, REPO, '2026-12-01T00:00:00Z', { who: {} });
      let most = 0;
      for (await h.settle(); h.waiting.size > 0; await h.settle()) {
        most = Math.max(most, h.waiting.size);
        // The newest one first, so that they finish out of order.
        const n = [...h.waiting.keys()].at(-1)!;
        if (n === 103 || n === 110) h.take(n).reject(new GithubReadError(404, 'GitHub read failed with status 404'));
        else h.take(n).resolve();
      }
      const { changes, leftOut } = await done;
      expect(most).toBe(6);
      expect(changes.map((x) => x.pr)).toEqual(NUMBERS.filter((n) => n !== 103 && n !== 110));
      expect(leftOut).toBe(2);
    });

    it('a rate limit starts no further read, and is thrown once those under way have ended', async () => {
      const h = held();
      let failed: unknown;
      const done = readClosed(h.c, REPO, '2026-12-01T00:00:00Z', { who: {} }).catch((e) => (failed = e));
      await h.settle();
      const limit = new GithubReadError(403, 'GitHub rate limit reached reading /pulls/102/commits');
      h.take(102).reject(limit);
      await h.settle();
      expect(failed).toBeUndefined();
      const later = new GithubReadError(502, 'GitHub read failed with status 502');
      h.take(101).reject(later);
      for (const n of [...h.waiting.keys()]) h.take(n).resolve();
      await done;
      expect(failed).toBe(limit);
      expect(h.started).toEqual(NUMBERS.slice(0, 6));
    });
  });

  describe('one closed change that cannot be read', () => {
    /** PR 16 and a copy numbered 17; `fail` answers any read of PR 17's commits. */
    const twoWith = (fail: () => unknown, limited = false): ReadClient => ({
      async get<T>(path: string) {
        const p = path.replace(`/repos/${REPO}`, '');
        if (p.startsWith('/pulls?')) return { status: 200 as const, data: (p.includes('page=1') ? [pr16, { ...pr16, number: 17 }] : []) as T, changed: true };
        return client.get<T>(path);
      },
      async getAll<T>(path: string) {
        return (path.endsWith('/pulls/17/commits') ? fail() : serve(path.replace('/17/', '/16/'))) as T[];
      },
      rateLimited: () => (limited ? { until: Date.now() + 60_000 } : null),
    });
    const thrower = (e: unknown) => () => {
      throw e;
    };

    it.each([
      ['refused (403)', thrower(new GithubReadError(403, 'GitHub read of /pulls/17/commits failed with status 403'))],
      ['gone (404)', thrower(new GithubReadError(404, 'GitHub read of /pulls/17/commits failed with status 404'))],
      ['not a list', thrower(new GithubReadError(0, 'GitHub list read of /pulls/17/commits did not return an array'))],
      ['malformed', () => [{ sha: 'x' }]],
      ['a commit without a date', () => [{ sha: 'x', commit: { message: 'fix: x', committer: {} } }]],
    ])('%s is left out and counted; the rest is read', async (_name, fail) => {
      const { changes, leftOut } = await readClosed(twoWith(fail), REPO, '2026-12-01T00:00:00Z', { who: {} });
      expect(changes.map((c) => c.pr)).toEqual([16]);
      expect(leftOut).toBe(1);
    });

    it('a rate limit or a network failure still fails the read, so the store backs off', async () => {
      const limit = new GithubReadError(403, 'GitHub rate limit reached reading /pulls/17/commits');
      await expect(readClosed(twoWith(thrower(limit)), REPO, '2026-12-01T00:00:00Z', { who: {} })).rejects.toBe(limit);
      const quiet = new GithubReadError(403, 'GitHub read of /pulls/17/commits failed with status 403');
      await expect(readClosed(twoWith(thrower(quiet), true), REPO, '2026-12-01T00:00:00Z', { who: {} })).rejects.toBe(quiet);
      const net = new TypeError('fetch failed');
      await expect(readClosed(twoWith(thrower(net)), REPO, '2026-12-01T00:00:00Z', { who: {} })).rejects.toBe(net);
      const server = new GithubReadError(502, 'GitHub read of /pulls/17/commits failed with status 502');
      await expect(readClosed(twoWith(thrower(server)), REPO, '2026-12-01T00:00:00Z', { who: {} })).rejects.toBe(server);
      const secondary = new GithubReadError(403, 'GitHub secondary rate limit reached reading /pulls/17/commits');
      await expect(readClosed(twoWith(thrower(secondary)), REPO, '2026-12-01T00:00:00Z', { who: {} })).rejects.toBe(secondary);
      // A bug (a plain TypeError, not malformed data) fails the read instead of shrinking the figures.
      const bug = new TypeError('x is not a function');
      await expect(readClosed(twoWith(thrower(bug)), REPO, '2026-12-01T00:00:00Z', { who: {} })).rejects.toBe(bug);
    });

    it('the health figures carry the count', () => {
      expect(computeHealth([], [], now, 2).closedLeftOut).toBe(2);
      expect(computeHealth([], [], now).closedLeftOut).toBe(0);
    });
  });

  it('a run that only checked a local commit enters neither the stage medians nor the agent runs', async () => {
    const commits = rec('pulls_16_commits') as any[];
    const local = {
      sha: 'd'.repeat(40),
      commit: {
        message: 'zforge: evidence for issue-15 (verify)\n\nZforge-Evidence-Changed: review.md\nZforge-Local-Run: claude-code 2.1.0',
        committer: { date: '2026-12-14T21:32:30Z' },
      },
    };
    const withLocal: ReadClient = {
      ...client,
      async getAll<T>(path: string) {
        return (path.endsWith('/pulls/16/commits') ? [...commits.slice(0, 2), local, ...commits.slice(2)] : serve(path)) as T[];
      },
    };
    const {
      changes: [c],
    } = await readClosed(withLocal, REPO, '2026-12-01T00:00:00Z', { who: {} });
    // The 21:32:46 run maps to verify but only checked the local verify commit.
    expect(c.stageMs.verify).toBeUndefined();
    expect(c.stageMs.plan).toEqual([92_000]);
    expect(c.stageMs.deploy).toHaveLength(1);
    expect(c.agentRuns.map((r) => r.from)).toEqual(['2026-12-14T21:30:10Z', '2026-12-14T21:37:06Z']);
  });
});

describe('mergedChanges: what the card drills into', () => {
  it('carries ticket to merge, the wait summed per approval, failed run, extra runs and review rounds', () => {
    const c = closed(7, D, { ticketAt: ago(D + 5 * H), waits: [span(H, 'spec'), span(2 * H, 'plan'), span(3 * H, 'plan')], failedRun: true, extraRuns: 2, reviewRounds: 3 });
    expect(mergedChanges([c], now)[0]).toMatchObject({ leadMs: 5 * H, waits: { spec: H, plan: 5 * H }, failedRun: true, extraRuns: 2, reviewRounds: 3 });
  });
  it('unknown stays unknown: no waits, runs not counted, no review record', () => {
    expect(mergedChanges([closed(8, D)], now)[0]).toMatchObject({ waits: {}, failedRun: false, extraRuns: null, reviewRounds: null });
  });
});

describe('computeHealth: a cost of 0 without a run is no figure', () => {
  it('counts it as missing, so the average and the total agree', () => {
    const h = computeHealth([closed(1, D, { costUsd: 0.5 }), closed(2, 2 * D, { costUsd: 0 }), closed(3, 3 * D, { costUsd: 0, cost: { costUsd: 0, runs: [] } })], [], now);
    expect(h).toMatchObject({ costTotal: 0.5, costPerChange: 0.5, costMissing: 2, costPartial: 2 });
  });
  it('keeps a 0 that a run gave', () => {
    const h = computeHealth([closed(1, D, { costUsd: 0, cost: { costUsd: 0, runs: [{ stage: 'build', model: null, costUsd: 0 }] } })], [], now);
    expect(h).toMatchObject({ costPerChange: 0, costMissing: 0, costPartial: 0 });
  });
  it('leaves the spend trend empty where merged changes gave no figure', () => {
    const h = computeHealth([1, 2, 3, 4, 5].map((pr) => closed(pr, D, { costUsd: 0 })), [], now);
    expect(h.enoughHistory).toBe(true);
    expect(h.trends.spend[13]).toBeNull();
    expect(h.trends.spend[0]).toBe(0);
  });
});

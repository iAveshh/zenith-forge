import { describe, expect, it } from 'vitest';
import type { RunCost } from '../src/evidence/cost.js';
import { SPEND_UNREADABLE, shortCount, spendLine, runsCell, spendTable, spendText, summarize, sumSpends, tokensOf, totalOf, costText, type Spend } from '../src/evidence/spend.js';

const tokens = { input: 1200, cacheWrite: 40_000, cacheRead: 210_500, output: 6100 };
const run = (stage: string, costUsd: number | null, more: Partial<RunCost> = {}): RunCost => ({ stage, model: null, costUsd, tokens, billing: 'api', ...more });
const spend = (runs: RunCost[], costUsd = runs.reduce((a, r) => a + (r.costUsd ?? 0), 0)) => summarize({ costUsd, runs });

describe('shortCount', () => {
  it.each([[0, '0'], [950, '950'], [1000, '1.0k'], [41_200, '41.2k'], [999_949, '999.9k'], [999_999, '1.0M'], [1_234_000, '1.2M'], [2_500_000_000, '2.5B']])('%d is %s', (n, t) => {
    expect(shortCount(n)).toBe(t);
  });
});

describe('spend line', () => {
  it('says what an API key was billed', () => {
    expect(spendLine(spend([run('draft-spec', 0.3), run('build', 1.1)]))).toBe('Spend: about $1.40 by API key; 515.6k tokens in 2 agent runs');
  });
  it('never calls licence use a charge', () => {
    expect(spendLine(spend([run('build', 1.4, { billing: 'licence' })]))).toBe('Spend: worth about $1.40 at API prices, on a Claude licence (an estimate, not a bill); 257.8k tokens in 1 agent run');
  });
  it('splits a change billed both ways, and names billing that was not recorded', () => {
    expect(spendLine(spend([run('build', 0.8), run('verify', 0.6, { billing: 'licence' })]))).toMatch(/^Spend: about \$0\.80 by API key, plus use of a Claude licence worth about \$0\.60 at API prices; /);
    expect(spendLine(summarize({ costUsd: 1.4 }))).toBe('Spend: about $1.40 at API prices (billing not recorded); tokens not recorded');
    expect(spendLine(spend([run('build', 1.4, { billing: undefined })]))).toMatch(/^Spend: about \$1\.40 at API prices \(billing not recorded\); /);
  });
  it('says "at least" and how many runs gave no figure', () => {
    expect(spendLine(spend([run('build', 1.4), run('build', null, { tokens: undefined, failed: true })]))).toBe('Spend: at least $1.40 by API key; at least 257.8k tokens in 2 agent runs; 1 run gave no figure');
  });
  it('nothing reported (Copilot)', () => {
    const none = (): RunCost => ({ stage: 'build', model: null, costUsd: null });
    const s = summarize({ costUsd: 0, reported: false, runs: [none(), none(), none()] });
    expect(spendLine(s)).toBe('Spend: not reported by the agent (3 runs)');
    expect(spendTable(s)).toBe('');
  });
});

describe('runs without figures', () => {
  const none = (stage = 'build'): RunCost => ({ stage, model: null, costUsd: null });
  it('a harness that reports costs and gave no figure is unknown, not "not reported"', () => {
    expect(spendLine(summarize({ costUsd: 0, runs: [none()] }))).toBe('Spend: unknown; 1 run gave no figure');
    expect(spendLine(summarize({ costUsd: 0, runs: [none(), none()] }))).toBe('Spend: unknown; 2 runs gave no figure');
    expect(spendLine(summarize({ costUsd: 0, reported: false, runs: [none()] }))).toBe('Spend: not reported by the agent (1 run)');
  });
  it('says that tokens were not recorded when there is a dollar figure and no run has any', () => {
    expect(spendLine(spend([run('build', 1.4, { tokens: undefined })]))).toBe('Spend: about $1.40 by API key; tokens not recorded; 1 agent run');
  });
});

describe('damaged figures', () => {
  it('a total or a run above 1e9 USD is unreadable', () => {
    expect(() => summarize({ costUsd: 2e9 })).toThrow();
    expect(() => spend([run('build', 2e9)], 1)).toThrow();
    expect(() => spend([run('build', 6e8), run('build', 6e8)], 1)).toThrow();
    expect(spendText('{"costUsd":1e300}')).toEqual({ line: SPEND_UNREADABLE, table: '' });
  });
  it('a total below the sum of its runs shows the sum', () => {
    const record = { costUsd: 0.1, runs: [run('build', 1), run('verify', 0.5)] };
    expect(totalOf(record)).toBe(1.5);
    expect(totalOf({ costUsd: 1.4999999, runs: record.runs })).toBe(1.4999999);
    expect(spendTable(summarize(record))).toContain('**$1.50**');
  });
});

describe('agent names', () => {
  it("a person's requested fix and a CI fix have rows of their own", () => {
    const rows = spend([run('human-fix', 1), run('ci-fix', 1), run('ai-fix', 1)]).rows.map((r) => r.agent);
    expect(rows).toEqual(['AI review fixes', 'Requested fixes', 'CI fixes']);
  });
});

describe('spend table', () => {
  it('has one row per agent in stage order, a total, and marks what is unknown', () => {
    const s = spend([run('build', 1), run('draft-spec', 0.3), run('build', null, { tokens: undefined, failed: true }), run('deploy', 0.1), run('something', 0.1)]);
    expect(spendTable(s).split('\n')).toEqual([
      '| Agent | Runs | New input | Cached input | Output | At API prices |',
      '|---|---:|---:|---:|---:|---:|',
      '| Spec | 1 | 41.2k | 210.5k | 6.1k | $0.30 |',
      '| Build | 2 (1 failed) | 41.2k+ | 210.5k+ | 6.1k+ | $1.00+ |',
      '| Deploy check | 1 | 41.2k | 210.5k | 6.1k | $0.10 |',
      '| Other | 1 | 41.2k | 210.5k | 6.1k | $0.10 |',
      '| **Total** | 5 | 164.8k+ | 842.0k+ | 24.4k+ | **$1.50+** |',
    ]);
  });
  it('shows the part of the total no run explains as earlier runs', () => {
    const s = summarize({ costUsd: 3, runs: [run('build', 1)] });
    expect(spendTable(s)).toContain('| Earlier runs | — | — | — | — | $2.00 |');
    expect(spendTable(s)).toContain('| **Total** | 1 | 41.2k+ | 210.5k+ | 6.1k+ | **$3.00** |');
    expect(spendLine(s)).toBe('Spend: about $1.00 by API key, plus about $2.00 at API prices (billing not recorded); at least 257.8k tokens in 1 agent run');
  });
  it('a token sum past the safe numbers is unknown, and no text of cost.json comes out', () => {
    const huge = { input: Number.MAX_SAFE_INTEGER, cacheWrite: 0, cacheRead: 0, output: 0 };
    const s = spend([run('<img src=x>', 1, { model: '@everyone', tokens: huge }), run('@team #1', 1, { tokens: huge })]);
    const text = `${spendLine(s)}\n${spendTable(s)}`;
    expect(text).not.toMatch(/img|everyone|@team/);
    expect(text).toContain('| Other | 2 | 9007199.3B+ |');
  });
});

describe('runsCell', () => {
  it('a total with only earlier runs has no number, as on the status app', () => {
    const s = summarize({ costUsd: 2 });
    expect(runsCell(s.total, true)).toBe('—');
    expect(spendTable(s)).toContain('| **Total** | — |');
  });
});

describe('sumSpends', () => {
  const agents = (s: Spend | null) => s?.rows.map((r) => r.agent);
  it('adds two changes per agent and in total, agents in stage order whatever the input order', () => {
    const a = spend([run('verify', 0.5), run('build', 0.25, { failed: true })]);
    const b = spend([run('build', 1), run('draft-spec', 0.125), run('something-new', 0.25)]);
    const sum = sumSpends([a, b])!;
    expect(agents(sum)).toEqual(['Spec', 'Build', 'Verify', 'Other']);
    expect(sum.rows[1]).toMatchObject({ runs: 2, failed: 1, costUsd: { sum: 1.25, unknown: false, none: false } });
    expect(sum.total).toMatchObject({ runs: 5, costUsd: { sum: 2.125, unknown: false, none: false } });
    expect(tokensOf(sum.total)).toEqual({ sum: 5 * 257_800, unknown: false, none: false });
  });
  it('marks a sum with a change whose cost could not be read, and says "at least"', () => {
    const a = spend([run('build', 1)]);
    const sum = sumSpends([a, null])!;
    expect(sum.total.costUsd).toEqual({ sum: 1, unknown: true, none: false });
    expect(tokensOf(sum.total).unknown).toBe(true);
    expect(sum.noFigure).toBe(1);
    expect(costText(sum)).toMatch(/^at least \$1\.00 by API key/);
    expect(costText(sumSpends([spend([run('build', 1, { billing: 'licence' })]), null])!)).toMatch(/^worth at least \$1\.00/);
  });
  it('is null when no entry has a figure or tokens', () => {
    expect(sumSpends([null])).toBeNull();
    expect(sumSpends([])).toBeNull();
    expect(sumSpends([summarize({ costUsd: 0, runs: [{ stage: 'build', model: null, costUsd: null }] }), null])).toBeNull();
  });
  it('a part with no figure beside a known one is unknown; none only when all are', () => {
    const none = summarize({ costUsd: 0, runs: [{ stage: 'build', model: null, costUsd: null }] });
    const sum = sumSpends([none, spend([run('build', 1)])])!;
    expect(sum.rows[0]?.costUsd).toEqual({ sum: 1, unknown: true, none: false });
    expect(sum.total.costUsd).toEqual({ sum: 1, unknown: true, none: false });
  });
  it('keeps who paid what, and is "not reported" only when every entry is', () => {
    const sum = sumSpends([spend([run('build', 1)]), spend([run('build', 0.5, { billing: 'licence' })]), summarize({ costUsd: 2 })])!;
    expect(sum.by).toEqual({ api: 1, licence: 0.5, unrecorded: 2 });
    expect(agents(sum)).toEqual(['Build', 'Earlier runs']);
    expect(sum.rows.at(-1)?.runs).toBeNull();
    const quiet = summarize({ costUsd: 0, reported: false, runs: [{ stage: 'build', model: null, costUsd: null }] });
    expect(sumSpends([spend([run('build', 1)]), quiet])!.reported).toBe(true);
  });
  it('for records without earlier runs, is what their joined runs give', () => {
    const records = [
      { costUsd: 0.75, runs: [run('draft-spec', 0.25), run('build', 0.5, { billing: 'licence' })] },
      { costUsd: 1.5, runs: [run('build', 1, { failed: true }), run('verify', 0.5), run('build', null, { tokens: undefined })] },
    ];
    expect(sumSpends(records.map(summarize))).toEqual(summarize({ costUsd: 2.25, runs: records.flatMap((r) => r.runs) }));
  });
});

describe('how many runs gave a dollar figure', () => {
  it('is counted per row and survives adding changes up', () => {
    const a = summarize({ costUsd: 2, runs: [{ stage: 'build', model: null, costUsd: 2 }, { stage: 'build', model: null, costUsd: null }] });
    expect(a.rows[0]).toMatchObject({ runs: 2, priced: 1 });
    expect(sumSpends([a, a])!.rows[0]).toMatchObject({ runs: 4, priced: 2 });
  });
});

it('a lint and type fix has its own line', () => {
  expect(spend([run('checks-fix', 1)]).rows.map((r) => r.agent)).toEqual(['Lint and type fixes']);
});

it('a key fix has its own line', () => {
  expect(spend([run('scan-fix', 1)]).rows.map((r) => r.agent)).toEqual(['Key fixes']);
});

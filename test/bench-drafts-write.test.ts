// The draft test's write job: where a trial stops, what is taken from its branch, its money, and the fixed settings.
import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDrafts } from './bench/drafts/passes.js';
import { fixedForm, labelledSmall, saveDraft, type DraftEnd } from './bench/drafts/save.js';
import { runTrial, type TrialRun } from './bench/trial.js';
import { CLAUDE, zforgeYaml, root, usePipelineBundle } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

const temp = (name: string): string => mkdtempSync(join(tmpdir(), `drafts-${name}-`));

function tinySeed(): string {
  const d = temp('seed');
  writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'client', version: '1.0.0', private: true, scripts: { test: 'node test.js' } }));
  writeFileSync(join(d, 'package-lock.json'), JSON.stringify({ name: 'client', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'client', version: '1.0.0' } } }));
  writeFileSync(join(d, 'test.js'), "console.log('all tests pass');\n");
  return d;
}

/** The fixed form of a seed's zforge.yaml. */
const FIXED = `${zforgeYaml()}advisor:\n  enabled: false\n`;

const result = (o: Record<string, unknown>): string => {
  const f = join(temp('result'), 'run.json');
  writeFileSync(f, JSON.stringify({ type: 'result', ...o }));
  return f;
};

/** A made-up trial whose branch tip holds the given files under zforge-evidence/issue-1/. */
function trial(stage: string, files: Record<string, string>, resultFiles: string[] = [result({ total_cost_usd: 0.1, num_turns: 3 })]): TrialRun {
  const tipDir = temp('tip');
  const ev = join(tipDir, 'zforge-evidence/issue-1');
  mkdirSync(ev, { recursive: true });
  for (const [n, text] of Object.entries(files)) writeFileSync(join(ev, n), text);
  return { stage, jobs: 2, ended: 'wait', resultFiles, tipDir, refusedGh: [] };
}
const THREE = { 'spec.md': '# Spec\n', 'pr.md': '# PR\n', 'plan.md': '# Plan\n' };

describe("approve 'spec'", { timeout: 600_000 }, () => {
  it('approves the spec, waits at the plan, and the three texts are saved', () => {
    const agent = join(mkdtempSync(join(root, 'agent-')), 'claude');
    writeFileSync(agent, CLAUDE);
    const r = runTrial({ seedDir: tinySeed(), yaml: FIXED, ticket: '# Add a feature\n\nPlease add it.', agentBin: agent, maxJobs: 6, approve: 'spec' });
    expect(r.stage).toBe('await-plan-approval');
    expect(r.ended).toBe('wait');
    const out = temp('out');
    const saved = saveDraft(out, 't1', 1, r, []);
    expect(saved.end).toBe('draft');
    expect(saved.costUsd).toBeGreaterThanOrEqual(0);
    for (const f of ['spec.md', 'pr.md', 'plan.md']) expect(readFileSync(join(out, 't1/1', f), 'utf8').trim().length, f).toBeGreaterThan(0);
  });
});

describe('saveDraft', () => {
  it('writes run.json with the numbers, and scrubs the credential out of the texts', () => {
    const out = temp('out');
    const files = [
      result({ total_cost_usd: 0.25, num_turns: 4, modelUsage: { 'claude-haiku-5-5': {} } }),
      result({ total_cost_usd: 0.5, num_turns: 2, modelUsage: { 'claude-haiku-5-5': {} } }),
    ];
    const saved = saveDraft(out, 't1', 2, trial('await-plan-approval', { ...THREE, 'spec.md': 'the key is canary-secret-123\n' }, files), ['canary-secret-123']);
    expect(saved).toEqual({ ticket: 't1', run: 2, end: 'draft', stage: 'await-plan-approval', ended: 'wait', costUsd: 0.75, turns: 6, models: ['claude-haiku-5-5'] });
    expect(JSON.parse(readFileSync(join(out, 't1/2/run.json'), 'utf8'))).toEqual(saved);
    expect(readFileSync(join(out, 't1/2/spec.md'), 'utf8')).not.toContain('canary-secret-123');
  });
  it('an empty plan.md is a failed run, not a text with no faults', () => {
    const out = temp('out');
    expect(saveDraft(out, 't1', 1, trial('await-plan-approval', { ...THREE, 'plan.md': ' \n' }), []).end).toBe('failed');
    expect(existsSync(join(out, 't1/1/plan.md'))).toBe(false);
  });
  it('a missing pr.md is a failed run', () => {
    expect(saveDraft(temp('out'), 't1', 1, trial('await-plan-approval', { 'spec.md': 's', 'plan.md': 'p' }), []).end).toBe('failed');
  });
  it('await-spec-answer is a question, with no plan.md', () => {
    const out = temp('out');
    expect(saveDraft(out, 't1', 1, trial('await-spec-answer', { 'spec.md': '# Spec\n' }), []).end).toBe('question');
    expect(existsSync(join(out, 't1/1/plan.md'))).toBe(false);
  });
  it('any other stage is a failed run', () => {
    expect(saveDraft(temp('out'), 't1', 1, trial('draft-plan', THREE), []).end).toBe('failed');
  });
  it('a run stopped by its budget is cut', () => {
    const r = trial('await-plan-approval', THREE, [result({ total_cost_usd: 1, subtype: 'error_max_budget_usd' })]);
    expect(saveDraft(temp('out'), 't1', 1, r, []).end).toBe('cut');
    expect(saveDraft(temp('out'), 't1', 1, { ...trial('draft-plan', {}), ended: 'ceiling' }, []).end).toBe('cut');
  });
  it('a result file with no cost makes the cost unknown', () => {
    expect(saveDraft(temp('out'), 't1', 1, trial('await-plan-approval', THREE, [result({})]), []).costUsd).toBeNull();
  });
  it('a plan.md that is a link is not followed', () => {
    const r = trial('await-plan-approval', { 'spec.md': 's', 'pr.md': 'p' });
    const other = join(temp('other'), 'secret');
    writeFileSync(other, 'outside text');
    symlinkSync(other, join(r.tipDir, 'zforge-evidence/issue-1/plan.md'));
    const out = temp('out');
    expect(saveDraft(out, 't1', 1, r, []).end).toBe('failed');
    expect(existsSync(join(out, 't1/1/plan.md'))).toBe(false);
  });
  it('an evidence folder that is a link is not followed', () => {
    const elsewhere = trial('await-plan-approval', THREE);
    const tipDir = temp('tip');
    mkdirSync(join(tipDir, 'zforge-evidence'));
    symlinkSync(join(elsewhere.tipDir, 'zforge-evidence/issue-1'), join(tipDir, 'zforge-evidence/issue-1'));
    expect(saveDraft(temp('out'), 't1', 1, { ...elsewhere, tipDir }, []).end).toBe('failed');
  });
});

describe('runDrafts', () => {
  /** Runs with the given ends, in order; `cost` null leaves the cost out of the result file. */
  const go = (ends: DraftEnd[], o: { runs?: number; ceilingUsd?: number; shareUsd?: number; cost?: number | null } = {}) => {
    const started: number[] = [];
    const shares: number[] = [];
    const cost = o.cost === undefined ? 0.1 : o.cost;
    const r = runDrafts({
      runs: o.runs ?? 2, ceilingUsd: o.ceilingUsd ?? 5, shareUsd: o.shareUsd ?? 0.5,
      runOne: (run, share) => {
        started.push(run);
        shares.push(share);
        return { end: ends[started.length - 1] ?? 'draft', resultFiles: [result(cost === null ? {} : { total_cost_usd: cost })] };
      },
    });
    return { ...r, started, shares };
  };
  it('runs each run once; a question counts as a run', () => {
    const r = go(['draft', 'question']);
    expect(r.started).toEqual([1, 2]);
    expect(r.complete).toBe(true);
    expect(r.why).toBe('');
    expect(r.spentUsd).toBeCloseTo(0.2, 9);
    expect(r.done).toEqual([{ run: 1, end: 'draft' }, { run: 2, end: 'question' }]);
  });
  it('one failed run gets one further run', () => {
    const r = go(['failed', 'draft', 'draft']);
    expect(r.started).toEqual([1, 2, 3]);
    expect(r.complete).toBe(true);
  });
  it('each failed run gets a further one, until the drafts or questions are there and no more', () => {
    const r = go(['failed', 'failed', 'draft', 'failed', 'question']);
    expect(r.started).toEqual([1, 2, 3, 4, 5]);
    expect(r.complete).toBe(true);
    expect(r.done.filter((d) => d.end === 'failed')).toHaveLength(3);
  });
  it('starts at most 3 further runs', () => {
    const r = go(['failed', 'failed', 'failed', 'failed', 'draft', 'draft', 'draft']);
    expect(r.started).toEqual([1, 2, 3, 4, 5]);
    expect(r.complete).toBe(false);
    expect(r.why).toContain('1 of 2');
  });
  it('a further run needs the money of any run', () => {
    const r = go(['failed', 'failed', 'draft'], { ceilingUsd: 1.1, cost: 0.1 });
    expect(r.started).toEqual([1, 2]);
    expect(r.why).toContain('too small for run 3');
  });
  it('a cut run stops at once', () => {
    const r = go(['cut']);
    expect(r.started).toEqual([1]);
    expect(r.complete).toBe(false);
    expect(r.why).toContain('budget');
  });
  it('an unknown cost stops at once and counts as the whole share', () => {
    const r = go(['draft'], { cost: null });
    expect(r.started).toEqual([1]);
    expect(r.complete).toBe(false);
    expect(r.why).toContain('cost');
    expect(r.spentUsd).toBe(0.5);
  });
  it('every run gets the same share, and starts only when twice the share is left', () => {
    const r = go(['draft', 'draft', 'draft'], { runs: 3, ceilingUsd: 1.1, shareUsd: 0.25, cost: 0.31 });
    expect(r.shares).toEqual([0.25, 0.25]);
    expect(r.started).toEqual([1, 2]);
    expect(r.complete).toBe(false);
    expect(r.why).toContain('money');
    // Exactly twice the share left is enough (1 - 0.8 is a little under 0.2 as a float).
    expect(go(['draft', 'draft'], { ceilingUsd: 1, shareUsd: 0.1, cost: 0.8 }).started).toEqual([1, 2]);
  });
  it('refuses a share that is not a sum from 0.01 to 1 USD', () => {
    for (const shareUsd of [0, -1, 1.01, 0.005, Number.NaN]) expect(() => go([], { shareUsd }), String(shareUsd)).toThrow('DRAFTS_SHARE_USD');
  });
});

describe('the fixed form of a seed', () => {
  it('gives nothing to complain about', () => {
    expect(fixedForm(FIXED)).toEqual([]);
    expect(fixedForm(`${FIXED}gates:\n  medium: [spec, plan]\n`)).toEqual([]);
  });
  it('names each thing that is wrong in one line', () => {
    const wrong = (yaml: string, word: string): void => {
      const list = fixedForm(yaml);
      expect(list, word).toHaveLength(1);
      expect(list[0]).toContain(word);
    };
    wrong(FIXED.replace('default: medium', 'default: low'), 'tiers.default');
    wrong(FIXED.replace('  rules:\n', '  rules:\n    - tier: low\n      paths: ["docs/**"]\n'), 'tiers.rules');
    wrong(`${FIXED}gates:\n  medium: [spec]\n`, 'gates.medium');
    wrong(FIXED.replace('  enabled: false\ntiers:', '  enabled: true\ntiers:'), 'aiReview.enabled');
    // Left out, both are on in zforge: the seed has to say that they are off.
    wrong(FIXED.replace('aiReview:\n  enabled: false\n', ''), 'aiReview.enabled');
    wrong(zforgeYaml(), 'advisor.enabled');
    wrong('client: [', 'zforge.yaml');
  });
  it('a ticket with the small label in its front matter is seen', () => {
    expect(labelledSmall('---\napp: x\nlabels: [zforge:small]\n---\n# T\n')).toBe(true);
    expect(labelledSmall('---\napp: x\n---\n# T\n\nAbout zforge:small.\n')).toBe(false);
  });
});

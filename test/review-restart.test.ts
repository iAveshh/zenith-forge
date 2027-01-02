import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { reviewRestart } from '../src/cli/review.js';
import { validateFindings } from '../src/review/findings.js';
import { nextRecord, readReviewRecord, REVIEW_RECORD } from '../src/review/records.js';
import { dispatchArgs, shouldRestart } from '../src/review/restart.js';

const base = { stage: 'ai-fix', jobOutcome: 'success', aiReviewEnabled: true, iterationsUsed: 6, maxIterations: 6, checksMore: false } as const;

describe('shouldRestart', () => {
  it('restarts an ai-review or ai-fix job that succeeded and ran out of iterations', () => {
    expect(shouldRestart(base)).toBe(true);
    expect(shouldRestart({ ...base, stage: 'ai-review' })).toBe(true);
  });
  it('restarts one that ran out of time before its iterations', () => {
    expect(shouldRestart({ ...base, iterationsUsed: 3, outOfTime: true })).toBe(true);
    expect(shouldRestart({ ...base, iterationsUsed: 3 })).toBe(false);
  });
  it('never at a human wait or any other stage', () => {
    for (const stage of ['await-decision', 'await-ai-review-help', 'await-review', 'await-spec-approval', 'verify', 'build', 'deploy', 'done'] as const) {
      expect(shouldRestart({ ...base, stage }), stage).toBe(false);
    }
  });
  it('never after a failed or cancelled job (Review Focus 5)', () => {
    expect(shouldRestart({ ...base, jobOutcome: 'failure' })).toBe(false);
    expect(shouldRestart({ ...base, jobOutcome: 'cancelled' })).toBe(false);
    expect(shouldRestart({ ...base, jobOutcome: 'failure', outOfTime: true })).toBe(false);
  });
  it('never when the AI reviewer is off', () => {
    expect(shouldRestart({ ...base, aiReviewEnabled: false })).toBe(false);
    expect(shouldRestart({ ...base, aiReviewEnabled: false, outOfTime: true })).toBe(false);
  });
  it('restarts for what the lint and type checks left, without the reviewer, at any stage', () => {
    for (const stage of ['await-checks', 'checks-fix', 'verify'] as const) {
      expect(shouldRestart({ ...base, stage, aiReviewEnabled: false, iterationsUsed: 0, checksMore: true }), stage).toBe(true);
    }
    expect(shouldRestart({ ...base, jobOutcome: 'failure', checksMore: true })).toBe(false);
    expect(shouldRestart({ ...base, jobOutcome: 'cancelled', checksMore: true })).toBe(false);
  });
  it('dispatches zforge.yml on the change branch with the change input', () => {
    expect(dispatchArgs('issue-7', 'main')).toEqual(['workflow', 'run', 'zforge.yml', '-f', 'change=issue-7', '--ref', 'main']);
  });
});

describe('zforge review restart', () => {
  let dir: string;
  let cfg: string;
  const ID = 'issue-7';
  const yaml = (on: boolean): string =>
    `client: c\nharness: claude-code\nstack: { language: ts, testCommand: npm test }\ncodeHost: { kind: github, defaultBranch: main }\ndeploy: { adapter: command, command: echo, environment: staging }\naiReview: { enabled: ${on} }\n`;
  const args = (over: Record<string, string> = {}): string[] => {
    const o: Record<string, string> = { change: ID, stage: 'ai-fix', outcome: 'success', 'iterations-used': '6', 'max-iterations': '6', config: cfg, ...over };
    return Object.entries(o).flatMap(([k, v]) => [`--${k}`, v]);
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'review-restart-'));
    cfg = join(dir, 'zforge.yaml');
    writeFileSync(cfg, yaml(true));
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs gh workflow run when the job should restart, and nothing otherwise', async () => {
    const calls: string[][] = [];
    const run = async (a: string[]) => { calls.push(a); return { stdout: '', exitCode: 0 }; };
    expect(await reviewRestart(args(), run)).toBe(0);
    // From codeHost.defaultBranch, never the change branch.
    expect(calls).toEqual([['workflow', 'run', 'zforge.yml', '-f', `change=${ID}`, '--ref', 'main']]);
    calls.length = 0;
    expect(await reviewRestart([...args(), '--ref', 'trunk'], run)).toBe(0);
    expect(calls).toEqual([['workflow', 'run', 'zforge.yml', '-f', `change=${ID}`, '--ref', 'trunk']]);
    for (const over of <Record<string, string>[]>[{ outcome: 'failure' }, { outcome: 'cancelled' }, { stage: 'await-decision' }, { 'iterations-used': '2' }]) {
      calls.length = 0;
      expect(await reviewRestart(args(over), run), JSON.stringify(over)).toBe(0);
      expect(calls, JSON.stringify(over)).toEqual([]);
    }
    expect(await reviewRestart(args({ 'iterations-used': '2', 'out-of-time': 'yes' }), run)).toBe(0);
    expect(calls).toHaveLength(1);
    calls.length = 0;
    writeFileSync(cfg, yaml(false));
    expect(await reviewRestart(args(), run)).toBe(0);
    expect(calls).toEqual([]);
  });

  it('with --checks-more yes needs no review loop, and with no or nothing the rules of the reviewer stand', async () => {
    const calls: string[][] = [];
    const run = async (a: string[]) => { calls.push(a); return { stdout: '', exitCode: 0 }; };
    writeFileSync(cfg, yaml(false));
    const more = (v: string): string[] => ['--change', ID, '--outcome', 'success', '--config', cfg, '--checks-more', v];
    expect(await reviewRestart(more('yes'), run)).toBe(0);
    expect(calls).toEqual([['workflow', 'run', 'zforge.yml', '-f', `change=${ID}`, '--ref', 'main']]);
    calls.length = 0;
    expect(await reviewRestart(args({ 'checks-more': 'no' }), run)).toBe(0);
    expect(calls).toEqual([]);
    writeFileSync(cfg, yaml(true));
    expect(await reviewRestart(args({ 'checks-more': '' }), run)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(await main(['review', 'restart', ...args({ 'checks-more': 'maybe' })])).toBe(2);
  });

  it('marks the run it starts as a restart where the job of the checks asks for it', async () => {
    const calls: string[][] = [];
    const run = async (a: string[]) => { calls.push(a); return { stdout: '', exitCode: 0 }; };
    vi.stubEnv('ZFORGE_CHECKS_RESTART', 'yes');
    try {
      expect(await reviewRestart(args(), run)).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(calls).toEqual([['workflow', 'run', 'zforge.yml', '-f', `change=${ID}`, '-f', 'restarted=yes', '--ref', 'main']]);
  });

  it('hands a turn of the merge line to the next run and says that it started one', async () => {
    const calls: string[][] = [];
    const run = async (a: string[]) => { calls.push(a); return { stdout: '', exitCode: 0 }; };
    const out = join(dir, 'output');
    writeFileSync(out, '');
    const turn = 'a'.repeat(32);
    expect(await reviewRestart([...args(), '--turn', turn, '--output', out], run)).toBe(0);
    expect(calls).toEqual([['workflow', 'run', 'zforge.yml', '-f', `change=${ID}`, '-f', `turn=${turn}`, '--ref', 'main']]);
    expect(readFileSync(out, 'utf8')).toBe('restarted=yes\n');
    // No turn, or no turn token: not handed on. No restart: nothing said.
    for (const bad of ['', 'x; y']) {
      calls.length = 0;
      expect(await reviewRestart([...args(), '--turn', bad], run)).toBe(0);
      expect(calls[0]).toEqual(['workflow', 'run', 'zforge.yml', '-f', `change=${ID}`, '--ref', 'main']);
    }
    writeFileSync(out, '');
    expect(await reviewRestart([...args({ 'iterations-used': '2' }), '--turn', turn, '--output', out], run)).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe('');
  });

  it('hands on the verified code, with the mark of a green review', async () => {
    const calls: string[][] = [];
    const run = async (a: string[]) => { calls.push(a); return { stdout: '', exitCode: 0 }; };
    const sig = 'b'.repeat(64);
    for (const [given, passed] of [[sig, sig], [`${sig}+green`, `${sig}+green`], [`${sig}+accepted:7,9`, `${sig}+accepted:7,9`], [`${sig}+accepted:x`, null], [`${sig}+red`, null], [`${sig}+green+green`, null], ['+green', null]]) {
      calls.length = 0;
      expect(await reviewRestart([...args(), '--verified', given!], run)).toBe(0);
      expect(calls[0], given!).toEqual(['workflow', 'run', 'zforge.yml', '-f', `change=${ID}`, ...(passed === null ? [] : ['-f', `verified=${passed}`]), '--ref', 'main']);
    }
  });

  it('fails when the dispatch fails, and refuses bad input', async () => {
    await expect(reviewRestart(args(), async () => ({ stdout: '', exitCode: 1 }))).rejects.toThrow(/gh workflow run failed/);
    for (const over of <Record<string, string>[]>[{ change: '../x' }, { stage: 'nope' }, { outcome: 'skipped' }, { 'iterations-used': 'x' }, { 'out-of-time': 'maybe' }, { ref: '../main' }]) {
      expect(await main(['review', 'restart', ...args(over)]), JSON.stringify(over)).toBe(2);
    }
  });

  it('--count adds one restart to ai-review.json, and does nothing without a record', async () => {
    const ev = join(dir, 'zforge-evidence');
    const common = ['--change', ID, '--evidence-dir', ev, '--config', cfg];
    expect(await main(['evidence', 'init', ...common, '--tier', 'low'])).toBe(0);
    expect(await main(['review', 'restart', ...common, '--count'])).toBe(0);
    expect(readReviewRecord(join(ev, ID))).toBeNull();
    const ctx = { changedFiles: ['a.ts'], hunks: {} as Record<string, [number, number][]> };
    const rec = nextRecord(null, { codeSig: 'a'.repeat(64), at: '2026-12-16T10:00:00.000Z', depth: 'balanced', validated: validateFindings([], ctx), current: ctx, e2e: { passed: 0, failed: 0 }, answered: new Set() });
    writeFileSync(join(ev, ID, REVIEW_RECORD), JSON.stringify(rec));
    expect(await main(['review', 'restart', ...common, '--count'])).toBe(0);
    expect(await main(['review', 'restart', ...common, '--count'])).toBe(0);
    const after = JSON.parse(readFileSync(join(ev, ID, REVIEW_RECORD), 'utf8')) as { restarts: number; round: number };
    expect(after.restarts).toBe(2);
    expect(after.round).toBe(rec.round);
  });
});

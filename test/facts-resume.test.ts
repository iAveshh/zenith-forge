import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { deriveFacts } from '../src/gates/facts.js';
import { nextStage, requiredGates } from '../src/gates/gates.js';
import type { GithubClient } from '../src/github/client.js';

/** rerunReviewOnResume, from the record and the `/zforge` comments to the next stage. */
describe('a /zforge after a record with a start finding', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const at = (day: number): string => `2026-01-0${day}T00:00:00Z`;
  const base = loadConfig(resolve('test/fixtures/zforge.valid.yaml'));
  const config = { ...base, aiReview: { ...base.aiReview, enabled: true } };
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'facts-resume-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** `rounds`: [day, code] per review round, the last one the record; `resumes`: the days of a person's /zforge. */
  async function stage(rounds: [number, string][], resumes: number[], fixNoopDay?: number): Promise<string> {
    const [day, code] = rounds[rounds.length - 1]!;
    const finding = { id: 'e2e-port-in-use', severity: 'high', file: 'PR description', title: 't', body: 'b', status: 'open' };
    writeFileSync(join(root, 'ai-review.json'), JSON.stringify({
      round: rounds.length, codeSig: code, at: at(day), depth: 'balanced', restarts: 0, findings: [], bodyOnly: [finding],
      e2e: { passed: 0, failed: 0 }, green: false,
      history: rounds.map(([d, c], i) => ({ round: i + 1, codeSig: c, at: at(d), open: ['f'], serious: ['f'], counts: { high: 1, medium: 0, low: 0, decision: 0 } })),
      ...(fixNoopDay === undefined ? {} : { fixNoop: { codeSig: code, at: at(fixNoopDay) } }),
    }));
    const gh = {
      permission: async () => 'write',
      zforgeComments: async () => resumes.map((d) => ({ login: 'alice', at: at(d) })),
      labelEvents: async () => [],
      reviews: async () => [],
      revocations: async () => [],
    } as unknown as GithubClient;
    const facts = await deriveFacts({ folder: { root, changeId: 'x' }, tier: 'low', config, codeVerified: true, code, review: { gh, pr: 1, currentCommits: new Set() } });
    const approvals = (['spec', 'plan'] as const).map((gate) => ({ gate, actor: 'alice', at: at(1) }));
    return nextStage(requiredGates(config, 'low'), approvals, [], { ...facts, specDrafted: true, planDrafted: true, built: true, verified: true }, 'low');
  }

  it('same code after an answered /zforge, the ai-fix job failed: the builder, not the reviewer', async () => {
    expect(await stage([[1, A], [3, A]], [2, 4])).toBe('ai-fix');
  });
  it('the fix after an answered /zforge made new code: the builder gets its first try on it', async () => {
    expect(await stage([[1, A], [3, A], [4, B]], [2, 5])).toBe('ai-fix');
  });
  it('a no-progress pause after an older answered /zforge: the reviewer', async () => {
    expect(await stage([[1, A], [3, A], [4, A]], [2])).toBe('await-ai-review-help');
    expect(await stage([[1, A], [3, A], [4, A]], [2, 5])).toBe('ai-review');
  });
  it('a fix that changed nothing: the reviewer', async () => {
    expect(await stage([[1, A]], [], 2)).toBe('await-ai-review-help');
    expect(await stage([[1, A]], [3], 2)).toBe('ai-review');
    expect(await stage([[1, A], [3, A]], [2, 5], 4)).toBe('ai-review');
  });
});

describe('the two times the answers of people are read by (people.md)', () => {
  const base = loadConfig(resolve('test/fixtures/zforge.valid.yaml'));
  const config = { ...base, aiReview: { ...base.aiReview, enabled: true } };
  const at = (day: number): string => `2026-01-0${day}T00:00:00Z`;
  const code = 'a'.repeat(40);

  async function facts(revocations: string[]) {
    const root = mkdtempSync(join(tmpdir(), 'facts-answers-'));
    const round = (n: number, day: number) => ({ round: n, codeSig: code, at: at(day), open: [], serious: [], counts: { high: 0, medium: 0, low: 0, decision: 0 } });
    writeFileSync(join(root, 'ai-review.json'), JSON.stringify({ round: 2, codeSig: code, at: at(5), depth: 'balanced', restarts: 0, findings: [], bodyOnly: [], e2e: { passed: 0, failed: 0 }, green: true, history: [round(1, 4), round(2, 5)] }));
    writeFileSync(join(root, 'plan.md'), '# Plan\n');
    const gh = { permission: async () => 'write', zforgeComments: async () => [], labelEvents: async () => [], reviews: async () => [], revocations: async () => revocations } as unknown as GithubClient;
    const f = await deriveFacts({ folder: { root, changeId: 'x' }, tier: 'low', config, codeVerified: true, code, planWrittenAt: at(2), specWrittenAt: at(1), review: { gh, pr: 1, currentCommits: new Set() } });
    rmSync(root, { recursive: true, force: true });
    return f;
  }

  it('says when the first round of the AI reviewer was', async () => {
    expect((await facts([])).aiFirstReviewAt).toBe(at(4));
  });
  it('keeps the time the plan was written where a revocation raises it', async () => {
    const f = await facts([at(7)]);
    expect(Date.parse(f.planWrittenAt!)).toBe(Date.parse(at(7)));
    expect(f.planUnraisedAt).toBe(at(2));
    expect(f.specUnraisedAt).toBe(at(1));
    expect(await facts([])).not.toHaveProperty('planUnraisedAt');
    expect(await facts([])).not.toHaveProperty('specUnraisedAt');
  });
});

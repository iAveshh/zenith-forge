/** A question that needs an answer holds the change (documentation standard 3). */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseFacts } from '../src/cli/stage.js';
import { loadConfig } from '../src/config/load.js';
import { deriveFacts } from '../src/gates/facts.js';
import { countingApprovals, nextStage, requiredGates, STAGES, type Approval, type RunFacts, type SpecQuestions } from '../src/gates/gates.js';
import { decide, REVISE_CAP, type CommandComment } from '../src/github/command.js';
import type { GithubClient, LabelEvent } from '../src/github/client.js';
import { waitsOn } from '../src/local/run.js';
import { GOOD_SPEC } from './helpers/docs.js';

const at = (day: number): string => `2026-01-0${day}T00:00:00Z`;
const base = loadConfig(resolve('test/fixtures/zforge.valid.yaml'));
const facts = (o: Partial<RunFacts> = {}): RunFacts => ({ specDrafted: true, planDrafted: false, built: false, verified: false, deployed: false, ...o });
const asks = (needsAnswer: number[] = [2]): SpecQuestions => ({ count: 2, needsAnswer, settled: [] });
const approvals: Approval[] = (['spec', 'plan', 'deploy'] as const).map((gate) => ({ gate, actor: 'alice', at: at(2) }));

describe('the stage', () => {
  it('has the waiting stage right after the spec approval', () => {
    expect(STAGES.indexOf('await-spec-answer')).toBe(STAGES.indexOf('await-spec-approval') + 1);
  });
  it('holds at await-spec-answer with the spec gate and without it, on every road, whatever is there already', () => {
    const q = { specQuestions: asks() };
    for (const gates of [['spec', 'plan'], []] as const) {
      expect(nextStage([...gates], approvals, [], facts(q), 'low')).toBe('await-spec-answer');
      expect(nextStage([...gates], approvals, [], facts({ ...q, planDrafted: true, built: true, verified: true }), 'low')).toBe('await-spec-answer');
      for (const road of ['short', 'full', 'over'] as const) expect(nextStage([...gates], approvals, [], facts({ ...q, built: true, road: { road, maxLines: 1, maxFiles: 1 } }), 'low')).toBe('await-spec-answer');
    }
    // Before there is a spec there is nothing to answer.
    expect(nextStage(['spec'], [], [], facts({ ...q, specDrafted: false }), 'low')).toBe('draft-spec');
  });
  it('counts no spec approval while a question needs an answer; other gates count', () => {
    const f = facts({ specQuestions: asks() });
    expect(countingApprovals('spec', approvals, [], f)).toEqual([]);
    expect(countingApprovals('plan', approvals, [], f)).toHaveLength(1);
    expect(countingApprovals('spec', approvals, [], facts({ specQuestions: asks([]) }))).toHaveLength(1);
  });
  it('goes on as before with no question that needs an answer, and without the fact (standard 2)', () => {
    expect(nextStage(['spec'], approvals, [], facts({ specQuestions: asks([]) }), 'low')).toBe('draft-plan');
    expect(nextStage(['spec'], approvals, [], facts(), 'low')).toBe('draft-plan');
  });
});

describe('the facts', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'spec-questions-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const spec = GOOD_SPEC.replace(/## Open questions\n[\s\S]*$/, '## Open questions\n- A? **If you approve:** no\n- **Needs an answer:** which system?\n');
  const derive = (standard: number | null, text: string | null = spec, extra: Partial<Parameters<typeof deriveFacts>[0]> = {}) => {
    writeFileSync(join(root, 'meta.json'), JSON.stringify({ tier: 'low', ...(standard === null ? {} : { docStandard: standard }) }));
    if (text !== null) writeFileSync(join(root, 'spec.md'), text);
    return deriveFacts({ folder: { root, changeId: 'x' }, tier: 'low', config: base, codeVerified: false, ...extra });
  };

  it('says the count and the numbers that need an answer, under standard 3 only', async () => {
    expect((await derive(3)).specQuestions).toEqual({ count: 2, needsAnswer: [2], settled: [] });
    for (const old of [null, 1, 2]) expect((await derive(old)).specQuestions, String(old)).toBeUndefined();
  });
  it('says nothing without a spec', async () => {
    expect((await derive(3, null)).specQuestions).toBeUndefined();
  });
  it('a label for the short road that is on does not get an unanswered question past', async () => {
    const config = { ...base, aiReview: { ...base.aiReview, enabled: true }, smallTickets: { ...base.smallTickets, enabled: true }, gates: { ...base.gates, low: ['spec', 'plan'] as ('spec' | 'plan')[] } };
    const events: LabelEvent[] = [
      { label: 'zforge:small', actor: 'alice', action: 'labeled', createdAt: at(1) },
      { label: 'zforge:spec-approved', actor: 'alice', action: 'labeled', createdAt: at(3) },
    ];
    const gh = { labelEvents: async () => events, permissionStrict: async () => 'write', issueComments: async () => [] };
    const f = await derive(3, spec, { config, specUpdatedAt: at(2), road: { lines: [], diff: null, gh, pr: 1 } });
    expect(nextStage(requiredGates(config, 'low'), [{ gate: 'spec', actor: 'alice', at: at(3) }], [], f, 'low')).toBe('await-spec-answer');
  });
});

describe('--facts', () => {
  const read = (specQuestions: unknown): RunFacts => parseFacts(JSON.stringify({ ...facts(), specQuestions }));
  const approved = { by: 'alice', at: at(2), since: '2026-01-01T10:00:00+05:30', words: false };
  it('takes numbers, a login, times and booleans', () => {
    expect(read(asks()).specQuestions).toEqual(asks());
    expect(read({ count: 2, needsAnswer: [], settled: [1, 2], approved }).specQuestions).toEqual({ count: 2, needsAnswer: [], settled: [1, 2], approved });
  });
  it('refuses anything else', () => {
    const ok = { count: 2, needsAnswer: [], settled: [] };
    for (const bad of [
      null, [], 'x', {}, { ...ok, count: -1 }, { ...ok, count: 1.5 }, { ...ok, count: '2' }, { ...ok, needsAnswer: ['1'] }, { ...ok, needsAnswer: [0] }, { ...ok, needsAnswer: [3] },
      { ...ok, needsAnswer: 2 }, { ...ok, settled: undefined }, { ...ok, settled: [1.5] }, { ...ok, settled: [3] }, { ...ok, note: 'settled by the owner' },
      { ...ok, approved: null }, { ...ok, approved: { ...approved, by: 'a b' } }, { ...ok, approved: { ...approved, by: 'x[bot]' } }, { ...ok, approved: { ...approved, at: 'alice 2026' } },
      { ...ok, approved: { ...approved, since: '' } }, { ...ok, approved: { ...approved, words: 'no' } }, { ...ok, approved: { ...approved, text: 'x' } }, { ...ok, approved: { by: 'alice', at: at(2) } },
    ]) expect(() => read(bad), JSON.stringify(bad)).toThrow(/--facts\.specQuestions/);
  });
});

describe('commands at await-spec-answer', () => {
  const cmd = (o: Partial<CommandComment> = {}): CommandComment => ({ id: 900, login: 'alice', at: at(1), kind: 'revise', text: '', edited: false, ...o });
  const o = { changeId: 'issue-1', revisions: { spec: 0, plan: 0 }, verifiedOnce: false, stage: 'await-spec-answer' as const };
  const text = (v: ReturnType<typeof decide>): string => (v.action === 'refuse' ? v.text : '');
  const byHand = 'Edit `zforge-evidence/issue-1/spec.md` on the branch, answer the question there, then comment `/zforge`.';

  it('revise writes the spec again while no plan exists', () => {
    expect(decide(cmd(), { ...o, facts: facts({ specQuestions: asks() }) })).toMatchObject({ action: 'revise', doc: 'spec' });
  });
  it('with a plan, with code, and at the limit it says how to answer by hand, never to approve', () => {
    for (const v of [
      decide(cmd(), { ...o, facts: facts({ specQuestions: asks(), planDrafted: true }) }),
      decide(cmd(), { ...o, facts: facts({ specQuestions: asks(), built: true }) }),
      decide(cmd(), { ...o, revisions: { spec: REVISE_CAP, plan: 0 }, facts: facts({ specQuestions: asks() }) }),
    ]) {
      expect(v.action).toBe('refuse');
      expect(text(v)).toContain(byHand);
      expect(text(v)).not.toMatch(/approv/i);
    }
  });
  it('fix is refused until the question is answered', () => {
    const built = { specQuestions: asks(), planDrafted: true, built: true, verified: true };
    expect(text(decide(cmd({ kind: 'fix' }), { ...o, verifiedOnce: true, facts: facts(built) }))).toContain('question 2 of the spec needs an answer first');
    expect(text(decide(cmd({ kind: 'fix' }), { ...o, facts: facts({ ...built, specQuestions: asks([1, 2]) }) }))).toContain('questions 1 and 2 of the spec need an answer first');
  });
});

describe('a local run that waits there', () => {
  it('says to answer with /zforge revise, and asks for no label', () => {
    expect(waitsOn('await-spec-answer', base)).toContain('/zforge revise');
    expect(waitsOn('await-spec-answer', base)).not.toContain('zforge:spec-approved');
  });
});

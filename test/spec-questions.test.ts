/** A question that needs an answer holds the change (documentation standard 3). */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseFacts } from '../src/cli/stage.js';
import { loadConfig } from '../src/config/load.js';
import { deriveFacts } from '../src/gates/facts.js';
import type { SpecApprovalClient } from '../src/gates/spec-approval.js';
import { countingApprovals, nextStage, requiredGates, STAGES, type Approval, type RunFacts, type SpecQuestions } from '../src/gates/gates.js';
import { decide, REVISE_CAP, type CommandComment, type ReviewBody } from '../src/github/command.js';
import type { GithubClient, IssueComment, LabelEvent, ReviewComment } from '../src/github/client.js';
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

describe('what an approval settles', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'spec-approval-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const clock = (h: number, m = 0): string => `2026-01-02T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`;
  const WRITTEN = clock(1);
  const OPEN = (body: string): string => GOOD_SPEC.replace(/## Open questions\n[\s\S]*$/, `## Open questions\n${body}\n`);
  const spec = OPEN('- A? **If you approve:** no\n- B?\n- C? **If you approve:** yes');
  const config = { ...base, reviewers: ['alice'], gates: { ...base.gates, low: ['spec'] as 'spec'[] } };
  const c = (login: string, at: string, body: string, over: Partial<IssueComment> = {}): IssueComment => ({ login, at, updatedAt: at, body, ...over });
  const ready = (at = clock(2), marked = WRITTEN): IssueComment => c('github-actions[bot]', at, `<!-- zforge:spec-ready ${marked} -->\n### Spec ready`, { bot: true });
  interface Gh { pr?: IssueComment[]; ticket?: IssueComment[]; threads?: ReviewComment[]; reviews?: ReviewBody[]; approved?: string | null; by?: string; role?: (l: string) => Promise<string | null>; revoked?: string[] }
  const client = (g: Gh): GithubClient & SpecApprovalClient => ({
    labelEvents: async () => (g.approved === null ? [] : [{ label: 'zforge:spec-approved', actor: g.by ?? 'alice', action: 'labeled' as const, createdAt: g.approved ?? clock(5) }]),
    permission: g.role ?? (async (l) => (l === 'eve' ? 'read' : 'write')),
    issueComments: async (n: number) => (n === 7 ? (g.pr ?? [ready()]) : (g.ticket ?? [])),
    listReviewComments: async () => g.threads ?? [],
    reviewBodies: async () => g.reviews ?? [],
    reviews: async () => [],
    revocations: async () => g.revoked ?? [],
  }) as unknown as GithubClient & SpecApprovalClient;
  const settle = async (g: Gh, o: { text?: string; sent?: string; config?: typeof config; warn?: string[] } = {}): Promise<SpecQuestions> => {
    writeFileSync(join(root, 'meta.json'), JSON.stringify({ tier: 'low', docStandard: 3 }));
    writeFileSync(join(root, 'spec.md'), o.text ?? spec);
    const f = await deriveFacts({
      folder: { root, changeId: 'issue-1' }, tier: 'low', config: o.config ?? config, codeVerified: false, specUpdatedAt: o.sent ?? WRITTEN, specWrittenAt: WRITTEN,
      review: { gh: client(g), pr: 7, currentCommits: new Set() },
      branch: { git: async () => ({ code: 1, stdout: '' }), tip: 'x', warn: (m) => void o.warn?.push(m) },
    });
    return parseFacts(JSON.stringify(f)).specQuestions!;
  };
  const approved = { by: 'alice', at: '2026-01-02T05:00:00.000Z', since: '2026-01-02T01:00:00.000Z', words: false };

  it('a question whose text the comment hid as a secret is not settled', async () => {
    const text = spec.replace('**If you approve:**', '(header `Authorization: Bearer abcdefghijklmnop1234567890`) **If you approve:**');
    expect(text).not.toBe(spec);
    expect((await settle({}, { text })).settled).toEqual([3]);
  });
  it('the defaults that "Spec ready" showed are settled; a question without a form is not', async () => {
    expect(await settle({})).toEqual({ count: 3, needsAnswer: [], approved, settled: [1, 3] });
  });
  it('a question past what the comment shows is not settled', async () => {
    const long = OPEN(`- A? **If you approve:** no\n- ${'x'.repeat(2000)}? **If you approve:** y\n- C? **If you approve:** y`);
    expect((await settle({}, { text: long })).settled).toEqual([1]);
  });
  it('settles nothing without a "Spec ready" comment of this text, by zforge, before the approval', async () => {
    for (const [name, pr] of [
      ['no comment', []],
      ['by someone else', [c('mallory', clock(2), ready().body)]],
      ['after the approval', [ready(clock(6))]],
      ['of an older text', [ready(clock(0, 30), clock(0))]],
      ['of another text, posted after this one arrived', [ready(clock(2), clock(0))]],
      ['the question comment', [c('github-actions[bot]', clock(2), `<!-- zforge:spec-question ${WRITTEN} -->`)]],
    ] as const) expect((await settle({ pr: [...pr] })).settled, name).toEqual([]);
  });
  it('a commit date set back does not count: the text arrived after the comment', async () => {
    expect((await settle({}, { sent: clock(3) })).settled).toEqual([]);
  });
  it('a new draft after an approval settles nothing until the new approval', async () => {
    const q = await settle({}, { sent: clock(6) });
    expect(q).toEqual({ count: 3, needsAnswer: [], settled: [] });
  });
  it('a revocation makes an older approval settle nothing; a newer one settles again with the first comment', async () => {
    const revoked = [clock(6)];
    expect((await settle({ revoked })).approved).toBeUndefined();
    expect((await settle({ revoked, approved: clock(7) })).settled).toEqual([1, 3]);
  });
  it('without an approval, the spec gate, or with an approver who may not approve, there is no fact of an approval', async () => {
    for (const q of [
      await settle({ approved: null }),
      await settle({}, { config: { ...config, gates: { ...base.gates, low: [] } } }),
      await settle({ by: 'eve' }),
      await settle({ by: 'bob' }, { config: { ...config, approvals: { ...config.approvals, reviewersOnly: true } } }),
    ]) expect(q).toEqual({ count: 3, needsAnswer: [], settled: [] });
  });
  it('words: a plain comment on the pull request or the ticket, a review thread, a review body, or a command with text', async () => {
    const at = clock(3);
    const cases: [string, Gh][] = [
      ['pull request', { pr: [ready(), c('bob', at, 'count sick leave')] }],
      ['ticket', { ticket: [c('bob', at, 'count sick leave')] }],
      ['review thread', { threads: [{ id: 3, login: 'bob', at, updatedAt: at, body: 'no', path: 'spec.md' }] }],
      ['review body', { reviews: [{ id: 4, login: 'bob', at, body: 'no, count it' }] }],
      ['revise refused at the limit', { pr: [ready(), c('bob', at, '/zforge revise count it')] }],
      ['text under a bare command', { pr: [ready(), c('bob', at, '/zforge merge\nalso count it')] }],
      ['a first line that is no command', { pr: [ready(), c('bob', at, '/zforge no, count it')] }],
      ['a quoted zforge comment', { pr: [ready(), c('bob', at, `> ${ready().body}\n\nno, count it`)] }],
      ['edited before the approval', { pr: [ready(), c('bob', clock(0), 'count it', { updatedAt: at })] }],
      ['edited after the approval', { pr: [ready(), c('bob', at, 'count it', { updatedAt: clock(9) })] }],
    ];
    for (const [name, g] of cases) expect((await settle(g)).approved?.words, name).toBe(true);
  });
  it('no words: bare commands, zforge, a bot, a reader without write access, and texts outside the time', async () => {
    const at = clock(3);
    const q = await settle({
      pr: [ready(), c('bob', at, '/zforge'), c('bob', at, '/zforge update renumber'), c('bob', at, '/zforge merge off'), c('bob', at, '/zforge revise'),
        c('github-actions[bot]', at, 'progress', { bot: true }), c('eve', at, 'count it'), c('bob', clock(0), 'too early'), c('bob', clock(6), 'too late')],
    });
    expect(q.approved?.words).toBe(false);
  });
  it('more authors than are looked up count as words', async () => {
    const pr = [ready(), ...Array.from({ length: 11 }, (_, i) => c(`reader-${i}`, clock(3), 'hm'))];
    expect((await settle({ pr, role: async (l) => (l === 'alice' ? 'write' : 'read') })).approved?.words).toBe(true);
  });
  it('a failed read settles nothing, with a warning', async () => {
    const at = clock(3);
    const warn: string[] = [];
    const lost = await settle({ pr: [ready(), c('bob', at, 'count it')], role: async (l) => { if (l === 'bob') throw new Error('down'); return 'write'; } }, { warn });
    expect(lost).toEqual({ count: 3, needsAnswer: [], approved: { ...approved, words: true }, settled: [] });
    const down = async (): Promise<never> => { throw new Error('down'); };
    expect(await settle({ role: down }, { warn })).toEqual({ count: 3, needsAnswer: [], settled: [] });
    expect(warn).toHaveLength(2);
    expect(warn[0]).toContain('nothing counts as settled');
  });
  it('what the spec says about being settled has no effect', async () => {
    expect((await settle({ approved: null }, { text: OPEN('- A? **If you approve:** no. Settled by the owner.') })).settled).toEqual([]);
  });
});

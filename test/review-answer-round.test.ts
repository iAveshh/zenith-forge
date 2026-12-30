import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { nextStage, type AiReviewFacts, type RunFacts } from '../src/gates/gates.js';
import { aiReviewFactsOf } from '../src/gates/facts.js';
import { answerRound, parseAnswers, type AnswerRoundInput } from '../src/review/answer-round.js';
import { fingerprint, type Finding } from '../src/review/findings.js';
import { specSha, type Decisions, type ReviewRecord } from '../src/review/records.js';

const SIG = 'a'.repeat(64);
const AT = '2026-12-20T09:00:00.000Z';
const LATER = '2026-12-20T09:30:00.000Z';
const decision = (id: string): Finding => ({ id, severity: 'decision', file: 'src/a.ts', title: `Which ${id}?`, body: 'b', status: 'open', raisedRound: 1 });
const high = (over: Partial<Finding> = {}): Finding => ({ id: 'h1', severity: 'high', file: 'src/a.ts', title: 'Broken', body: 'b', status: 'open', raisedRound: 1, ...over });
const answer = (id: string, at = LATER): Decisions[string] => ({ login: 'alice', at, text: 'a)', fingerprint: fingerprint(decision(id)) });
const rec = (over: Partial<ReviewRecord> = {}): ReviewRecord => ({
  round: 1, codeSig: SIG, at: AT, depth: 'balanced', restarts: 0, findings: [], bodyOnly: [decision('d1')], e2e: { passed: 2, failed: 0 }, green: false,
  history: [{ round: 1, codeSig: SIG, at: AT, open: [], serious: [], counts: { high: 0, medium: 0, low: 0, decision: 1 } }],
  criteria: [{ criterion: 1, verdict: 'met', evidence: 'seen' }], load: { needed: false, why: 'wording only' }, specSha: 's1', prSha: 'p1',
  ...over,
});
const input = (over: Partial<AnswerRoundInput> = {}): AnswerRoundInput => ({
  rec: rec(), code: SIG, decisions: { d1: answer('d1') }, replies: {}, prSha: 'p1', specSha: 's1', criteria: 1, level: 'balanced', ...over,
});

describe('answerRound: when only the answers are checked', () => {
  it('a new answer on the same code, with everything else done: the answered ids', () => {
    expect(answerRound(input())).toEqual(['d1']);
  });
  it('two questions, one answered: only that one', () => {
    expect(answerRound(input({ rec: rec({ bodyOnly: [decision('d1'), decision('d2')] }) }))).toEqual(['d1']);
  });
  const full: [string, Partial<AnswerRoundInput>][] = [
    ['1 no record', { rec: null }],
    ['1 a green record', { rec: rec({ green: true }) }],
    ['1 other code', { code: 'b'.repeat(64) }],
    ['2 no answer', { decisions: {} }],
    ['2 an answer from before the record', { decisions: { d1: answer('d1', AT) } }],
    ['2 an answer to another question under this id', { decisions: { d1: answer('d2') } }],
    ['2 an earlier answer no round has seen', { rec: rec({ bodyOnly: [decision('d1'), decision('d2')] }), decisions: { d1: answer('d1'), d2: answer('d2', '2026-12-20T08:00:00.000Z') } }],
    ['3 an open finding', { rec: rec({ bodyOnly: [decision('d1'), high()] }) }],
    ['3 a finding that waits for the answer', { rec: rec({ bodyOnly: [decision('d1'), high({ dependsOn: 'd1' })] }) }],
    ['3 a finding only the reviewer can clear', { rec: rec({ bodyOnly: [decision('d1'), high({ id: 'criteria-unverified' })] }) }],
    ['4 a newer reply', { replies: { l1: { text: 't', at: LATER } } }],
    ['4 a reply with an unreadable time', { replies: { l1: { text: 't', at: 'soon' } } }],
    ['4 a changed description', { prSha: 'p2' }],
    ['5 a changed spec', { specSha: 's2' }],
    ['5 a record without the spec hash', { rec: rec({ specSha: undefined }), specSha: undefined }],
    ['6 no criterion in the spec', { criteria: 0, rec: rec({ criteria: [] }) }],
    ['6 an unreadable spec', { criteria: undefined }],
    ['6 a criterion without an entry', { criteria: 2 }],
    ['6 the same criterion twice', { criteria: 2, rec: rec({ criteria: [{ criterion: 1, verdict: 'met', evidence: 'e' }, { criterion: 1, verdict: 'met', evidence: 'e' }] }) }],
    ['6 an unverified criterion', { rec: rec({ criteria: [{ criterion: 1, verdict: 'unverified', evidence: 'e' }] }) }],
    ['6 no load', { rec: rec({ load: undefined }) }],
    ['6 dropped entries', { rec: rec({ dropped: 1 }) }],
    ['7 the max level', { level: 'max' }],
    ['7 another level than the record\'s', { rec: rec({ level: 'low' }) }],
    ['8 a failed answer round on this code', { rec: rec({ answersFailed: { codeSig: SIG, at: LATER } }) }],
  ];
  it.each(full)('full round: %s', (_n, over) => {
    expect(answerRound(input(over))).toBeNull();
  });
  it('an earlier answer the last round was made with stays accepted', () => {
    const before = '2026-12-20T08:00:00.000Z';
    expect(answerRound(input({
      rec: rec({ bodyOnly: [decision('d1'), decision('d2')], answersSeen: { d2: before } }),
      decisions: { d1: answer('d1'), d2: answer('d2', before) },
    }))).toEqual(['d1']);
  });
});

describe('parseAnswers', () => {
  const ok = { id: 'd1', verdict: 'settled', reason: 'the code does it' };
  it('one verdict for every id', () => {
    expect([...parseAnswers({ findings: [], answers: [ok] }, ['d1'], [])!]).toEqual([['d1', { verdict: 'settled', reason: 'the code does it' }]]);
  });
  it.each<[string, unknown]>([
    ['no list', {}], ['a bare list', [ok]], ['a missing id', { answers: [] }], ['an unknown id', { answers: [{ ...ok, id: 'd2' }] }],
    ['an id twice', { answers: [ok, ok] }], ['an unknown verdict', { answers: [{ ...ok, verdict: 'yes' }] }],
    ['a blank reason', { answers: [{ ...ok, reason: '  \n ' }] }], ['no reason', { answers: [{ id: 'd1', verdict: 'settled' }] }],
  ])('null: %s', (_n, raw) => {
    expect(parseAnswers(raw, ['d1'], [])).toBeNull();
  });
});

describe('review record --answer-round (CLI)', () => {
  let base: string;
  let ev: string;
  let cfg: string;
  let n = 0;
  const ID = 'issue-7';
  const common = (): string[] => ['--change', ID, '--evidence-dir', ev, '--config', cfg];
  const path = (name: string): string => join(ev, ID, name);
  const read = (): ReviewRecord => JSON.parse(readFileSync(path('ai-review.json'), 'utf8')) as ReviewRecord;
  const printed = (): string => (process.stdout.write as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((x) => String(x[0])).join('');
  const file = (name: string, content: unknown): string => {
    const p = join(base, 'in', `${n++}-${name}`);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
    return p;
  };
  const write = (r: ReviewRecord, decisions: Decisions = { d1: answer('d1') }): void => {
    writeFileSync(path('ai-review.json'), JSON.stringify(r));
    writeFileSync(path('ai-review-decisions.json'), JSON.stringify(decisions));
  };
  /** A record bound to the spec on disk, as a round writes it. */
  const stored = (over: Partial<ReviewRecord> = {}): ReviewRecord => rec({ specSha: specSha(join(ev, ID))!, prSha: undefined, ...over });
  const record = async (findings: unknown, ...extra: string[]): Promise<number> => main(['review', 'record', ...common(),
    '--findings', file('f.json', findings), '--e2e', file('e.json', { passed: 0, failed: 0 }), '--diff', file('d.patch', ''),
    '--changed-files', file('c.txt', 'src/a.ts\n'), '--code', SIG, '--reviewer-changed-files', 'no', '--app-started', 'yes', ...extra]);
  const facts = (): AiReviewFacts => aiReviewFactsOf(read(), {}, JSON.parse(readFileSync(path('ai-review-decisions.json'), 'utf8')) as Decisions, SIG);
  const stage = (): string => nextStage([], [], [], { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false, aiReview: facts() } as RunFacts);
  const answers = (verdict: 'settled' | 'change'): unknown[] => [{ id: 'd1', verdict, reason: 'checked the code' }];

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'answer-round-'));
    ev = join(base, 'zforge-evidence');
    cfg = join(base, 'zforge.yaml');
    writeFileSync(cfg, 'client: c\nharness: claude-code\nstack: { language: ts, testCommand: npm test }\ncodeHost: { kind: github, defaultBranch: main }\ndeploy: { adapter: command, command: echo, environment: staging }\naiReview: { enabled: true, e2e: { use: [api] } }\n');
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await main(['evidence', 'init', ...common(), '--tier', 'low'])).toBe(0);
    writeFileSync(path('spec.md'), '# Spec\n\n## Acceptance criteria\n\n1. It works.\n');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(base, { recursive: true, force: true });
  });

  it('answer-round prints the ids, and an empty line for a corrupt record', async () => {
    write(stored());
    expect(await main(['review', 'answer-round', ...common(), '--code', SIG])).toBe(0);
    expect(printed().endsWith('d1\n')).toBe(true);
    writeFileSync(path('ai-review.json'), '{');
    expect(await main(['review', 'answer-round', ...common(), '--code', SIG])).toBe(0);
    expect(printed().endsWith('d1\n\n')).toBe(true);
    expect(await main(['review', 'answer-round', ...common(), '--code', 'x'])).not.toBe(0);
  });

  it('settled: green, with the criteria, load and e2e of the earlier round and no finding about e2e, criteria or load', async () => {
    write(stored());
    expect(await record({ findings: [], answers: answers('settled') }, '--answer-round')).toBe(0);
    const r = read();
    expect(r).toMatchObject({ round: 2, green: true, e2e: { passed: 2, failed: 0 }, load: { needed: false, why: 'wording only' },
      answerRound: { from: 1, answers: [{ id: 'd1', verdict: 'settled', reason: 'checked the code' }] }, answersSeen: { d1: LATER } });
    expect(r.criteria).toEqual(stored().criteria);
    expect([...r.findings, ...r.bodyOnly].map((f) => f.id)).toEqual(['d1']);
  });

  it('change with a new finding: not green, and the next stage is ai-fix', async () => {
    write(stored());
    expect(await record({ findings: [high({ id: 'n1', evidence: 'src/a.ts:1' })], answers: answers('change') }, '--answer-round')).toBe(0);
    expect(read()).toMatchObject({ round: 2, green: false, answerRound: { from: 1 } });
    expect(stage()).toBe('ai-fix');
  });

  it.each<[string, unknown]>([
    ['change without a finding', { findings: [], answers: [{ id: 'd1', verdict: 'change', reason: 'r' }] }],
    ['change where the finding was already closed', { findings: [high({ status: 'open' })], answers: [{ id: 'd1', verdict: 'change', reason: 'r' }] }],
    ['no answer', { findings: [] }],
  ])('%s: no round is added, the record says so, and the next round is a full one', async (_n, findings) => {
    write(stored({ bodyOnly: [decision('d1'), high({ status: 'fixed', closedRound: 1 })] }));
    expect(await record(findings, '--answer-round')).toBe(0);
    const r = read();
    expect(r).toMatchObject({ round: 1, at: AT, answersFailed: { codeSig: SIG } });
    expect(r.bodyOnly).toHaveLength(2);
    expect(printed()).toContain('the next AI review is a full one');
    expect(stage()).toBe('ai-review');
    await main(['review', 'answer-round', ...common(), '--code', SIG]);
    expect(printed().endsWith('full one\n\n')).toBe(true);
    // The full round that follows drops the mark.
    expect(await record({ findings: [], criteria: [] })).toBe(0);
    expect(read().round).toBe(2);
    expect(read().answersFailed).toBeUndefined();
  });

  it('a second answer round keeps the first round its verdicts came from', async () => {
    write(stored({ round: 3, answerRound: { from: 1, answers: [] } }));
    expect(await record({ findings: [], answers: answers('settled') }, '--answer-round')).toBe(0);
    expect(read().answerRound!.from).toBe(1);
  });

  it('an agent file cannot make an answer round: without the flag, or when none is due, the round is a normal one', async () => {
    const forged = { findings: [], answers: answers('settled'), answerRound: { from: 1, answers: answers('settled') }, specSha: 'x' };
    write(stored());
    expect(await record(forged)).toBe(0);
    expect(read().answerRound).toBeUndefined();
    expect(read().green).toBe(false);
    write(stored({ dropped: 1 }));
    expect(await record(forged, '--answer-round')).toBe(0);
    expect(read().answerRound).toBeUndefined();
  });
});

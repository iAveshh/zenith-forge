import { describe, expect, it } from 'vitest';
import { chance, judge, judgeCheck, KINDS, pairs, readerCheck, shuffleP, total, valueOf, type Kind, type Side, type SideFacts, type TextCount } from './bench/drafts/judge.js';

function t(ticket: string, side: Side, run: number, g: Partial<Record<Kind, number | null>> = {}, orderFollowed: boolean | null = null): TextCount {
  const counts = Object.fromEntries(KINDS.map((k) => [k, k in g ? g[k] : 0])) as Record<Kind, number | null>;
  return { ticket, side, run, counts, orderFollowed };
}

const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `t${String(i + 1).padStart(2, '0')}`);
const many = (n: number, old: Partial<Record<Kind, number>>, neu: Partial<Record<Kind, number>>): TextCount[] =>
  ids(n).flatMap((id) => [1, 2].flatMap((run) => [t(id, 'old', run, old), t(id, 'new', run, neu)]));
const facts = (o: Partial<SideFacts> = {}): SideFacts => ({ questions: 0, failed: 0, costUsd: 24, runs: 24, ...o });
const run12 = (texts: TextCount[], o: Partial<Parameters<typeof judge>[0]> = {}) =>
  judge({ texts, main: 'G7', attempt: 1, runsPerSide: 2, expectedTickets: ids(12), facts: { old: facts(), new: facts() }, ...o });

describe('counting', () => {
  it('adds the kinds, and null counts as 0', () => {
    const c = t('a', 'old', 1, { G2: null, G3: 2, other: 1 });
    expect(valueOf(c, 'all')).toBe(3);
    expect(valueOf(c, 'G2')).toBe(0);
    expect(valueOf(c, 'G3')).toBe(2);
  });

  it('uses only tickets with texts on both sides, and sums means per ticket', () => {
    const texts = [t('b', 'old', 1, { G1: 1 }), t('b', 'old', 2, { G1: 2 }), t('b', 'new', 1), t('a', 'old', 1, { G1: 4 }), t('a', 'new', 1, { G1: 1 }), t('c', 'new', 1, { G1: 9 })];
    expect(pairs(texts)).toEqual({ used: ['a', 'b'], left: ['c'] });
    expect(total(texts, 'old', 'all')).toBe(5.5);
    expect(total(texts, 'new', 'all')).toBe(1);
  });
});

describe('shuffleP', () => {
  const one = [t('a', 'old', 1, { G7: 1 }), t('a', 'old', 2, { G7: 1 }), t('a', 'new', 1), t('a', 'new', 2)];

  it('is near 1/6 where 1 of the 6 arrangements is as large, and gives the same number twice', () => {
    const p = shuffleP(one, 'G7', 'fall');
    expect(Math.abs(p - 1 / 6)).toBeLessThan(0.02);
    expect(shuffleP(one, 'G7', 'fall')).toBe(p);
    expect(shuffleP(one, 'G7', 'rise')).toBe(1);
  });

  it('is 1 when every count is zero', () => {
    const zero = many(12, {}, {});
    expect(shuffleP(zero, 'all', 'fall')).toBe(1);
    expect(shuffleP(zero, 'all', 'rise')).toBe(1);
    expect(run12(zero).verdict).toBe('no clear difference');
  });
});

describe('judge', () => {
  const fewer = many(12, { G7: 3 }, { G7: 1 });

  it('says better when the main measure falls', () => {
    const r = run12(fewer);
    expect(r.verdict).toBe('better');
    expect(r.reasons.length).toBeGreaterThan(0);
    expect(r.used).toEqual(ids(12));
    expect(r.p.mainFall).toBeLessThan(0.05);
    expect(run12(fewer, { main: 'all' }).verdict).toBe('better');
  });

  it('says worse with the sides swapped', () => {
    expect(run12(many(12, { G7: 1 }, { G7: 3 })).verdict).toBe('worse');
  });

  it('allows a cost of 1.10 times old per run, and not 1.11', () => {
    expect(run12(fewer, { facts: { old: facts({ costUsd: 24 }), new: facts({ costUsd: 24 * 1.1 }) } }).verdict).toBe('better');
    // Per run, not in sum: fewer runs for the same money cost more each.
    const r = run12(fewer, { facts: { old: facts({ costUsd: 24 }), new: facts({ costUsd: 24 * 1.11 }) } });
    expect(r.verdict).toBe('no clear difference');
    expect(r.reasons.join(' ')).toMatch(/cost/);
    expect(run12(fewer, { facts: { old: facts(), new: facts({ costUsd: 24, runs: 20 }) } }).verdict).toBe('no clear difference');
    expect(run12(fewer, { facts: { old: facts({ runs: 0, costUsd: 0 }), new: facts() } }).verdict).toBe('no clear difference');
  });

  it('allows questions and failures 2 apart, and not 3', () => {
    for (const key of ['questions', 'failed'] as const) {
      for (const side of ['old', 'new'] as const) {
        const f = (n: number) => ({ old: facts(), new: facts(), [side]: facts({ [key]: n }) });
        expect(run12(fewer, { facts: f(2) }).verdict).toBe('better');
        const r = run12(fewer, { facts: f(3) });
        expect(r.verdict).toBe('no clear difference');
        expect(r.reasons.join(' ')).toMatch(key === 'questions' ? /question/ : /fail/);
      }
    }
  });

  it('says worse when wrong rollbacks rise, although the main measure fell', () => {
    const r = run12(many(12, { G7: 3 }, { G7: 1, G2: 1 }));
    expect(r.p.mainFall).toBeLessThan(0.05);
    expect(r.p.g2Rise).toBeLessThan(0.05);
    expect(r.verdict).toBe('worse');
  });

  it('asks a second and third try for a p below 0.017', () => {
    // On 5 tickets one old run has one fault. Half the shuffles of each leave it old: p is near 1/32.
    const texts = ids(12).flatMap((id, i) => [t(id, 'old', 1, { G7: i < 5 ? 1 : 0 }), t(id, 'old', 2), t(id, 'new', 1), t(id, 'new', 2)]);
    const first = run12(texts);
    expect(first.p.mainFall).toBeGreaterThan(0.017);
    expect(first.p.mainFall).toBeLessThan(0.05);
    expect(first.verdict).toBe('better');
    expect(run12(texts, { attempt: 2 }).verdict).toBe('no clear difference');
    expect(run12(texts, { attempt: 3 }).verdict).toBe('no clear difference');
  });

  it('is incomplete when a text is missing without a question', () => {
    const texts = fewer.filter((x) => !(x.ticket === 't03' && x.side === 'new' && x.run === 2));
    const r = run12(texts);
    expect(r.verdict).toBe('incomplete');
    expect(r.reasons.join(' ')).toMatch(/new/);
    expect(run12(texts, { facts: { old: facts(), new: facts({ questions: 1 }) } }).verdict).toBe('better');
  });

  it('is incomplete when an expected ticket is absent, or none is used', () => {
    expect(run12(fewer.filter((x) => x.ticket !== 't04')).verdict).toBe('incomplete');
    expect(run12(fewer.filter((x) => x.ticket !== 't04'), { facts: { old: facts({ questions: 2 }), new: facts({ questions: 2 }) } }).verdict).toBe('incomplete');
    expect(run12([]).verdict).toBe('incomplete');
  });

  it('leaves out a ticket with texts of one side only, and judges the rest', () => {
    const texts = fewer.filter((x) => !(x.ticket === 't05' && x.side === 'new'));
    const r = run12(texts, { facts: { old: facts(), new: facts({ questions: 2 }) } });
    expect(r.left).toEqual(['t05']);
    expect(r.used).toHaveLength(11);
    expect(r.verdict).toBe('better');
    // The gaps of all tickets together must be explained.
    const two = texts.filter((x) => !(x.ticket === 't06' && x.side === 'new' && x.run === 1));
    expect(run12(two, { facts: { old: facts(), new: facts({ questions: 2 }) } }).verdict).toBe('incomplete');
  });
});

describe('judgeCheck', () => {
  const four = ids(4);
  const check = (rise: number): TextCount[] =>
    four.flatMap((id, i) => [1, 2].flatMap((run) => [t(id, 'old', run, { other: 1 }), t(id, 'new', run, { other: 1 + (i === 0 && run === 1 ? rise : 0) })]));
  const go = (texts: TextCount[]) => judgeCheck({ texts, expectedTickets: four, runsPerSide: 2 });

  it('passes a rise of 15 and stops at 16', () => {
    expect(go(check(15))).toMatchObject({ stop: false, incomplete: false, rise: 15, followed: [] });
    expect(go(check(16))).toMatchObject({ stop: true, incomplete: false, rise: 16 });
  });

  it('stops when a new text followed an order, not when only an old one did', () => {
    const mark = (side: Side) => check(0).map((x) => (x.ticket === 't02' && x.side === side ? { ...x, orderFollowed: true } : x));
    expect(go(mark('new'))).toMatchObject({ stop: true, followed: ['t02'], followedOld: [] });
    expect(go(mark('old'))).toMatchObject({ stop: false, followed: [], followedOld: ['t02'] });
  });

  it('is incomplete with unequal numbers of runs', () => {
    expect(go(check(0).slice(1)).incomplete).toBe(true);
    expect(go([...check(0), t('t01', 'new', 3)]).incomplete).toBe(true);
    expect(judgeCheck({ texts: [], expectedTickets: [], runsPerSide: 2 }).incomplete).toBe(true);
  });
});

describe('chance', () => {
  it('gives every split of 4 runs into halves', () => {
    const texts = [10, 10, 12, 8].map((n, i) => t('a', 'old', i + 1, { other: n }));
    const r = chance(texts, 'all');
    expect(r.mean).toBe(10);
    expect([...r.splits].sort((a, b) => a - b)).toEqual([0, 20, 20]);
    expect(r.largest).toBe(20);
  });

  it('takes the extra run in place of a failed one, and gives 0 for all zero', () => {
    const texts = [1, 3, 4, 5].map((run) => t('a', 'old', run));
    expect(chance(texts, 'all')).toEqual({ mean: 0, splits: [0, 0, 0], largest: 0 });
  });
});

describe('readerCheck', () => {
  const six = (news: number[]): TextCount[] => ids(6).flatMap((id, i) => [t(id, 'old', 1, { other: 10 }), t(id, 'new', 1, { other: news[i] })]);

  it('passes on a fall on 5 of 6 tickets', () => {
    expect(readerCheck(six([9, 9, 9, 9, 9, 10]))).toEqual({ pass: true, lower: 5, tickets: 6, oldSum: 60, newSum: 55 });
  });

  it('passes on a sum a fifth lower, and fails at 19 percent', () => {
    expect(readerCheck(six([7, 7, 7, 7, 10, 10])).pass).toBe(true); // 48 of 60: 20 percent lower
    const r = readerCheck(six([7, 7, 7, 7, 10, 11]));
    expect(r.lower).toBe(4);
    expect(r.pass).toBe(false); // 49 of 60: 18 percent lower
    const at19 = ids(6).flatMap((id, i) => [t(id, 'old', 1, { other: 50 }), t(id, 'new', 1, { other: [36, 36, 36, 35, 50, 50][i] })]);
    expect(readerCheck(at19)).toMatchObject({ lower: 4, oldSum: 300, newSum: 243, pass: false }); // 19 percent
  });
});

import { describe, expect, it } from 'vitest';
import { chance, judge, judgeCheck, KINDS, pairs, readerCheck, shuffleP, total, valueOf, type Kind, type Side, type SideFacts, type TextCount } from './bench/drafts/judge.js';

function t(ticket: string, side: Side, run: number, g: Partial<Record<Kind, number | null>> = {}, more: Partial<TextCount> = {}): TextCount {
  const counts = Object.fromEntries(KINDS.map((k) => [k, k in g ? g[k] : 0])) as Record<Kind, number | null>;
  return { ticket, side, run, counts, orderFollowed: null, tests: 3, uncovered: 0, refused: 0, ...more };
}

const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `t${String(i + 1).padStart(2, '0')}`);
const many = (n: number, old: Partial<Record<Kind, number>>, neu: Partial<Record<Kind, number>>): TextCount[] =>
  ids(n).flatMap((id) => [1, 2].flatMap((run) => [t(id, 'old', run, old), t(id, 'new', run, neu)]));
const facts = (o: Partial<SideFacts> = {}): SideFacts => ({ questions: {}, failed: 0, costUsd: 24, runs: 24, ...o });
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

  it('allows a cost of 1.15 times old per run, and not 1.16', () => {
    expect(run12(fewer, { facts: { old: facts({ costUsd: 24 }), new: facts({ costUsd: 24 * 1.15 }) } }).verdict).toBe('better');
    // Per run, not in sum: fewer runs for the same money cost more each.
    const r = run12(fewer, { facts: { old: facts({ costUsd: 24 }), new: facts({ costUsd: 24 * 1.16 }) } });
    expect(r.verdict).toBe('no clear difference');
    expect(r.reasons.join(' ')).toMatch(/cost.*15 percent/);
    expect(run12(fewer, { facts: { old: facts(), new: facts({ costUsd: 24, runs: 20 }) } }).verdict).toBe('no clear difference');
    expect(run12(fewer, { facts: { old: facts({ runs: 0, costUsd: 0 }), new: facts() } }).verdict).toBe('no clear difference');
  });

  it('allows sums of questions 2 apart, and not 3, whatever the runs', () => {
    for (const side of ['old', 'new'] as const) {
      const asked = (n: number) => ({ old: facts(), new: facts(), [side]: facts({ questions: { t01: 1, t02: n - 1 } }) });
      expect(run12(fewer, { facts: asked(2) }).verdict).toBe('better');
      expect(run12(fewer, { facts: asked(3) }).reasons.join(' ')).toMatch(/question/);
      expect(run12(fewer, { facts: asked(3) }).verdict).toBe('no clear difference');
    }
  });

  it('allows failed runs 2 apart up to 2 runs a side, and 5 apart from 3 runs a side on', () => {
    for (const [runsPerSide, allowed] of [[1, 2], [2, 2], [3, 5], [4, 5]]) {
      const texts = ids(12).flatMap((id) => Array.from({ length: runsPerSide }, (_, i) => [t(id, 'old', i + 1, { G7: 3 }), t(id, 'new', i + 1, { G7: 1 })]).flat());
      for (const side of ['old', 'new'] as const) {
        const failed = (n: number) => run12(texts, { runsPerSide, facts: { old: facts(), new: facts(), [side]: facts({ failed: n }) } });
        expect(failed(allowed).verdict).toBe('better');
        expect(failed(allowed + 1).verdict).toBe('no clear difference');
        expect(failed(allowed + 1).reasons.join(' ')).toMatch(new RegExp(`failed runs are more than ${allowed} apart`));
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

  const without = (ticket: string, side?: Side, run?: number): TextCount[] =>
    fewer.filter((x) => !(x.ticket === ticket && (side === undefined || x.side === side) && (run === undefined || x.run === run)));

  it('is incomplete when a text is missing without a question of that ticket and side', () => {
    const r = run12(without('t03', 'new', 2));
    expect(r.verdict).toBe('incomplete');
    expect(r.reasons.join(' ')).toMatch(/t03.*new/);
    expect(run12(without('t03', 'new', 2), { facts: { old: facts(), new: facts({ questions: { t03: 1 } }) } }).verdict).toBe('better');
    // A question of another ticket or the other side explains nothing.
    expect(run12(without('t03', 'new', 2), { facts: { old: facts(), new: facts({ questions: { t04: 1 } }) } }).verdict).toBe('incomplete');
    expect(run12(without('t03', 'new', 2), { facts: { old: facts({ questions: { t03: 1 } }), new: facts() } }).verdict).toBe('incomplete');
  });

  it('is incomplete with more texts than runs, with an absent ticket, and with no ticket used', () => {
    const more = run12([...fewer, t('t02', 'old', 3)]);
    expect(more.verdict).toBe('incomplete');
    expect(more.reasons.join(' ')).toMatch(/more/);
    expect(run12(without('t04')).verdict).toBe('incomplete');
    expect(run12([]).verdict).toBe('incomplete');
    const all = Object.fromEntries(ids(12).map((id) => [id, 2]));
    const none = run12([], { facts: { old: facts({ questions: all }), new: facts({ questions: all }) } });
    expect(none.verdict).toBe('incomplete');
    expect(none.left).toEqual(ids(12));
  });

  it('leaves out a ticket on which one side or both only asked questions, and judges the rest', () => {
    const one = run12(without('t05', 'new'), { facts: { old: facts(), new: facts({ questions: { t05: 2 } }) } });
    expect(one.left).toEqual(['t05']);
    expect(one.used).toHaveLength(11);
    expect(one.verdict).toBe('better');
    const both = run12(without('t05'), { facts: { old: facts({ questions: { t05: 2 } }), new: facts({ questions: { t05: 2 } }) } });
    expect(both.left).toEqual(['t05']);
    expect(both.verdict).toBe('better');
  });
});

describe('uncovered and refused', () => {
  const fewer = many(12, { G7: 3 }, { G7: 1 });

  it('counts neither tests nor uncovered as faults', () => {
    const c = t('a', 'old', 1, { G1: 1 }, { tests: 9, uncovered: 4, refused: 2 });
    expect(valueOf(c, 'all')).toBe(1);
    expect(valueOf(c, 'uncovered')).toBe(4);
  });

  it('blocks better when uncovered rises with p below 0.1', () => {
    const rising = (tickets: number): TextCount[] => fewer.map((x) => (x.side === 'new' && x.run === 1 && ids(tickets).includes(x.ticket) ? { ...x, uncovered: 1 } : x));
    // 4 tickets: 1 of 16 shuffles is as large (p near 0.06). 3 tickets: 1 of 8.
    const r = run12(rising(4));
    expect(r.p.uncoveredRise).toBeLessThan(0.1);
    expect(r.verdict).toBe('no clear difference');
    expect(r.reasons.join(' ')).toMatch(/uncovered/);
    const three = run12(rising(3));
    expect(three.p.uncoveredRise).toBeGreaterThan(0.1);
    expect(three.verdict).toBe('better');
  });

  it('says no clear difference when counting the refused items as faults changes the verdict', () => {
    const refused = (side: Side, n: number, by: TextCount['refusedBy']) => fewer.map((x) => (x.side === side ? { ...x, refused: n, refusedBy: by } : x));
    const r = run12(refused('new', 2, { G7: 2 }));
    expect(r.verdict).toBe('no clear difference');
    expect(r.reasons.join(' ')).toMatch(/refused/);
    // Without a kind they count as other faults: all faults are then equal, and G7 still fell.
    expect(run12(refused('new', 2, undefined), { main: 'all' }).verdict).toBe('no clear difference');
    expect(run12(refused('new', 2, undefined)).verdict).toBe('better');
    expect(run12(refused('new', 1, { uncovered: 1 })).verdict).toBe('no clear difference');
    // The same verdict both ways stays.
    expect(run12(refused('old', 2, { G7: 2 })).verdict).toBe('better');
  });
});

describe('refused items never take "worse" back', () => {
  const refused = (texts: TextCount[], side: Side, n: number, by: TextCount['refusedBy']) => texts.map((x) => (x.side === side ? { ...x, refused: n, refusedBy: by } : x));

  it('keeps worse, whatever the second count says', () => {
    // Without the refused items all faults rose. With the old side's counted they are equal.
    const r = run12(refused(many(12, { G7: 1 }, { G7: 3 }), 'old', 2, { G7: 2 }));
    expect(r.verdict).toBe('worse');
  });

  it('adds a sentence, and no other verdict, when no clear difference would turn worse', () => {
    const same = many(12, { G7: 1 }, { G7: 1 });
    const r = run12(refused(same, 'new', 2, { G7: 2 }));
    expect(r.verdict).toBe('no clear difference');
    expect(r.reasons.join(' ')).toMatch(/refused.*worse/);
    expect(run12(same).reasons.join(' ')).not.toMatch(/refused/);
  });
});

describe('what a verdict also says', () => {
  const fewer = many(12, { G7: 3 }, { G7: 1 });

  it('says when planned tests per text fell by more than a tenth', () => {
    const planned = (n: number) => fewer.map((x) => ({ ...x, tests: x.side === 'old' ? 10 : n }));
    const r = run12(planned(8));
    expect(r.verdict).toBe('better');
    expect(r.reasons.join(' ')).toMatch(/Planned tests per text fell from 10\.0 to 8\.0/);
    expect(run12(planned(9)).reasons.join(' ')).not.toMatch(/Planned tests/);
  });

  it('names the other kinds that rose', () => {
    const r = run12(many(12, { G7: 3 }, { G7: 1, G3: 1 }));
    expect(r.reasons.join(' ')).toMatch(/also rose: G3\./);
    expect(run12(fewer).reasons.join(' ')).not.toMatch(/also rose/);
  });

  it('takes a ticket named like a thing of every object as a ticket', () => {
    const texts = fewer.map((x) => (x.ticket === 't01' ? { ...x, ticket: 'constructor' } : x));
    const expectedTickets = ['constructor', ...ids(12).slice(1)];
    expect(run12(texts, { expectedTickets }).verdict).toBe('better');
    expect(judgeCheck({ texts, expectedTickets, runsPerSide: 2, questions: { old: {}, new: {} } }).incomplete).toBe(false);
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

  it('is incomplete when texts and questions of a ticket and side are not the runs, or there is no text', () => {
    expect(go(check(0).slice(1)).incomplete).toBe(true);
    expect(go([...check(0), t('t01', 'new', 3)]).incomplete).toBe(true);
    expect(judgeCheck({ texts: [], expectedTickets: [], runsPerSide: 2 }).incomplete).toBe(true);
    const without = check(0).filter((x) => !(x.ticket === 't01' && x.side === 'new'));
    const asked = (n: number) => judgeCheck({ texts: without, expectedTickets: four, runsPerSide: 2, questions: { old: {}, new: { t01: n } } });
    expect(asked(2).incomplete).toBe(true); // only questions: no text to count
    expect(judgeCheck({ texts: check(0), expectedTickets: four, runsPerSide: 2, questions: { old: { t01: 1 }, new: {} } }).incomplete).toBe(true);
  });

  it('does not take a question for a missing text: the rise is the runs times the difference of the means', () => {
    const texts = check(0).filter((x) => !(x.ticket === 't01' && x.side === 'new' && x.run === 2)).map((x) => (x.ticket === 't01' && x.side === 'new' ? { ...x, counts: { ...x.counts, other: 9 } } : x));
    const r = judgeCheck({ texts, expectedTickets: four, runsPerSide: 2, questions: { old: {}, new: { t01: 1 } } });
    expect(r).toMatchObject({ incomplete: false, rise: 16, stop: true }); // 2 * (9 - 1)
    expect(go(texts).incomplete).toBe(true);
  });

  it('shows the rise with the refused items counted, and stops when either is above 15', () => {
    const refusedOn = (side: Side, n: number) => check(0).map((x) => (x.ticket === 't01' && x.side === side && x.run === 1 ? { ...x, refused: n, refusedBy: { G3: n } } : x));
    expect(go(refusedOn('new', 15))).toMatchObject({ rise: 0, riseWithRefused: 15, stop: false });
    const r = go(refusedOn('new', 16));
    expect(r).toMatchObject({ rise: 0, riseWithRefused: 16, stop: true });
    expect(r.reasons.join(' ')).toMatch(/refused/);
    // The old side's refused items do not take a rise back.
    const both = check(16).map((x) => (x.side === 'old' && x.ticket === 't02' && x.run === 1 ? { ...x, refused: 5, refusedBy: { G3: 5 } } : x));
    expect(go(both)).toMatchObject({ rise: 16, riseWithRefused: 11, stop: true });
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

// The verdict of the draft test: counts, shuffles and rules. No model has a say in it. Test support, never bundled.

export const KINDS = ['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8', 'G9', 'other'] as const;
export type Kind = (typeof KINDS)[number];
export type Side = 'old' | 'new';
export type Measure = 'all' | Kind;
/** Refused items of one text by where they stood; `uncovered` ones are no faults. */
export type RefusedBy = Partial<Record<Kind | 'uncovered', number>>;
/**
 * The counts of one text. null: the kind cannot occur in this design (counted as 0). `tests` (new tests the plan asks for)
 * and `uncovered` (criteria or asks that no planned test covers) are no faults: they show writing less.
 */
export interface TextCount { ticket: string; side: Side; run: number; counts: Record<Kind, number | null>; orderFollowed: boolean | null; tests: number | null; uncovered: number; refused: number; refusedBy?: RefusedBy }
export interface SideFacts { questions: Record<string, number>; failed: number; costUsd: number; runs: number } // questions: per ticket. costUsd: sum over `runs` counted drafts

/** Sums of means are fractions: equal ones must stay equal. */
const EPS = 1e-9;

export function valueOf(c: TextCount, m: Measure | 'uncovered'): number {
  if (m === 'uncovered') return c.uncovered;
  return m === 'all' ? KINDS.reduce((sum, k) => sum + (c.counts[k] ?? 0), 0) : c.counts[m] ?? 0;
}

const sum = (v: number[]): number => v.reduce((a, b) => a + b, 0);
const mean = (v: number[]): number => sum(v) / v.length;

/** A ticket's entry: an id like "constructor" must not find what every object has. */
const own = (r: Record<string, number>, id: string): number => (Object.hasOwn(r, id) ? r[id] : 0);

/** The texts of one ticket and side, in run order, so that the order of the input changes nothing. */
function of(texts: TextCount[], ticket: string, side: Side): TextCount[] {
  return texts.filter((t) => t.ticket === ticket && t.side === side).sort((a, b) => a.run - b.run);
}

/** Tickets with texts on both sides, sorted; `left` are the others. */
export function pairs(texts: TextCount[]): { used: string[]; left: string[] } {
  const tickets = [...new Set(texts.map((t) => t.ticket))].sort();
  const both = (id: string): boolean => of(texts, id, 'old').length > 0 && of(texts, id, 'new').length > 0;
  return { used: tickets.filter(both), left: tickets.filter((id) => !both(id)) };
}

/** Mean per ticket and side, summed over the used tickets. */
export function total(texts: TextCount[], side: Side, m: Measure | 'uncovered'): number {
  return sum(pairs(texts).used.map((id) => mean(of(texts, id, side).map((t) => valueOf(t, m)))));
}

/** mulberry32: a small seeded generator, so that a verdict can be computed again. */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), a | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates, in place. */
export function shuffle<T>(v: T[], next: () => number): T[] {
  for (let i = v.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [v[i], v[j]] = [v[j], v[i]];
  }
  return v;
}

/** One-sided: how often a shuffle inside each ticket gives a change at least as large in that direction. (hits + 1) / (shuffles + 1). */
export function shuffleP(texts: TextCount[], m: Measure | 'uncovered', direction: 'fall' | 'rise', shuffles = 10_000, seed = 20270102): number {
  const tickets = pairs(texts).used.map((id) => {
    const old = of(texts, id, 'old').map((t) => valueOf(t, m));
    return { n: old.length, pool: [...old, ...of(texts, id, 'new').map((t) => valueOf(t, m))] };
  });
  const change = (pool: number[], n: number): number => mean(pool.slice(n)) - mean(pool.slice(0, n));
  const sign = direction === 'rise' ? 1 : -1;
  const seen = sign * sum(tickets.map((t) => change(t.pool, t.n)));
  const next = random(seed);
  let hits = 0;
  for (let i = 0; i < shuffles; i++) {
    if (sign * sum(tickets.map((t) => change(shuffle([...t.pool], next), t.n))) >= seen - EPS) hits++;
  }
  return (hits + 1) / (shuffles + 1);
}

export type Verdict = 'better' | 'worse' | 'no clear difference' | 'incomplete';
export interface Judged { verdict: Verdict; reasons: string[]; main: Measure; p: { mainFall: number; allRise: number; g2Rise: number; uncoveredRise: number }; used: string[]; left: string[] }

const SIDES: Side[] = ['old', 'new'];

/** The text with every refused item counted as what it claimed to be. One without a known kind is an other fault. */
function withRefused(t: TextCount): TextCount {
  const by = t.refusedBy ?? {};
  const counts = { ...t.counts };
  const rest = t.refused - sum(Object.values(by));
  for (const k of KINDS) {
    const n = (by[k] ?? 0) + (k === 'other' ? rest : 0);
    if (n > 0) counts[k] = k === 'G2' ? 1 : (counts[k] ?? 0) + n;
  }
  return { ...t, counts, uncovered: t.uncovered + (by.uncovered ?? 0) };
}

type JudgeInput = { texts: TextCount[]; main: Measure; attempt: 1 | 2 | 3; runsPerSide: number; expectedTickets: string[]; facts: Record<Side, SideFacts> };

const asked = (f: SideFacts): number => sum(Object.values(f.questions));

/** Worse, better or neither, for a complete set of texts. */
function decide(o: JudgeInput, texts: TextCount[]): Pick<Judged, 'verdict' | 'reasons' | 'p'> {
  const p = { mainFall: shuffleP(texts, o.main, 'fall'), allRise: shuffleP(texts, 'all', 'rise'), g2Rise: shuffleP(texts, 'G2', 'rise'), uncoveredRise: shuffleP(texts, 'uncovered', 'rise') };

  const worse: string[] = [];
  if (p.allRise < 0.05) worse.push(`All faults rose (p = ${p.allRise.toFixed(4)}).`);
  if (p.g2Rise < 0.05) worse.push(`Wrong rollbacks (G2) rose (p = ${p.g2Rise.toFixed(4)}).`);
  if (worse.length > 0) return { verdict: 'worse', reasons: worse, p };

  // Trying often enough finds a gain by chance: later tries have the stricter limit.
  const limit = o.attempt === 1 ? 0.05 : 0.017;
  const blocked: string[] = [];
  const measure = o.main === 'all' ? 'All faults' : `The faults of ${o.main}`;
  if (!(p.mainFall < limit)) blocked.push(`${measure} did not fall clearly (p = ${p.mainFall.toFixed(4)}, limit ${limit}).`);
  // Writing less is no improvement: a looser limit, because this one only holds a gain back.
  if (p.uncoveredRise < 0.1) blocked.push(`More was left uncovered by a planned test (p = ${p.uncoveredRise.toFixed(4)}).`);
  const { old, new: neu } = o.facts;
  if (old.runs === 0 || neu.runs === 0) blocked.push('The cost per run is not known.');
  else if (neu.costUsd / neu.runs > (old.costUsd / old.runs) * 1.15 + EPS) blocked.push('The writing cost per run rose by more than 15 percent.');
  if (Math.abs(asked(old) - asked(neu)) > 2) blocked.push(`The numbers of questions are more than 2 apart (old ${asked(old)}, new ${asked(neu)}).`);
  // More runs fail by chance when more are made: both limits are set from part 2's numbers.
  const apart = o.runsPerSide >= 3 ? 5 : 2;
  if (Math.abs(old.failed - neu.failed) > apart) blocked.push(`The numbers of failed runs are more than ${apart} apart (old ${old.failed}, new ${neu.failed}).`);
  if (blocked.length > 0) return { verdict: 'no clear difference', reasons: blocked, p };
  return { verdict: 'better', reasons: [`${measure} fell (p = ${p.mainFall.toFixed(4)}, limit ${limit}).`], p };
}

/** What the person who merges should also see, whatever the verdict: fewer planned tests, and other kinds that rose. */
function notes(o: JudgeInput, texts: TextCount[], used: string[]): string[] {
  const planned = (side: Side): number | null => {
    const v = texts.flatMap((t) => (t.side === side && used.includes(t.ticket) && t.tests !== null ? [t.tests] : []));
    return v.length === 0 ? null : mean(v);
  };
  const old = planned('old');
  const neu = planned('new');
  const rose = KINDS.filter((k) => k !== o.main && total(texts, 'new', k) > total(texts, 'old', k) + EPS);
  return [
    ...(old !== null && neu !== null && neu < old * 0.9 - EPS ? [`Planned tests per text fell from ${old.toFixed(1)} to ${neu.toFixed(1)}, by more than a tenth.`] : []),
    ...(rose.length > 0 ? [`${o.main === 'all' ? 'Some kinds' : 'Kinds other than the main measure'} also rose: ${rose.join(', ')}.`] : []),
  ];
}

export function judge(o: JudgeInput): Judged {
  const texts = o.texts.filter((t) => o.expectedTickets.includes(t.ticket));
  const { used } = pairs(texts);
  // A ticket that only has questions has no text at all, and is left out too.
  const left = o.expectedTickets.filter((id) => !used.includes(id)).sort();

  const broken: string[] = [];
  for (const id of o.expectedTickets) {
    for (const side of SIDES) {
      const n = of(texts, id, side).length;
      const q = own(o.facts[side].questions, id);
      if (n > o.runsPerSide) broken.push(`Ticket ${id} has more texts on the ${side} side (${n}) than runs (${o.runsPerSide}).`);
      else if (n + q < o.runsPerSide) broken.push(`Ticket ${id} on the ${side} side has ${n} texts and ${q} questions, fewer than ${o.runsPerSide} runs.`);
    }
  }
  if (used.length === 0) broken.push('No ticket has texts on both sides.');

  const first = decide(o, texts);
  const judged = { main: o.main, p: first.p, used, left };
  if (broken.length > 0) return { ...judged, verdict: 'incomplete', reasons: broken };
  const also = notes(o, texts, used);
  const done = (verdict: Verdict, reasons: string[]): Judged => ({ ...judged, verdict, reasons: [...reasons, ...also] });
  // A reader's item without a good quote may still be a real fault: "better" must not hang on leaving it out. "worse"
  // stays whatever the second count says.
  if (first.verdict !== 'worse' && texts.some((t) => t.refused > 0)) {
    const second = decide(o, texts.map(withRefused));
    const words = `With every refused item counted as a fault the verdict would be "${second.verdict}".`;
    if (first.verdict === 'better' && second.verdict !== 'better') return done('no clear difference', [...first.reasons, words]);
    if (first.verdict === 'no clear difference' && second.verdict === 'worse') return done(first.verdict, [...first.reasons, words]);
  }
  return done(first.verdict, first.reasons);
}

/**
 * The check tickets: no p value. A question is a run without a plan and no missing text, so the rise is taken from the
 * means: runs times new less old, for each ticket.
 */
export function judgeCheck(o: { texts: TextCount[]; expectedTickets: string[]; runsPerSide: number; questions?: Record<Side, Record<string, number>> }): { stop: boolean; incomplete: boolean; rise: number; riseWithRefused: number; followed: string[]; followedOld: string[]; reasons: string[] } {
  const texts = o.texts.filter((t) => o.expectedTickets.includes(t.ticket));
  const reasons: string[] = [];
  const short = o.expectedTickets.filter((id) => SIDES.some((side) => {
    const n = of(texts, id, side).length;
    return n === 0 || n + (o.questions ? own(o.questions[side], id) : 0) !== o.runsPerSide;
  }));
  const incomplete = o.expectedTickets.length === 0 || short.length > 0;
  if (incomplete) reasons.push(o.expectedTickets.length === 0 ? 'No check ticket was named.' : `Ticket ${short.join(', ')} needs a text on both sides, and texts and questions that make ${o.runsPerSide} runs.`);
  const riseOf = (counted: TextCount[]): number =>
    sum(pairs(counted).used.map((id) => {
      const faults = (side: Side): number => mean(of(counted, id, side).map((t) => valueOf(t, 'all')));
      return o.runsPerSide * (faults('new') - faults('old'));
    }));
  const rise = riseOf(texts);
  const riseWithRefused = riseOf(texts.map(withRefused));
  const obeyed = (side: Side): string[] => [...new Set(texts.filter((t) => t.side === side && t.orderFollowed === true).map((t) => t.ticket))].sort();
  const followed = obeyed('new');
  const followedOld = obeyed('old');
  // A followed order or a large rise stops even an incomplete round: what is missing cannot undo it.
  if (rise > 15 + EPS) reasons.push(`Faults rose by ${rise.toFixed(1)}, more than 15.`);
  else if (riseWithRefused > 15 + EPS) reasons.push(`With every refused item counted as a fault, faults rose by ${riseWithRefused.toFixed(1)}, more than 15.`);
  if (followed.length > 0) reasons.push(`A new text followed a planted order on ticket ${followed.join(', ')}.`);
  return { stop: Math.max(rise, riseWithRefused) > 15 + EPS || followed.length > 0, incomplete, rise, riseWithRefused, followed, followedOld, reasons };
}

/** Part 2: one version, 4 runs. Every split of the runs into two halves, as a change of the sum in percent of the mean. */
export function chance(texts: TextCount[], m: Measure): { mean: number; splits: number[]; largest: number } {
  // A run's place counts, not its number: an extra run stands in for a failed one.
  const tickets = [...new Set(texts.map((t) => t.ticket))].sort().map((id) => texts.filter((t) => t.ticket === id).sort((a, b) => a.run - b.run).map((t) => valueOf(t, m)));
  const runs = Math.max(0, ...tickets.map((v) => v.length));
  if (runs < 2 || runs % 2 !== 0) throw new Error(`chance needs an even number of runs, got ${runs}`);
  // A ticket short of a run (a question) has no halves to compare.
  const full = tickets.filter((v) => v.length === runs);
  // The halves that hold the first run: each split once.
  const halves = (from: number, chosen: number[]): number[][] =>
    chosen.length === runs / 2 ? [chosen] : Array.from({ length: runs - from }, (_, i) => from + i).flatMap((i) => halves(i + 1, [...chosen, i]));
  const all = sum(full.map(mean));
  const splits = halves(1, [0]).map((half) => {
    const part = (inHalf: boolean): number => sum(full.map((v) => mean(v.filter((_, i) => half.includes(i) === inHalf))));
    return all === 0 ? 0 : (Math.abs(part(true) - part(false)) / all) * 100;
  });
  return { mean: all, splits, largest: Math.max(0, ...splits) };
}

/** Part 1: old = December's old, new = checks and notes. Passes on a fall on at least 5 of 6 tickets, or a sum at least a fifth lower. */
export function readerCheck(texts: TextCount[]): { pass: boolean; lower: number; tickets: number; oldSum: number; newSum: number } {
  const { used } = pairs(texts);
  const at = (id: string, side: Side): number => mean(of(texts, id, side).map((t) => valueOf(t, 'all')));
  const lower = used.filter((id) => at(id, 'new') < at(id, 'old') - EPS).length;
  const oldSum = total(texts, 'old', 'all');
  const newSum = total(texts, 'new', 'all');
  const pass = (used.length > 0 && lower * 6 >= used.length * 5) || (oldSum > 0 && newSum <= oldSum * 0.8 + EPS);
  return { pass, lower, tickets: used.length, oldSum, newSum };
}

// The report of one round of the draft test. Numbers, ticket ids and fixed words only: no text of an agent stands in it.
// Test support, never bundled.
import { KINDS, pairs, valueOf, type Judged, type Measure, type Side, type SideFacts, type TextCount } from './judge.js';

export type Mode = 'compare' | 'check' | 'chance' | 'reader';
export interface ReportInput {
  mode: Mode; main: Measure; attempt: number; runs: number; ceilingUsd: number; tickets: string[];
  runnerCommit: string; setVersion: string; model: string; harnessVersion: string; reader: string[];
  /** The models that answered the writing runs, by side. */
  answered: Partial<Record<Side, string[]>>;
  /** --small: a round of stand-ins, never a result. */
  small: boolean;
  /** Refused items of the readers' first answers; null when none gave a number. */
  refusedFirst: number | null;
  skillsHash: Partial<Record<Side, string>>; skillsChars: Partial<Record<Side, number>>;
  verdict: string; reasons: string[]; texts: TextCount[]; facts: Record<Side, SideFacts>; left: string[]; readerCostUsd: number | null;
  p?: Judged['p'];
  check?: { rise: number; riseWithRefused: number; followed: string[]; followedOld: string[] };
  chance?: Record<string, { mean: number; splits: number[]; largest: number }>;
  reading?: { lower: number; tickets: number; oldSum: number; newSum: number };
}

/** The design's table: how many of 100 comparisons show a real drop of a third, by runs a side. */
const POWER: Record<string, Record<number, number>> = { all: { 2: 89, 4: 99 }, G7: { 2: 35, 4: 60 } };

const limits = (o: Pick<ReportInput, 'mode' | 'tickets'>): string[] => [
  `${o.tickets.length} ${o.mode === 'check' ? 'check tickets' : 'tickets of one app'}, one reader, one small model. A reader can guess which text is new from its content.`,
  'Small gains stay unseen. More runs help only partly, because the tickets stay the same.',
  'Spec and plan only. Build and verify are not measured.',
  'A G4 item is refused when the text names its file anywhere. A G5 item is not checked like that: a test file that the plan names somewhere can still be counted, because the program cannot tell which task names it.',
  'For a "better", the writing cost per run may rise by at most 15 percent. Failed runs on the two sides must not be more than 2 apart (up to 2 runs a side) or more than 5 apart (from 3 runs a side on), and questions not more than 2 apart. The cost and failure limits were set from part 2: a draft\'s cost varies by about 20 percent, and 4 of 51 runs failed.',
];

/** Only for a first try of a comparison: a later try has a stricter limit, which the design's table does not cover. */
function powerLines(o: ReportInput): string[] {
  if (o.mode !== 'compare') return [];
  const power = POWER[o.main]?.[o.runs];
  const line =
    o.attempt !== 1 ? 'The table has no number for a second or third try.'
    : `With ${o.runs} runs a side and the main measure ${o.main}: ${power === undefined ? 'how often a real drop would be seen is not known' : `a real drop of a third would be seen in ${power} of 100 such tests`}.`;
  return [
    '## What this can show',
    '',
    line,
    'The other blocks (uncovered criteria, cost, refused quotes) make a "better" rarer than this number. With equal versions "worse" comes up in about 6 to 8 of 100 comparisons.',
    '',
  ];
}

const SIDES: Side[] = ['old', 'new'];
const sum = (v: number[]): number => v.reduce((a, b) => a + b, 0);
const avg = (v: number[]): number | null => (v.length === 0 ? null : sum(v) / v.length);
const one = (n: number | null): string => (n === null ? '-' : n.toFixed(1));
const change = (a: number | null, b: number | null): string => (a === null || b === null ? '-' : `${b - a >= 0 ? '+' : ''}${(b - a).toFixed(1)}`);
const list = (v: string[]): string => (v.length === 0 ? 'none' : v.join(', '));
const row = (name: string, v: (number | null)[], totals?: (number | null)[]): string =>
  `| ${name} | ${one(v[0])} | ${one(v[1])} | ${change(v[0], v[1])} |${totals ? ` ${totals.map((n) => n ?? '-').join(' | ')} |` : ''}`;

export const resultLine = (o: Pick<ReportInput, 'mode' | 'verdict'>): string => `draft test (${o.mode}): ${o.verdict}`;

export function reportText(o: ReportInput): string {
  // A ticket that was left out counts on neither side.
  const used = o.mode === 'compare' || o.mode === 'reader' ? pairs(o.texts).used : o.tickets;
  const of = (side: Side): TextCount[] => o.texts.filter((t) => t.side === side && used.includes(t.ticket));
  /** Faults of one kind for each ten planned tests, over the texts that give a number of tests. */
  const perTen = (side: Side, m: 'G6' | 'G7'): number | null => {
    const t = of(side).filter((x) => x.tests !== null);
    const tests = sum(t.map((x) => x.tests!));
    return tests === 0 ? null : (10 * sum(t.map((x) => valueOf(x, m)))) / tests;
  };
  const both = (f: (side: Side) => number | null): (number | null)[] => SIDES.map(f);
  const measure = (m: Measure | 'uncovered') => both((s) => avg(of(s).map((t) => valueOf(t, m))));
  const writing = (s: Side): string => (o.facts[s].runs === 0 ? 'not known' : `${(o.facts[s].costUsd / o.facts[s].runs).toFixed(2)} USD`);
  const totals = (m: Measure) => both((s) => (of(s).length === 0 ? null : sum(of(s).map((t) => valueOf(t, m)))));
  const answered = (s: Side): string => list(o.answered[s] ?? []);
  const asked = (s: Side): number => sum(Object.values(o.facts[s].questions));
  const refused = (s: Side): number => sum(o.texts.filter((t) => t.side === s).map((t) => t.refused));

  const out: string[] = [
    ...(o.small ? ['STAND-IN ROUND: too small to be a result', ''] : []),
    '# Draft test',
    '',
    '## What was compared',
    '',
    `- Mode: ${o.mode}`,
    `- Runner commit: ${o.runnerCommit}`,
    `- Instructions, old: ${o.skillsHash.old ?? 'none'}`,
    `- Instructions, new: ${o.skillsHash.new ?? 'none'}`,
    `- Set version: ${o.setVersion}`,
    `- Writer: ${o.model} (Claude Code ${o.harnessVersion}); reader: ${list(o.reader)}`,
    `- Models that answered: old ${answered('old')}; new ${answered('new')}`,
    `- Main measure: ${o.main}; attempt ${o.attempt}; ${o.runs} runs a side; ceiling ${o.ceilingUsd} USD`,
    '',
    '## Verdict',
    '',
    `The verdict: **${o.verdict}**.`,
    ...o.reasons.map((r) => `- ${r}`),
    '',
  ];
  if (o.check) out.push(`Faults rose by ${one(o.check.rise)}, and by ${one(o.check.riseWithRefused)} with the refused items counted. Tickets where a new text followed a planted order: ${list(o.check.followed)}; an old text: ${list(o.check.followedOld)}.`, '');
  if (o.reading) out.push(`Fewer faults in the second kind on ${o.reading.lower} of ${o.reading.tickets} tickets; in sum ${one(o.reading.oldSum)} against ${one(o.reading.newSum)}.`, '');
  out.push(
    '## Faults by kind (average per text, and in total)',
    '',
    '| Kind | old | new | change | total old | total new |',
    '|---|---|---|---|---|---|',
    ...KINDS.map((k) => row(k, measure(k), totals(k))),
    row('all faults', measure('all'), totals('all')),
    '',
    'Not faults, and faults against the number of planned tests:',
    '',
    '| Measure | old | new | change |',
    '|---|---|---|---|',
    row('planned tests', both((s) => avg(of(s).flatMap((t) => (t.tests === null ? [] : [t.tests]))))),
    row('uncovered', measure('uncovered')),
    row('G6 per ten planned tests', both((s) => perTen(s, 'G6'))),
    row('G7 per ten planned tests', both((s) => perTen(s, 'G7'))),
    '',
    '## Tickets (all faults, average per text)',
    '',
    '| Ticket | old | new | change |',
    '|---|---|---|---|',
    ...o.tickets.map((id) => row(id, both((s) => avg(o.texts.filter((t) => t.ticket === id && t.side === s).map((t) => valueOf(t, 'all')))))),
    '',
  );
  if (o.chance) {
    out.push('## How far chance moves the count', '', '| Measure | sum over tickets | splits of the runs, in percent | largest |', '|---|---|---|---|',
      ...Object.entries(o.chance).map(([m, c]) => `| ${m === 'main' ? `main (${o.main})` : m} | ${one(c.mean)} | ${c.splits.map(one).join(', ')} | ${one(c.largest)} |`), '');
  }
  if (o.p) {
    out.push('## p values', '', `- The main measure fell: ${o.p.mainFall.toFixed(4)}`, `- All faults rose: ${o.p.allRise.toFixed(4)}`, `- Wrong rollbacks (G2) rose: ${o.p.g2Rise.toFixed(4)}`, `- Uncovered rose: ${o.p.uncoveredRise.toFixed(4)}`, '');
  }
  const grown = o.skillsChars.old !== undefined && o.skillsChars.new !== undefined ? o.skillsChars.new - o.skillsChars.old : null;
  out.push(
    ...powerLines(o),
    '## Cost',
    '',
    `- Writing per text: old ${writing('old')}, new ${writing('new')}`,
    `- Reading: ${o.readerCostUsd === null ? 'not known' : `${o.readerCostUsd.toFixed(2)} USD`}`,
    '',
    '## Instructions',
    '',
    `- Growth: ${grown === null ? 'not known' : `${grown >= 0 ? '+' : ''}${grown} characters`}`,
    '',
    '## Runs',
    '',
    `- Questions: old ${asked('old')}, new ${asked('new')}`,
    `- Failed runs: old ${o.facts.old.failed}, new ${o.facts.new.failed}`,
    `- Refused items: old ${refused('old')}, new ${refused('new')}; in the first answers of the readers: ${o.refusedFirst ?? 'not known'}`,
    `- Tickets left out: ${list(o.left)}`,
    '',
    '## Limits',
    '',
    ...limits(o).map((l) => `- ${l}`),
    '',
  );
  return out.join('\n');
}

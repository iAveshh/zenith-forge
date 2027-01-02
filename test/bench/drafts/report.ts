// The report of one round of the draft test. Numbers, ticket ids and fixed words only: no text of an agent stands in it.
// Test support, never bundled.
import { KINDS, pairs, valueOf, type Judged, type Measure, type Side, type SideFacts, type TextCount } from './judge.js';

export type Mode = 'compare' | 'check' | 'chance' | 'reader';
export interface ReportInput {
  mode: Mode; main: Measure; attempt: number; runs: number; ceilingUsd: number; tickets: string[];
  runnerCommit: string; setVersion: string; model: string; harnessVersion: string; reader: string[];
  skillsHash: Partial<Record<Side, string>>; skillsChars: Partial<Record<Side, number>>;
  verdict: string; reasons: string[]; texts: TextCount[]; facts: Record<Side, SideFacts>; left: string[]; readerCostUsd: number | null;
  p?: Judged['p'];
  check?: { rise: number; riseWithRefused: number; followed: string[]; followedOld: string[] };
  chance?: Record<string, { mean: number; splits: number[]; largest: number }>;
  reading?: { lower: number; tickets: number; oldSum: number; newSum: number };
}

/** The design's table: how many of 100 comparisons show a real drop of a third, by runs a side. */
const POWER: Record<string, Record<number, number>> = { all: { 2: 89, 4: 99 }, G7: { 2: 35, 4: 60 } };

const LIMITS = [
  '12 tickets of one app, one reader, one small model. A reader can guess which text is new from its content.',
  'Small gains stay unseen. More runs help only partly, because the tickets stay the same.',
  'Spec and plan only. Build and verify are not measured.',
  'The cost limit of 10 percent is noisy: with equal versions it can block "better" in about 15 to 27 of 100 comparisons. It is set again after part 2.',
];

const SIDES: Side[] = ['old', 'new'];
const sum = (v: number[]): number => v.reduce((a, b) => a + b, 0);
const avg = (v: number[]): number | null => (v.length === 0 ? null : sum(v) / v.length);
const one = (n: number | null): string => (n === null ? '-' : n.toFixed(1));
const change = (a: number | null, b: number | null): string => (a === null || b === null ? '-' : `${b - a >= 0 ? '+' : ''}${(b - a).toFixed(1)}`);
const list = (v: string[]): string => (v.length === 0 ? 'none' : v.join(', '));
const row = (name: string, v: (number | null)[]): string => `| ${name} | ${one(v[0])} | ${one(v[1])} | ${change(v[0], v[1])} |`;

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
  const power = POWER[o.main]?.[o.runs];
  const asked = (s: Side): number => sum(Object.values(o.facts[s].questions));
  const refused = (s: Side): number => sum(o.texts.filter((t) => t.side === s).map((t) => t.refused));

  const out: string[] = [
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
    '## Faults by kind (average per text)',
    '',
    '| Kind | old | new | change |',
    '|---|---|---|---|',
    ...KINDS.map((k) => row(k, measure(k))),
    row('all faults', measure('all')),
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
    '## What this can show',
    '',
    `With ${o.runs} runs a side and the main measure ${o.main}: a real drop of a third would be seen in ${power === undefined ? 'a number of tests that is not known' : `${power} of 100 such tests`}.`,
    '',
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
    `- Refused items: old ${refused('old')}, new ${refused('new')}`,
    `- Tickets left out: ${list(o.left)}`,
    '',
    '## Limits',
    '',
    ...LIMITS.map((l) => `- ${l}`),
    '',
  );
  return out.join('\n');
}

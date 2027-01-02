/**
 * What a change's agent runs used, from cost.json, and the text that shows it (the pull request, `cost show`, the status
 * app). Pure. Only numbers and the names below come out: cost.json can be written by a push, so no text of it is ever
 * shown. A figure with an unknown part is marked, and licence use is never called money that was charged.
 */
import { parseCost, type Billing, type CostRecord, type RunCost } from './cost.js';

/** A sum of the known figures: `unknown` when a part is missing from it, `none` when there is no known part at all. */
export interface Figure { sum: number; unknown: boolean; none: boolean }

export interface SpendRow {
  agent: string;
  /** Null for "Earlier runs": their number is not known. */
  runs: number | null;
  failed: number;
  /** The runs that gave a dollar figure; absent where the number of runs is not known. */
  priced?: number;
  /** input + cache writes. */
  newInput: Figure;
  cached: Figure;
  output: Figure;
  costUsd: Figure;
}

export interface Spend {
  rows: SpendRow[];
  total: SpendRow;
  /** The dollar figures by who was billed; `unrecorded`: older runs, and runs whose billing is not known. */
  by: Record<Billing | 'unrecorded', number>;
  /** Runs that gave no dollar figure. */
  noFigure: number;
  /** False for a harness that reports no costs (cost.json says `reported: false`). */
  reported: boolean;
}

/** Stage to agent, in the order of the stages. */
const AGENTS: readonly (readonly [string, string])[] = [
  ['draft-spec', 'Spec'], ['draft-plan', 'Plan'], ['build', 'Build'], ['verify', 'Verify'], ['ai-review', 'AI review'], ['second-look', 'Second look'],
  ['ai-fix', 'AI review fixes'], ['human-fix', 'Requested fixes'], ['ci-fix', 'CI fixes'], ['scan-fix', 'Key fixes'], ['checks-fix', 'Lint and type fixes'], ['resolve', 'Conflicts'], ['deploy', 'Deploy check'],
];
const OTHER = 'Other';
const EARLIER = 'Earlier runs';
/** Less than this between the total and the runs is rounding, not a run that is missing from the list. */
const ROUNDING = 0.001;
/** A dollar figure above this is damage, not spend. */
const TOO_MUCH = 1e9;

/** The record's total, or the sum of its runs when the total is clearly below it. Throws for a damaged figure. */
export function totalOf(record: CostRecord): number {
  const listed = (record.runs ?? []).reduce((s, r) => s + (r.costUsd ?? 0), 0);
  // Every figure is 0 or more, so a run above the limit puts the sum above it too.
  if (record.costUsd > TOO_MUCH || listed > TOO_MUCH) throw new Error('cost.json is damaged');
  return listed - record.costUsd > ROUNDING ? listed : record.costUsd;
}

/** The sum of `parts` (null: unknown). A sum that leaves the safe numbers is unknown, never nonsense. */
function figure(parts: readonly (number | null)[]): Figure {
  let sum = 0;
  let unknown = false;
  let none = true;
  for (const p of parts) {
    if (p === null || !(sum + p <= Number.MAX_SAFE_INTEGER)) {
      unknown = true;
      continue;
    }
    sum += p;
    none = false;
  }
  return { sum, unknown, none };
}

function row(agent: string, runs: readonly RunCost[]): SpendRow {
  const token = (f: (t: NonNullable<RunCost['tokens']>) => number): Figure => figure(runs.map((r) => (r.tokens === undefined ? null : f(r.tokens))));
  return {
    agent, runs: runs.length, failed: runs.filter((r) => r.failed === true).length,
    priced: runs.filter((r) => r.costUsd !== null).length,
    newInput: token((t) => t.input + t.cacheWrite), cached: token((t) => t.cacheRead), output: token((t) => t.output),
    costUsd: figure(runs.map((r) => r.costUsd)),
  };
}

export function summarize(record: CostRecord): Spend {
  const runs = record.runs ?? [];
  const agentOf = (stage: string): string => AGENTS.find(([s]) => s === stage)?.[1] ?? OTHER;
  const names = [...AGENTS.map(([, n]) => n), OTHER];
  const recorded = totalOf(record);
  const rows = names.map((n) => row(n, runs.filter((r) => agentOf(r.stage) === n))).filter((r) => r.runs !== 0);
  const listed = figure(runs.map((r) => r.costUsd)).sum;
  const earlier = recorded - listed > ROUNDING ? recorded - listed : 0;
  const unknown: Figure = { sum: 0, unknown: true, none: true };
  if (earlier > 0) rows.push({ agent: EARLIER, runs: null, failed: 0, newInput: unknown, cached: unknown, output: unknown, costUsd: figure([earlier]) });
  const total = row('Total', runs);
  if (earlier > 0) {
    for (const k of ['newInput', 'cached', 'output'] as const) total[k] = { ...total[k], unknown: true };
    total.costUsd = { ...figure([total.costUsd.sum, earlier]), unknown: total.costUsd.unknown, none: false };
  }
  const of = (b: Billing | undefined): number => figure(runs.filter((r) => r.billing === b).map((r) => r.costUsd)).sum;
  return { rows, total, by: { api: of('api'), licence: of('licence'), unrecorded: of(undefined) + earlier }, noFigure: runs.filter((r) => r.costUsd === null).length, reported: record.reported !== false };
}

/** Sums as one: a part with no figure beside a known one makes the sum a lower bound. */
function addFigures(parts: readonly Figure[]): Figure {
  const known = parts.filter((p) => !p.none);
  const all = figure(known.map((p) => p.sum));
  return { ...all, unknown: all.unknown || parts.some((p) => p.unknown) || (known.length > 0 && known.length < parts.length) };
}

export function addRows(agent: string, rows: readonly SpendRow[]): SpendRow {
  const counted = rows.flatMap((r) => (r.runs === null ? [] : [r.runs]));
  const of = (k: 'newInput' | 'cached' | 'output' | 'costUsd'): Figure => addFigures(rows.map((r) => r[k]));
  const priced = rows.flatMap((r) => (r.runs === null ? [] : [r.priced]));
  return {
    ...(priced.length > 0 && priced.every((n) => n !== undefined) ? { priced: priced.reduce((a, b) => a + b, 0) } : {}),
    agent, runs: counted.length === 0 ? null : counted.reduce((a, b) => a + b, 0), failed: rows.reduce((a, r) => a + r.failed, 0),
    newInput: of('newInput'), cached: of('cached'), output: of('output'), costUsd: of('costUsd'),
  };
}

/**
 * The spend of several changes as one: rows by agent in stage order, then Other, then Earlier runs. Null when no change
 * has a figure or tokens. A change whose cost could not be read (null) makes the total a lower bound.
 */
export function sumSpends(spends: readonly (Spend | null)[]): Spend | null {
  const known = spends.filter((s): s is Spend => s !== null);
  if (!known.some((s) => !nothingReported(s))) return null;
  const missing = spends.length - known.length;
  const rows = [...AGENTS.map(([, n]) => n), OTHER, EARLIER].flatMap((name) => {
    const parts = known.flatMap((s) => s.rows.filter((r) => r.agent === name));
    return parts.length === 0 ? [] : [addRows(name, parts)];
  });
  const total = addRows('Total', known.map((s) => s.total));
  if (missing > 0) for (const k of ['newInput', 'cached', 'output', 'costUsd'] as const) total[k] = { ...total[k], unknown: true };
  const by = (k: keyof Spend['by']): number => figure(known.map((s) => s.by[k])).sum;
  return {
    rows,
    total,
    by: { api: by('api'), licence: by('licence'), unrecorded: by('unrecorded') },
    noFigure: known.reduce((a, s) => a + s.noFigure, missing),
    reported: known.some((s) => s.reported),
  };
}

/** `950`, `41.2k`, `1.2M`. */
export function shortCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 999_950) return `${(n / 1000).toFixed(1)}k`;
  return n < 999_950_000 ? `${(n / 1e6).toFixed(1)}M` : `${(n / 1e9).toFixed(1)}B`;
}

export const dollars = (n: number): string => `$${n.toFixed(2)}`;

/** A change's known dollars: the spend's total, else the cost figure; null when there is none. A 0 without a run is not a figure. */
export function dollarsOf(x: { spend?: Spend | null; costUsd: number | null }): number | null {
  const total = x.spend?.total.costUsd;
  return total && !total.none ? total.sum : x.costUsd || null;
}

const runsText = (n: number): string => `${n} run${n === 1 ? '' : 's'}`;

/** No run gave a dollar figure or a token count. */
export function nothingReported(s: Spend): boolean {
  const t = s.total;
  return t.costUsd.sum === 0 && t.costUsd.none && t.newInput.none && t.cached.none && t.output.none;
}

/** The dollar part of the line: who paid what. */
export function moneyText(s: Spend): string {
  const about = s.noFigure > 0 ? 'at least' : 'about';
  const parts: string[] = [];
  const has = (b: Billing | 'unrecorded'): boolean => s.by[b] > 0;
  if (has('api')) parts.push(`${about} ${dollars(s.by.api)} by API key`);
  if (has('licence')) {
    parts.push(parts.length === 0 && !has('unrecorded')
      ? `worth ${about} ${dollars(s.by.licence)} at API prices, on a Claude licence (an estimate, not a bill)`
      : `use of a Claude licence worth ${about} ${dollars(s.by.licence)} at API prices`);
  }
  if (has('unrecorded')) parts.push(`${about} ${dollars(s.by.unrecorded)} at API prices (billing not recorded)`);
  return parts.length === 0 ? `${about} ${dollars(0)} at API prices` : parts.join(', plus ');
}

/** The line shown where cost.json cannot be read. */
export const SPEND_UNREADABLE = 'Spend: unknown (cost.json could not be read)';

/** The line and the table of a cost.json's text. */
export function spendText(text: string): { line: string; table: string } {
  try {
    const s = summarize(parseCost(text));
    return { line: spendLine(s), table: spendTable(s) };
  } catch {
    return { line: SPEND_UNREADABLE, table: '' };
  }
}

const noFigureText = (s: Spend): string => `${runsText(s.noFigure)} gave no figure`;

/** A harness that reports costs, and nothing came: unknown, which is not "not reported". */
const unknownText = (s: Spend): string => (s.noFigure === 0 ? 'unknown' : `unknown; ${noFigureText(s)}`);

/** The dollar part, also where there is no dollar figure. */
export function costText(s: Spend): string {
  if (!s.total.costUsd.none) return moneyText(s);
  return s.reported && nothingReported(s) ? unknownText(s) : 'no dollar figure';
}

/** The three token columns as one figure. */
export function tokensOf(r: SpendRow): Figure {
  const columns = [r.newInput, r.cached, r.output];
  const all = figure(columns.map((f) => (f.none ? null : f.sum)));
  return { ...all, unknown: all.unknown || columns.some((f) => f.unknown) };
}

/** One agent as a phrase: `Build: 2 runs (1 failed), 257.8k+ tokens, $1.00+`. */
export function rowText(r: SpendRow): string {
  const tokens = tokensOf(r);
  const parts = [
    ...(r.runs === null ? [] : [`${runsText(r.runs)}${r.failed > 0 ? ` (${r.failed} failed)` : ''}`]),
    ...(tokens.none ? [] : [`${cell(tokens, shortCount)} tokens`]),
    ...(r.costUsd.none ? [] : [cell(r.costUsd, dollars)]),
  ];
  return `${r.agent}: ${parts.join(', ')}`;
}

/** The one line: dollars by billing, tokens and runs. */
export function spendLine(s: Spend): string {
  const runs = s.total.runs ?? 0;
  if (nothingReported(s)) return s.reported ? `Spend: ${unknownText(s)}` : `Spend: not reported by the agent${runs === 0 ? '' : ` (${runsText(runs)})`}`;
  const t = s.total;
  const tokens = tokensOf(t);
  const agentRuns = `${runs} agent run${runs === 1 ? '' : 's'}`;
  const used = tokens.none
    ? [...(t.costUsd.none ? [] : ['tokens not recorded']), ...(runs === 0 ? [] : [agentRuns])]
    : [`${tokens.unknown ? 'at least ' : ''}${shortCount(tokens.sum)} tokens${runs === 0 ? '' : ` in ${agentRuns}`}`];
  return `Spend: ${[costText(s), ...used, ...(s.noFigure === 0 ? [] : [noFigureText(s)])].join('; ')}`;
}

export const cell = (f: Figure, format: (n: number) => string): string => (f.none ? '—' : `${format(f.sum)}${f.unknown ? '+' : ''}`);

/** The runs of a row; a total with only earlier runs has no number either. */
export const runsCell = (r: SpendRow, total: boolean): string =>
  r.runs === null || (total && r.runs === 0) ? '—' : `${r.runs}${r.failed > 0 && !total ? ` (${r.failed} failed)` : ''}`;

/** One row per agent and a total row, as markdown; '' when there is nothing to tabulate. */
export function spendTable(s: Spend): string {
  if (nothingReported(s) || s.rows.length === 0) return '';
  const line = (r: SpendRow, total: boolean): string => {
    const bold = (x: string): string => (total ? `**${x}**` : x);
    return `| ${[bold(r.agent), runsCell(r, total), cell(r.newInput, shortCount), cell(r.cached, shortCount), cell(r.output, shortCount), bold(cell(r.costUsd, dollars))].join(' | ')} |`;
  };
  return ['| Agent | Runs | New input | Cached input | Output | At API prices |', '|---|---:|---:|---:|---:|---:|', ...s.rows.map((r) => line(r, false)), line(s.total, true)].join('\n');
}

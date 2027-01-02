/** What the person picks on the board, as pure functions: which changes show, in which order, and their spend. */
import { dollarsOf, type Spend, type SpendRow } from '../../evidence/spend.js';

export { dollarsOf };
import type { ChangeView } from '../change.js';
import type { ApprovalKind, MergedChange } from '../health.js';
import type { Row } from '../timeline.js';
import { currentRow, rowStatus, rowsOf, runningRound, type Tone } from './timeline.js';

/** One per tone a count shows: y, o, b, p, r. */
export type StateFilter = 'waiting' | 'decision' | 'working' | 'review' | 'failed';
export type Sort = 'people' | 'spend' | 'longest' | 'newest';
export interface Filters { state: StateFilter | null; text: string; owner: string | null; stage: Row | null; sort: Sort }
export const NO_FILTERS: Filters = { state: null, text: '', owner: null, stage: null, sort: 'people' };

const STATE_OF: Record<Tone, StateFilter | null> = { o: 'decision', y: 'waiting', b: 'working', p: 'review', r: 'failed', g: null, m: null };
export const stateOf = (v: ChangeView): StateFilter | null => STATE_OF[rowStatus(v).tone];

const since = (v: ChangeView): number => {
  const ms = v.current.since === null ? NaN : Date.parse(v.current.since);
  return Number.isNaN(ms) ? Infinity : ms;
};
const RANK: Record<Tone, number> = { o: 0, y: 0, r: 1, b: 2, p: 2, g: 3, m: 4 };

/** Highest first, unknown (null) last. */
const highest = (a: number | null, b: number | null): number => (a === null ? (b === null ? 0 : 1) : b === null ? -1 : b - a);

const ORDER: Record<Sort, (a: ChangeView, b: ChangeView) => number> = {
  // Waiting on people first, then failed, then working, then done; longest in that state first.
  people: (a, b) => RANK[rowStatus(a).tone] - RANK[rowStatus(b).tone] || since(a) - since(b) || a.pr - b.pr,
  spend: (a, b) => highest(dollarsOf(a), dollarsOf(b)) || a.pr - b.pr,
  longest: (a, b) => since(a) - since(b) || a.pr - b.pr,
  newest: (a, b) => b.pr - a.pr,
};

export function filterChanges(list: readonly ChangeView[], f: Filters): ChangeView[] {
  const text = f.text.trim().toLowerCase();
  return list
    .filter(
      (v) =>
        (f.state === null || stateOf(v) === f.state) &&
        (f.owner === null || v.owner === f.owner) &&
        (f.stage === null || currentRow(v) === f.stage) &&
        (text === '' || `#${v.pr} ${v.title} ${v.id}`.toLowerCase().includes(text)),
    )
    .sort(ORDER[f.sort]);
}

/** `f` without the filters that would hide `v`; the rest stay as they are. */
export function revealing(v: ChangeView, f: Filters): Filters {
  const hides = (one: Partial<Filters>): boolean => filterChanges([v], { ...NO_FILTERS, ...one }).length === 0;
  return {
    ...f,
    state: hides({ state: f.state }) ? null : f.state,
    text: hides({ text: f.text }) ? '' : f.text,
    owner: hides({ owner: f.owner }) ? null : f.owner,
    stage: hides({ stage: f.stage }) ? null : f.stage,
  };
}

/** A pull request in the Spend tab: open (`open` set) or merged (`mergedAt` set). */
export interface SpendItem {
  pr: number;
  title: string;
  url: string;
  owner: string | null;
  open: ChangeView | null;
  mergedAt: string | null;
  spend: Spend | null;
  costUsd: number | null;
}

/** Open changes always count under All and Open; merged ones by days since the merge. One in both lists is merged. */
export function spendItems(
  open: readonly ChangeView[],
  merged: readonly MergedChange[],
  o: { scope: 'all' | 'open' | 'merged'; days: 7 | 14 | 28; now: number },
): SpendItem[] {
  const isMerged = new Set(merged.map((m) => m.pr));
  const opened: SpendItem[] =
    o.scope === 'merged'
      ? []
      : open
          .filter((v) => !isMerged.has(v.pr))
          .map((v) => ({ pr: v.pr, title: v.title, url: v.url, owner: v.owner, open: v, mergedAt: null, spend: v.spend ?? null, costUsd: v.costUsd }));
  const done: SpendItem[] =
    o.scope === 'open'
      ? []
      : merged.filter((m) => Date.parse(m.mergedAt) > o.now - o.days * 86_400_000).map((m) => ({ ...m, open: null }));
  return [...opened, ...done];
}

/** An agent's row of a change, or its total row for null; null when it has none. */
export function agentRow(i: SpendItem, agent: string | null): SpendRow | null {
  if (i.spend === null) return null;
  return agent === null ? i.spend.total : (i.spend.rows.find((r) => r.agent === agent) ?? null);
}

/** Highest spend first, unknown last; with an agent, only the changes that have it. */
export function rankBySpend(items: readonly SpendItem[], agent: string | null): SpendItem[] {
  const value = (i: SpendItem): number | null => {
    if (agent === null) return dollarsOf(i);
    const cost = agentRow(i, agent)!.costUsd;
    return cost.none ? null : cost.sum;
  };
  return items.filter((i) => agent === null || agentRow(i, agent) !== null).sort((a, b) => highest(value(a), value(b)) || b.pr - a.pr);
}

/** The approvals in gate order: a copy of APPROVAL_KINDS in ../health.ts, whose code stays out of the view bundle. */
export const APPROVALS: readonly ApprovalKind[] = ['spec', 'plan', 'review', 'deploy'];

export type Tile = 'merged' | 'lead' | 'waiting' | 'clean' | 'spend' | 'rounds';
/** The days the figures cover. */
const FIGURE_DAYS = 14;

/** All the time a merged change waited at approvals. */
export const waited = (m: MergedChange): number => Object.values(m.waits).reduce((a, b) => a + b, 0);

/** The merged changes of the 14 days behind a figure, in the order that answers it. */
export function drillDown(tile: Tile, merged: readonly MergedChange[], now: number): MergedChange[] {
  const list = merged
    .filter((m) => Date.parse(m.mergedAt) > now - FIGURE_DAYS * 86_400_000)
    .sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt) || b.pr - a.pr);
  // Array sort is stable, so equal values stay newest first.
  const by = (value: (m: MergedChange) => number | null) => list.sort((a, b) => highest(value(a), value(b)));
  switch (tile) {
    case 'merged':
      return list;
    case 'lead':
      return by((m) => (Number.isFinite(m.leadMs) ? m.leadMs : null));
    case 'waiting':
      return by(waited).filter((m) => waited(m) > 0);
    case 'clean':
      return by((m) => m.extraRuns).filter((m) => m.failedRun);
    case 'spend':
      return by(dollarsOf);
    case 'rounds':
      return by((m) => m.reviewRounds).filter((m) => m.reviewRounds !== null);
  }
}

/** The stage each agent works on; any other agent has a line of its own after the stages. */
const AGENT_ROW: Record<string, Row> = {
  Spec: 'spec', Plan: 'plan', Build: 'build', 'Requested fixes': 'build', Verify: 'verify', 'CI fixes': 'verify',
  'AI review': 'review', 'Second look': 'review', 'AI review fixes': 'review', 'Deploy check': 'deploy',
};

/** A change's agent rows by stage; `rest`: Other, Earlier runs and the agents of a stage the change has no row for. */
export function stageSpend(v: ChangeView): { byRow: Map<Row, SpendRow[]>; rest: SpendRow[] } {
  const byRow = new Map<Row, SpendRow[]>();
  const rest: SpendRow[] = [];
  const has = rowsOf(v);
  for (const r of v.spend?.rows ?? []) {
    const row = AGENT_ROW[r.agent];
    if (row === undefined || !has.includes(row)) rest.push(r);
    else byRow.set(row, [...(byRow.get(row) ?? []), r]);
  }
  return { byRow, rest };
}

const SHORT_WAIT: Partial<Record<ChangeView['stage'], string>> = {
  'await-spec-approval': 'spec approval',
  'await-spec-answer': 'an answer',
  'await-plan-approval': 'plan approval',
  'await-decision': 'decision',
  'await-ai-review-help': 'review paused',
  'await-review': 'code review',
  'await-deploy-approval': 'deploy approval',
  'pending-deployment': 'deploy approval',
  ci: 'your CI',
  'await-ci': 'your CI',
  'await-scan': 'the security scan',
  'await-checks': 'the lint or type check',
};

/** A row's state in a few words; `rowStatus` has the full ones. */
export function shortStatus(v: ChangeView): string {
  const row = currentRow(v) ?? 'deploy';
  switch (v.current.kind) {
    case 'agent-ci':
    case 'agent-local':
      return `${row} · agent`;
    case 'ai-review':
      return `review · r${runningRound(v)}`;
    case 'waiting-decision':
      return 'decision';
    case 'waiting':
      return SHORT_WAIT[v.stage] ?? 'waiting';
    case 'waiting-local':
      return 'local run';
    case 'limited':
      return 'paused · usage limit';
    case 'failed':
      return `${row} failed`;
    case 'done':
      return 'done';
    default:
      return v.status;
  }
}

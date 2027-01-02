import { costText, dollars, dollarsOf, rowText, spendTable } from '../evidence/spend.js';
import type { ChangeView } from './change.js';
import type { Health } from './health.js';
import type { Snapshot } from './store.js';
import { inFlightOrder } from './waiting.js';

const WAITING_ON: Record<string, string> = {
  'await-spec-approval': 'waiting on spec approval',
  'await-spec-answer': 'waiting on an answer to the spec',
  'await-plan-approval': 'waiting on plan approval',
  'await-decision': 'waiting on a decision the AI review asked for',
  'await-ai-review-help': 'waiting on a person: the AI review is paused',
  'await-review': 'waiting on the high-risk review',
  'await-deploy-approval': 'waiting on deploy approval',
  ci: 'waiting on your CI',
  'await-ci': 'waiting on your CI',
  'await-scan': 'waiting on a person: the security scan',
  'await-checks': 'waiting on a person: the lint or type check',
  'pending-deployment': 'waiting on deploy approval',
};

/** At await-spec-answer: how the question is answered; the approval label plays no part. */
const ANSWER_TODO = 'comment `/zforge revise <answer>` on the pull request (with a plan or code there already: answer in spec.md on the branch, then comment `/zforge`). The label approves nothing until then.';

/** A duration as `12m`, `3h` or `1d 2h`. */
export function ageText(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** ` · resets 3:20am (UTC)` for a paused change whose reset time is known, else empty. */
const resetsText = (v: ChangeView): string => (v.limit?.resets ? ` · resets ${v.limit.resets}` : '');

/** A change paused at a usage limit, in words; the limit's name and reset only when known. */
export const limitText = (v: ChangeView): string => `paused · ${v.limit?.name ? `${v.limit.name} ` : ''}usage limit${resetsText(v)}`;

/** What a card says of the road after the state; a stop is the state itself. */
const roadText = (v: ChangeView): string =>
  v.road === undefined || v.road.state === 'stopped' ? '' : v.road.state === 'short' ? ' · short road' : ' · accepted as built after the short road';

function stateText(v: ChangeView, now: number): string {
  if (v.status === 'waiting') {
    const who = v.approvers === undefined ? '' : ` by a reviewer (${v.approvers.join(', ')})`;
    const on = v.road?.state === 'stopped' && v.stage === 'await-plan-approval'
      ? `waiting on a person: this change no longer fits the short road${v.road.reason === undefined ? '' : `: ${v.road.reason}`}`
      : (WAITING_ON[v.stage] ?? 'waiting on a person');
    const state = `${on}${who}`;
    const since = v.waitingSince === null ? NaN : Date.parse(v.waitingSince);
    return Number.isNaN(since) ? state : `${state} for ${ageText(now - since)}`;
  }
  if (v.status === 'agent') {
    if (v.current.kind === 'waiting-local') return `waiting for a local run (${v.stage})`;
    if (v.current.kind === 'ai-review') return `AI reviewer working (${v.stage})`;
    return `agent working${v.current.kind === 'agent-local' ? ' locally' : ''} (${v.stage})`;
  }
  return v.status === 'limited' ? limitText(v) : v.status;
}

function lines(v: ChangeView, now: number, mine: boolean): string {
  // Without a run, a cost of 0 is no figure (dollarsOf).
  const usd = dollarsOf(v);
  const cost = v.spend ? costText(v.spend) : usd === null ? 'cost not reported' : `$${usd.toFixed(3)}`;
  const todo = v.status === 'waiting' && v.stage === 'await-spec-answer' ? `\nWhat you can do: ${ANSWER_TODO}`
    : v.road?.state === 'stopped' && v.road.todo !== undefined ? `\nWhat you can do: ${v.road.todo}` : '';
  return `#${v.pr} ${v.title}${mine ? ' (yours)' : ''} — ${stateText(v, now)}${roadText(v)}\ntests ${v.tests} · review ${v.verdict}${aiReviewText(v)} · ${cost} · ${v.url}${v.ticket ? ` · Jira ${v.ticket.key}${v.ticket.url === null ? '' : ` ${v.ticket.url}`}` : ''}${todo}`;
}

/** The AI review in counts only (its finding text never goes in a tool's text). */
function aiReviewText(v: ChangeView): string {
  const r = v.review;
  if (r === undefined) return '';
  const e2e = r.e2e.passed + r.e2e.failed > 0 ? `, e2e ${r.e2e.passed} passed ${r.e2e.failed} failed` : '';
  if (r.green) return ` · AI review green at round ${r.round}${e2e}`;
  const c = r.counts;
  return ` · AI review round ${r.round}: ${c.high} high, ${c.medium} medium, ${c.low} low, ${c.decision} decisions waiting${e2e}`;
}

/** One change: its state line, then tests, review, cost and link, then tokens and spend for each agent. */
export function changeText(v: ChangeView, now: number = Date.now()): string {
  const table = v.spend ? spendTable(v.spend) : '';
  return table === '' ? lines(v, now, false) : `${lines(v, now, false)}\n${table}`;
}

/** What waits on a person, one change per paragraph, then how many are paused at a usage limit (not listed). */
export function waitingText(list: (ChangeView & { mine: boolean })[], now: number = Date.now(), paused = 0): string {
  const out = list.length === 0 ? ['Nothing is waiting on a person.'] : list.map((v) => lines(v, now, v.mine));
  if (paused > 0) out.push(`${changesText(paused)} ${paused === 1 ? 'is' : 'are'} paused at a usage limit.`);
  return out.join('\n\n');
}

/** Every open change, one line each, in the given (inFlightOrder) order. */
export function inFlightText(list: { v: ChangeView; mine: boolean }[], now: number = Date.now()): string {
  if (list.length === 0) return 'No open zforge changes.';
  return list.map((x) => lines(x.v, now, x.mine).split('\n')[0]).join('\n');
}

/** `1 change`, `3 changes`. */
export const changesText = (n: number): string => `${n} change${n === 1 ? '' : 's'}`;

/** The extra agent runs with what they are (extraRunsOf); they are a lower bound, so a zero is "none seen". */
export function extraRunsText(x: Health['extraRuns']): string {
  if (x === null) return 'not measured (the evidence commits could not be counted)';
  return `${x.total === 0 ? 'none seen' : `at least ${x.total}`} over ${changesText(x.changes)} (a stage run again, or a fix run; a run that left no commit is not seen)`;
}

const pct = (x: number): string => `${Math.round(x * 100)}%`;

/** The whole picture: counts, the last 14 days' figures, then one line per open change. */
export function overviewText(s: Snapshot, now: number = Date.now()): string {
  const h = s.health;
  const out: string[] = [];
  if (s.error) out.push(s.error);
  const leftOut = h.closedLeftOut > 0 ? `${h.closedLeftOut} closed change${h.closedLeftOut === 1 ? '' : 's'} could not be read.` : null;
  if (s.open.length === 0 && h.merged === 0) {
    out.push(`${s.repo}: no zforge changes yet.`);
    if (leftOut) out.push(leftOut);
    return out.join('\n');
  }
  const waiting = s.open.filter((c) => c.status === 'waiting').length;
  const limited = s.open.filter((c) => c.status === 'limited').length;
  const paused = limited === 0 ? '' : `, ${limited} paused at a usage limit`;
  const failed = s.open.filter((c) => c.status === 'failed').length;
  out.push(`${s.repo}: ${s.open.length} open, ${waiting} waiting on people${paused}, ${failed} failed.${s.paused ? ' (updates paused)' : ''}`);
  const least = h.costPartial > 0 ? 'at least ' : '';
  // No merged change with a figure: unknown, which is not $0.00.
  const none = h.merged > 0 && h.costMissing === h.merged;
  const cost = none ? 'spend not reported' : `${least}$${h.costTotal.toFixed(2)} at API prices`;
  const without = !none && h.costPartial > 0 ? `; ${changesText(h.costPartial)} gave no full figure` : '';
  if (!h.enoughHistory || h.medianTicketToMergeMs === null) {
    out.push(`Last 14 days: ${h.merged} merged, ${cost}${without}; not enough history yet for the other figures.`);
  } else {
    out.push(
      'Last 14 days:',
      `- merged: ${h.merged} (${h.mergedPrior} before)`,
      `- ticket to merge: ${ageText(h.medianTicketToMergeMs)}`,
      `- time waiting on people: ${h.waitingShare === null ? 'not measured' : `${pct(h.waitingShare)} of tracked time (vs agent work)`}`,
      ...(h.approvalWaits.length === 0 ? [] : [`- median wait at each approval: ${h.approvalWaits.map((w) => `${w.kind} ${ageText(w.medianMs)} (${changesText(w.changes)})`).join(', ')}`]),
      `- merged without a failed run: ${h.cleanShare === null ? 'not measured' : pct(h.cleanShare)}`,
      `- extra agent runs: ${extraRunsText(h.extraRuns)}`,
      `- spend: ${none ? 'not reported' : cost}${h.costPerChange === null ? '' : ` (${h.costMissing === 0 ? least : 'about '}$${h.costPerChange.toFixed(3)} per change)`}${without}`,
    );
  }
  if (h.spend) out.push(`By agent, at API prices (merged, last 14 days):`, ...h.spend.rows.map((r) => `- ${rowText(r)}`));
  if (h.topSpend.length > 0) {
    out.push('Highest spend (merged, last 14 days):', ...h.topSpend.map((c) => `- #${c.pr} ${c.title}: ${dollars(c.costUsd)}${c.partial ? '+' : ''}`));
  }
  if (leftOut) out.push(leftOut);
  if (s.open.length > 0) out.push('Open changes:', inFlightText(inFlightOrder(s.open, s.login, s.reviewers, now), now));
  return out.join('\n');
}

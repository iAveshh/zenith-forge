/**
 * What to do with each alert (spec sections 4 to 6): one problem, one ticket, and limits so that a storm of errors
 * cannot fill the issue list. Pure: GitHub and the tool are read at the edges, and the only clock is `now`.
 */
import type { AlertRecord, LightRecord } from './record.js';

export interface KnownTicket {
  number: number; title: string; state: 'open' | 'closed'; stateReason: 'completed' | 'not_planned' | 'duplicate' | null;
  createdAt: string; closedAt: string | null; closedByPerson: boolean;
  key: string; round: number; // from the hidden line
  repair: { mergedAt: string; commit: string } | null; // merged pull request from zforge/issue-<n>
  numbers: { comment: number; count: number; at: string } | null; // zforge's numbers comment
}
/** The count of a silenced error, and the close it was silenced by: a later close starts a new count. */
export interface Silenced { count: number; closedAt: string }
/** `shown`: a hash of what the overview lists, to tell whether a read changes it. */
export interface OverviewState { v: 1; lastGood: string | null; failures: number; told: boolean; silenced: Record<string, Silenced>; shown?: string }
export type Action =
  | { do: 'open'; record: AlertRecord; round: number; before?: number }
  | { do: 'numbers'; ticket: number; comment: number | null; record: AlertRecord | LightRecord };
export interface Decision {
  actions: Action[];
  held: { record: AlertRecord; why: 'day' | 'open' }[];
  noPlace: AlertRecord[];
  silent: { ticket: number; record: AlertRecord | LightRecord }[];
  needsDetail: string[]; // ids of listed alerts whose newest event decides
  botClosed: number[];
  state: OverviewState;
}

export const EMPTY_STATE: OverviewState = { v: 1, lastGood: null, failures: 0, told: false, silenced: {} };

const DAY_MS = 86_400_000;
const WAIT_MS = 7 * DAY_MS;
const FAILURES_TOLD = 3;
/** More would not fit the overview's description. Those already there are kept. */
export const SILENCED_MAX = 300;

export const markerOf = (source: string, id: string, round: number): string => `<!-- zforge:alert ${source} ${id} ${round} -->`;

/** The last hidden line of a description, which is zforge's own. */
export function readMarker(body: string): { key: string; round: number } | null {
  const m = [...body.matchAll(/<!-- zforge:alert (sentry|glitchtip|command) ([0-9a-f]{1,64}) ([1-9]\d{0,5}) -->/g)].at(-1);
  return m === undefined ? null : { key: `${m[1]} ${m[2]}`, round: Number(m[3]) };
}

/**
 * Whether a person closed the ticket as not planned or duplicate. With a merged repair only a close after the merge
 * counts: then the person says that it should not come back.
 */
export const declined = (t: KnownTicket): boolean =>
  t.closedByPerson && (t.stateReason === 'not_planned' || t.stateReason === 'duplicate') &&
  (t.repair === null || Date.parse(t.closedAt!) > Date.parse(t.repair.mergedAt));

/** Per error: the ticket of the highest round, within one round the oldest. */
function deciding(tickets: KnownTicket[]): Map<string, KnownTicket> {
  const byKey = new Map<string, KnownTicket>();
  for (const t of tickets) {
    const now = byKey.get(t.key);
    const older = now !== undefined && t.round === now.round && (t.createdAt < now.createdAt || (t.createdAt === now.createdAt && t.number < now.number));
    if (now === undefined || t.round > now.round || older) byKey.set(t.key, t);
  }
  return byKey;
}

export function decide(o: {
  records: (AlertRecord | LightRecord)[]; tickets: KnownTicket[]; state: OverviewState;
  limits: { minEvents: number; maxNewPerDay: number; maxOpen: number }; now: Date;
  /** Whether the release holds the commit; null where that cannot be told. */
  holds(release: string, commit: string): boolean | null;
}): Decision {
  const now = o.now.getTime();
  const byKey = deciding(o.tickets);
  const silenced = { ...o.state.silenced };
  // A count belongs to one close: a reopened ticket, or a later close, starts anew.
  for (const [key, entry] of Object.entries(silenced)) {
    const t = byKey.get(key);
    if (t !== undefined && (t.state === 'open' || t.closedAt !== entry.closedAt)) delete silenced[key];
  }

  const d: Decision = {
    actions: [], held: [], noPlace: [], silent: [], needsDetail: [], botClosed: [],
    state: { v: 1, lastGood: o.now.toISOString(), failures: 0, told: false, silenced },
  };
  const fresh: { record: AlertRecord; round: number; before?: number }[] = [];
  const candidate = (r: AlertRecord | LightRecord, round: number, before?: number): void => {
    if (r.count < o.limits.minEvents) return;
    if ('light' in r) d.needsDetail.push(r.id);
    else if (r.places.length === 0) d.noPlace.push(r);
    else fresh.push({ record: r, round, ...(before === undefined ? {} : { before }) });
  };
  const numbers = (t: KnownTicket, record: AlertRecord | LightRecord): void => {
    // The ticket itself holds the numbers of the day it was opened; and the same count again says nothing new.
    if (now - Date.parse(t.numbers?.at ?? t.createdAt) < DAY_MS || t.numbers?.count === record.count) return;
    d.actions.push({ do: 'numbers', ticket: t.number, comment: t.numbers?.comment ?? null, record });
  };
  const seenLongAfter = (r: AlertRecord | LightRecord, since: string): boolean => Date.parse(r.lastSeen) > Date.parse(since) + WAIT_MS;

  const seen = new Set<string>();
  for (const r of o.records) {
    const key = `${r.source} ${r.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const t = byKey.get(key);
    if (t === undefined) candidate(r, 1);
    else if (t.state === 'open') numbers(t, r);
    else if (t.repair !== null && !declined(t)) {
      // A listed alert names no release yet: its event may name one that holds the repair.
      const held = 'light' in r || r.releaseCommit === undefined ? null : o.holds(r.releaseCommit, t.repair.commit);
      if ('light' in r || (held ?? seenLongAfter(r, t.repair.mergedAt))) candidate(r, t.round + 1, t.number);
    } else if (!t.closedByPerson) {
      numbers(t, r);
      d.botClosed.push(t.number);
    } else if (declined(t)) {
      const at = silenced[key]?.count ?? r.count;
      if (silenced[key] === undefined && Object.keys(silenced).length < SILENCED_MAX) silenced[key] = { count: r.count, closedAt: t.closedAt! };
      if (r.count >= 10 * Math.max(at, 1)) candidate(r, t.round + 1, t.number);
      else d.silent.push({ ticket: t.number, record: r });
    } else if (seenLongAfter(r, t.closedAt!)) candidate(r, t.round + 1, t.number);
  }

  fresh.sort((a, b) =>
    (b.record.users ?? 0) - (a.record.users ?? 0) || b.record.count - a.record.count || a.record.id.localeCompare(b.record.id, 'en', { numeric: true }));
  let today = o.limits.maxNewPerDay - o.tickets.filter((t) => Date.parse(t.createdAt) > now - DAY_MS).length;
  let open = o.limits.maxOpen - o.tickets.filter((t) => t.state === 'open').length;
  for (const f of fresh) {
    if (open <= 0 || today <= 0) {
      d.held.push({ record: f.record, why: open <= 0 ? 'open' : 'day' });
      continue;
    }
    open--;
    today--;
    d.actions.push({ do: 'open', ...f });
  }
  return d;
}

/** A read that gave nothing. `tell` is true for the third in a row only. */
export function failedRead(state: OverviewState): { state: OverviewState; tell: boolean } {
  const failures = state.failures + 1;
  const tell = !state.told && failures >= FAILURES_TOLD;
  return { state: { ...state, failures, told: state.told || tell }, tell };
}

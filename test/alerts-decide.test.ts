// What to do with each alert (spec sections 4 to 6). Pure functions: the only clock is `now`.
import { describe, expect, it } from 'vitest';
import { decide, failedRead, markerOf, readMarker, SILENCED_MAX, type KnownTicket, type OverviewState } from '../src/alerts/decide.js';
import type { AlertRecord, LightRecord } from '../src/alerts/record.js';

const NOW = new Date('2027-02-01T12:00:00Z');
const DAY = 86_400_000;
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const STATE: OverviewState = { v: 1, lastGood: null, failures: 0, told: false, silenced: {} };
const LIMITS = { minEvents: 10, maxNewPerDay: 3, maxOpen: 10 };
const COMMIT = 'a'.repeat(40);
const FIX = 'b'.repeat(40);

const rec = (over: Partial<AlertRecord> = {}): AlertRecord => ({
  source: 'sentry', id: '31', count: 50, firstSeen: '2027-01-01T00:00Z', lastSeen: '2027-02-01T11:00Z', places: [{ file: 'src/a.ts', line: 1 }], ...over,
});
const light = (over: Partial<LightRecord> = {}): LightRecord => ({
  source: 'sentry', id: '31', count: 50, firstSeen: '2027-01-01T00:00Z', lastSeen: '2027-02-01T11:00Z', light: true, ...over,
});
const ticket = (over: Partial<KnownTicket> = {}): KnownTicket => ({
  number: 7, title: 't', state: 'open', stateReason: null, createdAt: ago(30 * DAY), closedAt: null, closedByPerson: false,
  key: 'sentry 31', round: 1, repair: null, numbers: null, ...over,
});
const closed = (over: Partial<KnownTicket> = {}): KnownTicket =>
  ticket({ state: 'closed', stateReason: 'completed', closedAt: ago(20 * DAY), closedByPerson: true, ...over });
const run = (records: (AlertRecord | LightRecord)[], tickets: KnownTicket[] = [], o: { state?: OverviewState; holds?: boolean | null } = {}) =>
  decide({ records, tickets, state: o.state ?? STATE, limits: LIMITS, now: NOW, holds: () => o.holds ?? null });
const opens = (d: ReturnType<typeof decide>) => d.actions.filter((a) => a.do === 'open');

describe('a new error', () => {
  it('opens the first ticket', () => {
    expect(run([rec()]).actions).toEqual([{ do: 'open', record: rec(), round: 1 }]);
  });

  it('counts from minEvents on', () => {
    expect(run([rec({ count: 9 })]).actions).toEqual([]);
    expect(run([rec({ count: 9, places: [] })]).noPlace).toEqual([]);
    expect(opens(run([rec({ count: 10 })]))).toHaveLength(1);
  });

  it('gets no ticket without a place in the code', () => {
    const r = rec({ places: [] });
    expect(run([r])).toMatchObject({ actions: [], noPlace: [r], held: [] });
  });

  it('is named for reading when only listed, and is never without a place', () => {
    expect(run([light(), light({ id: '32', count: 9 })])).toMatchObject({ actions: [], needsDetail: ['31'], noPlace: [], held: [] });
  });
});

describe('an open ticket', () => {
  it('gets one comment with the numbers, edited at most once a day', () => {
    expect(run([rec()], [ticket()]).actions).toEqual([{ do: 'numbers', ticket: 7, comment: null, record: rec() }]);
    const at = (ms: number) => ticket({ numbers: { comment: 5, count: 1, at: ago(ms) } });
    expect(run([rec()], [at(DAY - 60_000)]).actions).toEqual([]);
    expect(run([rec()], [at(DAY)]).actions).toEqual([{ do: 'numbers', ticket: 7, comment: 5, record: rec() }]);
    expect(run([light()], [ticket()])).toMatchObject({ actions: [{ do: 'numbers', ticket: 7 }], needsDetail: [] });
  });

  it('gets no first comment in the day after it was opened, since it holds the numbers itself', () => {
    expect(run([rec()], [ticket({ createdAt: ago(120_000) })]).actions).toEqual([]);
    expect(run([rec()], [ticket({ createdAt: ago(DAY - 60_000) })]).actions).toEqual([]);
    expect(run([rec()], [ticket({ createdAt: ago(DAY) })]).actions).toHaveLength(1);
  });

  it('gets no comment while the count is the one written last', () => {
    const written = ticket({ numbers: { comment: 5, count: 50, at: ago(3 * DAY) } });
    expect(run([rec({ count: 50, lastSeen: '2027-02-01T11:59Z' })], [written]).actions).toEqual([]);
    expect(run([rec({ count: 51 })], [written]).actions).toHaveLength(1);
  });

  it('of the highest round decides, within one round the oldest issue', () => {
    const old = closed({ number: 3, stateReason: 'not_planned' });
    const back = ticket({ number: 9, round: 2, createdAt: ago(2 * DAY) });
    const twin = ticket({ number: 12, round: 2, createdAt: ago(DAY) });
    for (const count of [50, 5000]) {
      expect(run([rec({ count })], [old, twin, back]).actions).toEqual([{ do: 'numbers', ticket: 9, comment: null, record: rec({ count }) }]);
    }
  });

  it('is treated so when a bot closed it without a pull request, and the overview names it', () => {
    const d = run([rec()], [closed({ closedByPerson: false })]);
    expect(d).toMatchObject({ actions: [{ do: 'numbers', ticket: 7 }], botClosed: [7] });
  });
});

describe('a repaired ticket', () => {
  const repaired = (merged: number) => closed({ closedByPerson: false, repair: { mergedAt: ago(merged), commit: FIX } });
  const released = rec({ release: '1.0', releaseCommit: COMMIT });

  it('opens "came back" at once for a release that holds the repair', () => {
    expect(run([released], [repaired(DAY)], { holds: true }).actions).toEqual([{ do: 'open', record: released, round: 2, before: 7 }]);
    const asked: string[][] = [];
    decide({ records: [released], tickets: [repaired(DAY)], state: STATE, limits: LIMITS, now: NOW, holds: (r, c) => (asked.push([r, c]), true) });
    expect(asked).toEqual([[COMMIT, FIX]]);
  });

  it('never does for a release without it', () => {
    expect(run([released], [repaired(100 * DAY)], { holds: false }).actions).toEqual([]);
  });

  it('waits more than 7 days where the release is not known', () => {
    const seen = (lastSeen: string) => rec({ lastSeen });
    expect(run([seen('2027-01-08T12:00Z')], [repaired(NOW.getTime() - Date.parse('2027-01-01T12:00Z'))]).actions).toEqual([]);
    expect(opens(run([seen('2027-01-08T12:01Z')], [repaired(NOW.getTime() - Date.parse('2027-01-01T12:00Z'))]))).toHaveLength(1);
    expect(run([released], [repaired(DAY)], { holds: null }).actions).toEqual([]);
  });

  it('asks for the event of a listed error, which may name a newer release', () => {
    expect(run([light()], [repaired(DAY)])).toMatchObject({ actions: [], needsDetail: ['31'] });
  });

  it('opens nothing more once the "came back" ticket of round 2 is there', () => {
    expect(opens(run([released], [repaired(DAY), ticket({ number: 9, round: 2 })], { holds: true }))).toEqual([]);
  });
});

describe('a repaired ticket that a person later closes', () => {
  const t = (over: Partial<KnownTicket>) => closed({ repair: { mergedAt: ago(20 * DAY), commit: FIX }, ...over });
  const released = rec({ release: 'v2', releaseCommit: COMMIT, lastSeen: '2027-02-01T11:00Z' });

  it.each(['not_planned', 'duplicate'] as const)('as %s stays silent', (stateReason) => {
    const d = run([released], [t({ stateReason, closedByPerson: true, closedAt: ago(DAY) })], { holds: true });
    expect(d.actions).toEqual([]);
    expect(d.silent).toMatchObject([{ ticket: 7 }]);
    expect(d.state.silenced['sentry 31']).toMatchObject({ count: released.count });
  });

  it('comes back after a close by a bot, a close as done, or a close before the merge', () => {
    for (const over of [
      { stateReason: 'not_planned', closedByPerson: false, closedAt: ago(DAY) },
      { stateReason: 'completed', closedByPerson: true, closedAt: ago(DAY) },
      { stateReason: 'not_planned', closedByPerson: true, closedAt: ago(21 * DAY) },
    ] as const) expect(opens(run([released], [t(over)], { holds: true })), over.stateReason).toHaveLength(1);
  });
});

describe('a ticket closed as done without a pull request', () => {
  it('comes back 7 days after the close', () => {
    const t = closed({ closedAt: '2027-01-01T12:00:00Z' });
    expect(run([rec({ lastSeen: '2027-01-08T12:00Z' })], [t]).actions).toEqual([]);
    expect(run([rec({ lastSeen: '2027-01-08T12:01Z' })], [t], { holds: false }).actions).toMatchObject([{ do: 'open', round: 2, before: 7 }]);
    expect(run([light()], [t]).needsDetail).toEqual(['31']);
    expect(run([light({ lastSeen: '2027-01-02T00:00Z' })], [t]).needsDetail).toEqual([]);
  });
});

describe('a ticket a person closed as not planned', () => {
  it('is silent, and remembers the count of the first read after the close', () => {
    for (const stateReason of ['not_planned', 'duplicate'] as const) {
      const d = run([rec({ count: 40 })], [closed({ stateReason })]);
      expect(d).toMatchObject({ actions: [], silent: [{ ticket: 7, record: rec({ count: 40 }) }], state: { silenced: { 'sentry 31': { count: 40, closedAt: closed().closedAt } } } });
    }
  });

  it('comes back at ten times that count', () => {
    const t = closed({ stateReason: 'not_planned' });
    const state = run([rec({ count: 40 })], [t]).state;
    expect(run([rec({ count: 399 })], [t], { state })).toMatchObject({ actions: [], silent: [{ ticket: 7 }] });
    expect(run([rec({ count: 400 })], [t], { state })).toMatchObject({ actions: [{ do: 'open', round: 2, before: 7 }], silent: [], state: { silenced: { 'sentry 31': { count: 40 } } } });
    expect(run([light({ count: 400 })], [t], { state }).needsDetail).toEqual(['31']);
    // With the state lost, the count starts again at the present one.
    expect(run([rec({ count: 400 })], [t]).actions).toEqual([]);
  });

  const t = closed({ stateReason: 'not_planned' });
  const kept = { count: 40, closedAt: t.closedAt! };
  const other = { count: 3, closedAt: ago(DAY) };
  const state = { ...STATE, silenced: { 'sentry 31': kept, 'sentry 99': other } };

  it('forgets the count once the deciding ticket is open', () => {
    expect(run([rec({ count: 400 })], [t, ticket({ number: 9, round: 2 })], { state }).state.silenced).toEqual({ 'sentry 99': other });
    expect(run([], [ticket()], { state }).state.silenced).toEqual({ 'sentry 99': other });
  });

  it('starts the count again after a reopen and a second close', () => {
    const again = closed({ stateReason: 'not_planned', closedAt: ago(DAY) });
    const d = run([rec({ count: 500 })], [again], { state });
    expect(d).toMatchObject({ actions: [], silent: [{ ticket: 7 }] });
    expect(d.state.silenced['sentry 31']).toEqual({ count: 500, closedAt: again.closedAt });
  });

  it('takes a count of 0 as 1', () => {
    const d = run([rec({ count: 5 })], [t], { state: { ...STATE, silenced: { 'sentry 31': { count: 0, closedAt: t.closedAt! } } } });
    expect(d.silent).toHaveLength(1);
  });

  it('keeps the counts it has when there is no room for more', () => {
    const silenced = Object.fromEntries(Array.from({ length: SILENCED_MAX }, (_, i) => [`sentry ${1000 + i}`, other]));
    const d = run([rec({ count: 40 })], [t], { state: { ...STATE, silenced } });
    expect(d.state.silenced).toEqual(silenced);
    expect(d.silent).toHaveLength(1);
  });
});

describe('limits', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => rec({ id: String(i + 1) }));

  it('opens 3 of 300 new errors and holds the rest', () => {
    const d = run(many(300));
    expect(opens(d)).toHaveLength(3);
    expect(d.held).toHaveLength(297);
    expect(new Set(d.held.map((h) => h.why))).toEqual(new Set(['day']));
  });

  it('takes the errors that reached the most users first, then the most frequent, then by id', () => {
    const d = run([rec({ id: '10' }), rec({ id: '9' }), rec({ id: '3', count: 60 }), rec({ id: '4', users: 2 }), rec({ id: '5', users: 5, count: 11 })]);
    expect(opens(d).map((a) => a.record.id)).toEqual(['5', '4', '3']);
    expect(d.held.map((h) => h.record.id)).toEqual(['9', '10']);
  });

  it('counts the tickets made in the last 24 hours', () => {
    const made = (n: number, ms: number) => ticket({ number: n, key: `sentry ${900 + n}`, createdAt: ago(ms) });
    expect(opens(run(many(5), [made(1, DAY - 60_000), made(2, 60_000)]))).toHaveLength(1);
    expect(opens(run(many(5), [made(1, DAY + 60_000)]))).toHaveLength(3);
  });

  it('holds everything back at 10 open tickets, and still writes numbers', () => {
    const open = Array.from({ length: 10 }, (_, i) => ticket({ number: i + 1, key: `sentry ${i + 1}` }));
    const d = run(many(12), open);
    expect(opens(d)).toEqual([]);
    expect(d.actions).toHaveLength(10);
    expect(d.held.map((h) => h.why)).toEqual(['open', 'open']);
  });
});

describe('within one read', () => {
  it('stops when the open slots run out', () => {
    const open = Array.from({ length: 9 }, (_, i) => ticket({ number: i + 1, key: `sentry ${900 + i}` }));
    const d = run([rec({ id: '1' }), rec({ id: '2' }), rec({ id: '3' })], open);
    expect(opens(d)).toHaveLength(1);
    expect(d.held.map((h) => h.why)).toEqual(['open', 'open']);
  });

  it('takes a repeated record once', () => {
    expect(run([rec(), rec()]).actions).toHaveLength(1);
  });

  it('decides between tickets of the same time by the issue number', () => {
    const twins = [ticket({ number: 12 }), ticket({ number: 9 })];
    for (const tickets of [twins, [...twins].reverse()]) expect(run([rec()], tickets).actions).toMatchObject([{ ticket: 9 }]);
  });
});

describe('the reads', () => {
  it('tells of the third failure in a row only', () => {
    let state = STATE;
    const tells: boolean[] = [];
    for (let i = 0; i < 4; i++) {
      const r = failedRead(state);
      state = r.state;
      tells.push(r.tell);
    }
    expect(tells).toEqual([false, false, true, false]);
    expect(state).toMatchObject({ failures: 4, told: true });
    expect(run([], [], { state }).state).toEqual({ v: 1, lastGood: NOW.toISOString(), failures: 0, told: false, silenced: {} });
  });
});

describe('the hidden line of a ticket', () => {
  it('is written and read', () => {
    expect(markerOf('sentry', '31', 2)).toBe('<!-- zforge:alert sentry 31 2 -->');
    expect(readMarker(`text\n\n${markerOf('sentry', '31', 2)}`)).toEqual({ key: 'sentry 31', round: 2 });
    expect(readMarker('text <!-- zforge:alert other 31 2 -->')).toBeNull();
    expect(readMarker('none')).toBeNull();
    expect(readMarker(`${markerOf('sentry', '1', 1)}\n${markerOf('sentry', '31', 2)}`)).toEqual({ key: 'sentry 31', round: 2 });
  });
});

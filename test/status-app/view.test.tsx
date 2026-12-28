// @vitest-environment jsdom
import { summarize } from '../../src/evidence/spend.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { options } from 'preact';
import type { PollResult } from '../../src/status-app/store.js';
import type { TimelineEntry } from '../../src/status-app/timeline.js';
import { initialFrom } from '../../src/status-app/view/bridge.js';
import { applyPoll, fromInitial, mount } from '../../src/status-app/view/main.js';
import { barFill, rowStatus } from '../../src/status-app/view/board.js';
import { ChangeCard } from '../../src/status-app/view/screens.js';
import { elapsed, toastsFrom } from '../../src/status-app/view/live.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { aiChange, board, change, changeScreen, fakeBridge, health, inFlight, iso, MIN, NOW, prUrl, quiet, REPO, review, reviewText, mergedChange, run, snapshot, spent, timeline6, waiting, type Initial } from './view-fixtures.js';

let root: HTMLElement;
let unmount: (() => void) | null = null;
const q = (sel: string) => [...root.querySelectorAll<HTMLElement>(sel)];
const text = () => root.textContent ?? '';
const flush = () => vi.advanceTimersByTimeAsync(0);
const click = async (sel: string) => {
  const el = q(sel)[0];
  if (el === undefined) throw new Error(`no ${sel}`);
  el.click();
  await flush();
};

async function start(initial: Initial, polls: PollResult[] = []) {
  const bridge = fakeBridge(initial, polls);
  unmount = mount(root, bridge);
  await flush();
  return bridge;
}

const spendTab = () => click('[data-tab="spend"]');
const prsIn = (sel: string) => q(`${sel} > li[data-pr]:not([data-ghost])`).map((e) => e.dataset['pr']);
const rows = () => prsIn('[data-rows]');
const counts = () => q('button[data-pill]').map((e) => e.textContent);
const type = async (sel: string, value: string, event = 'change') => {
  const el = q(sel)[0] as HTMLInputElement;
  el.value = value;
  el.dispatchEvent(new Event(event, { bubbles: true }));
  await flush();
};
/** A localStorage of its own for each test. */
const storage = () => {
  const kept = new Map<string, string>();
  return { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.stubGlobal('localStorage', storage());
  root = document.createElement('div');
  document.body.append(root);
});

afterEach(async () => {
  unmount?.();
  unmount = null;
  root.remove();
  // Let Preact's after-paint queue (effects, cleanups) drain on the fake clock before it is thrown away.
  await vi.advanceTimersByTimeAsync(100);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('status view', () => {
  it('the board has the repository in its header and counts waiting, working and failed changes', async () => {
    await start(board());
    expect(q('[data-board-head]')[0]?.textContent).toContain(REPO);
    expect(counts().slice(0, 3)).toEqual(['3 working', '2 waiting on people', '1 failed']);
  });

  it('a change paused at a usage limit counts with waiting on people, not failed, and wears an amber badge', async () => {
    const paused = change(17, { status: 'limited', stage: 'build', waitingSince: null, current: { kind: 'limited', since: iso(4 * MIN) }, limit: { name: null, resets: '3:20am (UTC)' } });
    await start(inFlight([{ v: paused }]));
    await click('[data-chips] .chip');
    expect(q('.chip [data-status]')[0]?.textContent).toBe('paused · usage limit · resets 3:20am (UTC) · 4m00s ago');
    expect(q('.chip')[0]?.dataset['tone']).toBe('y');
  });

  it.each([
    ['Dec 27, 6:11am (UTC)', 'resets Dec 27, 6:11am (UTC), then comment /zforge'],
    [null, 'comment /zforge after the reset'],
  ])('an opened paused change keeps the reset (%s) out of the badge and in the waiting fact', async (resets, words) => {
    const paused = change(17, { status: 'limited', stage: 'build', waitingSince: null, current: { kind: 'limited', since: iso(4 * MIN) }, limit: { name: 'weekly', resets } });
    await start(changeScreen(paused));
    expect(q('[data-card] [data-badge]')[0]?.textContent).toBe('PAUSED · USAGE LIMIT');
    const fact = q('[data-card] [data-resume]')[0];
    expect(fact?.previousElementSibling?.textContent).toBe('waiting');
    expect(fact?.textContent).toBe(words);
    expect(fact?.className).toBe('tone-wait');
  });

  it('the spend tile marks a total with a change that gave no full figure', async () => {
    await start(board({ ...health(), costPartial: 2 }));
    expect(q('[data-tile="spend"] [data-value]')[0]?.textContent).toBe('$0.94+');
    expect(q('[data-tile="spend"] [data-delta]')[0]?.textContent).toBe('$0.09+ each');
    // What does not fit on the tile is its tooltip.
    expect(q('[data-tile="spend"]')[0]?.title).toBe('2 merged without a full figure');
  });

  it('the one-change screen has the table of tokens and spend for each agent', async () => {
    const spend = summarize({ costUsd: 0.5, runs: [{ stage: 'build', model: null, costUsd: 0.5, billing: 'api', tokens: { input: 1, cacheWrite: 1199, cacheRead: 2000, output: 30 } }] });
    await start({ screen: 'change', data: { screen: 'change', change: change(16, { spend }), cursor: null }, cursor: null });
    expect(q('[data-cost]')[0]?.textContent).toBe('about $0.50 by API key');
    expect(q('[data-spend] tbody tr').map((r) => [...r.children].map((c) => c.textContent).join('|'))).toEqual(['Build|1|1.2k|2.0k|30|$0.50', 'Total|1|1.2k|2.0k|30|$0.50']);
  });

  it('five figures in order, each with a trend line', async () => {
    await start(board());
    const kpis = q('.kpi');
    expect(kpis.map((e) => e.dataset['tile'])).toEqual(['merged', 'lead', 'waiting', 'clean', 'spend']);
    expect(kpis.map((e) => e.querySelector('.kpi-n')?.textContent)).toEqual(['Merged · 14d', 'Ticket → merge', 'Waiting on people', 'No failed run', 'Spend · 14d']);
    for (const k of kpis) expect(k.querySelector('svg path')).not.toBeNull();
    expect(q('[data-tile="merged"] [data-value]')[0]?.textContent).toBe('11');
    expect(q('[data-tile="lead"] [data-value]')[0]?.textContent).toBe('1d 4h');
    expect(q('[data-tile="waiting"] [data-value]')[0]?.textContent).toBe('62%');
    expect(q('[data-tile="clean"] [data-value]')[0]?.textContent).toBe('90%');
    expect(q('[data-tile="spend"] [data-value]')[0]?.textContent).toBe('$0.94');
    expect(text()).not.toContain('not enough history yet');
  });

  it('figure changes compare with the prior window, green when better, spend uncoloured', async () => {
    await start(board());
    const d = (id: string) => q(`[data-tile="${id}"] [data-delta]`)[0];
    expect(d('merged')?.textContent).toBe('+3');
    expect(d('merged')?.className).toContain('tone-ok');
    expect(d('lead')?.textContent).toBe('−6h'); // 28h now, 34h before: lower is better
    expect(d('lead')?.className).toContain('tone-ok');
    expect(d('waiting')?.textContent).toBe('−5 pts');
    expect(d('waiting')?.className).toContain('tone-ok');
    expect(d('clean')?.textContent).toBe('−5 pts'); // 90% now, 95% before: worse, so not green
    expect(d('clean')?.className).not.toContain('tone-ok');
    expect(d('spend')?.textContent).toBe('$0.09 each');
    expect(d('spend')?.className).not.toMatch(/tone-(ok|bad)/);
  });

  it('the board shows the median wait at each approval that has data, and the extra agent runs with what they are', async () => {
    await start(board());
    expect(q('[data-approvals] [data-kind]').map((e) => [e.dataset['kind'], e.textContent])).toEqual([
      ['spec', 'spec 2h · 9 changes'], ['plan', 'plan 45m · 8 changes'], ['deploy', 'deploy 12m · 1 change'],
    ]);
    expect(q('[data-extra-runs]')[0]?.textContent).toBe('Extra agent runs: at least 7 over 10 changes (a stage run again, or a fix run; a run that left no commit is not seen).');
  });

  it('no approval data: no waits list; uncounted runs say so; without enough history neither shows', async () => {
    await start(board(health({ approvalWaits: [], extraRuns: null })));
    expect(q('[data-approvals]')).toHaveLength(0);
    expect(q('[data-extra-runs]')[0]?.textContent).toBe('Extra agent runs: not measured (the evidence commits could not be counted).');
    unmount?.();
    await start(board(health({ enoughHistory: false, approvalWaits: [], extraRuns: null })));
    expect(q('.kpi')).toHaveLength(5);
    expect(q('[data-approvals], [data-extra-runs]')).toHaveLength(0);
  });

  it('a trend gap breaks the line', async () => {
    await start(board());
    const lines = q('[data-tile="merged"] svg path[data-line]');
    expect(lines).toHaveLength(2);
  });

  it('without enough history each figure says so, with no trend line', async () => {
    await start(board(health({ enoughHistory: false, merged: 2, medianTicketToMergeMs: null, waitingShare: null })));
    expect(q('.kpi')).toHaveLength(5);
    for (const k of q('.kpi')) {
      expect(k.querySelector('svg path')).toBeNull();
      expect(k.textContent).toContain('not enough history yet');
    }
    expect(q('[data-tile="lead"] [data-value]')[0]?.textContent).toBe('—');
  });

  it('a fresh repository shows a calm empty state', async () => {
    await start(board(health({ merged: 0, mergedPrior: 0, enoughHistory: false }), { open: [] }));
    expect(text()).toContain('No zforge changes yet');
    expect(q('.kpi').length).toBe(0);
  });

  it('the stage lane puts each open change in the column of its current row', async () => {
    await start(board());
    const cols = q('[data-lane] [data-col]');
    expect(cols.map((c) => c.dataset['col'])).toEqual(['spec', 'plan', 'build', 'verify', 'deploy']);
    const where = (c: HTMLElement) => [...c.querySelectorAll<HTMLElement>('[data-tok]')].map((t) => t.dataset['tok']);
    expect(cols.map(where)).toEqual([['19'], ['15'], ['17', '18'], ['21', '20'], []]); // in board order
    expect(cols.map((c) => c.querySelector('[data-stage]')?.textContent)).toEqual(['spec1', 'plan1', 'build2', 'verify2', 'deploy']);
    expect(q('[data-tok="17"]')[0]?.dataset['tone']).toBe('r');
    expect(q('[data-tok="18"]')[0]?.dataset['tone']).toBe('b');
    expect(q('[data-tok="15"]')[0]?.dataset['tone']).toBe('y');
    expect(q('[data-lane-legend]')[0]?.textContent).toBe('○ blue = agent working · ● amber = waiting on a person · ✕ red = failed');
  });

  it('a column head lists the changes at that stage, and a second click clears it', async () => {
    await start(board());
    const head = (stage: string) => q(`[data-stage="${stage}"]`)[0]!;
    await click('[data-stage="build"]');
    expect(rows()).toEqual(['17', '18']);
    expect(head('build').getAttribute('aria-pressed')).toBe('true');
    await click('[data-stage="verify"]');
    expect(rows()).toEqual(['21', '20']);
    expect(head('build').getAttribute('aria-pressed')).toBe('false');
    await click('[data-stage="verify"]');
    expect(rows()).toHaveLength(6);
    await click('[data-stage="deploy"]');
    expect(rows()).toEqual([]);
    await click('[data-action="clear"]');
    expect(rows()).toHaveLength(6);
  });

  it('a chip in the lane opens its change in the list and scrolls to it, clearing only the filters that hide it', async () => {
    const scrolled: (string | undefined)[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push((this as HTMLElement).dataset['pr']);
    };
    try {
      await start(board());
      await click('[data-pill="waiting"]');
      await type('[data-control="search"]', 'change', 'input');
      await click('[data-tok="17"]'); // failed: the count filter hides it, the search does not
      expect(q('li[data-pr="17"] .row')[0]?.getAttribute('aria-expanded')).toBe('true');
      expect(q('li[data-pr="17"] .timeline')).toHaveLength(1);
      expect(q('[data-pill="waiting"]')[0]?.getAttribute('aria-pressed')).toBe('false');
      expect((q('[data-control="search"]')[0] as HTMLInputElement).value).toBe('change');
      expect(scrolled).toEqual(['17']);
      await click('[data-tok="17"]'); // already open: stays open
      expect(q('li[data-pr="17"] .timeline')).toHaveLength(1);
      expect(scrolled).toEqual(['17', '17']);
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('with the AI reviewer on, the lane and stage bars gain a review column; off, they keep five', async () => {
    const rows6: TimelineEntry['row'][] = ['spec', 'plan', 'build', 'verify', 'review', 'deploy'];
    const tl = rows6.map((row, i): TimelineEntry => ({ row, state: i < 4 ? 'done' : i === 4 ? 'current' : 'todo', agent: [], wait: [], approvedBy: null, local: false }));
    const reviewing = change(30, { stage: 'ai-review', status: 'agent', waitingSince: null, aiReview: true, timeline: tl, current: { kind: 'ai-review', since: iso(MIN) } });
    await start(board(health(), { open: [...snapshot().open, reviewing] }));
    const bars = q('.segs').map((b) => b.querySelectorAll('.sg').length);
    expect(bars).toContain(6);
    expect(bars).toContain(5);
    expect(q('[data-lane] [data-col]').map((c) => c.dataset['col'])).toEqual(rows6);
    expect(q('[data-lane] [data-col="review"] [data-tok]').map((t) => t.dataset['tok'])).toEqual(['30']);
    expect(q('button[data-pill]').map((e) => e.dataset['pill'])).toEqual(['working', 'waiting', 'review', 'decision', 'failed']);
    await click('[data-pill="review"]');
    expect(rows()).toEqual(['30']);
  });

  it('rows: waiting first, then failed, then working, longest first, each with its owner', async () => {
    await start(board());
    const rows = q('[data-rows] > li[data-pr]');
    expect(rows.map((r) => r.dataset['pr'])).toEqual(['21', '15', '17', '20', '18', '19']);
    expect(rows.map((r) => r.querySelector('.own')?.textContent)).toEqual(['@sam', '@me', '@me', '@me', '@me', '@priya']);
    expect(rows[0]?.querySelector('[data-short]')?.textContent).toBe('code review · 40m');
    expect(rows[0]?.querySelector<HTMLElement>('[data-status]')?.title).toBe('waiting on review · 40m');
    expect(rows[2]?.querySelector('[data-short]')?.textContent).toContain('build failed');
  });

  it('a board row opens its stage timeline, and again closes it', async () => {
    await start(board());
    expect(q('.timeline')).toHaveLength(0);
    await click('[data-rows] li[data-pr="20"] .row');
    expect(q('[data-rows] li[data-pr="20"] .timeline .tl-row')).toHaveLength(5);
    await click('[data-rows] li[data-pr="20"] .row');
    expect(q('.timeline')).toHaveLength(0);
  });

  it('recently merged lists the recent changes with their ticket-to-merge time', async () => {
    await start(board());
    expect(q('[data-recent] [data-pr]').map((e) => e.textContent)).toEqual(['#12 · 1d 2h', '#11 · 5h']);
    expect(q('[data-recent] [data-pr]').map((e) => e.title)).toEqual(['Merged change 12', 'Merged change 11']);
  });

  it('in flight: one chip per change in list order; a click opens its timeline, another closes it', async () => {
    const list = [{ v: change(15), mine: true }, { v: change(18, { status: 'agent', stage: 'build', waitingSince: null }), mine: false }];
    await start(inFlight(list));
    expect(q('.chip').map((e) => e.closest('[data-pr]')?.getAttribute('data-pr'))).toEqual(['15', '18']);
    expect(q('[data-pr="15"] [data-mine]')).toHaveLength(1);
    expect(q('[data-pr="18"] [data-mine]')).toHaveLength(0);
    await click('[data-pr="18"] .chip');
    expect(q('.timeline')).toHaveLength(1);
    expect(q('[data-pr="18"] .timeline .tl-row')).toHaveLength(5);
    await click('[data-pr="18"] .chip');
    expect(q('.timeline')).toHaveLength(0);
  });

  it('in flight: a change that appears in a poll joins the chips', async () => {
    await start(inFlight([{ v: change(15) }]), [quiet({ changed: [change(21, { status: 'failed', stage: 'build', waitingSince: null })] })]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('[data-chips] > li[data-pr]').map((e) => e.dataset['pr'])).toEqual(['15', '21']);
  });

  it('the full-board link switches the chips to the board in place, asking for the figures', async () => {
    const s = snapshot();
    const bridge = await start(inFlight(s.open.map((v) => ({ v }))), [quiet({ cursor: 5, changed: s.open, health: health() })]);
    await click('[data-action="board"]');
    expect(q('.chip')).toHaveLength(0);
    expect(q('[data-rows] > li[data-pr]')).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(5000);
    // Switched without figures: the next poll asks for everything, so they arrive.
    expect(bridge.poll).toHaveBeenLastCalledWith(null, { merged: true });
    expect(q('.kpi')).toHaveLength(5);
  });

  it('the waiting screen shows chips for waiting changes, yours marked, following polls', async () => {
    const list = [{ ...change(15), mine: true }, { ...change(19, { issueAuthor: 'someone' }), mine: false }];
    await start(waiting(list), [quiet({ changed: [change(15, { status: 'agent', stage: 'deploy', waitingSince: null }), change(20)], removed: [19] })]);
    expect(q('[data-chips] > li[data-pr]').map((e) => e.dataset['pr'])).toEqual(['15', '19']);
    expect(q('[data-pr="15"] [data-mine]')).toHaveLength(1);
    expect(q('[data-card]')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('[data-chips] > li[data-pr]:not([data-ghost])').map((e) => e.dataset['pr'])).toEqual(['20']);
  });

  it('timeline: a done row shows its summed agent time and approver; a not-needed row says so', async () => {
    const tl = change(16, { stage: 'build', status: 'agent', waitingSince: null }).timeline.map((e) =>
      e.row === 'spec'
        ? { ...e, agent: [{ from: iso(60 * MIN), to: iso(59 * MIN) }, { from: iso(50 * MIN), to: iso(48 * MIN) }], wait: [{ from: iso(48 * MIN), to: iso(40 * MIN) }], approvedBy: 'sam' }
        : e.row === 'deploy'
          ? { ...e, state: 'not-needed' as const }
          : e,
    );
    await start(inFlight([{ v: change(16, { stage: 'build', status: 'agent', waitingSince: null, timeline: tl }) }]));
    await click('.chip');
    const spec = q('.tl-row[data-row="spec"]')[0]!;
    expect(spec.querySelector('.tl-t')?.textContent).toBe('3m00s');
    expect(spec.textContent).toContain('sam');
    expect(spec.textContent).toContain('✓');
    expect(q('.tl-row[data-row="deploy"]')[0]?.dataset['state']).toBe('not-needed');
    expect(q('.tl-row[data-row="deploy"]')[0]?.textContent).toContain('not needed');
  });

  it('timeline: a running local stage shows its agent line as text, never as HTML', async () => {
    const v = change(19, { status: 'agent', stage: 'build', waitingSince: null, current: { kind: 'agent-local', since: iso(MIN) } });
    await start(inFlight([{ v }]), [quiet({ changed: [v], lines: { 19: '<b>x</b> running tests' } })]);
    await vi.advanceTimersByTimeAsync(5000);
    await click('.chip');
    const say = q('.timeline [data-line]')[0];
    expect(say?.textContent).toContain('<b>x</b> running tests');
    expect(root.querySelector('.timeline b')).toBeNull();
    expect(q('.tl-row[data-row="build"]')[0]?.dataset['state']).toBe('current');
  });

  it('a line that stops arriving leaves the timeline', async () => {
    const v = change(19, { status: 'agent', stage: 'build', waitingSince: null, current: { kind: 'agent-local', since: iso(MIN) } });
    await start(inFlight([{ v }]), [quiet({ lines: { 19: 'step one' } }), quiet({ lines: {} })]);
    await vi.advanceTimersByTimeAsync(5000);
    await click('.chip');
    expect(q('.timeline [data-line]')[0]?.textContent).toContain('step one');
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('.timeline [data-line]')).toHaveLength(0);
  });

  it('timeline: a done row with no agent runs says done, not a zero time', async () => {
    await start(inFlight([{ v: change(16, { stage: 'build', status: 'agent', waitingSince: null }) }]));
    await click('.chip');
    expect(q('.tl-row[data-row="spec"] .tl-t')[0]?.textContent).toBe('done');
    expect(text()).not.toContain('0m00s');
  });

  it('the change screen shows the stage timeline under the card, with its agent line', async () => {
    const v = change(16, { status: 'agent', stage: 'build', waitingSince: null, current: { kind: 'agent-local', since: iso(MIN) } });
    await start(changeScreen(v), [quiet({ changed: [v], lines: { 16: 'compiling' } })]);
    expect(q('[data-card]')).toHaveLength(1);
    expect(q('.timeline .tl-row')).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('.timeline [data-line]')[0]?.textContent).toContain('compiling');
  });

  it('a row spins only while an agent works', async () => {
    await start(board());
    expect(q('[data-rows] .spin')).toHaveLength(3);
    unmount?.();
    await start(board(health(), { open: [change(15)] }));
    expect(q('[data-rows] .spin')).toHaveLength(0);
  });

  it('the chips header shows working and waiting-on-you pills', async () => {
    const list = [
      { v: change(15), mine: true },
      { v: change(19), mine: false },
      { v: change(18, { status: 'agent', stage: 'build', waitingSince: null }), mine: false },
    ];
    await start(inFlight(list));
    expect(q('.hd [data-pill="working"]')[0]?.textContent).toBe('1 working');
    expect(q('.hd [data-pill="waiting"]')[0]?.textContent).toBe('1 waiting on you');
  });

  it('rowStatus names the stage and what it waits on', () => {
    expect(rowStatus(change(1, { status: 'agent', stage: 'build', waitingSince: null, current: { kind: 'waiting-local', since: null } }))).toEqual({ text: 'waiting for a local run', tone: 'y' });
    expect(rowStatus(change(1, { status: 'agent', stage: 'build', waitingSince: null }))).toEqual({ text: 'build · agent', tone: 'b' });
    expect(rowStatus(change(1, { status: 'agent', stage: 'draft-plan', waitingSince: null, current: { kind: 'agent-local', since: null } }))).toEqual({ text: 'plan · agent', tone: 'b' });
    expect(rowStatus(change(1, { stage: 'await-spec-approval' }))).toEqual({ text: 'waiting on spec approval', tone: 'y' });
    expect(rowStatus(change(1, { stage: 'await-review' }))).toEqual({ text: 'waiting on review', tone: 'y' });
    expect(rowStatus(change(1, { stage: 'pending-deployment' }))).toEqual({ text: 'waiting on deploy approval', tone: 'y' });
    expect(rowStatus(change(1, { status: 'failed', stage: 'verify', waitingSince: null }))).toEqual({ text: 'verify failed', tone: 'r' });
  });

  it('barFill is elapsed over the median, capped at 0.9', () => {
    expect(barFill(60_000, 180_000)).toBeCloseTo(0.333, 3);
    expect(barFill(1e9, 180_000)).toBe(0.9);
    expect(barFill(-5, 180_000)).toBe(0);
  });

  it('polls every 5 s and applies differences', async () => {
    const bridge = await start({ screen: 'change', data: { screen: 'change', change: change(16), cursor: null }, cursor: null }, [
      quiet({ cursor: 3, changed: [change(16)] }),
      quiet({ cursor: 4, changed: [change(16, { stage: 'done', status: 'done', waitingSince: null })] }),
    ]);
    expect(q('[data-pr="16"] [data-badge]')[0]?.textContent).toBe('DEPLOY APPROVAL');
    await vi.advanceTimersByTimeAsync(4999);
    expect(bridge.poll).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(bridge.poll).toHaveBeenLastCalledWith(null);
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.poll).toHaveBeenLastCalledWith(3);
    expect(q('[data-pr="16"] [data-badge]')[0]?.textContent).toBe('DONE');
    expect(q('[data-pr="16"] [data-seg]').map((e) => e.dataset['state'])).toEqual(['done', 'done', 'done', 'done', 'done']);
  });

  it('the stage bar has five segments, done up to the current stage', async () => {
    await start({ screen: 'change', data: { screen: 'change', change: change(16, { stage: 'build', status: 'failed', waitingSince: null }), cursor: null }, cursor: null });
    expect(q('[data-seg]').map((e) => `${e.dataset['seg']}:${e.dataset['state']}`)).toEqual(['spec:done', 'plan:done', 'build:fail', 'verify:todo', 'deploy:todo']);
    expect(q('[data-badge]')[0]?.textContent).toBe('FAILED');
  });

  it('buttons open the pull request, its diff and the evidence folder', async () => {
    const bridge = await start({ screen: 'change', data: { screen: 'change', change: change(16), cursor: null }, cursor: null });
    await click('[data-action="pr"]');
    await click('[data-action="diff"]');
    await click('[data-action="evidence"]');
    expect(bridge.openLink.mock.calls.map((c) => c[0])).toEqual([
      `https://github.com/${REPO}/pull/16`,
      `https://github.com/${REPO}/pull/16/files`,
      `https://github.com/${REPO}/tree/zforge/issue-16/zforge-evidence/issue-16`,
    ]);
    expect(q('[data-fallback]').length).toBe(0);
  });

  it('a Jira change shows its key and opens its Jira page; a cloudId-only key is text; other hosts are refused', async () => {
    const bridge = await start({ screen: 'change', data: { screen: 'change', change: change(16, { id: 'ABC-12', ticket: { key: 'ABC-12', url: 'https://acme.atlassian.net/browse/ABC-12' } }), cursor: null }, cursor: null });
    expect(q('[data-action="ticket"]')[0]?.textContent).toBe('Open ABC-12');
    await click('[data-action="ticket"]');
    expect(bridge.openLink).toHaveBeenCalledWith('https://acme.atlassian.net/browse/ABC-12');
    expect(q('[data-fallback]').length).toBe(0);
    await start({ screen: 'change', data: { screen: 'change', change: change(16, { id: 'ABC-12', ticket: { key: 'ABC-12', url: null } }), cursor: null }, cursor: null });
    expect(q('[data-action="ticket"]')).toHaveLength(0);
    expect(q('[data-ticket]')[0]?.textContent).toBe('ABC-12');
    const evil = await start({ screen: 'change', data: { screen: 'change', change: change(16, { ticket: { key: 'ABC-12', url: 'https://acme.atlassian.net.evil.example/browse/ABC-12' } }), cursor: null }, cursor: null });
    await click('[data-action="ticket"]');
    expect(evil.openLink).not.toHaveBeenCalled();
    expect(q('[data-fallback]')[0]?.textContent).toContain('evil.example');
  });

  it('Open PR calls openLink; on refusal shows the link as text', async () => {
    const bridge = await start({ screen: 'change', data: { screen: 'change', change: change(16), cursor: null }, cursor: null });
    bridge.openLink.mockResolvedValue(false);
    await click('[data-action="pr"]');
    expect(bridge.openLink).toHaveBeenCalledWith(`https://github.com/${REPO}/pull/16`);
    expect(q('[data-fallback]')[0]?.textContent).toContain('https://github.com/iAveshh/zforge-trial-pastebin/pull/16');
  });

  it('says live in the header, and paused while the server backs off', async () => {
    await start(board(), [quiet({ paused: true, updatedAt: NOW - 3 * MIN })]);
    expect(q('[data-updated]')[0]?.textContent).toBe('live · updated 2m ago');
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('[data-updated]')[0]?.textContent).toBe('paused · updated 3m ago');
  });

  it('shows the error line without hiding the content', async () => {
    await start(board(), [quiet({ error: 'GitHub said 403: no access to deployments' })]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('[data-error]')[0]?.textContent).toContain('no access to deployments');
    expect(q('.kpi').length).toBe(5);
  });

  it('a failing poll shows a line and keeps polling', async () => {
    const bridge = await start(board());
    bridge.poll.mockRejectedValueOnce(new Error('host gone'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('[data-error]').length).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.poll).toHaveBeenCalledTimes(2);
    expect(q('[data-error]').length).toBe(0);
  });

  it('the waiting time ticks each minute without re-rendering the card', async () => {
    let renderCount = 0;
    const prev = options.diffed;
    options.diffed = (vnode) => {
      if ((vnode.type as unknown) === ChangeCard) renderCount++;
      prev?.(vnode);
    };
    try {
      // The first poll (cursor null) repeats the same change; equal content must not re-render the card.
      await start({ screen: 'change', data: { screen: 'change', change: change(16), cursor: null }, cursor: null }, [quiet({ changed: [change(16)] })]);
      expect(q('[data-waiting]')[0]?.textContent).toBe('12m');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(q('[data-waiting]')[0]?.textContent).toBe('13m');
      expect(renderCount).toBe(1);
    } finally {
      options.diffed = prev;
    }
  });

  it('follows the host theme', async () => {
    const bridge = await start(board());
    expect(document.documentElement.dataset['theme']).toBe('dark');
    bridge.setTheme('light');
    expect(document.documentElement.dataset['theme']).toBe('light');
  });

  it('long titles are truncated with the full title on hover', async () => {
    const long = 'A very long change title '.repeat(8);
    await start({ screen: 'change', data: { screen: 'change', change: change(16, { title: long }), cursor: null }, cursor: null });
    expect(q('[data-card] [title]').some((e) => e.getAttribute('title') === long)).toBe(true);
  });

  it('reads the first tool result; a text-only answer becomes the error screen', () => {
    expect(initialFrom({ structuredContent: { screen: 'overview', snapshot: {}, cursor: 4 } })).toEqual({ screen: 'overview', data: { screen: 'overview', snapshot: {}, cursor: 4 }, cursor: 4 });
    expect(initialFrom({ structuredContent: { screen: 'change', change: {}, cursor: null } }).cursor).toBeNull();
    expect(initialFrom({ content: [{ type: 'text', text: 'Bad credentials' }] })).toEqual({ screen: 'error', data: 'Bad credentials', cursor: null });
  });

  it('a text-only first answer shows its line, then the board once a poll brings figures', async () => {
    await start({ screen: 'error', data: 'Cannot reach GitHub right now; updates are paused and will retry.', cursor: null }, [
      quiet({ changed: snapshot().open, health: health() }),
    ]);
    expect(q('[data-error]')[0]?.textContent).toContain('Cannot reach GitHub');
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('.kpi').length).toBe(5);
    expect(text()).toContain(REPO);
    expect(q('[data-error]').length).toBe(0);
  });

  it('link buttons refuse anything but https://github.com/ and show the link as text', async () => {
    const bridge = await start(changeScreen(change(16, { url: 'javascript:alert(1)//github.com/x/y/pull/16' })));
    await click('[data-action="pr"]');
    await click('[data-action="diff"]');
    expect(bridge.openLink).not.toHaveBeenCalled();
    expect(q('[data-fallback]')[0]?.textContent).toContain('javascript:alert(1)//github.com/x/y/pull/16/files');
    expect(q('[data-action="evidence"]').length).toBe(0);
  });

  it('the evidence link encodes the branch per path segment', async () => {
    const bridge = await start(changeScreen(change(16, { branch: 'zforge/issue 16#a?b' })));
    await click('[data-action="evidence"]');
    expect(bridge.openLink).toHaveBeenCalledWith(`https://github.com/${REPO}/tree/zforge/issue%2016%23a%3Fb/zforge-evidence/issue-16`);
  });

  it('a failed first answer shows a calm one-line error instead of loading forever', async () => {
    const bridge = fakeBridge(board());
    bridge.initial = () => Promise.reject(new Error('host gone'));
    unmount = mount(root, bridge);
    await flush();
    expect(text()).not.toContain('Loading');
    expect(q('[data-error]')[0]?.textContent).toBe('Could not load the zforge status.');
  });

  it('no first answer within 10 s shows the same error', async () => {
    const bridge = fakeBridge(board());
    bridge.initial = () => new Promise<Initial>(() => undefined);
    unmount = mount(root, bridge);
    await vi.advanceTimersByTimeAsync(9999);
    expect(text()).toContain('Loading');
    await vi.advanceTimersByTimeAsync(1);
    expect(text()).not.toContain('Loading');
    expect(q('[data-error]')[0]?.textContent).toBe('Could not load the zforge status.');
  });

  it('polling stops after unmount', async () => {
    const bridge = await start(board());
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.poll).toHaveBeenCalledTimes(1);
    unmount?.();
    unmount = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bridge.poll).toHaveBeenCalledTimes(1);
  });

  it('a link request that throws shows the link as text', async () => {
    const bridge = await start(changeScreen(change(16)));
    bridge.openLink.mockRejectedValue(new Error('no host'));
    await click('[data-action="diff"]');
    expect(q('[data-fallback]')[0]?.textContent).toContain(`https://github.com/${REPO}/pull/16/files`);
  });

  it('a first-answer request that throws at once shows the error at once', async () => {
    const bridge = fakeBridge(board());
    bridge.initial = () => {
      throw new Error('no host');
    };
    unmount = mount(root, bridge);
    await flush();
    expect(q('[data-error]')[0]?.textContent).toBe('Could not load the zforge status.');
  });

  it('an unreadable first answer that throws while read shows the error at once', async () => {
    const bridge = fakeBridge({ screen: 'overview', data: { screen: 'overview', snapshot: { open: [], health: { attention: null } } }, cursor: 1 } as Initial);
    bridge.initial = async () => {
      const bad = { screen: 'overview', cursor: 1 } as Initial;
      Object.defineProperty(bad, 'data', { get: () => { throw new Error('boom'); } });
      return bad;
    };
    unmount = mount(root, bridge);
    await flush();
    expect(q('[data-error]')[0]?.textContent).toBe('Could not load the zforge status.');
  });
  it('elapsed: null for a missing or unparsable time, never negative', () => {
    expect(elapsed(null, NOW)).toBeNull();
    expect(elapsed('not a time', NOW)).toBeNull();
    expect(elapsed(iso(-30_000), NOW)).toBe(0);
    expect(elapsed(iso(90_000), NOW)).toBe(90_000);
  });

  it('toastsFrom: a stage done with its tests, waiting on you, failed, merged', () => {
    const building = change(20, { status: 'agent', stage: 'build', waitingSince: null });
    const prev = new Map([[20, building], [21, change(21, { status: 'agent', stage: 'verify', waitingSince: null })], [22, change(22)]]);
    const yes = () => true;
    expect(toastsFrom(prev, [change(20, { status: 'agent', stage: 'verify', waitingSince: null, tests: 'passed' })], [], yes)).toEqual(['#20 build done · tests passed']);
    expect(toastsFrom(prev, [change(20, { status: 'agent', stage: 'verify', waitingSince: null, tests: 'failed' })], [], yes)).toEqual(['#20 build done · tests failed']);
    expect(toastsFrom(prev, [change(20, { status: 'agent', stage: 'verify', waitingSince: null, tests: 'unknown' })], [], yes)).toEqual(['#20 build done']);
    expect(toastsFrom(prev, [change(21, { status: 'agent', stage: 'deploy', waitingSince: null })], [], yes)).toEqual(['#21 verify done']);
    // Verify done and now waiting on a deploy approval: yours, or not.
    expect(toastsFrom(prev, [change(21)], [], yes)).toEqual(['#21 verify done', '#21 waiting on you']);
    expect(toastsFrom(prev, [change(21)], [], () => false)).toEqual(['#21 verify done']);
    expect(toastsFrom(prev, [change(20, { status: 'failed', stage: 'build', waitingSince: null })], [], yes)).toEqual(['#20 failed']);
    expect(toastsFrom(prev, [], [22], yes, (pr) => pr === 22)).toEqual(['#22 merged']);
    // A removed change the figures do not list as merged was closed without merging.
    expect(toastsFrom(prev, [], [22], yes, () => false)).toEqual(['#22 closed']);
    // Nothing new, a change not seen before, or a removed one never seen: no toast.
    expect(toastsFrom(prev, [building, change(30)], [31], yes)).toEqual([]);
  });

  it('the board knows your changes: one you opened that starts waiting says so', async () => {
    // #18 (opened by me, the viewer) moves from build to waiting on a deploy approval.
    await start(board(), [quiet({ changed: [change(18)] })]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('.toast').map((e) => e.textContent)).toEqual(['#18 build done · tests passed']);
    await vi.advanceTimersByTimeAsync(2500);
    expect(q('.toast').map((e) => e.textContent)).toEqual(['#18 waiting on you']);
  });

  it('25 open changes all render, and a toast does not take room in the card', async () => {
    const list = Array.from({ length: 25 }, (_, i) => ({ v: change(100 + i, { status: 'agent', stage: 'build', waitingSince: null }) }));
    await start(inFlight(list), [quiet({ changed: [change(100, { status: 'failed', stage: 'build', waitingSince: null })] })]);
    expect(q('.chip')).toHaveLength(25);
    const app = q('.app')[0]!;
    const flow = () => [...app.children].filter((c) => !c.matches('.toast')).map((c) => c.className);
    const before = flow();
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('.toast').map((e) => e.textContent)).toEqual(['#100 failed']);
    expect(q('.chip')).toHaveLength(25);
    expect(flow()).toEqual(before);
    // The toast sits over the card's top-right corner, out of the flow, so the card keeps its height.
    const css = readFileSync(join(process.cwd(), 'src/status-app/view/theme.css'), 'utf8');
    expect(css).toMatch(/\.app\s*\{[^}]*position:\s*relative/);
    expect(css).toMatch(/\.toast\s*\{[^}]*position:\s*absolute/);
  });
  it('in flight: a review reaching a reviewer is theirs ("waiting on you"); once it leaves review it is not', async () => {
    // #40 is someone else's ticket; the viewer is one of the repository's reviewers.
    const v = change(40, { status: 'agent', stage: 'verify', waitingSince: null, issueAuthor: 'sam' });
    await start(inFlight([{ v, mine: false }], ['me']), [
      quiet({ changed: [change(40, { stage: 'await-review', issueAuthor: 'sam' })] }),
      quiet({ changed: [change(40, { stage: 'await-deploy-approval', issueAuthor: 'sam' })] }),
    ]);
    expect(q('.hd [data-pill="waiting"]')[0]?.textContent).toBe('0 waiting on you');
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('.toast').map((e) => e.textContent)).toEqual(['#40 waiting on you']);
    expect(q('.hd [data-pill="waiting"]')[0]?.textContent).toBe('1 waiting on you');
    expect(q('[data-pr="40"] [data-mine]')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('.hd [data-pill="waiting"]')[0]?.textContent).toBe('0 waiting on you');
    expect(q('[data-pr="40"] [data-mine]')).toHaveLength(0);
  });

  it('in flight: the chips re-sort as changes move: one on your ticket that starts waiting on a spec approval goes to the top', async () => {
    const working = change(60, { status: 'agent', stage: 'build', waitingSince: null, issueAuthor: 'sam', current: { kind: 'agent-ci', since: iso(50 * MIN) } });
    const other = change(61, { issueAuthor: 'sam' });
    const yours = change(62, { status: 'agent', stage: 'draft-spec', waitingSince: null, current: { kind: 'agent-ci', since: iso(5 * MIN) } });
    await start(inFlight([{ v: other }, { v: working }, { v: yours, mine: true }]), [
      quiet({ changed: [change(62, { stage: 'await-spec-approval', waitingSince: iso(0), current: { kind: 'waiting', since: iso(0) } })] }),
    ]);
    const order = () => q('[data-chips] > li').map((e) => e.dataset['pr']);
    expect(order()).toEqual(['61', '60', '62']);
    await vi.advanceTimersByTimeAsync(5000);
    expect(order()).toEqual(['62', '61', '60']);
  });

  it('waiting: the chips follow the waiting order, yours first, then the longest wait', async () => {
    const a = change(70, { issueAuthor: 'sam', waitingSince: iso(60 * MIN) });
    const b = change(71, { issueAuthor: 'sam', waitingSince: iso(10 * MIN) });
    await start(waiting([{ ...b, mine: false }, { ...a, mine: false }]), [quiet({ changed: [change(72, { waitingSince: iso(1 * MIN) })] })]);
    const order = () => q('[data-chips] > li').map((e) => e.dataset['pr']);
    expect(order()).toEqual(['70', '71']);
    await vi.advanceTimersByTimeAsync(5000);
    expect(order()).toEqual(['72', '70', '71']);
  });

  it('a removed change toasts "merged" only when the figures list it as merged', async () => {
    const h = health();
    await start(board(h), [
      quiet({ removed: [21], health: { ...h, recent: [{ pr: 21, title: 'Change 21', leadMs: 3600_000 }, ...h.recent] } }),
      quiet({ removed: [15] }),
    ]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('.toast').map((e) => e.textContent)).toEqual(['#21 merged']);
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('.toast').map((e) => e.textContent)).toEqual(['#15 closed']);
  });

  it('a burst of toasts keeps the one on screen and only the newest three behind it', async () => {
    const list = Array.from({ length: 6 }, (_, i) => ({ v: change(50 + i, { status: 'agent', stage: 'build', waitingSince: null }) }));
    await start(inFlight(list), [quiet({ changed: list.map(({ v }) => ({ ...v, status: 'failed' as const, current: { kind: 'failed' as const, since: iso(0) } })) })]);
    await vi.advanceTimersByTimeAsync(5000);
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      seen.push(...q('.toast').map((e) => e.textContent ?? ''));
      await vi.advanceTimersByTimeAsync(2500);
    }
    expect(seen).toEqual(['#52 failed', '#53 failed', '#54 failed', '#55 failed']);
  });

});

describe('applyPoll repository name', () => {
  it('takes the name each poll sends, so the header follows a rename', () => {
    const m = applyPoll(fromInitial(board()), quiet({ repo: 'o/renamed' }), false);
    expect(m.repo).toBe('o/renamed');
  });
});

describe('applyPoll review text', () => {
  const text = (title: string) => ({ findings: { h1: { id: 'h1', title, body: 'b' } }, comments: [] });
  it('keeps each change\'s text from the poll that last sent it, and drops it when the change goes or comes without any', () => {
    let m = applyPoll(fromInitial(board()), quiet({ changed: [change(15), change(17)], reviewText: { 15: text('a'), 17: text('c') } }), true);
    expect([...m.reviewText.keys()].sort()).toEqual([15, 17]);
    m = applyPoll(m, quiet({ changed: [change(18)] }), false);
    expect(m.reviewText.get(15)).toEqual(text('a'));
    m = applyPoll(m, quiet({ changed: [change(15)], reviewText: { 15: text('b') }, removed: [17] }), false);
    expect(m.reviewText.get(15)).toEqual(text('b'));
    expect(m.reviewText.has(17)).toBe(false);
    m = applyPoll(m, quiet({ changed: [change(15)] }), false);
    expect(m.reviewText.has(15)).toBe(false);
  });
});

describe('AI review on the cards', () => {
  const reviewing = (pr: number) =>
    aiChange(pr, { stage: 'ai-review', status: 'agent', waitingSince: null, current: { kind: 'ai-review', since: iso(MIN) }, review: review(pr, { counts: { high: 1, medium: 0, low: 0, decision: 0 }, round: 1 }) });
  const person = (id: number, body: string, findingKey?: string) =>
    ({ id, author: 'sam', at: iso(MIN), body, kind: 'person' as const, url: prUrl(33, `c${id}`), ...(findingKey === undefined ? {} : { findingKey }) });
  const panelItems = () => q('[data-comments] [data-item]').map((e) => e.dataset['item']);

  it('the chip shows ◆1 H0 M1 L1, the status and the review stage in six segments', async () => {
    await start(inFlight([{ v: aiChange(33), mine: true }]));
    expect(q('[data-pr="33"] [data-sev-badges]')[0]?.textContent).toBe('◆1 H0 M1 L1');
    expect(q('[data-pr="33"] [data-sev="H"]')[0]?.hasAttribute('data-zero')).toBe(true);
    expect(q('[data-pr="33"] [data-status]')[0]?.textContent).toMatch(/^waiting on your decision · 5m00s$/);
    expect(q('[data-pr="33"] .sg')).toHaveLength(6);
    expect(q('[data-pr="33"] .chip')[0]?.dataset['tone']).toBe('o');
    expect(q('.hd [data-pill="decision"]')[0]?.textContent).toBe('1 decision for you');
  });

  it('with the reviewer off, a chip has no badges, pills or panel', async () => {
    await start(inFlight([{ v: change(15), mine: true }]), [quiet({ changed: [change(15)], reviewText: { 15: reviewText() } })]);
    await vi.advanceTimersByTimeAsync(5000);
    await click('[data-pr="15"] .chip');
    expect(q('[data-sev-badges]')).toHaveLength(0);
    expect(q('[data-comments]')).toHaveLength(0);
    expect(q('[data-pill="review"], [data-pill="decision"]')).toHaveLength(0);
  });

  it('in review: purple, "review · round n"; AI approved when green', async () => {
    const green = aiChange(31, { stage: 'await-review', current: { kind: 'waiting', since: iso(2 * MIN) }, review: review(31, { green: true, counts: { high: 0, medium: 0, low: 0, decision: 0 } }) });
    await start(inFlight([{ v: reviewing(32) }, { v: green }]));
    expect(q('[data-pr="32"] [data-status]')[0]?.textContent).toMatch(/^review · round 2 · 1m00s$/);
    expect(q('[data-pr="32"] .chip')[0]?.dataset['tone']).toBe('p');
    expect(q('[data-pr="32"] .spin')[0]?.dataset['tone']).toBe('p');
    expect(q('[data-pr="31"] [data-status]')[0]?.textContent).toMatch(/^AI approved · waiting on you/);
    expect(q('[data-pr="31"] [data-status]')[0]?.hasAttribute('data-green')).toBe(true);
    expect(q('.hd [data-pill="review"]')[0]?.textContent).toBe('1 in review');
  });

  it('clicking a chip opens its comments, decisions first; clicking another switches to that change', async () => {
    const other = aiChange(31, { stage: 'ai-fix', status: 'agent', current: { kind: 'agent-ci', since: iso(MIN) }, review: review(31, { items: [{ key: 'x1', severity: 'low', file: 'a.ts', state: 'open', round: 1 }] }) });
    await start(inFlight([{ v: aiChange(33), mine: true }, { v: other }]), [
      quiet({ changed: [aiChange(33), other], reviewText: { 33: reviewText(), 31: { findings: { x1: { id: 'x1', title: 'Rename it', body: '' } }, comments: [] } } }),
    ]);
    await vi.advanceTimersByTimeAsync(5000);
    await click('[data-pr="33"] .chip');
    expect(q('[data-comments]').map((e) => e.dataset['comments'])).toEqual(['33']);
    expect(panelItems()).toEqual(['d1', 'm1', 'l1', 'h1']);
    const d1 = q('[data-item="d1"]')[0]!;
    expect(d1.querySelector('.tag')?.textContent).toBe('◆ DECISION');
    expect(d1.querySelector('.loc')?.textContent).toBe('worker/index.ts:42');
    expect(d1.querySelector('.state')?.textContent).toBe('waiting on you');
    expect(d1.querySelector('.body')?.textContent).toBe('Expiry limit: spec says 30 days, config allows 90');
    expect(q('[data-item="h1"] .state')[0]?.textContent).toBe('fixed');
    expect(q('[data-comments]')[0]?.textContent).toContain('e2e 3/4');
    await click('[data-pr="31"] .chip');
    expect(q('[data-comments]').map((e) => e.dataset['comments'])).toEqual(['31']);
    expect(panelItems()).toEqual(['x1']);
    expect(q('[data-item="x1"] .loc')[0]?.textContent).toBe('a.ts');
    expect(q('[data-item="x1"] [data-action="reply"]')).toHaveLength(0); // no comment link known
  });

  it('a board row selects its comments panel too', async () => {
    await start(board(health(), { open: [...snapshot().open, aiChange(33)] }), [quiet({ changed: [aiChange(33)], reviewText: { 33: reviewText() } })]);
    await vi.advanceTimersByTimeAsync(5000);
    await click('[data-rows] li[data-pr="33"] .row');
    expect(q('[data-rows] li[data-pr="33"] [data-comments="33"]')).toHaveLength(1);
    expect(q('[data-rows] li[data-pr="33"] [data-sev-badges]')[0]?.textContent).toBe('◆1 M1 L1');
    await click('[data-rows] li[data-pr="20"] .row');
    expect(q('[data-comments]')).toHaveLength(0); // #20's repository has the reviewer off
  });

  it('"Reply on GitHub" opens the item\'s comment through the open-link bridge', async () => {
    const bridge = await start(inFlight([{ v: aiChange(33), mine: true }]));
    await click('[data-pr="33"] .chip');
    await click('[data-item="d1"] [data-action="reply"]');
    expect(bridge.openLink).toHaveBeenLastCalledWith(prUrl(33, 'd1'));
    await click('[data-item="m1"] [data-action="reply"]');
    expect(bridge.openLink).toHaveBeenLastCalledWith(prUrl(33, 'm1'));
    expect(q('[data-fallback]')).toHaveLength(0);
  });

  it('comment and finding text render as text only; a person\'s answer to a decided decision says guidance was sent', async () => {
    const decided = aiChange(33, { stage: 'ai-fix', status: 'agent', current: { kind: 'agent-ci', since: iso(MIN) },
      review: review(33, { counts: { high: 0, medium: 1, low: 1, decision: 0 }, items: review(33).items.map((i) => (i.key === 'd1' ? { ...i, state: 'decided' as const } : i)) }) });
    const text = reviewText([person(7, '<b>x</b>', 'd1'), person(8, '<img src=x onerror=alert(1)>')]);
    text.findings['m1'] = { id: 'm1', title: '<i>t</i>', body: '' };
    await start(inFlight([{ v: decided, mine: true }]), [quiet({ changed: [decided], reviewText: { 33: text } })]);
    await vi.advanceTimersByTimeAsync(5000);
    await click('[data-pr="33"] .chip');
    const panel = q('[data-comments="33"]')[0]!;
    expect(panel.querySelector('b, i:not(.sv), img')).toBeNull();
    expect(panel.textContent).toContain('<b>x</b>');
    expect(panel.textContent).toContain('<i>t</i>');
    const answer = q('[data-item="d1"] [data-person]')[0];
    expect(answer?.textContent).toContain('sam');
    expect(answer?.textContent).toContain('→ guidance sent to the builder');
    // A comment on no finding comes last, with its own reply button, and no guidance claim.
    const loose = q('[data-comment="8"]')[0];
    expect(loose?.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(loose?.textContent).not.toContain('guidance');
    expect(panel.textContent).toContain('comments (6)');
  });

  it('the board shows the "Decision needed" strip only with a decision waiting, and the avg rounds figure', async () => {
    await start(board(health({ avgReviewRounds: 2.3 }), { open: [...snapshot().open, aiChange(33)] }), [
      quiet(), // the poll that comes at once
      quiet({ changed: [aiChange(33)], reviewText: { 33: reviewText() } }),
      quiet({ changed: [aiChange(33, { stage: 'ai-fix', status: 'agent', current: { kind: 'agent-ci', since: iso(0) }, review: review(33, { counts: { high: 0, medium: 1, low: 1, decision: 0 } }) })] }),
    ]);
    const strip = () => q('[data-decisions] [data-decision]');
    expect(strip().map((e) => e.dataset['decision'])).toEqual(['33']);
    expect(strip()[0]?.textContent).toContain('Decision needed');
    // Until the question's text arrives, the change's title stands for it.
    expect(strip()[0]?.textContent).toContain('on #33 · Change 33');
    expect(strip()[0]?.textContent).toContain('asked of @me');
    expect(strip()[0]?.textContent).toContain('answer with /decide');
    await vi.advanceTimersByTimeAsync(5000);
    expect(strip()[0]?.textContent).toContain('Expiry limit: spec says 30 days, config allows 90');
    expect(counts().slice(1, 4)).toEqual(['2 waiting on people', '0 in review', '1 waiting on a decision']);
    expect(q('[data-rows] li[data-pr="33"]')[0]?.dataset['tone']).toBe('o');
    expect(q('.kpi').map((e) => e.dataset['tile'])).toEqual(['merged', 'lead', 'waiting', 'clean', 'spend', 'rounds']);
    expect(q('[data-tile="rounds"] .kpi-n')[0]?.textContent).toBe('Review rounds');
    expect(q('[data-tile="rounds"] [data-value]')[0]?.textContent).toBe('2.3');
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('[data-decisions]')).toHaveLength(0);
  });

  it('the strip\'s reply opens the decision\'s comment; with the reviewer off there is no strip', async () => {
    const bridge = await start(board(health(), { open: [aiChange(33)] }));
    await click('[data-decisions] [data-action="reply"]');
    expect(bridge.openLink).toHaveBeenLastCalledWith(prUrl(33, 'd1'));
    unmount?.();
    await start(board());
    expect(q('[data-decisions]')).toHaveLength(0);
    expect(q('.kpi')).toHaveLength(5);
    expect(q('[data-tile="rounds"]')).toHaveLength(0);
  });

  it('the change card has a review segment with the reviewer on, and the comments panel under it', async () => {
    await start(changeScreen(aiChange(33)), [quiet({ cursor: 3, changed: [aiChange(33)], reviewText: { 33: reviewText() } })]);
    expect(q('[data-seg]').map((e) => `${e.dataset['seg']}:${e.dataset['state']}`)).toEqual(['spec:done', 'plan:done', 'build:done', 'verify:done', 'review:decide', 'deploy:todo']);
    expect(q('[data-badge]')[0]?.textContent).toBe('DECISION');
    expect(q('[data-ai-review]')[0]?.textContent).toContain('round 2');
    await vi.advanceTimersByTimeAsync(5000);
    expect(panelItems()).toEqual(['d1', 'm1', 'l1', 'h1']);
    unmount?.();
    await start(changeScreen(reviewing(34)));
    expect(q('[data-seg]').map((e) => `${e.dataset['seg']}:${e.dataset['state']}`)).toEqual(['spec:done', 'plan:done', 'build:done', 'verify:done', 'review:review', 'deploy:todo']);
    expect(q('[data-badge]')[0]?.textContent).toBe('AGENT · REVIEW');
  });

  it('an open chip is marked data-ai only with the reviewer on (the selected-chip border is scoped to it)', async () => {
    await start(inFlight([{ v: change(15) }, { v: aiChange(33) }]));
    await click('[data-pr="15"] .chip');
    expect(q('[data-pr="15"] .chip')[0]?.getAttribute('aria-expanded')).toBe('true');
    expect(q('[data-pr="15"] .chip')[0]?.hasAttribute('data-ai')).toBe(false);
    await click('[data-pr="33"] .chip');
    expect(q('[data-pr="33"] .chip')[0]?.hasAttribute('data-ai')).toBe(true);
    const css = readFileSync(join(process.cwd(), 'src/status-app/view/theme.css'), 'utf8');
    expect(css).not.toMatch(/\.chip\[aria-expanded="true"\]/);
    expect(css).toMatch(/\.chip\[data-ai\]\[aria-expanded="true"\]/);
  });

  it('while the reviewer runs, the panel and the card show the last round and the running one', async () => {
    await start(changeScreen(reviewing(34)), [quiet({ cursor: 3, changed: [reviewing(34)], reviewText: { 34: reviewText() } })]);
    expect(q('[data-ai-review]')[0]?.textContent).toContain('round 1 · round 2 running');
    expect(q('[data-rounds]')[0]?.textContent).toBe(' · round 1 · round 2 running');
    unmount?.();
    await start(inFlight([{ v: reviewing(34) }]));
    expect(q('[data-pr="34"] [data-status]')[0]?.textContent).toMatch(/^review · round 2/);
    await click('[data-pr="34"] .chip');
    expect(q('[data-comments="34"] [data-rounds]')[0]?.textContent).toBe(' · round 1 · round 2 running');
    unmount?.();
    // A first round running with no record yet, and a finished round with nothing running.
    const first = aiChange(35, { stage: 'ai-review', status: 'agent', waitingSince: null, current: { kind: 'ai-review', since: iso(0) }, review: undefined });
    await start(changeScreen(first));
    expect(q('[data-ai-review]')[0]?.textContent).toBe('round 1 running ');
    unmount?.();
    await start(changeScreen(aiChange(33)));
    expect(q('[data-ai-review]')[0]?.textContent).toContain('round 2');
    expect(q('[data-ai-review]')[0]?.textContent).not.toContain('running');
  });

  it('the review card shows the review level and a not-confirmed finding; with no level it shows neither word', async () => {
    const withLevel = aiChange(33, { review: review(33, { level: 'max', items: [{ key: 'x1', severity: 'high', file: 'a.ts', state: 'not-confirmed', round: 2 }] }) });
    await start(changeScreen(withLevel), [quiet({ cursor: 3, changed: [withLevel], reviewText: { 33: reviewText() } })]);
    expect(q('[data-comments] [data-level]')[0]?.textContent).toBe(' · level max');
    expect(q('[data-comments] [data-item="x1"] .state')[0]?.textContent).toBe('not confirmed');
    unmount?.();
    await start(changeScreen(aiChange(33)), [quiet({ cursor: 3, changed: [aiChange(33)], reviewText: { 33: reviewText() } })]);
    expect(q('[data-comments] [data-level]')).toHaveLength(0);
    expect(q('[data-comments]')[0]?.textContent).not.toContain('level');
  });

  it('toastsFrom: a review round, waiting on your decision, decided, AI approved', () => {
    const was = reviewing(33);
    const prev = new Map([[33, was]]);
    const yes = () => true;
    const r2 = aiChange(33, { stage: 'ai-fix', status: 'agent', current: { kind: 'agent-ci', since: iso(0) } });
    expect(toastsFrom(prev, [r2], [], yes)).toEqual(['#33 review r2: 0 high, 1 medium, 1 low']);
    expect(toastsFrom(new Map([[33, r2]]), [aiChange(33)], [], yes)).toEqual(['#33 waiting on your decision']);
    expect(toastsFrom(new Map([[33, r2]]), [aiChange(33)], [], () => false)).toEqual([]);
    const decided = aiChange(33, { stage: 'ai-fix', status: 'agent', current: { kind: 'agent-ci', since: iso(0) },
      review: review(33, { items: review(33).items.map((i) => (i.key === 'd1' ? { ...i, state: 'decided' as const } : i)) }) });
    expect(toastsFrom(new Map([[33, aiChange(33)]]), [decided], [], yes, () => false, (pr, id) => (pr === 33 && id === 'd1' ? 'iAveshh' : null))).toEqual(['iAveshh decided on #33']);
    // Decided toasts for every change, yours or not (team visibility).
    expect(toastsFrom(new Map([[33, aiChange(33)]]), [decided], [], () => false, () => false, () => 'sam')).toEqual(['sam decided on #33']);
    const green = aiChange(33, { stage: 'await-review', current: { kind: 'waiting', since: iso(0) }, review: review(33, { round: 3, green: true, counts: { high: 0, medium: 0, low: 0, decision: 0 }, items: [] }) });
    expect(toastsFrom(new Map([[33, decided]]), [green], [], yes)).toEqual(['#33 review r3: 0 high, 0 medium, 0 low', '#33 AI approved · waiting on you']);
  });

  it('the toasts fire on the poll transitions', async () => {
    const decided = aiChange(33, { stage: 'ai-fix', status: 'agent', current: { kind: 'agent-ci', since: iso(0) },
      review: review(33, { counts: { high: 0, medium: 1, low: 1, decision: 0 }, items: review(33).items.map((i) => (i.key === 'd1' ? { ...i, state: 'decided' as const } : i)) }) });
    await start(inFlight([{ v: reviewing(33), mine: true }]), [
      quiet(), // the poll that comes at once
      quiet({ changed: [aiChange(33)] }),
      quiet({ changed: [decided], reviewText: { 33: reviewText([person(9, 'Keep 90 days', 'd1')]) } }),
    ]);
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(2500);
      seen.push(...q('.toast').map((e) => e.textContent ?? ''));
    }
    expect([...new Set(seen)]).toEqual(['#33 review r2: 0 high, 1 medium, 1 low', '#33 waiting on your decision', 'sam decided on #33']);
  });
});

/** The board's snapshot with spend on two open changes. */
const paid = () =>
  snapshot().open.map((v) =>
    v.pr === 15 ? { ...v, title: 'Block holidays', ...spent(run('draft-spec', 0.14), run('draft-plan', 0.22)) }
    : v.pr === 17 ? { ...v, ...spent(run('build', 1)) }
    : { ...v, costUsd: null, spend: null },
  );
const done = () => [
  mergedChange(9, 1, [run('build', 2), run('verify', 0.5)]),
  mergedChange(8, 3, null),
  mergedChange(7, 10, [run('build', 4)]),
  mergedChange(6, 20, [run('build', 8)]),
];
/** The board with the merged changes already there (the first poll brought them). */
async function spendBoard(open = paid(), merged = done()) {
  const bridge = await start(board(health(), { open }), [quiet({ merged })]);
  await vi.advanceTimersByTimeAsync(5000);
  return bridge;
}
const money = (pr: number) => q(`li[data-pr="${pr}"] [data-money]`)[0]?.textContent;

describe('the board: counts, tabs and theme', () => {
  it('a count filters the changes by its state, and a second click clears it', async () => {
    await start(board());
    await click('[data-pill="waiting"]');
    expect(rows()).toEqual(['21', '15']);
    expect(q('[data-pill="waiting"]')[0]?.getAttribute('aria-pressed')).toBe('true');
    await click('[data-pill="failed"]');
    expect(rows()).toEqual(['17']);
    await click('[data-pill="working"]');
    expect(rows()).toEqual(['20', '18', '19']);
    await click('[data-pill="working"]');
    expect(rows()).toHaveLength(6);
    expect(q('[data-pill="working"]')[0]?.getAttribute('aria-pressed')).toBe('false');
  });

  it('every figure is a button for its drill-down; "By pull request" opens the Spend tab on the same changes', async () => {
    await start(board());
    expect(q('.kpi').every((e) => e.tagName === 'BUTTON')).toBe(true);
    await click('[data-action="spend"]');
    expect(q('[data-tab="spend"]')[0]?.getAttribute('aria-selected')).toBe('true');
    // The same changes as the figure clicked: merged, 14 days.
    expect(q('[data-scope][aria-pressed="true"], [data-days][aria-pressed="true"]').map((e) => e.dataset['scope'] ?? e.dataset['days'])).toEqual(['merged', '14']);
  });

  it('asks for the merged changes while the board is without them, and at once when the Spend tab opens', async () => {
    const bridge = await start(board(), [quiet(), quiet({ cursor: 3, merged: [] })]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.poll).toHaveBeenLastCalledWith(1, { merged: true, reviewText: true });
    await spendTab();
    expect(bridge.poll).toHaveBeenCalledTimes(2);
    expect(bridge.poll).toHaveBeenLastCalledWith(2, { merged: true });
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.poll).toHaveBeenLastCalledWith(3);
    await click('[data-tab="overview"]');
    await spendTab();
    expect(bridge.poll).toHaveBeenCalledTimes(3);
  });

  it('polls at once for the review text only with the AI reviewer on, and asks until a poll succeeds', async () => {
    const plain = await start(board());
    expect(plain.poll).not.toHaveBeenCalled();
    unmount?.();
    const ai = fakeBridge(inFlight([{ v: aiChange(33) }]));
    ai.poll.mockRejectedValueOnce(new Error('down'));
    unmount = mount(root, ai);
    await flush();
    expect(ai.poll.mock.calls).toEqual([[1, { reviewText: true }]]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(ai.poll).toHaveBeenLastCalledWith(1, { reviewText: true });
    await vi.advanceTimersByTimeAsync(5000);
    expect(ai.poll).toHaveBeenLastCalledWith(2);
  });

  it('arrow keys move between the tabs', async () => {
    await start(board());
    const selected = () => q('[role="tab"][aria-selected="true"]')[0]?.dataset['tab'];
    const press = async (key: string) => {
      q('[role="tab"][aria-selected="true"]')[0]!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      await flush();
    };
    expect(selected()).toBe('overview');
    await press('ArrowRight');
    expect(selected()).toBe('spend');
    expect(document.activeElement?.getAttribute('data-tab')).toBe('spend');
    await press('ArrowRight');
    expect(selected()).toBe('overview');
    await press('ArrowLeft');
    expect(selected()).toBe('spend');
    await press('ArrowLeft');
    expect(selected()).toBe('overview');
    expect(q('[role="tab"]').map((t) => t.tabIndex)).toEqual([0, -1]);
  });

  it('a board without open changes still shows the tabs when older merged changes are there', async () => {
    await start(board(health({ merged: 0, mergedPrior: 0, enoughHistory: false }), { open: [] }), [quiet({ merged: [mergedChange(6, 20, [run('build', 8)])] })]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('[role="tab"]')).toHaveLength(2);
  });
});

describe('the overview list', () => {
  it('search, person and sort narrow and order the rows', async () => {
    await start(board(health(), { open: paid() }));
    await type('[data-control="search"]', 'holid', 'input');
    expect(rows()).toEqual(['15']);
    await type('[data-control="search"]', '#21', 'input');
    expect(rows()).toEqual(['21']);
    await type('[data-control="search"]', '', 'input');
    expect(q('[data-control="owner"] option').map((o) => (o as HTMLOptionElement).value)).toEqual(['', 'me', 'priya', 'sam']);
    await type('[data-control="owner"]', 'sam');
    expect(rows()).toEqual(['21']);
    await type('[data-control="owner"]', '');
    await type('[data-control="sort"]', 'spend');
    expect(rows().slice(0, 2)).toEqual(['17', '15']);
    await type('[data-control="sort"]', 'newest');
    expect(rows()).toEqual(['21', '20', '19', '18', '17', '15']);
    for (const c of q('[data-control]')) expect(c.getAttribute('aria-label')).toBeTruthy();
  });

  it('says when nothing matches and clears the filters', async () => {
    await start(board());
    await click('[data-pill="failed"]');
    await type('[data-control="search"]', 'nothing like it', 'input');
    expect(rows()).toEqual([]);
    expect(text()).toContain('Nothing matches.');
    await click('[data-action="clear"]');
    expect(rows()).toHaveLength(6);
    expect((q('[data-control="search"]')[0] as HTMLInputElement).value).toBe('');
    expect(q('[data-pill="failed"]')[0]?.getAttribute('aria-pressed')).toBe('false');
  });

  it('a row shows its dollars and tokens; unknown is said, never $0.00', async () => {
    const open = paid().map((v) => (v.pr === 18 ? { ...v, ...spent(run('build', null, 0, true)) } : v.pr === 20 ? { ...v, ...spent(run('build', 1.4, 0)) } : v));
    await start(board(health(), { open }));
    expect(money(15)).toBe('$0.36200.0k tokens');
    expect(money(20)).toBe('$1.40tokens not recorded');
    expect(money(18)).toBe('unknowntokens not recorded');
    expect(money(19)).toBe('not reported');
    expect(text()).not.toContain('$0.00');
    expect(text()).toContain('Dollars are Claude Code\'s estimate at API prices. On a Claude licence they are not a bill.');
  });

  it('an open row has the stage timeline, tests, review, spend by agent and the links', async () => {
    const bridge = await start(board(health(), { open: paid() }));
    await click('li[data-pr="15"] .row');
    const det = q('li[data-pr="15"]')[0]!;
    expect(det.querySelectorAll('.timeline .tl-row')).toHaveLength(5);
    expect(det.querySelector('[data-tests]')?.textContent).toBe('passed');
    expect(det.querySelector('[data-review]')?.textContent).toBe('no blockers');
    // Spend by agent is behind each stage line.
    await click('li[data-pr="15"] [data-stage-line="plan"]');
    expect([...det.querySelectorAll('[data-agent-row]')].map((r) => r.getAttribute('data-agent-row'))).toEqual(['Plan', 'Total']);
    expect(det.querySelector('[data-stage-total]')?.textContent).toContain('Total $0.36');
    expect([...det.querySelector('[data-agent-row="Plan"]')!.children].map((c) => c.textContent)).toEqual(['Plan1 run · 100.0k tokens', '', '1 run', '100.0k', '0', '0', '$0.22']);
    for (const a of ['pr', 'diff', 'evidence']) await click(`li[data-pr="15"] [data-action="${a}"]`);
    expect(bridge.openLink.mock.calls.map((c) => c[0])).toEqual([
      `https://github.com/${REPO}/pull/15`, `https://github.com/${REPO}/pull/15/files`, `https://github.com/${REPO}/tree/zforge/issue-15/zforge-evidence/issue-15`,
    ]);
  });

  it('a poll keeps the filter, the search text and the open row', async () => {
    await start(board(), [quiet({ changed: [change(15, { title: 'Change 15 renamed' })] })]);
    await click('[data-pill="waiting"]');
    await type('[data-control="search"]', 'change', 'input');
    await click('li[data-pr="15"] .row');
    await vi.advanceTimersByTimeAsync(5000);
    expect((q('[data-control="search"]')[0] as HTMLInputElement).value).toBe('change');
    expect(rows()).toEqual(['21', '15']);
    expect(q('li[data-pr="15"] .timeline')).toHaveLength(1);
    expect(text()).toContain('Change 15 renamed');
  });

  it('a picked person who has no open change any more is dropped', async () => {
    await start(board(), [quiet({ removed: [21] })]);
    await type('[data-control="owner"]', 'sam');
    await vi.advanceTimersByTimeAsync(5000);
    expect((q('[data-control="owner"]')[0] as HTMLSelectElement).value).toBe('');
    expect(rows()).toHaveLength(5);
  });

  it('a chip shows its dollars and opens to the same detail as a row', async () => {
    await start(inFlight([{ v: paid().find((v) => v.pr === 15)! }]));
    expect(money(15)).toBe('$0.36200.0k tokens');
    await click('.chip');
    expect(q('.timeline .tl-row')).toHaveLength(5);
    await click('[data-stage-line="spec"]');
    expect(q('[data-agent-row]').map((r) => r.getAttribute('data-agent-row'))).toEqual(['Spec', 'Total']);
    expect(q('[data-action="pr"]')).toHaveLength(1);
  });

  it('titles stay text', async () => {
    await start(board(health(), { open: [change(15, { title: '<img src=x onerror=alert(1)>' })] }), [quiet({ merged: [mergedChange(9, 1, null, { title: '<b>m</b>' })] })]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(text()).toContain('<img src=x onerror=alert(1)>');
    await spendTab();
    expect(text()).toContain('<b>m</b>');
    expect(q('[data-spend-list] .title b')).toHaveLength(0);
    expect(root.querySelector('img')).toBeNull();
  });
});

describe('the overview', () => {
  const decided = (pr: number, ago: number) => aiChange(pr, { current: { kind: 'waiting-decision', since: iso(ago) } });
  const sections = () => q('[role="tabpanel"] > [data-section]').map((e) => e.dataset['section']);

  it('has everything on the first screen, in this order', async () => {
    await start(board(health({ spend: spent(run('build', 1)).spend }), { open: [...paid(), aiChange(33)] }));
    expect(q('[data-board-head] button[data-pill]')).toHaveLength(5);
    expect(q('[role="tab"]').map((t) => t.textContent)).toEqual(['Board', 'Spend']);
    expect(sections()).toEqual(['figures', 'waits', 'decisions', 'lane', 'flight', 'agents', 'recent', 'dollars']);
    expect(q('[role="tabpanel"] > [data-section] > h2').map((h) => h.parentElement?.dataset['section'])).toEqual(['waits', 'flight', 'agents', 'recent']);
    expect(q('.kpi').map((e) => e.dataset['tile'])).toEqual(['merged', 'lead', 'waiting', 'clean', 'spend', 'rounds']);
    expect(q('[data-section="dollars"]')[0]?.textContent).toBe('Dollars are Claude Code\'s estimate at API prices. On a Claude licence they are not a bill.');
  });

  it('each count filters the list to its state', async () => {
    const reviewing = aiChange(34, { stage: 'ai-review', status: 'agent', waitingSince: null, current: { kind: 'ai-review', since: iso(MIN) } });
    await start(board(health(), { open: [...snapshot().open, aiChange(33), reviewing] }));
    expect(counts()).toEqual(['3 working', '2 waiting on people', '1 in review', '1 waiting on a decision', '1 failed']);
    const listed = async (state: string) => {
      await click(`[data-pill="${state}"]`);
      return rows();
    };
    expect(await listed('decision')).toEqual(['33']);
    expect(await listed('review')).toEqual(['34']);
    expect(await listed('waiting')).toEqual(['21', '15']);
  });

  it('without the AI reviewer there are no decision and review counts, and five lane columns', async () => {
    await start(board());
    expect(q('button[data-pill]').map((e) => e.dataset['pill'])).toEqual(['working', 'waiting', 'failed']);
    expect(q('[data-lane] [data-col]')).toHaveLength(5);
    expect(q('[data-section="decisions"]')).toHaveLength(0);
  });

  it('several decisions each show their question and how long they have waited, live', async () => {
    await start(board(health(), { open: [decided(33, 48 * MIN), decided(36, 5 * MIN)] }), [
      quiet({ changed: [decided(33, 48 * MIN), decided(36, 5 * MIN)], reviewText: { 33: reviewText(), 36: { findings: { d1: { id: 'd1', title: 'Keep the old export?', body: '' } }, comments: [] } } }),
    ]);
    await vi.advanceTimersByTimeAsync(5000);
    const calls = q('[data-decision]');
    expect(calls.map((e) => e.dataset['decision'])).toEqual(['33', '36']);
    expect(calls[0]?.textContent).toContain('Expiry limit: spec says 30 days, config allows 90');
    expect(calls[0]?.textContent).toContain('#33');
    expect(calls[0]?.textContent).toContain('asked of @me');
    expect(calls[0]?.textContent).toContain('waiting 48m05s');
    expect(calls[0]?.textContent).toContain('answer with /decide');
    expect(calls[1]?.textContent).toContain('Keep the old export?');
    expect(calls[1]?.textContent).toContain('waiting 5m05s');
    expect(q('[data-action="all-decisions"]')).toHaveLength(0);
  });

  it('a change with two questions has a call-out for each', async () => {
    const two = review(33, { counts: { high: 0, medium: 0, low: 0, decision: 2 }, items: [
      { key: 'd1', severity: 'decision', file: 'a.ts', state: 'waiting', round: 1, url: prUrl(33, 'd1') },
      { key: 'd2', severity: 'decision', file: 'b.ts', state: 'waiting', round: 1, url: prUrl(33, 'd2') },
    ] });
    await start(board(health(), { open: [aiChange(33, { review: two })] }));
    expect(q('[data-decision]')).toHaveLength(2);
  });

  it('four decisions show three and a button for the rest', async () => {
    await start(board(health(), { open: [33, 34, 35, 36].map((pr, i) => decided(pr, (50 - i) * MIN)) }));
    expect(q('[data-decision]')).toHaveLength(3);
    expect(q('[data-action="all-decisions"]')[0]?.textContent).toBe('Show all 4');
    await click('[data-action="all-decisions"]');
    expect(q('[data-decision]')).toHaveLength(4);
    await click('[data-action="all-decisions"]');
    expect(q('[data-decision]')).toHaveLength(3);
  });

  it('In flight says what the open changes have used', async () => {
    await start(board(health(), { open: paid().filter((v) => v.pr === 15 || v.pr === 17) }));
    expect(q('[data-section="flight"] h2')[0]?.textContent).toBe('In flight 2$1.36 so far');
    unmount?.();
    await start(board(health(), { open: paid() }));
    expect(q('[data-flight-total]')[0]?.textContent).toBe('$1.36+ so far');
    unmount?.();
    await start(board(health(), { open: [change(15, { costUsd: null, spend: null })] }));
    expect(q('[data-flight-total]')[0]?.textContent).toBe('spend not reported');
  });

  it('spend by agent covers the last 14 days, and "By pull request" opens the Spend tab', async () => {
    await start(board(health({ spend: spent(run('build', 2), run('verify', 0.5)).spend })));
    expect(q('[data-agents-14] [data-agent-row]').map((r) => r.getAttribute('data-agent-row'))).toEqual(['Build', 'Verify', 'Total']);
    expect(q('[data-agents-14] button[data-agent]')).toHaveLength(0);
    await click('[data-action="spend"]');
    expect(q('[data-tab="spend"]')[0]?.getAttribute('aria-selected')).toBe('true');
  });

  it('recently merged adds dollars from the merged changes once they are there', async () => {
    await start(board(), [quiet({ merged: [mergedChange(12, 1, [run('build', 2)]), mergedChange(11, 2, null)] })]);
    expect(q('[data-recent] [data-money]')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('[data-recent] [data-pr="12"]')[0]?.textContent).toBe('#12 · 1d 2h · $2.00');
    expect(q('[data-recent] [data-pr="11"]')[0]?.textContent).toBe('#11 · 5h · not reported');
  });

  /** Ten merges in the last 7 days (#110 newest), of which the figures carry the eight newest; #90 is older. */
  const many = () => {
    const merged = [...Array.from({ length: 10 }, (_, i) => mergedChange(110 - i, i / 2, [run('build', 1)])), mergedChange(90, 9, null)];
    const recent = merged.slice(0, 8).map((m) => ({ pr: m.pr, title: m.title, leadMs: m.leadMs }));
    return { merged, h: health({ recent, recentTotal: 10 }) };
  };
  const chips = () => q('[data-recent] [data-pr]').map((e) => e.dataset['pr']);
  const EIGHT = ['110', '109', '108', '107', '106', '105', '104', '103'];
  const heading = () => q('[data-recent] h2')[0]?.textContent;
  const showAll = () => q('[data-action="all-recent"]')[0]!;

  it('recently merged says when it shows only the newest, and "Show all" lists the rest once they arrive', async () => {
    const { merged, h } = many();
    const bridge = await start(board(h), [quiet({ merged })]);
    expect(heading()).toBe('Recently merged · 8 newest of 10 in the last 7 daysShow all 10');
    expect(showAll().getAttribute('aria-expanded')).toBe('false');
    expect(chips()).toEqual(EIGHT);
    await click('[data-action="all-recent"]');
    await flush();
    expect(bridge.poll).toHaveBeenCalledWith(1, expect.objectContaining({ merged: true }));
    expect(chips()).toEqual([...EIGHT, '102', '101']);
    expect(heading()).toBe('Recently merged · all 10 in the last 7 daysShow fewer');
    expect(showAll().getAttribute('aria-expanded')).toBe('true');
    await click('[data-recent] [data-pr="101"]');
    expect(q('[data-recent] [data-merged-detail="101"]')).toHaveLength(1);
    await click('[data-action="all-recent"]');
    expect(chips()).toEqual(EIGHT);
    expect(q('[data-recent] [data-merged-detail]')).toHaveLength(0);
  });

  it('recently merged keeps "Show all" open across a poll, and says so while the merged changes load', async () => {
    const { merged, h } = many();
    const newer = [mergedChange(111, 0, [run('build', 1)]), ...merged];
    const later = health({ recent: newer.slice(0, 8).map((m) => ({ pr: m.pr, title: m.title, leadMs: m.leadMs })), recentTotal: 11 });
    await start(board(h), [quiet(), quiet({ merged }), quiet({ health: later, merged: newer })]);
    await click('[data-action="all-recent"]');
    expect(chips()).toEqual(EIGHT);
    expect(q('[data-recent] .note')[0]?.textContent).toBe('Loading merged changes…');
    await vi.advanceTimersByTimeAsync(5000);
    expect(chips()).toHaveLength(10);
    expect(q('[data-recent] .note')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(chips()).toHaveLength(11);
    expect(heading()).toBe('Recently merged · all 11 in the last 7 daysShow fewer');
  });

  it('recently merged with nothing left out has the plain heading and no "Show all"', async () => {
    await start(board());
    expect(heading()).toBe('Recently merged · last 7 days');
    expect(q('[data-action="all-recent"]')).toHaveLength(0);
  });

  it('a poll keeps the stage filter and the open row', async () => {
    await start(board(), [quiet({ changed: [change(17, { status: 'failed', stage: 'build', waitingSince: null, title: 'Change 17 renamed' })] })]);
    await click('[data-stage="build"]');
    await click('li[data-pr="17"] .row');
    await vi.advanceTimersByTimeAsync(5000);
    expect(rows()).toEqual(['17', '18']);
    expect(q('[data-stage="build"]')[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(q('li[data-pr="17"] .timeline')).toHaveLength(1);
    expect(text()).toContain('Change 17 renamed');
  });

  it('without the 14-day figures the lane and rows show, with one loading line', async () => {
    await start(inFlight(snapshot().open.map((v) => ({ v }))));
    await click('[data-action="board"]');
    expect(q('[data-lane] [data-col]')).toHaveLength(5);
    expect(rows()).toHaveLength(6);
    expect(text().match(/Loading/g)).toHaveLength(1);
    expect(sections()).toEqual(['figures', 'lane', 'flight', 'dollars']);
  });
});

describe('the Spend tab', () => {
  const list = () => prsIn('[data-spend-list]');
  const total = () => q('[data-spend-total]')[0]?.textContent ?? '';
  const agents = () => q('[data-agent]').map((e) => e.dataset['agent']);

  it('totals by scope and period, with tokens, the average and the billing words', async () => {
    await spendBoard(paid().filter((v) => v.pr === 15 || v.pr === 17));
    await spendTab();
    expect(total()).toContain('$7.86+');
    // 7.86 over the 4 changes with a figure.
    expect(total()).toMatch(/600\.0k\+ tokens over 5 changes, about \$1\.9[67] each/);
    expect(total()).toContain('at least $7.86 by API key');
    await click('[data-scope="open"]');
    expect(total()).toContain('$1.36');
    expect(total()).toContain('300.0k tokens over 2 changes, $0.68 each');
    await click('[data-scope="merged"]');
    await click('[data-days="7"]');
    expect(list()).toEqual(['9', '8']);
    await click('[data-days="28"]');
    expect(list()).toEqual(['6', '7', '9', '8']);
    expect(q('[data-days="28"]')[0]?.getAttribute('aria-pressed')).toBe('true');
  });

  it('lists the changes highest first, one without a figure last as "not reported"', async () => {
    await spendBoard();
    await spendTab();
    expect(list().slice(0, 4)).toEqual(['7', '9', '17', '15']);
    expect(list()).toHaveLength(9);
    expect(list().indexOf('8')).toBeGreaterThan(3);
    expect(money(8)).toBe('not reported');
  });

  it('old evidence: dollars by agent, tokens not recorded', async () => {
    await spendBoard([], [mergedChange(9, 1, [run('build', 1.5, 0)])]);
    await spendTab();
    expect(q('[data-agent="Build"]')[0]?.textContent).toContain('$1.50');
    expect(total()).toContain('tokens not recorded');
  });

  it('an agent limits the list to its spend; its row opens to the agents and Open PR', async () => {
    const bridge = await spendBoard();
    await spendTab();
    expect(agents()).toEqual(['Spec', 'Plan', 'Build', 'Verify']);
    await click('[data-agent="Verify"]');
    expect(q('[data-agent="Verify"]')[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(list()).toEqual(['9']);
    expect(money(9)).toContain('$0.50');
    await click('[data-spend-list] li[data-pr="9"] .row');
    expect(q('[data-spend-list] li[data-pr="9"] [data-agent-row]').map((r) => r.getAttribute('data-agent-row'))).toEqual(['Build', 'Verify', 'Total']);
    await click('[data-spend-list] li[data-pr="9"] [data-action="pr"]');
    expect(bridge.openLink).toHaveBeenLastCalledWith(`https://github.com/${REPO}/pull/9`);
    await click('[data-agent="Verify"]');
    expect(list().length).toBeGreaterThan(1);
  });

  it('a picked agent survives a poll; one that is gone after a period change is dropped', async () => {
    const merged = [mergedChange(9, 1, [run('build', 2)]), mergedChange(7, 10, [run('verify', 4)])];
    await start(board(health(), { open: [] }), [quiet({ merged }), quiet({ changed: [change(15, { costUsd: null })] })]);
    await vi.advanceTimersByTimeAsync(5000);
    await spendTab();
    await click('[data-agent="Verify"]');
    await vi.advanceTimersByTimeAsync(5000);
    expect(q('[data-agent="Verify"]')[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(list()).toEqual(['7']);
    await click('[data-days="7"]');
    expect(list()).toEqual(['9', '15']);
    await click('[data-days="14"]');
    expect(q('[data-agent="Verify"]')[0]?.getAttribute('aria-pressed')).toBe('false');
    expect(list()).toHaveLength(3);
  });

  it('says it is loading until the merged changes are there, and when the period has none', async () => {
    await start(board(health(), { open: [] }));
    await spendTab();
    expect(text()).toContain('Loading merged changes');
    unmount?.();
    await spendBoard([], []);
    await spendTab();
    expect(text()).toContain('No changes in this period.');
  });
});

describe('what the card does not know, and where the focus goes', () => {
  const note = (sel: string) => q(sel)[0]?.textContent;

  it('says how many closed changes could not be read, under the figures and in the Spend tab but not for open ones', async () => {
    await start(board(health({ closedLeftOut: 2 })), [quiet({ merged: done() })]);
    const two = '2 closed changes could not be read and are not counted.';
    expect(note('[role="tabpanel"] > [data-left-out]')).toBe(two);
    await spendTab();
    expect(note('[data-left-out]')).toBe(two);
    await click('[data-scope="merged"]');
    expect(note('[data-left-out]')).toBe(two);
    await click('[data-scope="open"]');
    expect(q('[data-left-out]')).toHaveLength(0);
  });

  it('says it for one, also on a board with nothing to show; says nothing when all were read', async () => {
    await start(board(health({ closedLeftOut: 1, merged: 0, mergedPrior: 0, enoughHistory: false }), { open: [] }));
    expect(note('[data-left-out]')).toBe('1 closed change could not be read and is not counted.');
    unmount?.();
    await start(board());
    expect(q('[data-left-out]')).toHaveLength(0);
  });

  it('clears the review and decision filters when their counts go away', async () => {
    const reviewing = aiChange(34, { stage: 'ai-review', status: 'agent', waitingSince: null, current: { kind: 'ai-review', since: iso(MIN) } });
    for (const [state, v] of [['review', reviewing], ['decision', aiChange(33)]] as const) {
      await start(board(health(), { open: [...snapshot().open, v] }), [quiet(), quiet({ removed: [v.pr] })]);
      await click(`[data-pill="${state}"]`);
      expect(rows()).toEqual([String(v.pr)]);
      await vi.advanceTimersByTimeAsync(5000);
      expect(q(`[data-pill="${state}"]`)).toHaveLength(0);
      expect(rows()).toHaveLength(6);
      expect(text()).not.toContain('Nothing matches.');
      unmount?.();
    }
  });

  it('a change that cost 0 without a run is "not reported", never $0.00', async () => {
    const free = change(15, { costUsd: 0, spend: null });
    await start(board(health(), { open: [free] }));
    expect(money(15)).toBe('not reported');
    await click('li[data-pr="15"] .row');
    expect(text()).toContain('Spend not reported.');
    expect(text()).not.toContain('$0.00');
    unmount?.();
    await start(changeScreen(free));
    expect(q('[data-cost]')[0]?.textContent).toBe('not reported');
  });

  it('moves the focus to the Spend tab from an agent and "By pull request", and to the search box from "Clear filters"', async () => {
    await start(board(health({ spend: spent(run('build', 1)).spend })));
    const focused = () => document.activeElement?.getAttribute('data-tab') ?? document.activeElement?.getAttribute('data-control');
    for (const from of ['[data-pick-agent="Build"]', '[data-action="spend"]']) {
      await click('[data-tab="overview"]');
      q(from)[0]!.focus();
      await click(from);
      expect(focused(), from).toBe('spend');
    }
    await click('[data-tab="overview"]');
    await type('[data-control="search"]', 'nothing like it', 'input');
    q('[data-action="clear"]')[0]!.focus();
    await click('[data-action="clear"]');
    expect(focused()).toBe('search');
  });
});

describe('agents in columns and marks on the lane', () => {
  const cells = (row: string) => [...q(row)[0]!.children].map((c) => c.textContent);

  it('spend by agent has a header and a column each for new input, cached and output, and a line for a narrow chat', async () => {
    const spend = spent({ stage: 'build', model: null, costUsd: 0.5, billing: 'api', tokens: { input: 1000, cacheWrite: 2000, cacheRead: 40_000, output: 500 } }, run('build', 1, 0)).spend;
    await start(board(health({ spend })));
    expect(cells('[data-agents-14] [data-agents-head]')).toEqual(['Agent', '', 'Runs', 'New input', 'Cached', 'Output', 'At API prices']);
    expect(cells('[data-agents-14] [data-agent-row="Build"]')).toEqual(['Build2 runs · 43.5k+ tokens', '', '2 runs', '3.0k+', '40.0k+', '500+', '$1.50']);
  });

  it('spend by agent with no tokens recorded says so', async () => {
    await start(board(health({ spend: spent(run('build', 1.5, 0)).spend })));
    expect(cells('[data-agents-14] [data-agent-row="Build"]')).toEqual(['Build1 run · tokens not recorded', '', '1 run', '—', '—', '—', '$1.50']);
  });

  it('each lane chip has a mark for its state and says it in words; the legend shows the marks', async () => {
    const reviewing = aiChange(34, { stage: 'ai-review', status: 'agent', waitingSince: null, current: { kind: 'ai-review', since: iso(MIN) } });
    await start(board(health(), { open: [...snapshot().open, aiChange(33), reviewing] }));
    const mark = (pr: number) => q(`[data-tok="${pr}"] [aria-hidden="true"]`)[0]?.textContent;
    expect([15, 33, 18, 34, 17].map(mark)).toEqual(['●', '◆', '○', '↻', '✕']);
    expect(q('[data-tok="15"]')[0]?.textContent).toBe('●#15');
    expect(q('[data-tok="15"]')[0]?.getAttribute('aria-label')).toBe('#15 Change 15, waiting on plan approval');
    expect(q('[data-tok="17"]')[0]?.getAttribute('aria-label')).toBe('#17 Change 17, build failed');
    expect(q('[data-lane-legend]')[0]?.textContent).toBe('○ blue = agent working · ↻ purple = AI review · ● amber = waiting on a person · ◆ orange = decision · ✕ red = failed');
  });
});


describe('approvals.reviewersOnly on a row', () => {
  it('says that a reviewer is waited for', () => {
    const v = change(1, { stage: 'await-spec-approval' });
    expect(rowStatus(v).text).toBe('waiting on spec approval');
    expect(rowStatus({ ...v, approvers: ['alice'] }).text).toBe('waiting on spec approval by a reviewer');
  });
});

describe('review findings', () => {
  const line = (stage: string) => q(`[data-stage-line="${stage}"]`)[0]!;
  const detail = (stage: string) => q(`[data-stage-detail="${stage}"]`)[0]!;
  const at = (stage: 'spec' | 'build', over: Partial<TimelineEntry>) =>
    timeline6(stage).filter((e) => e.row !== 'review').map((e) => (e.row === stage ? { ...e, ...over } : e));

  it('an open wait and a running run are measured to the card’s clock, with no new view', async () => {
    const from = iso(3 * 60 * MIN);
    const open = { from, to: iso(3 * 60 * MIN - 20_000), open: true as const };
    const v = change(15, { stage: 'await-spec-approval', timeline: at('spec', { agent: [open], wait: [open] }) });
    await start(changeScreen(v));
    await click('[data-stage-line="spec"]');
    const words = (sel: string) => detail('spec').querySelector(sel)?.textContent;
    expect(words('[data-wait]')).toMatch(/^waiting since .+ · 3h 0m$/);
    expect(words('[data-run]')).toMatch(/^running since .+ · 3h 0m$/);
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(words('[data-wait]')).toMatch(/· 4h 0m$/);
    expect(words('[data-run]')).toMatch(/· 4h 0m$/);
  });

  it('a stage with agent figures and no known run does not say no run was recorded', async () => {
    const v = change(15, { stage: 'await-spec-approval', timeline: at('spec', {}), ...spent(run('draft-spec', 0.5)) });
    await start(changeScreen(v));
    await click('[data-stage-line="spec"]');
    expect(detail('spec').textContent).toContain('Start and length of the runs are not known.');
    expect(detail('spec').textContent).not.toContain('No agent run recorded');
  });

  it('a local run in progress says since when', async () => {
    const v = change(15, { status: 'agent', stage: 'build', waitingSince: null, current: { kind: 'agent-local', since: iso(2 * MIN) }, timeline: at('build', { local: true }) });
    await start(changeScreen(v));
    await click('[data-stage-line="build"]');
    expect(detail('build').textContent).toMatch(/running locally since .+ · 2m00s/);
    expect(detail('build').textContent).not.toContain('No agent run recorded');
    expect(line('build')).toBeDefined();
  });

  it('a stage with a wait and neither runs nor figures keeps the old note', async () => {
    const v = change(15, { stage: 'await-spec-approval', timeline: at('spec', { wait: [{ from: iso(MIN), to: iso(0), open: true }] }) });
    await start(changeScreen(v));
    await click('[data-stage-line="spec"]');
    expect(detail('spec').textContent).toContain('No agent run recorded.');
  });

  it('the spend tile says "not reported" when no merged change has a figure', async () => {
    await start(board(health({ merged: 3, costTotal: 0, costPerChange: null, costMissing: 3, costPartial: 3 })));
    expect(q('[data-tile="spend"] [data-value]')[0]?.textContent).toBe('—');
    expect(q('[data-tile="spend"] [data-delta]')[0]?.textContent).toBe('not reported');
  });

  it('the spend tile keeps $0.00 for no merged change at all', async () => {
    await start(board(health({ merged: 0, costTotal: 0, costPerChange: null, costMissing: 0, costPartial: 0 })));
    expect(q('[data-tile="spend"] [data-value]')[0]?.textContent).toBe('$0.00');
  });

  it('a picked agent’s dollars a run are over the runs with a figure', async () => {
    await start(board(health(), { open: [] }), [quiet({ merged: [mergedChange(9, 1, [run('build', 2), run('build', null)])] })]);
    await spendTab();
    await click('[data-agent="Build"]');
    expect(q('[data-agent-line]')[0]?.textContent).toContain('2 runs, none failed, about $2.00 a run');
  });

  it('extra runs are a lower bound, in the drill-down and in the detail', async () => {
    const merged = [mergedChange(9, 1, [run('build', 1)], { failedRun: true, extraRuns: 0 }), mergedChange(8, 2, [run('build', 1)], { failedRun: true, extraRuns: 2 })];
    await start(board(health(), { open: [] }), [quiet({ merged })]);
    await click('[data-tile="clean"]');
    expect(q('[data-drill-line] .line-v').map((e) => e.textContent)).toEqual(['at least 2 extra runs', 'none seen']);
    await click('[data-drill-line][data-pr="8"]');
    expect(q('[data-merged-detail]')[0]?.textContent).toContain('extra runsat least 2 extra runs');
  });

  it('the Review rounds tile stays when no change is open', async () => {
    await start(board(health({ avgReviewRounds: 2.3 }), { open: [] }));
    expect(q('[data-tile="rounds"] [data-value]')[0]?.textContent).toBe('2.3');
  });

  it('with the AI reviewer on and no change open, the lane keeps its review column and the legend its marks', async () => {
    await start(board(health({ avgReviewRounds: null }), { open: [] }));
    expect(q('[data-lane] [data-col]').map((c) => c.dataset['col'])).toEqual(['spec', 'plan', 'build', 'verify', 'review', 'deploy']);
    expect(q('[data-lane]')[0]?.dataset['n']).toBe('6');
    expect(q('[data-lane-legend]')[0]?.textContent).toBe('○ blue = agent working · ↻ purple = AI review · ● amber = waiting on a person · ◆ orange = decision · ✕ red = failed');
    await click('[data-stage="review"]');
    expect(q('[data-stage="review"]')[0]?.getAttribute('aria-pressed')).toBe('true');
  });

  it('with the AI reviewer off and no change open, the lane has no review column', async () => {
    await start(board(health(), { open: [] }));
    expect(q('[data-lane] [data-col]')).toHaveLength(5);
    expect(q('[data-lane-legend]')[0]?.textContent).not.toContain('purple');
  });

  it('a long unbroken title in a drill-down line can wrap', () => {
    const css = readFileSync(join(process.cwd(), 'src/status-app/view/theme.css'), 'utf8');
    const rule = /\.line \.title\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('min-width: 0');
    expect(rule).toContain('overflow-wrap: anywhere');
  });
});

describe('the short road on a card', () => {
  const card = async (over: Parameters<typeof change>[1]) => {
    const { render, h } = await import('preact');
    render(h(ChangeCard, { v: change(7, over) }), root);
  };
  const rows = (current: TimelineEntry['row']): TimelineEntry[] => change(7).timeline.map((e) => ({ ...e, row: e.row, state: e.row === 'plan' ? 'not-needed' : e.row === current ? 'current' : e.state }));

  it('says Short road and does not show the plan as done', async () => {
    await card({ stage: 'verify', status: 'agent', road: { state: 'short' }, timeline: rows('verify') });
    expect(q('[data-road]')[0]?.textContent).toBe('Short road');
    expect(q('[data-seg="plan"]')[0]?.dataset['state']).toBe('skip');
    expect(q('[data-seg="build"]')[0]?.dataset['state']).toBe('done');
  });
  it('a stop: the reason, what to do, and no wait for a plan', async () => {
    await card({ stage: 'await-plan-approval', status: 'waiting', road: { state: 'stopped', reason: 'it is larger than a small change', todo: 'Add the label x.' }, timeline: rows('verify') });
    expect(q('[data-road]')[0]?.textContent).toBe('No longer on the short road: it is larger than a small change. Add the label x.');
    expect(q('[data-badge]')[0]?.textContent).toBe('NO LONGER FITS THE SHORT ROAD');
    expect(q('[data-seg="build"]')[0]?.dataset['state']).toBe('done');
    expect(q('[data-seg="verify"]')[0]?.dataset['state']).toBe('wait');
    expect(rowStatus(change(7, { stage: 'await-plan-approval', road: { state: 'stopped' }, timeline: rows('verify') })).text).toBe('waiting: no longer fits the short road');
  });
});

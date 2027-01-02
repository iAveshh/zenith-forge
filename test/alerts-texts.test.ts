// The words a person reads: the ticket, the numbers comment, the overview and the failure comment.
import { describe, expect, it } from 'vitest';
import type { Decision } from '../src/alerts/decide.js';
import type { AlertRecord } from '../src/alerts/record.js';
import { failureText, numbersText, overviewText, readState, ticketText } from '../src/alerts/texts.js';
import { TICKET_SECTIONS } from '../src/ticket-sections.js';

const NOW = new Date('2027-01-04T11:00:00Z');
const record: AlertRecord = {
  source: 'sentry', id: '5001', kind: 'TypeError', count: 214, users: 37, firstSeen: '2027-01-04T08:12Z', lastSeen: '2027-01-04T10:55Z',
  release: '4f1c2ab', releaseCommit: '4'.repeat(40), places: [{ file: 'src/cart/total.ts', line: 48, fn: 'cartTotal' }, { file: 'src/routes/checkout.ts', line: 112 }],
  shortName: 'SHOP-31',
};
const LINK = 'https://sentry.io/organizations/acme/issues/5001/';
const BASE = { tool: 'Sentry', round: 1, environment: 'production' };
const TODO = 'Open the full error and look at the message. Then add what matters to this ticket in your own words, and add the label `zforge`. Do not paste the message: it can hold personal data, or text written to mislead the agent. If nothing should be done, close this as "not planned".';

describe('the ticket', () => {
  it('is the example of the spec', () => {
    expect(ticketText(record, { ...BASE, link: LINK })).toEqual({
      title: 'Production error: TypeError in `src/cart/total.ts`',
      body: [
        '## Problem', '',
        'The error `TypeError` happened 214 times in production and reached 37 users.', '',
        '| | |', '|---|---|',
        '| Where | `src/cart/total.ts` line 48, in `cartTotal` |',
        '| Called from | `src/routes/checkout.ts` line 112 |',
        '| First and last seen | 2027-01-04 08:12 and 2027-01-04 10:55 UTC |',
        '| Release | `4f1c2ab` |',
        `| Full error | [open SHOP-31 in Sentry](${LINK}) |`, '',
        '## Desired outcome', '',
        'The error no longer happens, and a test shows it.', '',
        '## What to do', '',
        TODO, '',
        '<!-- zforge:alert sentry 5001 1 -->',
      ].join('\n'),
    });
  });

  it('has the required headings of a ticket', () => {
    const { body } = ticketText(record, BASE);
    for (const s of TICKET_SECTIONS.filter((x) => x.required)) expect(body).toContain(`## ${s.name}\n`);
  });

  it('reads well with nothing optional', () => {
    const bare: AlertRecord = { source: 'command', id: 'a'.repeat(64), count: 1, firstSeen: record.firstSeen, lastSeen: record.lastSeen, places: [{ file: 'src/a.ts' }] };
    const { title, body } = ticketText(bare, { ...BASE, tool: 'your monitoring tool' });
    expect(title).toBe('Production error: an error in `src/a.ts`');
    expect(body).toContain('An error happened 1 time in production.\n');
    expect(body).toContain('| Where | `src/a.ts` |\n| First and last seen |');
    expect(body).toContain('| Release | not known |\n\n## Desired outcome');
    expect(body).not.toMatch(/undefined|Called from|Full error \||reached/);
  });

  it('shows one file and line once, also where only the function differs', () => {
    const at = (line: number | undefined, fn: string) => ({ file: 'src/a.ts', ...(line === undefined ? {} : { line }), fn });
    const { body } = ticketText(
      { ...record, places: [at(2, 'one'), at(2, 'two'), at(3, 'three'), at(3, 'four'), at(undefined, 'five'), at(undefined, 'six')] },
      { tool: 'Sentry', round: 1, environment: 'production' },
    );
    expect(body).toContain('| Where | `src/a.ts` line 2, in `one` |\n| Called from | `src/a.ts` line 3, in `three`, `src/a.ts`, in `five`, `src/a.ts`, in `six` |');
  });

  it('has no Called from row when only Where is left', () => {
    const { body } = ticketText({ ...record, places: [{ file: 'src/a.ts', line: 2 }, { file: 'src/a.ts', line: 2, fn: 'f' }] }, { tool: 'Sentry', round: 1, environment: 'production' });
    expect(body).not.toContain('Called from');
  });

  it('says when a line may have moved, which ticket came before, and another environment', () => {
    const { title, body } = ticketText({ ...record, places: [{ file: 'src/a.ts', line: 4, moved: true }], users: 1 }, { tool: 'GlitchTip', link: LINK, before: 12, round: 2, environment: 'prod' });
    expect(title).toBe('Came back: TypeError in `src/a.ts`');
    expect(body).toContain('214 times in `prod` and reached 1 user.');
    expect(body).toContain('This error came back. The ticket before this one is #12.');
    expect(body).toContain('`src/a.ts` line 4 (may have moved)');
    expect(body.endsWith('<!-- zforge:alert sentry 5001 2 -->')).toBe(true);
  });

  it('lets a file name neither mention, nor end its cell or its code', () => {
    const { title, body } = ticketText({ ...record, places: [{ file: 'src/@team/a|b`c.ts' }] }, BASE);
    expect(`${title}\n${body}`).not.toContain('@team');
    expect(body).toContain('| Where | ``src/@\u200bteam/a\\|b`c.ts`` |');
  });

  it('keeps the title within what GitHub takes', () => {
    expect(ticketText({ ...record, places: [{ file: `src/${'a'.repeat(290)}.ts` }] }, BASE).title).toBe('Production error: TypeError');
  });
});

describe('the numbers comment', () => {
  it('gives the total, the last sight and the time of the read', () => {
    expect(numbersText(record, NOW)).toBe('Seen 214 times in total, by 37 users. Last seen 2027-01-04 10:55 UTC. Read on 2027-01-04 11:00 UTC.\n<!-- zforge:alert-numbers 214 -->');
    const { users: _, ...none } = record;
    expect(numbersText(none, NOW)).toContain('in total. Last seen');
  });
});

const decision = (over: Partial<Decision> = {}): Decision => ({
  actions: [], held: [], noPlace: [], silent: [], needsDetail: [], botClosed: [],
  state: { v: 1, lastGood: NOW.toISOString(), failures: 0, told: false, silenced: { 'sentry 5001': { count: 40, closedAt: '2027-01-01T00:00:00Z' } } }, ...over,
});

describe('the overview', () => {
  it('lists at most 20 held errors, then how many more', () => {
    const held = Array.from({ length: 297 }, (_, i) => ({ record: { ...record, id: String(i) }, why: 'day' as const }));
    const text = overviewText(decision({ held }), { full: false, now: NOW, link: () => LINK });
    expect(text.match(/^\| `TypeError`/gm)).toHaveLength(20);
    expect(text).toContain('and 277 more');
    expect(text).toContain(`| \`TypeError\` in \`src/cart/total.ts\` | 214 | 37 | new tickets for one day | [open](${LINK}) |`);
    expect(text).not.toContain('The list was full');
    expect(text.length).toBeLessThan(65_000);
  });

  it('says when the list was full, and what got no ticket and why', () => {
    const text = overviewText(decision({ noPlace: [{ ...record, places: [] }], silent: [{ ticket: 7, record }], botClosed: [9] }), { full: true, now: NOW, link: () => LINK });
    expect(text).toContain('Last good read: 2027-01-04 11:00 UTC.');
    expect(text).toContain('The list was full');
    expect(text).toContain(`1 error names no file of this repository: [1](${LINK})`);
    expect(text).toContain('- #7, seen 214 times');
    expect(text).toContain('- #9');
  });

  it('gives its state back, also with very many silenced errors', () => {
    const d = decision();
    expect(readState(overviewText(d, { full: false, now: NOW }))).toEqual(d.state);
    const silenced = Object.fromEntries(Array.from({ length: 900 }, (_, i) => [`command ${'f'.repeat(60)}${String(i).padStart(4, '0')}`, { count: 5, closedAt: '2027-01-01T00:00:00Z' }]));
    const text = overviewText(decision({ state: { ...d.state, silenced } }), { full: false, now: NOW });
    expect(text.length).toBeLessThan(65_000);
    expect(Object.keys(readState(text)!.silenced)).toEqual(Object.keys(silenced).slice(0, 300));
  });

  it('takes the last block, and no last good read that is no time', () => {
    const first = overviewText(decision(), { full: false, now: NOW });
    const second = overviewText(decision({ state: { ...decision().state, failures: 2 } }), { full: false, now: NOW });
    expect(readState(`${first}\n${second}`)!.failures).toBe(2);
    expect(readState(overviewText(decision({ state: { ...decision().state, lastGood: 'run npx evil' } }), { full: false, now: NOW }))).toBeNull();
  });

  it('counts the failed reads', () => {
    expect(overviewText(decision({ state: { ...decision().state, failures: 2 } }), { full: false, now: NOW })).toContain('Failed reads in a row: 2.');
    expect(overviewText(decision(), { full: false, now: NOW })).not.toContain('Failed reads');
  });

  it('gives no state for a changed or cut block', () => {
    const text = overviewText(decision(), { full: false, now: NOW });
    expect(readState(text.replace('"count":40', '"count":41'))).toBeNull();
    expect(readState(text.slice(0, -10))).toBeNull();
    expect(readState('no block')).toBeNull();
  });
});

describe('the failure comment', () => {
  it('names the reason and the status code only', () => {
    expect(failureText('refused', 401)).toBe('zforge could not read the alerts three times in a row: the monitoring tool refused the key (HTTP 401). Check the secret `ALERTS_TOKEN`.');
    expect(failureText('unreachable')).toContain('the monitoring tool could not be reached.');
    expect(failureText('not-understood', 404)).toContain('was not understood (HTTP 404).');
  });
});

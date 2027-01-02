/**
 * What zforge writes for a person about alerts. Every field shown is a checked one of the record; file names come from
 * the repository and still go through `unmention` and a code span.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { code, unmention } from '../github/safe-text.js';
import { markerOf, SILENCED_MAX, type Decision, type OverviewState } from './decide.js';
import type { AlertRecord, LightRecord, Place } from './record.js';
import type { AlertReadError } from './source.js';

const TITLE_MAX = 250;
const ROWS_MAX = 20;

const shown = (s: string): string => code(unmention(s));
/** Inside a table a pipe ends the cell, also in a code span. */
const cell = (s: string): string => shown(s).replaceAll('|', '\\|');
const minute = (iso: string): string => iso.slice(0, 16).replace('T', ' ');
const times = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

const place = (p: Place): string =>
  `${cell(p.file)}${p.line === undefined ? '' : ` line ${p.line}${p.moved ? ' (may have moved)' : ''}`}${p.fn === undefined ? '' : `, in ${cell(p.fn)}`}`;

export function ticketText(
  // Without a link (`source: command`) there is no tool to name.
  r: AlertRecord, o: { tool?: string; link?: string; before?: number; round: number; environment: string },
): { title: string; body: string } {
  // A line is shown once, also where two frames of it differ only by the function.
  const [top, ...callers] = r.places.filter((p, i) => p.line === undefined || !r.places.slice(0, i).some((q) => q.file === p.file && q.line === p.line));
  const head = `${o.before === undefined ? 'Production error' : 'Came back'}: ${r.kind ?? 'an error'}`;
  const full = top === undefined ? head : `${head} in ${shown(top.file)}`;
  const environment = o.environment === 'production' ? 'production' : shown(o.environment);
  const lines = [
    '## Problem',
    '',
    `${r.kind === undefined ? 'An error' : `The error ${shown(r.kind)}`} happened ${times(r.count, 'time')} in ${environment}${r.users === undefined ? '' : ` and reached ${times(r.users, 'user')}`}.`,
    ...(o.before === undefined ? [] : ['', `This error came back. The ticket before this one is #${o.before}.`]),
    '',
    '| | |',
    '|---|---|',
    ...(top === undefined ? [] : [`| Where | ${place(top)} |`]),
    ...(callers.length === 0 ? [] : [`| Called from | ${callers.map(place).join(', ')} |`]),
    `| First and last seen | ${minute(r.firstSeen)} and ${minute(r.lastSeen)} UTC |`,
    `| Release | ${r.release === undefined ? 'not known' : cell(r.release)} |`,
    ...(o.link === undefined ? [] : [`| Full error | [open ${r.shortName ?? 'the full error'} in ${o.tool}](${o.link}) |`]),
    '',
    '## Desired outcome',
    '',
    'The error no longer happens, and a test shows it.',
    '',
    '## What to do',
    '',
    `${o.link === undefined ? 'Find the error in your monitoring tool' : 'Open the full error'} and look at the message. Then add what matters to this ticket in your own words, and add the label \`zforge\`. Do not paste the message: it can hold personal data, or text written to mislead the agent. If nothing should be done, close this as "not planned".`,
    '',
    markerOf(r.source, r.id, o.round),
  ];
  return { title: full.length > TITLE_MAX ? head : full, body: lines.join('\n') };
}

/** The comment on a ticket whose error is seen again. The hidden line lets a later read know the count. */
export const numbersText = (r: AlertRecord | LightRecord, now: Date): string =>
  `Seen ${times(r.count, 'time')} in total${r.users === undefined ? '' : `, by ${times(r.users, 'user')}`}. Last seen ${minute(r.lastSeen)} UTC. Read on ${minute(now.toISOString())} UTC.\n<!-- zforge:alert-numbers ${r.count} -->`;

/** Starts the overview's hidden block; also how the overview is told from a ticket. */
export const OVERVIEW_MARK = '<!-- zforge:alert-overview ';

const sum = (json: string): string => createHash('sha256').update(json).digest('hex').slice(0, 16);

const stateSchema: z.ZodType<OverviewState> = z.strictObject({
  v: z.literal(1),
  lastGood: z.iso.datetime().nullable(),
  failures: z.number().int().nonnegative(),
  told: z.boolean(),
  silenced: z.record(z.string(), z.strictObject({ count: z.number().int().nonnegative(), closedAt: z.string() })),
  shown: z.string().regex(/^[0-9a-f]{16}$/).optional(),
});

function stateBlock(state: OverviewState): string {
  const json = JSON.stringify({ ...state, silenced: Object.fromEntries(Object.entries(state.silenced).slice(0, SILENCED_MAX)) });
  return `${OVERVIEW_MARK}${sum(json)} ${json} -->`;
}

/** The state of the overview, or null for a block that is not as zforge wrote it. */
export function readState(body: string): OverviewState | null {
  const m = [...body.matchAll(/<!-- zforge:alert-overview ([0-9a-f]{16}) (\{.*\}) -->/g)].at(-1);
  if (m === undefined || sum(m[2]!) !== m[1]) return null;
  try {
    const parsed = stateSchema.safeParse(JSON.parse(m[2]!));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const failedLine = (failures: number): string => `Failed reads in a row: ${failures}.`;

/** After a read that gave nothing: the lists of the last good read stay; only the status and the state change. */
export function failedOverview(body: string, state: OverviewState): string {
  const lines = body.split(/\r?\n/).filter((l) => !l.startsWith(OVERVIEW_MARK) && !/^Failed reads in a row: \d+\.$/.test(l));
  const at = lines.findIndex((l) => l.startsWith('Last good read: '));
  lines.splice(at < 0 ? lines.length : at + 1, 0, failedLine(state.failures));
  return `${lines.join('\n').trimEnd()}\n\n${stateBlock(state)}`;
}

/** A heading and its lines, at most ROWS_MAX of them; nothing when there are none. */
function section<T>(title: string, items: readonly T[], lines: (shownItems: T[]) => string[]): string[] {
  if (items.length === 0) return [];
  const more = items.length - ROWS_MAX;
  return ['', `### ${title}`, '', ...lines(items.slice(0, ROWS_MAX)), ...(more > 0 ? ['', `and ${more} more`] : [])];
}

/** What of a read got no record: an event that could not be read, a form that zforge does not know, or on purpose. */
export interface NotShown { unread: number; unreadIds: string[]; dropped: number; droppedIds: string[]; leftOut: number; unmatched?: number }

/** At most as many ids as the handover carries, and how many more there are. */
const ids = (count: number, some: string[]): string =>
  some.length === 0 ? '.' : `: ${some.map((id) => code(id)).join(', ')}${count > some.length ? ` and ${count - some.length} more` : ''}.`;

function notRead(n: NotShown): string[] {
  const lines = [
    ...(n.unread === 0 ? [] : [`The newest event of ${times(n.unread, 'error')} could not be read${ids(n.unread, n.unreadIds)}`]),
    ...(n.dropped === 0 ? [] : [`${n.dropped === 1 ? '1 alert of the tool is' : `${n.dropped} alerts of the tool are`} not in a form that zforge knows${ids(n.dropped, n.droppedIds)}`]),
    ...(n.leftOut === 0 ? [] : [`Left out on purpose (another environment, another kind of issue, or not seen lately): ${n.leftOut}.`]),
    ...(n.unmatched ? [`${n.unmatched === 1 ? '1 record of the read does not match the repository and was' : `${n.unmatched} records of the read do not match the repository and were`} left out.`] : []),
  ];
  return lines.flatMap((l) => ['', l]);
}

type OverviewOptions = { full: boolean; notShown?: NotShown; link?(r: AlertRecord): string; noLinks?: boolean };

/** What the overview lists. */
function lists(d: Decision, o: OverviewOptions): string[] {
  const link = (r: AlertRecord, text: string): string => (o.link === undefined ? text : `[${text}](${o.link(r)})`);
  return [
    ...(o.full ? ['The list was full, so there were more errors than zforge read.'] : []),
    ...(o.notShown === undefined ? [] : notRead(o.notShown)),
    ...section('Held back by a limit', d.held, (held) => [
      `| Error | Times | Users | Limit |${o.noLinks ? '' : ' Full error |'}`,
      `|---|---|---|---|${o.noLinks ? '' : '---|'}`,
      ...held.map(({ record: r, why }) => {
        const where = r.places[0] === undefined ? '' : ` in ${cell(r.places[0].file)}`;
        return `| ${r.kind === undefined ? 'an error' : cell(r.kind)}${where} | ${r.count} | ${r.users ?? 'not known'} | ${why === 'day' ? 'new tickets for one day' : 'open tickets'} |${o.noLinks ? '' : ` ${o.link === undefined ? '' : link(r, 'open')} |`}`;
      }),
    ]),
    ...section('No place in the code', d.noPlace, (some) => [
      `${d.noPlace.length === 1 ? '1 error names' : `${d.noPlace.length} errors name`} no file of this repository${o.noLinks ? '.' : `: ${some.map((r, i) => link(r, String(i + 1))).join(', ')}`}`,
    ]),
    ...section('Silenced by a person', d.silent, (some) => some.map((s) => `- #${s.ticket}, seen ${times(s.record.count, 'time')}`)),
    ...section('Closed by a bot', d.botClosed, (some) => some.map((n) => `- #${n}`)),
  ];
}

/**
 * Changes when the overview would list something else: which errors and tickets, under which limit, and what got no
 * record. Times, users and "seen N times" do not count, or a live error would start a write at every read.
 */
export function shownHash(d: Decision, o: Omit<OverviewOptions, 'link'>): string {
  const n = o.notShown;
  return sum(JSON.stringify([
    o.full,
    d.held.map((h) => `${h.record.id} ${h.why}`).sort(),
    d.noPlace.map((r) => r.id).sort(),
    d.silent.map((s) => `${s.ticket} ${s.record.id}`).sort(),
    [...d.botClosed].sort((a, b) => a - b),
    n === undefined ? null : [n.unread, n.unreadIds, n.dropped, n.droppedIds, n.leftOut, ...(n.unmatched ? [n.unmatched] : [])],
  ]));
}

export function overviewText(d: Decision, o: OverviewOptions & { now: Date }): string {
  const { state } = d;
  return [
    'zforge reads the alerts and lists here what got no ticket. To have one of these worked on, write a ticket for it.',
    '',
    `Last good read: ${state.lastGood === null ? 'none yet' : `${minute(state.lastGood)} UTC`}.`,
    ...(state.failures === 0 ? [] : [failedLine(state.failures)]),
    ...lists(d, o),
    '',
    stateBlock(state),
  ].join('\n');
}

const REASONS: Record<AlertReadError['reason'], (status: string, run?: string) => string> = {
  refused: (status) => `the monitoring tool refused the key${status}. Check the secret \`ALERTS_TOKEN\`.`,
  unreachable: (status) => `the monitoring tool could not be reached${status}.`,
  'not-understood': (status) => `the answer of the monitoring tool was not understood${status}.`,
  github: () => 'GitHub could not be read.',
  repository: () => "the repository's files could not be read with git.",
  command: (_, run) => `your command in \`alerts.command\` failed: it ended with an error, took longer than 5 minutes or printed more than 10 MB.${run === undefined ? '' : ` The [run](${run}) has its exit code.`}`,
  output: () => 'no line that your command in `alerts.command` printed is in a form that zforge knows.',
  slow: () => 'the repository could not be read in time.',
  ended: (_, run) => `the run ended early.${run === undefined ? '' : ` See the [run](${run}).`}`,
};

export const failureText = (reason: AlertReadError['reason'], status?: number, run?: string): string =>
  `zforge could not read the alerts three times in a row: ${REASONS[reason](status === undefined ? '' : ` (HTTP ${status})`, run)}`;

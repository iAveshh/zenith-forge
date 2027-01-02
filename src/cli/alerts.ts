/**
 * `zforge alerts fetch` and `zforge alerts write` (trusted, the alerts workflow only; spec
 * docs/superpowers/specs/2027-01-02-alert-tickets-design.md):
 *
 * - `fetch --repo o/r --config f --root <checkout> --out f`: holds the monitoring key (ALERTS_TOKEN). Writes one JSON
 *   line, the handover, with checked records only; exits 1 for a failed read and for a public repository.
 * - `write --repo o/r --config f --root <checkout> --in <f|-> --fetch-result <result>`: holds no key. Checks the
 *   repository and every record again, then opens and updates issues. A handover that is missing or does not add up is a
 *   failed read, never "no alerts". A missing one means that the run ended early, and blames neither GitHub nor the tool.
 *
 * Nothing here prints text of the tool's answer: a failed read names its reason and the status code.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { checkAlert, checkLight, gitRepoView } from '../alerts/checks.js';
import { decide, EMPTY_STATE, failedRead, type Decision, type KnownTicket, type OverviewState } from '../alerts/decide.js';
import { AlertsGithub, OVERVIEW_LABEL, TICKET_LABEL, type Overview } from '../alerts/github.js';
import { lightSchema, recordSchema, type AlertRecord, type LightRecord } from '../alerts/record.js';
import { alertLink, sentrySource } from '../alerts/sentry.js';
import { AlertReadError } from '../alerts/source.js';
import { failedOverview, failureText, numbersText, overviewText, readState, ticketText } from '../alerts/texts.js';
import { ALERTS_SECRET, type ZforgeConfig } from '../config/schema.js';
import { inParallel, type CommandRunner } from '../github/client.js';
import { config, parse, required, UsageError } from './context.js';
import { serverUrl } from './jira.js';
import { spawnRunner, toolPath } from './runner.js';

export interface AlertsCliDeps {
  run?: CommandRunner;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  stdin?: () => string;
}

type Alerts = NonNullable<ZforgeConfig['alerts']>;
type AnyRecord = AlertRecord | LightRecord;

const DAY_MS = 86_400_000;
const RECORDS_MAX = 100;
/** The handover travels in an environment variable, and Linux takes none over 128 KB. */
const HANDOVER_MAX = 100_000;
const TOOL = { sentry: 'Sentry', glitchtip: 'GlitchTip' } as const;

// What `fetch` can hand over; 'ended' is only ever told by `write`.
const REASONS = ['refused', 'unreachable', 'not-understood', 'github'] as const;
const handoverSchema = z.strictObject({
  v: z.literal(1),
  status: z.enum(['ok', 'failed', 'public']),
  reason: z.enum(REASONS).optional(),
  code: z.number().int().min(100).max(599).optional(),
  count: z.number().int().nonnegative(),
  full: z.boolean(),
  records: z.array(z.unknown()).max(RECORDS_MAX),
  write: z.boolean(),
});
type Handover = Omit<z.infer<typeof handoverSchema>, 'records' | 'reason'> & { records: AnyRecord[]; reason?: AlertReadError['reason'] };

const handover = (status: Handover['status'], o: Partial<Handover> = {}): Handover =>
  ({ v: 1, status, count: 0, full: false, records: [], write: false, ...o });

const say = (line: string): void => void process.stdout.write(`${line}\n`);
const error = (line: string): void => void process.stderr.write(`::error::${line}\n`);
const PUBLIC = 'this repository is public, or its visibility cannot be read: a ticket shows where production breaks, so nothing is written unless alerts.publicTickets is true';

/** The flags both commands take. */
function inputs(argv: string[], deps: AlertsCliDeps, more: Record<string, { type: 'string' }>) {
  const v = parse(argv, { repo: { type: 'string' }, config: { type: 'string' }, root: { type: 'string' }, ...more });
  const repo = required(v, 'repo');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new UsageError('--repo must be owner/name');
  const root = required(v, 'root');
  const cfg = config(v);
  return { v, root, alerts: cfg.alerts, gh: new AlertsGithub(deps.run ?? spawnRunner, repo), now: (deps.now ?? (() => new Date()))() };
}

/** Whether the release holds the commit, as git knows it; null where it cannot tell. */
const holdsIn = (root: string) => (release: string, commit: string): boolean | null => {
  if (![release, commit].every((c) => /^[0-9a-f]{40}$/.test(c))) return null;
  const r = spawnSync(toolPath('git'), ['-C', root, 'merge-base', '--is-ancestor', commit, release], { stdio: 'ignore', timeout: 20_000 });
  return r.status === 0 ? true : r.status === 1 ? false : null;
};

const keysOf = (records: AnyRecord[]): Set<string> => new Set(records.map((r) => `${r.source} ${r.id}`));

const judge = (a: Alerts, records: AnyRecord[], tickets: KnownTicket[], state: OverviewState, now: Date, root: string): Decision =>
  decide({ records, tickets, state, limits: a, now, holds: holdsIn(root) });

/** Whether the overview or a ticket would change; a young last good read alone is no reason to write. */
function needsWrite(d: Decision, before: OverviewState | null, now: Date): boolean {
  if (before === null || d.actions.length > 0 || before.failures > 0 || before.told !== d.state.told) return true;
  if (JSON.stringify(before.silenced) !== JSON.stringify(d.state.silenced)) return true;
  return before.lastGood === null || !(now.getTime() - Date.parse(before.lastGood) < DAY_MS);
}

/** Reads the tool. Any failure is an AlertReadError: another error's message could quote the answer. */
async function reading<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    throw e instanceof AlertReadError ? e : new AlertReadError('not-understood');
  }
}

/** Reads GitHub. Its failure says nothing about the monitoring tool, so it has a reason of its own. */
async function fromGithub<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    throw new AlertReadError('github');
  }
}

async function readAlerts(a: Alerts, i: { gh: AlertsGithub; root: string; now: Date }, deps: AlertsCliDeps): Promise<Handover> {
  const token = (deps.env ?? process.env)[ALERTS_SECRET];
  if (token === undefined || token === '') throw new AlertReadError('refused');
  // Twice the interval, so that a late start leaves no gap.
  const back = Math.max(DAY_MS, 2 * a.everyMinutes * 60_000);
  const source = sentrySource({
    kind: a.source, url: a.url, organization: a.organization, project: a.project, environment: a.environment,
    since: new Date(i.now.getTime() - back), token, ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  });
  const listed = await reading(() => source.list());
  const alerts = listed.alerts.flatMap((alert) => {
    const light = checkLight(alert.raw, { source: a.source, now: i.now });
    return light === null ? [] : [{ alert, light }];
  });
  const light = alerts.map((x) => x.light);

  const own = await fromGithub(() => i.gh.own());
  const tickets = await fromGithub(() => i.gh.complete(own.tickets, keysOf(light)));
  const before = own.overview === null ? null : readState(own.overview.body);
  const detail = new Set(judge(a, light, tickets, before ?? EMPTY_STATE, i.now, i.root).needsDetail);

  const records = await reading(async () => {
    const repo = gitRepoView(i.root, 'HEAD');
    let unread: AlertReadError | undefined;
    let read = 0;
    const out = await inParallel(alerts, async ({ alert, light }): Promise<AnyRecord | null> => {
      if (!detail.has(light.id)) return light;
      try {
        const raw = await source.detail(alert);
        read++;
        return checkAlert(raw, { source: a.source, environment: a.environment, project: a.project, now: i.now, repo });
      } catch (e) {
        // One event the tool cannot give (it may be deleted) holds up no other ticket.
        if (!(e instanceof AlertReadError) || e.reason !== 'not-understood') throw e;
        unread = e;
        process.stderr.write(`::warning::the newest event of alert ${light.id} was not understood\n`);
        return light;
      }
    });
    if (unread !== undefined && read === 0) throw unread;
    return out.filter((r) => r !== null);
  });

  const d = judge(a, records, tickets, before ?? EMPTY_STATE, i.now, i.root);
  return handover('ok', { count: records.length, full: listed.full, records, write: needsWrite(d, before, i.now) });
}

/** One line of at most HANDOVER_MAX bytes: records are left out from the end, and `full` says there were more. */
function line(h: Handover): string {
  let { records, full } = h;
  for (;;) {
    const s = `${JSON.stringify({ ...h, full, count: records.length, records })}\n`;
    if (Buffer.byteLength(s) <= HANDOVER_MAX || records.length === 0) return s;
    records = records.slice(0, -1);
    full = true;
  }
}

export async function alertsFetch(argv: string[], deps: AlertsCliDeps = {}): Promise<number> {
  const i = inputs(argv, deps, { out: { type: 'string' } });
  const out = required(i.v, 'out');
  const end = (h: Handover): number => {
    writeFileSync(out, line(h));
    return h.status === 'ok' ? 0 : 1;
  };
  const a = i.alerts;
  if (a === undefined) {
    say('alerts is not set in zforge.yaml; nothing to read');
    return end(handover('ok'));
  }
  // Before the key is read: a repository that became public stops by itself.
  if (!(await i.gh.isPrivate()) && !a.publicTickets) {
    error(PUBLIC);
    return end(handover('public'));
  }
  try {
    const h = await readAlerts(a, i, deps);
    say(`${h.count} alert(s) read`);
    return end(h);
  } catch (e) {
    if (!(e instanceof AlertReadError)) throw e;
    error(e.reason === 'github' ? 'GitHub could not be read' : e.message);
    return end(handover('failed', { reason: e.reason, ...(e.status === undefined ? {} : { code: e.status }), write: true }));
  }
}

/** The handover as the fetch job gave it; anything else is a failed read. None at all: the job died. */
function received(text: () => string, source: Alerts['source'], result: string): Handover {
  const failed = handover('failed', { reason: 'not-understood' });
  const ended: Handover = { ...failed, reason: 'ended' };
  let given: string;
  try {
    given = text();
  } catch {
    return ended;
  }
  if (given.trim() === '') return ended;
  let json: unknown;
  try {
    json = JSON.parse(given);
  } catch {
    return failed;
  }
  const h = handoverSchema.safeParse(json);
  if (!h.success) return failed;
  if (h.data.status !== 'ok') return { ...h.data, records: [] };
  const records: AnyRecord[] = [];
  for (const r of h.data.records) {
    const p = (r !== null && typeof r === 'object' && 'light' in r ? lightSchema : recordSchema).safeParse(r);
    if (!p.success || p.data.source !== source) return failed;
    records.push(p.data);
  }
  if (result !== 'success') return ended;
  return h.data.count === records.length ? { ...h.data, records } : failed;
}

const saveOverview = async (gh: AlertsGithub, overview: Overview | null, body: string): Promise<number> => {
  if (overview === null) return gh.openIssue({ title: 'zforge alerts: overview', body, label: OVERVIEW_LABEL });
  await gh.editIssue(overview.number, body);
  return overview.number;
};

async function writeFailure(gh: AlertsGithub, h: Handover, now: Date, run: string | undefined): Promise<void> {
  const { overview } = await gh.own();
  const { state, tell } = failedRead((overview === null ? null : readState(overview.body)) ?? EMPTY_STATE);
  const body = (s: OverviewState): string => (overview === null
    ? overviewText({ actions: [], held: [], noPlace: [], silent: [], needsDetail: [], botClosed: [], state: s }, { full: false, now })
    : failedOverview(overview.body, s));
  const n = await saveOverview(gh, overview, body(state));
  if (!tell) return;
  try {
    await gh.comments.postComment(n, failureText(h.reason ?? 'not-understood', h.code, run));
  } catch {
    // Not said yet: the next failed read says it.
    await gh.editIssue(n, body({ ...state, told: false }));
    error('the comment on the overview could not be posted');
  }
}

export async function alertsWrite(argv: string[], deps: AlertsCliDeps = {}): Promise<number> {
  const i = inputs(argv, deps, { in: { type: 'string' }, 'fetch-result': { type: 'string' } });
  const from = required(i.v, 'in');
  const result = required(i.v, 'fetch-result');
  const a = i.alerts;
  if (a === undefined) {
    say('alerts is not set in zforge.yaml; nothing to write');
    return 0;
  }
  if (!(await i.gh.isPrivate()) && !a.publicTickets) {
    error(PUBLIC);
    return 1;
  }
  const h = received(() => (from === '-' ? (deps.stdin ?? (() => readFileSync(0, 'utf8')))() : readFileSync(from, 'utf8')), a.source, result);
  // The fetch job saw a public repository: nothing to write, and the run stays red.
  if (h.status === 'public') return 1;
  if (h.status === 'failed') {
    const env = deps.env ?? process.env;
    const id = env['GITHUB_RUN_ID'] ?? '';
    const run = /^\d+$/.test(id) ? `${serverUrl(env)}/${required(i.v, 'repo')}/actions/runs/${id}` : undefined;
    await writeFailure(i.gh, h, i.now, run);
    error(h.reason !== 'ended' ? 'the alerts could not be read' : `the run ended early, before the alerts were read${run === undefined ? '' : `: ${run}`}`);
    return 1;
  }

  // Read again: a ticket that appeared meanwhile is not doubled.
  const own = await i.gh.own();
  const tickets = await i.gh.complete(own.tickets, keysOf(h.records));
  const d = judge(a, h.records, tickets, (own.overview === null ? null : readState(own.overview.body)) ?? EMPTY_STATE, i.now, i.root);
  const link = (r: AlertRecord): string => alertLink({ kind: a.source, url: a.url, organization: a.organization }, r.id);
  let failed = 0;
  for (const action of d.actions) {
    try {
      if (action.do === 'open') {
        const t = ticketText(action.record, {
          tool: TOOL[a.source], link: link(action.record), round: action.round, environment: a.environment,
          ...(action.before === undefined ? {} : { before: action.before }),
        });
        say(`ticket #${await i.gh.openIssue({ ...t, label: TICKET_LABEL })} opened for alert ${action.record.id}`);
      } else if (action.comment === null) {
        await i.gh.comments.postComment(action.ticket, numbersText(action.record, i.now));
      } else {
        await i.gh.comments.updateComment(action.comment, numbersText(action.record, i.now));
      }
    } catch {
      failed++;
      error(`${action.do === 'open' ? `the ticket for alert ${action.record.id}` : `the numbers on #${action.ticket}`} could not be written`);
    }
  }
  await saveOverview(i.gh, own.overview, overviewText(d, { full: h.full, now: i.now, link }));
  return failed === 0 ? 0 : 1;
}

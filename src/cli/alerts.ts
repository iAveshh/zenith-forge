/**
 * `zforge alerts fetch` and `zforge alerts write` (trusted, the alerts workflow only; spec
 * docs/superpowers/specs/2027-01-02-alert-tickets-design.md):
 *
 * - `gate --repo o/r --config f --root <checkout>` (`source: command` only): exit 0 when the repository may have
 *   tickets, so the command may run.
 * - `command --repo o/r --config f --root <checkout> --out f` (`source: command` only): runs `alerts.command` with a
 *   clean environment and writes what it printed to a file for `fetch` (`--command-out`), which removes it.
 * - `fetch --repo o/r --config f --root <checkout> --out f`: holds the monitoring key (ALERTS_TOKEN). Writes one JSON
 *   line, the handover, with checked records only; exits 1 for a failed read and for a public repository.
 * - `write --repo o/r --config f --root <checkout> --in <f|-> --fetch-result <result>`: holds no key. Checks the
 *   repository and every record again, then opens and updates issues. A handover that is missing or does not add up is a
 *   failed read, never "no alerts". A missing one means that the run ended early, and blames neither GitHub nor the tool.
 *
 * Nothing here prints text of the tool's answer: a failed read names its reason and the status code.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { checkAlert, checkLight, gitRepoView, recordMatches, type RepoView } from '../alerts/checks.js';
import { COMMAND_MAX_BYTES, COMMAND_TIMEOUT_MS, commandEnv, commandSource, runAlertsCommand, type CommandResult } from '../alerts/command.js';
import { decide, EMPTY_STATE, failedRead, type Decision, type KnownTicket, type OverviewState } from '../alerts/decide.js';
import { AlertsGithub, OVERVIEW_LABEL, TICKET_LABEL, type Overview } from '../alerts/github.js';
import { ID_RE, lightSchema, recordSchema, type AlertRecord, type LightRecord } from '../alerts/record.js';
import { alertLink, sentrySource } from '../alerts/sentry.js';
import { AlertReadError, type AlertSource } from '../alerts/source.js';
import { failedOverview, failureText, numbersText, overviewText, readState, shownHash, ticketText, type NotShown } from '../alerts/texts.js';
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
  /** For tests: the time `write` gives git. */
  gitBudgetMs?: number;
}

type Alerts = NonNullable<ZforgeConfig['alerts']>;
type AnyRecord = AlertRecord | LightRecord;

const DAY_MS = 86_400_000;
/** The time `write` gives git to check up to 100 records again: more than a read has, within the job's 5 minutes. */
const WRITE_GIT_BUDGET_MS = 150_000;
const RECORDS_MAX = 100;
/** The handover travels in an environment variable, and Linux takes none over 128 KB. */
const HANDOVER_MAX = 100_000;
const TOOL = { sentry: 'Sentry', glitchtip: 'GlitchTip' } as const;

// What `fetch` can hand over; 'ended' is only ever told by `write`.
const REASONS = ['refused', 'unreachable', 'not-understood', 'github', 'repository', 'command', 'output'] as const;
/** At most this many ids of alerts that got no record travel and are shown. */
const IDS_MAX = 10;
const some = z.number().int().nonnegative().max(RECORDS_MAX);
const idList = z.array(z.string().regex(ID_RE)).max(IDS_MAX);
const handoverSchema = z.strictObject({
  v: z.literal(1),
  status: z.enum(['ok', 'failed', 'public']),
  reason: z.enum(REASONS).optional(),
  code: z.number().int().min(100).max(599).optional(),
  count: z.number().int().nonnegative(),
  full: z.boolean(),
  records: z.array(z.unknown()).max(RECORDS_MAX),
  write: z.boolean(),
  unread: some,
  unreadIds: idList,
  dropped: some,
  droppedIds: idList,
  leftOut: some,
});
type Handover = Omit<z.infer<typeof handoverSchema>, 'records' | 'reason'> & { records: AnyRecord[]; reason?: AlertReadError['reason'] };

const handover = (status: Handover['status'], o: Partial<Handover> = {}): Handover =>
  ({ v: 1, status, count: 0, full: false, records: [], write: false, unread: 0, unreadIds: [], dropped: 0, droppedIds: [], leftOut: 0, ...o });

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
function needsWrite(d: Decision, before: OverviewState | null, now: Date, shown: string): boolean {
  if (before === null || d.actions.length > 0 || before.failures > 0 || before.told !== d.state.told) return true;
  if (before.shown !== shown) return true;
  if (JSON.stringify(before.silenced) !== JSON.stringify(d.state.silenced)) return true;
  return before.lastGood === null || !(now.getTime() - Date.parse(before.lastGood) < DAY_MS);
}

/** How far back the read looks: a day, or twice the interval, so that a late start leaves no gap. */
const since = (a: Alerts, now: Date): Date => new Date(now.getTime() - Math.max(DAY_MS, 2 * a.everyMinutes * 60_000));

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

const commandResult = z.union([
  z.strictObject({ ok: z.literal(true), text: z.string() }),
  z.strictObject({ ok: z.literal(false), why: z.enum(['exit', 'time', 'size', 'start']), code: z.number().int().optional() }),
]);

/**
 * What `alerts command` left; it is removed at once, since it holds everything the command printed. `null`: there is
 * none, since the step before the command could not ask GitHub, and so the command did not run.
 */
function takeCommandResult(file: string): CommandResult | null {
  try {
    return commandResult.parse(JSON.parse(readFileSync(file, 'utf8'))) as CommandResult;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : { ok: false, why: 'start' };
  } finally {
    rmSync(file, { force: true });
  }
}

function toolSource(a: Alerts, now: Date, deps: AlertsCliDeps): AlertSource {
  const token = (deps.env ?? process.env)[ALERTS_SECRET];
  if (token === undefined || token === '') throw new AlertReadError('refused');
  return sentrySource({
    kind: a.source as 'sentry' | 'glitchtip', url: a.url!, organization: a.organization!, project: a.project!, environment: a.environment,
    since: since(a, now), token, ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  });
}

async function readAlerts(a: Alerts, i: { gh: AlertsGithub; root: string; now: Date }, source: AlertSource): Promise<Handover> {
  const listed = await reading(() => source.list());
  const dropped = [...listed.dropped];
  // An alert given twice counts once.
  const ids = new Set<string>();
  let leftOut = listed.leftOut;
  // The tools are asked for the last errors only; a script may print every one it has. Times are to the minute.
  const oldest = a.source === 'command' ? since(a, i.now).getTime() - 60_000 : Number.NEGATIVE_INFINITY;
  const alerts = listed.alerts.flatMap((alert) => {
    const light = checkLight(alert.raw, { source: a.source, now: i.now });
    if (light === null) {
      dropped.push(alert.id);
      return [];
    }
    if (Date.parse(light.lastSeen) < oldest) {
      leftOut++;
      return [];
    }
    if (ids.has(light.id)) return [];
    ids.add(light.id);
    return [{ alert, light }];
  });
  const light = alerts.map((x) => x.light);

  const own = await fromGithub(() => i.gh.own());
  const tickets = await fromGithub(() => i.gh.complete(own.tickets, keysOf(light)));
  const before = own.overview === null ? null : readState(own.overview.body);
  const detail = new Set(judge(a, light, tickets, before ?? EMPTY_STATE, i.now, i.root).needsDetail);

  let repo: RepoView;
  try {
    repo = gitRepoView(i.root, 'HEAD');
  } catch {
    throw new AlertReadError('repository');
  }
  const unread: string[] = [];
  /** Why events could not be read, and how many were. */
  const failed: AlertReadError[] = [];
  let read = 0;
  let tooMany = false;
  const records = await reading(async () => {
    const out = await inParallel(alerts, async ({ alert, light }): Promise<AnyRecord | null> => {
      if (!detail.has(light.id)) return light;
      // After a 429 the tool is asked for no more events in this read.
      if (tooMany) {
        unread.push(light.id);
        return light;
      }
      let raw;
      try {
        raw = await source.detail(alert);
      } catch (e) {
        if (!(e instanceof AlertReadError) || e.reason === 'refused') throw e;
        // One event that cannot be read (deleted, or a passing fault) holds up no other ticket.
        tooMany ||= e.status === 429;
        failed.push(e);
        unread.push(light.id);
        process.stderr.write(`::warning::the newest event of alert ${light.id} could not be read\n`);
        return light;
      }
      read++;
      const record = checkAlert(raw, { source: a.source, environment: a.environment, ...(a.project === undefined ? {} : { project: a.project }), now: i.now, repo });
      if (record !== null) return record;
      // Clearly of another environment; else the event is in a form that zforge does not know.
      if (typeof raw.environment === 'string' && raw.environment !== '' && raw.environment !== a.environment) leftOut++;
      else dropped.push(light.id);
      return null;
    });
    return out.filter((r) => r !== null);
  });
  // A single event that answers with a server error may be that event's own fault: the list was read.
  const oneEvent = failed.length === 1 && failed[0]!.status !== undefined && failed[0]!.status !== 429;
  if (read === 0 && !oneEvent && failed.length > 0 && failed.every((e) => e.reason === 'unreachable')) throw failed.at(-1)!;
  const entries = listed.alerts.length + listed.dropped.length + listed.leftOut;
  if (entries > 0 && dropped.length === entries) throw new AlertReadError(a.source === 'command' ? 'output' : 'not-understood');

  const firstIds = (ids: (string | null)[]): string[] =>
    ids.filter((id): id is string => id !== null && ID_RE.test(id)).sort((x, y) => x.localeCompare(y, 'en', { numeric: true })).slice(0, IDS_MAX);
  const notShown: NotShown = {
    unread: unread.length, unreadIds: firstIds(unread), dropped: dropped.length, droppedIds: firstIds(dropped), leftOut,
  };
  if (notShown.dropped > 0) process.stderr.write(`::warning::${notShown.dropped} alert(s) are not in a form that zforge knows\n`);

  // Cut first: `write` sees these records only, and decides and hashes from them.
  const cut = fit(handover('ok', { full: listed.full, records, ...notShown }));
  const d = judge(a, cut.records, tickets, before ?? EMPTY_STATE, i.now, i.root);
  return { ...cut, write: needsWrite(d, before, i.now, shownHash(d, { full: cut.full, notShown })) };
}

const line = (h: Handover): string => `${JSON.stringify(h)}\n`;

/** The handover cut to one line of at most HANDOVER_MAX bytes: records are left out from the end, and `full` says so. */
function fit(h: Handover): Handover {
  let { records, full } = h;
  for (;;) {
    const cut = { ...h, full, count: records.length, records };
    if (Buffer.byteLength(line(cut)) <= HANDOVER_MAX || records.length === 0) return cut;
    records = records.slice(0, -1);
    full = true;
  }
}

export async function alertsGate(argv: string[], deps: AlertsCliDeps = {}): Promise<number> {
  const i = inputs(argv, deps, {});
  // `fetch` says why not, and fails the run.
  return i.alerts !== undefined && (i.alerts.publicTickets || (await i.gh.isPrivate())) ? 0 : 1;
}

export async function alertsCommand(argv: string[], deps: AlertsCliDeps = {}): Promise<number> {
  const i = inputs(argv, deps, { out: { type: 'string' } });
  const out = required(i.v, 'out');
  if (i.alerts?.source !== 'command') {
    say('alerts.source is not command; nothing to run');
    return 0;
  }
  const result = await runAlertsCommand({ command: i.alerts.command!, cwd: i.root, env: commandEnv(i.alerts.secrets ?? [], deps.env ?? process.env) });
  // Never into a file or a link that is there.
  rmSync(out, { force: true });
  writeFileSync(out, JSON.stringify(result), { flag: 'wx', mode: 0o600 });
  // The exit code and no word of what it printed.
  if (result.ok) say('the alerts command ended with exit code 0');
  else if (result.why === 'time') error(`the alerts command did not end within ${COMMAND_TIMEOUT_MS / 60_000} minutes`);
  else if (result.why === 'size') error(`the alerts command printed more than ${COMMAND_MAX_BYTES / 1024 / 1024} MB`);
  else if (result.why === 'start') error('the alerts command could not be started');
  else error(result.code === undefined ? 'the alerts command was ended by a signal' : `the alerts command ended with exit code ${result.code}`);
  return 0;
}

export async function alertsFetch(argv: string[], deps: AlertsCliDeps = {}): Promise<number> {
  const i = inputs(argv, deps, { out: { type: 'string' }, 'command-out': { type: 'string' } });
  const out = required(i.v, 'out');
  const given = i.alerts?.source === 'command' ? takeCommandResult(required(i.v, 'command-out')) : undefined;
  const fromCommand = (environment: string, result: CommandResult | null): AlertSource => {
    if (result === null) throw new AlertReadError('github');
    return commandSource({ environment, result: () => result });
  };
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
    const source = given === undefined ? toolSource(a, i.now, deps) : fromCommand(a.environment, given);
    const h = await readAlerts(a, i, source);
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

/**
 * The records that match this job's own checkout of the default branch, by the checks of the read. The job that made
 * them may have run code of the project (`source: command`), and the branch may have moved since.
 */
function matching(a: Alerts, records: AnyRecord[], root: string, budgetMs: number): AnyRecord[] {
  if (records.every((r) => 'light' in r)) return records;
  let repo: RepoView;
  try {
    repo = gitRepoView(root, 'HEAD', budgetMs);
  } catch {
    throw new AlertReadError('repository');
  }
  const found = records.filter((r) => 'light' in r || recordMatches(r, { ...(a.project === undefined ? {} : { project: a.project }), repo }));
  // Without git's answer nothing says that a record is wrong: the next read tries again.
  if (found.length < records.length && repo.late?.()) throw new AlertReadError('slow');
  return found;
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
  let h = received(() => (from === '-' ? (deps.stdin ?? (() => readFileSync(0, 'utf8')))() : readFileSync(from, 'utf8')), a.source, result);
  // The fetch job saw a public repository: nothing to write, and the run stays red.
  if (h.status === 'public') return 1;
  let unmatched = 0;
  if (h.status === 'ok') {
    try {
      const records = matching(a, h.records, i.root, deps.gitBudgetMs ?? WRITE_GIT_BUDGET_MS);
      unmatched = h.records.length - records.length;
      h = { ...h, records };
    } catch (e) {
      if (!(e instanceof AlertReadError)) throw e;
      h = handover('failed', { reason: e.reason });
    }
    if (unmatched > 0) process.stderr.write(`::warning::${unmatched} record(s) of the read do not match the repository and were left out\n`);
  }
  if (h.status === 'failed') {
    const env = deps.env ?? process.env;
    const id = env['GITHUB_RUN_ID'] ?? '';
    const run = /^\d+$/.test(id) ? `${serverUrl(env)}/${required(i.v, 'repo')}/actions/runs/${id}` : undefined;
    await writeFailure(i.gh, h, i.now, run);
    error(h.reason === 'slow' ? 'the repository could not be read in time; the next read tries again'
      : h.reason !== 'ended' ? 'the alerts could not be read' : `the run ended early, before the alerts were read${run === undefined ? '' : `: ${run}`}`);
    return 1;
  }

  // Read again: a ticket that appeared meanwhile is not doubled.
  const own = await i.gh.own();
  const tickets = await i.gh.complete(own.tickets, keysOf(h.records));
  const d = judge(a, h.records, tickets, (own.overview === null ? null : readState(own.overview.body)) ?? EMPTY_STATE, i.now, i.root);
  // A command's alerts have no address.
  const link = a.source === 'command' ? undefined
    : (r: AlertRecord): string => alertLink({ kind: a.source as 'sentry' | 'glitchtip', url: a.url!, organization: a.organization! }, r.id);
  let failed = 0;
  for (const action of d.actions) {
    try {
      if (action.do === 'open') {
        const t = ticketText(action.record, {
          round: action.round, environment: a.environment,
          ...(link === undefined ? {} : { tool: TOOL[a.source as 'sentry' | 'glitchtip'], link: link(action.record) }),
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
  const lists = { full: h.full, notShown: { ...h, unmatched } };
  d.state.shown = shownHash(d, lists);
  await saveOverview(i.gh, own.overview, overviewText(d, { ...lists, now: i.now, ...(link === undefined ? { noLinks: true } : { link }) }));
  return failed === 0 ? 0 : 1;
}

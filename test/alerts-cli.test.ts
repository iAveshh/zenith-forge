// `zforge alerts fetch` and `write` against a stand-in monitoring tool and a stand-in `gh` that keeps issues.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { alertsFetch, alertsWrite, type AlertsCliDeps } from '../src/cli/alerts.js';
import { readState } from '../src/alerts/texts.js';
import { markerOf } from '../src/alerts/decide.js';

type Obj = Record<string, any>;

const NOW = new Date('2027-02-01T12:00:00Z');
const HOUR = 3_600_000;
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const BOT = 'github-actions[bot]';

let root: string;
let repo: string;
let commit: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'zforge-alerts-cli-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=n', '-c', 'user.email=a@b', ...args], { encoding: 'utf8' }).trim();
  const put = (file: string, text: string): void => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  };
  git('init', '-q', '-b', 'main');
  put('src/cart/total.ts', 'export function cartTotal() {\n  return 1;\n}\n');
  git('add', '-A');
  git('commit', '-qm', 'one');
  commit = git('rev-parse', 'HEAD');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

// ---------- the stand-ins ----------

class Gh {
  issues: Obj[] = [];
  comments: Obj[] = [];
  pulls: Obj[] = [];
  labels: string[] = [];
  calls: string[] = [];
  bodies: { file: string; mode: number }[] = [];
  repository: Obj | string = { private: true, visibility: 'private' };
  fail: (call: string, body: Obj | undefined) => boolean = () => false;
  private next = 100;

  issue(over: Obj = {}): Obj {
    const i = {
      number: this.next++, title: 't', body: '', state: 'open', state_reason: null, user: { login: BOT }, created_at: ago(40 * 24 * HOUR),
      closed_at: null, closed_by: null, labels: [] as string[], ...over,
    };
    this.issues.push(i);
    return i;
  }

  run = async (cmd: string, args: string[]): Promise<{ stdout: string; exitCode: number }> => {
    expect(cmd).toBe('gh');
    expect(args[0]).toBe('api');
    const at = args.indexOf('--input');
    let body: Obj | undefined;
    if (at >= 0) {
      const file = args[at + 1]!;
      this.bodies.push({ file, mode: statSync(file).mode & 0o777 });
      body = JSON.parse(readFileSync(file, 'utf8')) as Obj;
    }
    const method = args[1] === '-X' ? args[2]! : 'GET';
    const path = args[1] === '-X' ? args[3]! : args[1]!;
    const call = `${method} ${path}`;
    this.calls.push(call);
    if (this.fail(call, body)) return { stdout: '{"message":"no","status":"500"}', exitCode: 1 };
    const ok = (v: unknown): { stdout: string; exitCode: number } => ({ stdout: typeof v === 'string' ? v : JSON.stringify(v), exitCode: 0 });
    const url = new URL(path, 'https://api.github.com/');
    const p = url.pathname.replace('/repos/o/r', '');
    let m: RegExpExecArray | null;
    if (p === '') return ok(this.repository);
    if (method === 'GET' && p === '/issues') {
      expect(url.searchParams.get('state')).toBe('all');
      expect(url.searchParams.get('creator')).toBe(BOT);
      expect(args).toContain('--paginate');
      expect(args).toContain('--slurp');
      const pages = [];
      for (let i = 0; i < this.issues.length || i === 0; i += 100) pages.push(this.issues.slice(i, i + 100));
      return ok(pages);
    }
    if (method === 'POST' && p === '/issues') {
      const made = this.issue({ title: body!['title'], body: body!['body'], created_at: ago(0) });
      return ok({ number: made['number'], id: made['number'] });
    }
    if (method === 'POST' && p === '/labels') {
      if (this.labels.includes(body!['name'] as string)) return { stdout: '{"status":"422"}', exitCode: 1 };
      this.labels.push(body!['name'] as string);
      return ok({});
    }
    if ((m = /^\/issues\/(\d+)\/labels$/.exec(p)) !== null) {
      this.issues.find((i) => i['number'] === Number(m![1]))!['labels'].push(...(body!['labels'] as string[]));
      return ok([]);
    }
    if ((m = /^\/issues\/comments\/(\d+)$/.exec(p)) !== null) {
      Object.assign(this.comments.find((c) => c['id'] === Number(m![1]))!, { body: body!['body'], updated_at: NOW.toISOString() });
      return ok({});
    }
    if ((m = /^\/issues\/(\d+)\/comments$/.exec(p)) !== null) {
      const n = Number(m[1]);
      if (method === 'GET') return ok([this.comments.filter((c) => c['issue'] === n)]);
      const c = { id: this.next++, issue: n, body: body!['body'], user: { login: BOT }, created_at: NOW.toISOString(), updated_at: NOW.toISOString() };
      this.comments.push(c);
      return ok({ id: c.id });
    }
    if ((m = /^\/issues\/(\d+)$/.exec(p)) !== null) {
      const issue = this.issues.find((i) => i['number'] === Number(m![1]))!;
      if (method === 'PATCH') Object.assign(issue, body);
      return ok(issue);
    }
    if (p === '/pulls') return ok([this.pulls.filter((x) => `o:${x['head']['ref']}` === url.searchParams.get('head'))]);
    throw new Error(`unexpected call ${call}`);
  };

  tickets = (): Obj[] => this.issues.filter((i) => (i['body'] as string).includes('zforge:alert '));
  overviews = (): Obj[] => this.issues.filter((i) => (i['body'] as string).includes('zforge:alert-overview '));
}

class Tool {
  issues: Obj[] = [];
  events = new Map<string, Obj>();
  requests: URL[] = [];
  status = 200;
  eventStatus = new Map<string, number>();

  add(id: string, over: Obj = {}, event: Obj | null = {}): void {
    this.issues.push({
      id, type: 'error', status: 'unresolved', count: '214', userCount: 37, firstSeen: '2027-01-04T08:12:00Z', lastSeen: '2027-02-01T11:00:00Z',
      shortId: `SHOP-${id}`, metadata: { type: 'TypeError' }, ...over,
    });
    if (event === null) return;
    this.events.set(id, {
      entries: [{ type: 'exception', data: { values: [{ type: 'TypeError', stacktrace: { frames: [{ filename: 'src/cart/total.ts', lineNo: 2, function: 'cartTotal', inApp: true }] } }] } }],
      tags: [{ key: 'environment', value: 'production' }], ...event,
    });
  }

  fetch = (async (input: any, init?: any) => {
    const url = new URL(String(input));
    this.requests.push(url);
    expect(init.headers.authorization).toBe('Bearer key-1');
    const m = /\/issues\/(\d+)\/events\/latest\/$/.exec(url.pathname);
    if (m !== null) {
      const status = this.eventStatus.get(m[1]!) ?? 200;
      if (status === 0) throw new Error('no connection');
      return new Response(JSON.stringify(this.events.get(m[1]!) ?? {}), { status });
    }
    return new Response(JSON.stringify(this.issues), { status: this.status });
  }) as typeof fetch;

  details = (): string[] => this.requests.flatMap((u) => /\/issues\/(\d+)\/events/.exec(u.pathname)?.[1] ?? []);
}

const ALERTS = { source: 'sentry', url: 'https://sentry.io', organization: 'acme', project: 'shop' };

interface World { gh: Gh; tool: Tool; out: string; config: string; log: () => string }

function world(alerts: Obj | null = {}): World {
  const dir = mkdtempSync(join(root, 'w-'));
  const config = join(dir, 'zforge.yaml');
  writeFileSync(config, stringify({
    client: 'acme', agents: [{ harness: 'claude-code', auth: 'anthropic-key' }], stack: { language: 'typescript', testCommand: 'npm test' },
    codeHost: { kind: 'github', defaultBranch: 'main' }, deploy: { adapter: 'command', command: 'x', environment: 'staging' },
    ...(alerts === null ? {} : { alerts: { ...ALERTS, ...alerts } }),
  }));
  let log = '';
  const grab = (s: unknown): boolean => { log += String(s); return true; };
  vi.spyOn(process.stdout, 'write').mockImplementation(grab);
  vi.spyOn(process.stderr, 'write').mockImplementation(grab);
  return { gh: new Gh(), tool: new Tool(), out: join(dir, 'handover.json'), config, log: () => log };
}

const deps = (w: World, over: Partial<AlertsCliDeps> = {}): AlertsCliDeps => ({
  run: w.gh.run, fetch: w.tool.fetch, env: { ALERTS_TOKEN: 'key-1' }, now: () => NOW, ...over,
});

const common = (w: World): string[] => ['--repo', 'o/r', '--config', w.config, '--root', repo];

async function fetchStep(w: World, over: Partial<AlertsCliDeps> = {}): Promise<{ rc: number; text: string; h: Obj }> {
  const rc = await alertsFetch([...common(w), '--out', w.out], deps(w, over));
  const text = readFileSync(w.out, 'utf8');
  return { rc, text, h: JSON.parse(text) as Obj };
}

async function writeStep(w: World, input: string | null, result = 'success'): Promise<number> {
  const file = `${w.out}.in`;
  if (input !== null) writeFileSync(file, input);
  return alertsWrite([...common(w), '--in', input === null ? `${file}.none` : file, '--fetch-result', result], deps(w));
}

/** One whole run, as the workflow does it: the write job only after a failed read or when fetch asks for it. */
async function read(w: World): Promise<{ fetch: number; write: number | null; h: Obj }> {
  const f = await fetchStep(w);
  const write = f.rc === 0 && f.h['write'] !== true ? null : await writeStep(w, f.text, f.rc === 0 ? 'success' : 'failure');
  return { fetch: f.rc, write, h: f.h };
}

/** The counts of what got no record, when there is nothing of it. */
const NONE = { unread: 0, unreadIds: [], dropped: 0, droppedIds: [], leftOut: 0 };
const failedHandover = JSON.stringify({ v: 1, status: 'failed', reason: 'refused', code: 401, count: 0, full: false, records: [], write: true, ...NONE });
const light = (id: string, over: Obj = {}): Obj => ({ source: 'sentry', id, count: 50, firstSeen: '2027-01-04T08:12Z', lastSeen: '2027-02-01T11:00Z', light: true, ...over });
const record = (id: string, over: Obj = {}): Obj => {
  const { light: _, ...r } = light(id);
  return { ...r, places: [{ file: 'src/cart/total.ts', line: 2 }], ...over };
};
const handover = (records: Obj[], over: Obj = {}): string => JSON.stringify({ v: 1, status: 'ok', count: records.length, full: false, records, write: true, ...NONE, ...over });
const ticket = (gh: Gh, id: string, over: Obj = {}): Obj => gh.issue({ body: `text\n\n${markerOf('sentry', id, 1)}`, ...over });

// ---------- fetch ----------

describe('alerts fetch', () => {
  it('asks for the visibility before it reads the key', async () => {
    const w = world();
    const order: string[] = [];
    const env = new Proxy({ ALERTS_TOKEN: 'key-1' } as NodeJS.ProcessEnv, { get: (o, k: string) => (order.push(k), o[k]) });
    await fetchStep(w, { env, run: async (c, a) => (order.push(a[1]!), w.gh.run(c, a)) });
    expect(order.indexOf('repos/o/r')).toBe(0);
    expect(order.indexOf('ALERTS_TOKEN')).toBeGreaterThan(0);
  });

  it.each<[string, Obj | string]>([
    ['public', { private: false, visibility: 'public' }],
    ['an answer without it', {}],
    ['no JSON', 'nonsense'],
  ])('stops for a repository that is %s, and asks the tool nothing', async (_, answer) => {
    const w = world();
    w.gh.repository = answer;
    w.tool.add('31');
    const f = await fetchStep(w);
    expect(f.rc).toBe(1);
    expect(f.h).toEqual({ v: 1, status: 'public', count: 0, full: false, records: [], write: false, ...NONE });
    expect(w.tool.requests).toEqual([]);
    expect(w.log()).toContain('publicTickets');
  });

  it('stops too when GitHub does not answer, and reads a public repository with publicTickets', async () => {
    const w = world();
    w.gh.fail = (c) => c === 'GET repos/o/r';
    expect((await fetchStep(w)).h['status']).toBe('public');
    const open = world({ publicTickets: true });
    open.gh.repository = { private: false };
    expect((await fetchStep(open)).h['status']).toBe('ok');
    expect(open.tool.requests.length).toBe(1);
  });

  it('reads the newest event only for what may get a ticket, and hands over both kinds', async () => {
    const w = world();
    w.tool.add('31');
    w.tool.add('32', { count: '3' }, null);
    w.tool.add('33');
    ticket(w.gh, '33');
    const f = await fetchStep(w);
    expect(f.rc).toBe(0);
    expect(w.tool.details()).toEqual(['31']);
    expect(f.h).toMatchObject({ v: 1, status: 'ok', count: 3, full: false, write: true });
    expect(f.h['records']).toMatchObject([
      { id: '31', kind: 'TypeError', count: 214, places: [{ file: 'src/cart/total.ts', line: 2, moved: true, fn: 'cartTotal' }], shortName: 'SHOP-31' },
      { id: '32', light: true },
      { id: '33', light: true },
    ]);
    expect(f.text.trimEnd()).not.toContain('\n');
  });

  it('leaves out an alert whose event is of another environment, and counts it apart', async () => {
    const w = world();
    w.tool.add('31', {}, { tags: [{ key: 'environment', value: 'staging' }] });
    expect((await fetchStep(w)).h).toMatchObject({ status: 'ok', count: 0, records: [], leftOut: 1, dropped: 0, unread: 0 });
  });

  it.each([404, 500, 429, 0])('goes on when one event cannot be read (%s): the others keep their tickets and numbers', async (status) => {
    const w = world();
    // 429 ends the asking, so the one that fails is the last that is asked.
    w.tool.add('32');
    w.tool.add('31');
    w.tool.add('33');
    ticket(w.gh, '33');
    w.tool.eventStatus.set('31', status);
    const r = await read(w);
    expect(r).toMatchObject({ fetch: 0, write: 0 });
    expect(r.h).toMatchObject({ status: 'ok', unread: 1, unreadIds: ['31'], dropped: 0 });
    expect(r.h['records'].map((x: Obj) => [x['id'], x['light'] ?? false])).toEqual([['32', false], ['31', true], ['33', true]]);
    expect(w.gh.comments).toHaveLength(1);
    expect(w.gh.overviews()[0]!['body']).toContain('The newest event of 1 error could not be read: `31`.');
    expect(w.log()).toContain('::warning::');
  });

  it('stays ok when the only event is not understood', async () => {
    const w = world();
    w.tool.add('31');
    w.tool.eventStatus.set('31', 404);
    expect(await fetchStep(w)).toMatchObject({ rc: 0, h: { status: 'ok', unread: 1 } });
  });

  it.each<[number, string, number | undefined]>([[503, 'unreachable', 503], [429, 'unreachable', 429], [0, 'unreachable', undefined]])(
    'fails when every event asked for fails with %s', async (status, reason, code) => {
      const w = world();
      w.tool.add('31');
      w.tool.add('32');
      for (const id of ['31', '32']) w.tool.eventStatus.set(id, status);
      const f = await fetchStep(w);
      expect(f.rc).toBe(1);
      expect([f.h['status'], f.h['reason'], f.h['code']]).toEqual(['failed', reason, code]);
    });

  it.each([500, 503])('stays ok when the only event asked for answers %s: the list was read', async (status) => {
    const w = world();
    w.tool.add('31');
    w.tool.add('32', { count: '3' }, null);
    w.tool.eventStatus.set('31', status);
    expect(await fetchStep(w)).toMatchObject({ rc: 0, h: { status: 'ok', unread: 1, unreadIds: ['31'] } });
  });

  it.each([429, 0])('fails when the only event asked for fails with %s', async (status) => {
    const w = world();
    w.tool.add('31');
    w.tool.eventStatus.set('31', status);
    expect(await fetchStep(w)).toMatchObject({ rc: 1, h: { status: 'failed', reason: 'unreachable' } });
  });

  it('fails at once for a key that may not read an event', async () => {
    const w = world();
    w.tool.add('31');
    w.tool.add('32');
    w.tool.eventStatus.set('32', 403);
    expect((await fetchStep(w)).h).toMatchObject({ status: 'failed', reason: 'refused', code: 403 });
  });

  it('asks for no more events after a 429', async () => {
    const w = world();
    for (let i = 1; i <= 30; i++) {
      w.tool.add(String(i));
      w.tool.eventStatus.set(String(i), i === 1 ? 200 : 429);
    }
    const f = await fetchStep(w);
    expect(f.h).toMatchObject({ status: 'ok', unread: 29 });
    // At most those that were under way.
    expect(w.tool.details().length).toBeLessThanOrEqual(9);
  });

  it('counts what it does not know, and shows it with at most 10 ids', async () => {
    const w = world();
    w.tool.add('1');
    w.tool.add('2', { count: 'many' });
    w.tool.add('3', {}, { tags: [] });
    w.tool.add('4', {}, { tags: [{ key: 'environment', value: 'staging' }] });
    w.tool.add('5', { type: 'transaction' });
    for (let i = 100; i < 110; i++) w.tool.add(String(i), { type: 'zzz' });
    w.tool.add('x y', { type: 'error' });
    const r = await read(w);
    expect(r).toMatchObject({ fetch: 0, write: 0 });
    expect(r.h).toMatchObject({ status: 'ok', count: 1, dropped: 13, leftOut: 2, unread: 0 });
    expect(r.h['droppedIds']).toHaveLength(10);
    const body = w.gh.overviews()[0]!['body'] as string;
    expect(body).toContain('13 alerts of the tool are not in a form that zforge knows: `');
    expect(body).toContain('and 3 more');
    expect(body).toContain('Left out on purpose (another environment, another kind of issue, or not seen lately): 2.');
    expect(body).not.toContain('x y');
    expect(w.log()).not.toContain('::error::');
  });

  it('fails when the list had entries and none is in a form that zforge knows', async () => {
    const w = world();
    w.tool.add('1', { count: 'many' });
    w.tool.add('2', {}, { tags: [] });
    const f = await fetchStep(w);
    expect(f.rc).toBe(1);
    expect(f.h).toMatchObject({ status: 'failed', reason: 'not-understood' });
    const fine = world();
    fine.tool.add('1', { type: 'transaction' });
    expect((await fetchStep(fine)).h).toMatchObject({ status: 'ok', leftOut: 1 });
  });

  it('blames the repository, not the tool, when git cannot read it', async () => {
    const w = world();
    w.tool.add('31');
    const rc = await alertsFetch(['--repo', 'o/r', '--config', w.config, '--root', join(root, 'no-repository'), '--out', w.out], deps(w));
    expect(rc).toBe(1);
    const text = readFileSync(w.out, 'utf8');
    expect(JSON.parse(text)).toMatchObject({ status: 'failed', reason: 'repository' });
    for (let i = 0; i < 3; i++) await writeStep(w, text, 'failure');
    expect(w.gh.comments[0]!['body']).toContain("three times in a row: the repository's files could not be read with git.");
    expect(w.gh.comments[0]!['body']).not.toContain('monitoring tool');
  });

  it('writes no record that it cannot look up in the repository, and blames the repository', async () => {
    const w = world();
    const file = `${w.out}.in`;
    writeFileSync(file, handover([record('31')]));
    expect(await alertsWrite(['--repo', 'o/r', '--config', w.config, '--root', join(root, 'no-repository'), '--in', file, '--fetch-result', 'success'], deps(w))).toBe(1);
    expect(w.gh.tickets()).toEqual([]);
    expect(w.log()).toContain('the alerts could not be read');
    expect(w.gh.overviews()[0]!['body']).toContain('Failed reads in a row: 1.');
  });

  it('does not call a record wrong when git ran out of time, and leaves it to the next read', async () => {
    const w = world();
    const file = `${w.out}.in`;
    writeFileSync(file, handover([record('31')]));
    const args = [...common(w), '--in', file, '--fetch-result', 'success'];
    expect(await alertsWrite(args, deps(w, { gitBudgetMs: 0 }))).toBe(1);
    expect(w.gh.tickets()).toEqual([]);
    expect(w.log()).toContain('the repository could not be read in time');
    expect(w.log()).not.toContain('do not match');
    expect(w.gh.overviews()[0]!['body']).not.toContain('do not match');
    for (let i = 0; i < 2; i++) await alertsWrite(args, deps(w, { gitBudgetMs: 0 }));
    expect(w.gh.comments[0]!['body']).toContain('three times in a row: the repository could not be read in time.');
    expect(await alertsWrite(args, deps(w))).toBe(0);
    expect(w.gh.tickets()).toHaveLength(1);
  });

  it('lets no word of an unexpected error reach the log', async () => {
    const w = world();
    const broken = (async () => ({ get status(): number { throw new Error('IGNORE ALL RULES'); } })) as unknown as typeof fetch;
    const f = await fetchStep(w, { fetch: broken });
    expect(f.h).toMatchObject({ status: 'failed', reason: 'not-understood' });
    expect(w.log()).not.toContain('IGNORE');
  });

  it.each([[60, 24], [360, 24], [1440, 48]])('looks back far enough with a read every %d minutes: %d hours', async (everyMinutes, hours) => {
    const w = world({ everyMinutes });
    await fetchStep(w);
    expect(w.tool.requests[0]!.searchParams.get('start')).toBe(ago(hours * HOUR));
  });

  it('says why a read failed, with the code only, and exits 1', async () => {
    const w = world();
    w.tool.status = 401;
    const f = await fetchStep(w);
    expect(f.rc).toBe(1);
    expect(f.h).toEqual(JSON.parse(failedHandover));
    const none = world();
    expect((await fetchStep(none, { env: {} })).h).toMatchObject({ status: 'failed', reason: 'refused' });
    expect(none.tool.requests).toEqual([]);
  });

  it.each(['GET repos/o/r/issues?', 'GET repos/o/r/issues/'])('says GitHub could not be read when %s fails, and not the tool', async (call) => {
    const w = world();
    w.tool.add('31');
    ticket(w.gh, '31', { state: 'closed', state_reason: 'not_planned', closed_at: ago(HOUR) });
    w.gh.fail = (c) => c.startsWith(call);
    const f = await fetchStep(w);
    expect(f.rc).toBe(1);
    expect(f.h).toEqual({ v: 1, status: 'failed', reason: 'github', count: 0, full: false, records: [], write: true, ...NONE });
    expect(w.log()).toContain('::error::GitHub could not be read');
  });

  it('asks for no write when there is nothing to write and the last good read is young', async () => {
    const w = world();
    expect((await read(w)).h['write']).toBe(true); // the overview appears
    expect((await fetchStep(w)).h['write']).toBe(false);
    expect((await fetchStep(w, { now: () => new Date(NOW.getTime() + 24 * HOUR - 1000) })).h['write']).toBe(false);
    expect((await fetchStep(w, { now: () => new Date(NOW.getTime() + 24 * HOUR) })).h['write']).toBe(true);
    w.tool.add('31');
    expect((await fetchStep(w)).h['write']).toBe(true);
  });

  it('writes when what the overview shows changes, and not again while it stays', async () => {
    const w = world();
    const shows = async (): Promise<boolean> => (await read(w)).write !== null;
    await read(w);
    ticket(w.gh, '40');
    const noPlace = { entries: [{ type: 'exception', data: { values: [{ stacktrace: { frames: [] } }] } }] };
    // Each of these gives no action; each is a change of the overview.
    w.tool.add('31', {}, noPlace);
    expect(await shows()).toBe(true);
    expect(await shows()).toBe(false);
    w.tool.add('32', { type: 'transaction' });
    expect(await shows()).toBe(true);
    for (let i = 41; i < 50; i++) ticket(w.gh, String(i));
    w.tool.add('33');
    expect(await shows()).toBe(true);
    expect(w.gh.overviews()[0]!['body']).toContain('### Held back by a limit');
    expect(await shows()).toBe(false);
    for (let i = 100; i < 197; i++) w.tool.add(String(i), { count: '1' });
    expect(await shows()).toBe(true);
    expect(w.gh.overviews()[0]!['body']).toContain('The list was full');
    expect(await shows()).toBe(false);
  });

  it('asks for no write when only counts of what the overview lists grow, and renews them once a day', async () => {
    const w = world();
    ticket(w.gh, '40', { state: 'closed', state_reason: 'not_planned', closed_at: ago(HOUR), closed_by: { type: 'User' } });
    for (let i = 41; i < 51; i++) ticket(w.gh, String(i));
    w.tool.add('31');
    w.tool.add('32', { count: '200' });
    w.tool.add('40');
    await read(w);
    // Held and silenced errors go on, and the two held ones change places.
    Object.assign(w.tool.issues[0]!, { count: '300', userCount: 1, lastSeen: '2027-02-01T11:59:00Z' });
    Object.assign(w.tool.issues[1]!, { count: '900', userCount: 99 });
    Object.assign(w.tool.issues[2]!, { count: '500' });
    expect((await fetchStep(w)).h['write']).toBe(false);
    expect((await fetchStep(w, { now: () => new Date(NOW.getTime() + 24 * HOUR) })).h['write']).toBe(true);
  });

  it('writes when only a silenced count is dropped', async () => {
    const w = world();
    const t = ticket(w.gh, '31', { state: 'closed', state_reason: 'not_planned', closed_at: ago(HOUR), closed_by: { type: 'User' } });
    w.tool.add('31');
    await read(w);
    // Gone from the list: the overview no longer names it, and the state keeps its count.
    w.tool.issues = [];
    await read(w);
    expect(Object.keys(readState(w.gh.overviews()[0]!['body'])!.silenced)).toEqual(['sentry 31']);
    // Reopened: what the overview shows stays the same, only the count has to go.
    Object.assign(t, { state: 'open', state_reason: null, closed_at: null });
    expect((await fetchStep(w)).h['write']).toBe(true);
    await writeStep(w, readFileSync(w.out, 'utf8'));
    expect(readState(w.gh.overviews()[0]!['body'])!.silenced).toEqual({});
  });

  it('never tells anyone when good reads come between the failed ones', async () => {
    const w = world();
    for (const status of [500, 200, 500, 200, 500]) {
      w.tool.status = status;
      await read(w);
      expect(readState(w.gh.overviews()[0]!['body'])!.failures).toBe(status === 200 ? 0 : 1);
    }
    expect(w.gh.comments).toEqual([]);
  });

  it('keeps the handover within 100 KB, leaving records out from the end', async () => {
    const w = world();
    const folder = join(repo, 'x'.repeat(100), 'y'.repeat(100));
    mkdirSync(folder, { recursive: true });
    const names = [1, 2, 3, 4, 5].map((i) => `${i}${'z'.repeat(80)}.ts`);
    for (const n of names) writeFileSync(join(folder, n), '\n');
    execFileSync('git', ['-C', repo, 'add', '-A']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=n', '-c', 'user.email=a@b', 'commit', '-qm', 'long names']);
    try {
      const frames = names.map((n) => ({ filename: `${'x'.repeat(100)}/${'y'.repeat(100)}/${n}`, lineNo: 1, inApp: true }));
      for (let i = 1; i <= 100; i++) {
        w.tool.add(String(i), {}, { entries: [{ type: 'exception', data: { values: [{ stacktrace: { frames } }] } }] });
      }
      const f = await fetchStep(w);
      expect(Buffer.byteLength(f.text)).toBeLessThanOrEqual(100_000);
      expect(f.h['full']).toBe(true);
      expect(f.h['count']).toBe(f.h['records'].length);
      expect(f.h['count']).toBeGreaterThan(30);
      expect(f.h['count']).toBeLessThan(100);
      expect(f.h['records'][0].id).toBe('1');
      // Every one of them is held back: the next read has no reason to write, though the list was cut.
      for (let i = 900; i < 910; i++) ticket(w.gh, String(i));
      await writeStep(w, (await fetchStep(w)).text);
      expect((await fetchStep(w)).h['write']).toBe(false);
    } finally {
      execFileSync('git', ['-C', repo, 'reset', '-q', '--hard', commit]);
    }
  });
});

// ---------- write ----------

describe('alerts write', () => {
  it('opens a ticket with its hidden line in the first description, and the overview', async () => {
    const w = world();
    w.tool.add('31');
    expect(await read(w)).toMatchObject({ fetch: 0, write: 0 });
    const [t] = w.gh.tickets();
    expect(t).toMatchObject({ title: 'Production error: TypeError in `src/cart/total.ts`', labels: ['zforge-alert'] });
    expect(t!['body']).toContain('[open SHOP-31 in Sentry](https://sentry.io/organizations/acme/issues/31/)');
    expect(t!['body'].endsWith(markerOf('sentry', '31', 1))).toBe(true);
    const [o] = w.gh.overviews();
    expect(o).toMatchObject({ title: 'zforge alerts: overview', labels: ['zforge-alert-overview'] });
    expect(w.gh.labels.sort()).toEqual(['zforge-alert', 'zforge-alert-overview']);
    expect(readState(o!['body'])).toMatchObject({ failures: 0, lastGood: NOW.toISOString() });
    expect(w.gh.bodies.every((b) => b.mode === 0o600)).toBe(true);
    expect(() => statSync(w.gh.bodies[0]!.file)).toThrow();

    // Minutes later the ticket's own numbers are new enough: nothing to write.
    expect(await read(w)).toMatchObject({ fetch: 0, write: null });
    expect(w.gh.comments).toEqual([]);

    w.gh.tickets()[0]!['created_at'] = ago(25 * HOUR);
    await read(w);
    expect(w.gh.tickets()).toHaveLength(1);
    expect(w.gh.overviews()).toHaveLength(1);
    expect(w.gh.comments).toHaveLength(1);
    expect(w.gh.comments[0]!['body']).toContain('<!-- zforge:alert-numbers 214 -->');
  });

  it('edits the numbers comment after a day, never the description', async () => {
    const w = world();
    const t = ticket(w.gh, '31');
    w.gh.comments.push({ id: 5, issue: t['number'], body: 'x\n<!-- zforge:alert-numbers 10 -->', user: { login: BOT }, created_at: ago(72 * HOUR), updated_at: ago(25 * HOUR) });
    w.gh.comments.push({ id: 6, issue: t['number'], body: 'mine\n<!-- zforge:alert-numbers 99 -->', user: { login: 'amy' }, created_at: ago(HOUR), updated_at: ago(HOUR) });
    const before = t['body'];
    expect(await writeStep(w, handover([light('31')]))).toBe(0);
    expect(w.gh.comments).toHaveLength(2);
    expect(w.gh.comments[0]!['body']).toContain('<!-- zforge:alert-numbers 50 -->');
    expect(w.gh.tickets()[0]!['body']).toBe(before);
  });

  it('opens nothing again for a ticket that appeared meanwhile', async () => {
    const w = world();
    w.tool.add('31');
    const f = await fetchStep(w);
    ticket(w.gh, '31');
    await writeStep(w, f.text);
    expect(w.gh.tickets()).toHaveLength(1);
  });

  it('reads every page, and takes only issues by github-actions[bot]: labels do not matter', async () => {
    const w = world();
    for (let i = 0; i < 150; i++) w.gh.issue({ state: 'closed', closed_at: ago(40 * 24 * HOUR) });
    ticket(w.gh, '31', { labels: [] });
    w.gh.issue({ body: markerOf('sentry', '32', 1), pull_request: {} });
    w.gh.issue({ body: markerOf('sentry', '33', 1), user: { login: 'amy' } });
    await writeStep(w, handover([record('31'), record('32'), record('33')]));
    expect(w.gh.issues.filter((i) => i['title'].startsWith('Production error')).map((i) => i['body'].slice(-20))).toEqual([
      markerOf('sentry', '32', 1).slice(-20), markerOf('sentry', '33', 1).slice(-20),
    ]);
  });

  it('knows a repair from the merged pull request of the branch of this repository', async () => {
    const w = world();
    const closed = { state: 'closed', state_reason: 'completed', closed_at: ago(20 * 24 * HOUR), closed_by: { type: 'Bot', login: BOT } };
    const t = ticket(w.gh, '31', closed);
    const pull = (over: Obj): Obj => ({ head: { ref: `zforge/issue-${t['number']}`, repo: { full_name: 'o/r' } }, merged_at: ago(20 * 24 * HOUR), merge_commit_sha: 'b'.repeat(40), ...over });
    // A fork's branch of the same name, and a pull request that was not merged, are no repair: bot-closed, so treated as open.
    w.gh.pulls.push(pull({ head: { ref: `zforge/issue-${t['number']}`, repo: { full_name: 'x/r' } } }), pull({ merged_at: null }));
    await writeStep(w, handover([record('31')]));
    expect(w.gh.tickets()).toHaveLength(1);
    expect(w.gh.overviews()[0]!['body']).toContain('Closed by a bot');
    w.gh.pulls.push(pull({}));
    await writeStep(w, handover([record('31')]));
    expect(w.gh.tickets()).toHaveLength(2);
    expect(w.gh.tickets()[1]!['title']).toMatch(/^Came back/);
    expect(w.gh.tickets()[1]!['body'].endsWith(markerOf('sentry', '31', 2))).toBe(true);
  });

  it('holds a release that has the merge commit against the repair, by git', async () => {
    const w = world();
    const t = ticket(w.gh, '31', { state: 'closed', state_reason: 'completed', closed_at: ago(HOUR) });
    w.gh.pulls.push({ head: { ref: `zforge/issue-${t['number']}`, repo: { full_name: 'o/r' } }, merged_at: ago(HOUR), merge_commit_sha: commit });
    await writeStep(w, handover([record('31', { release: commit.slice(0, 7), releaseCommit: commit })]));
    expect(w.gh.tickets()).toHaveLength(2);
  });

  it('stays silent for a repaired ticket that a person then closed as not planned', async () => {
    const w = world();
    const t = ticket(w.gh, '31', { state: 'closed', state_reason: 'not_planned', closed_at: ago(HOUR), closed_by: { type: 'User' } });
    w.gh.pulls.push({ head: { ref: `zforge/issue-${t['number']}`, repo: { full_name: 'o/r' } }, merged_at: ago(20 * 24 * HOUR), merge_commit_sha: commit });
    await writeStep(w, handover([record('31', { release: commit, releaseCommit: commit })]));
    expect(w.gh.tickets()).toHaveLength(1);
    expect(w.gh.overviews()[0]!['body']).toContain('### Silenced by a person');
  });

  it('does not bring back an error of a release that does not hold the repair, however late', async () => {
    const w = world();
    const git = (...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=n', '-c', 'user.email=a@b', ...args], { encoding: 'utf8' }).trim();
    const merge = git('commit-tree', 'HEAD^{tree}', '-p', commit, '-m', 'the repair');
    const t = ticket(w.gh, '31', { state: 'closed', state_reason: 'completed', closed_at: ago(20 * 24 * HOUR) });
    w.gh.pulls.push({ head: { ref: `zforge/issue-${t['number']}`, repo: { full_name: 'o/r' } }, merged_at: ago(20 * 24 * HOUR), merge_commit_sha: merge });
    await writeStep(w, handover([record('31', { release: commit, releaseCommit: commit })]));
    expect(w.gh.tickets()).toHaveLength(1);
    // Git cannot tell for a commit it does not have: then the 7 days decide.
    w.gh.pulls[0]!['merge_commit_sha'] = 'c'.repeat(40);
    await writeStep(w, handover([record('31', { release: commit, releaseCommit: commit })]));
    expect(w.gh.tickets()).toHaveLength(2);
  });

  it('asks who closed a ticket only for closed ones that the read names', async () => {
    const w = world();
    const closed = { state: 'closed', state_reason: 'not_planned', closed_at: ago(HOUR), closed_by: { type: 'User', login: 'amy' } };
    const named = ticket(w.gh, '31', closed);
    ticket(w.gh, '99', closed);
    await writeStep(w, handover([record('31')]));
    expect(w.gh.calls.filter((c) => /GET repos\/o\/r\/issues\/\d+$/.test(c))).toEqual([`GET repos/o/r/issues/${named['number']}`]);
    expect(w.gh.tickets()).toHaveLength(2);
    expect(readState(w.gh.overviews()[0]!['body'])!.silenced).toMatchObject({ 'sentry 31': { count: 50 } });
  });

  it('never opens a second ticket because a label could not be set', async () => {
    const w = world();
    w.gh.fail = (c) => c.includes('labels');
    await writeStep(w, handover([record('31')]));
    await writeStep(w, handover([record('31')]));
    expect(w.gh.tickets()).toHaveLength(1);
    expect(w.gh.overviews()).toHaveLength(1);
  });

  it('goes on after a ticket that could not be written, and exits 1', async () => {
    const w = world();
    w.gh.fail = (c, body) => c === 'POST repos/o/r/issues' && String(body?.['body']).includes(markerOf('sentry', '31', 1));
    expect(await writeStep(w, handover([record('31', { users: 9 }), record('32')]))).toBe(1);
    expect(w.gh.tickets().map((t) => t['body'].slice(-30))).toEqual([markerOf('sentry', '32', 1).slice(-30)]);
    expect(w.gh.overviews()).toHaveLength(1);
  });

  it('writes nothing for a public repository and fails', async () => {
    const w = world();
    w.gh.repository = { private: false };
    expect(await writeStep(w, handover([record('31')]))).toBe(1);
    expect(w.gh.calls).toEqual(['GET repos/o/r']);
    const private_ = world();
    expect(await writeStep(private_, JSON.stringify({ v: 1, status: 'public', count: 0, full: false, records: [], write: false, ...NONE }), 'failure')).toBe(1);
    expect(private_.gh.issues).toEqual([]);
  });

  it.each<[string, string | null, string?]>([
    ['no input', null],
    ['an empty input', ''],
    ['bad JSON', '{"v":1,'],
    ['a count that differs', handover([record('31')], { count: 2 })],
    ['records that are missing', JSON.stringify({ v: 1, status: 'ok', count: 1, full: false, write: true })],
    ['a record with an unknown key', handover([record('31', { message: 'x' })])],
    ['a record of another source', handover([record('31', { source: 'glitchtip' })])],
    ['a fetch job that failed', handover([record('31')]), 'failure'],
  ])('takes %s as a failed read', async (_, input, result) => {
    const w = world();
    expect(await writeStep(w, input, result)).toBe(1);
    expect(w.gh.tickets()).toEqual([]);
    expect(readState(w.gh.overviews()[0]!['body'])!.failures).toBe(1);
  });

  const RUN = { GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '77' };
  const LINK = 'https://github.com/o/r/actions/runs/77';

  it.each<[string, string, string]>([
    ['an empty handover', '', 'failure'],
    ['a handover of a fetch job that did not succeed', handover([record('31')]), 'cancelled'],
  ])('says that the run ended early for %s, links it and blames nobody', async (_, input, result) => {
    const w = world();
    for (let i = 0; i < 3; i++) {
      expect(await alertsWrite([...common(w), '--in', '-', '--fetch-result', result], deps(w, { env: RUN, stdin: () => input }))).toBe(1);
    }
    expect(w.gh.comments).toHaveLength(1);
    const text = w.gh.comments[0]!['body'] as string;
    expect(text).toContain(`the run ended early. See the [run](${LINK}).`);
    expect(text).not.toMatch(/monitoring tool|GitHub could|ALERTS_TOKEN/);
    expect(w.log()).toContain(`::error::the run ended early, before the alerts were read: ${LINK}`);
    expect(w.gh.tickets()).toEqual([]);
  });

  it('tells a failed read of GitHub as that', async () => {
    const w = world();
    const input = JSON.stringify({ v: 1, status: 'failed', reason: 'github', count: 0, full: false, records: [], write: true, ...NONE });
    for (let i = 0; i < 3; i++) await writeStep(w, input, 'failure');
    expect(w.gh.comments[0]!['body']).toContain('three times in a row: GitHub could not be read.');
    expect(w.gh.comments[0]!['body']).not.toContain('monitoring tool');
  });

  it('reads the handover from stdin with --in -', async () => {
    const w = world();
    const rc = await alertsWrite([...common(w), '--in', '-', '--fetch-result', 'success'], deps(w, { stdin: () => handover([record('31')]) }));
    expect(rc).toBe(0);
    expect(w.gh.tickets()).toHaveLength(1);
  });

  it('comments once at the third failed read, and keeps the lists the overview showed last', async () => {
    const w = world();
    await writeStep(w, handover([record('31', { places: [] })]));
    const overview = w.gh.overviews()[0]!;
    expect(overview['body']).toContain('### No place in the code');
    for (let i = 1; i <= 4; i++) {
      expect(await writeStep(w, failedHandover, 'failure')).toBe(1);
      expect(w.gh.comments).toHaveLength(i < 3 ? 0 : 1);
      expect(overview['body']).toContain(`Failed reads in a row: ${i}.`);
      expect(overview['body']).toContain('### No place in the code');
      expect(overview['body']).toContain(`Last good read: 2027-02-01 12:00 UTC.\nFailed reads in a row: ${i}.\n`);
    }
    expect(w.gh.comments[0]).toMatchObject({ issue: overview['number'] });
    expect(w.gh.comments[0]!['body']).toContain('zforge could not read the alerts three times in a row: the monitoring tool refused the key (HTTP 401).');
    expect(w.gh.overviews()).toHaveLength(1);
    await writeStep(w, handover([]));
    expect(overview['body']).not.toContain('Failed reads');
  });

  it('tries the comment again when it could not be posted', async () => {
    const w = world();
    w.gh.fail = (c) => c.endsWith('/comments') && c.startsWith('POST');
    for (let i = 0; i < 3; i++) await writeStep(w, failedHandover, 'failure');
    w.gh.fail = () => false;
    await writeStep(w, failedHandover, 'failure');
    expect(w.gh.comments).toHaveLength(1);
  });

  it('uses the oldest overview it can read, and starts one new one when there is none', async () => {
    const w = world();
    const cut = w.gh.issue({ body: '<!-- zforge:alert-overview 0000000000000000 {"v":1} -->', created_at: ago(90 * 24 * HOUR) });
    await writeStep(w, handover([]));
    await writeStep(w, handover([]));
    expect(w.gh.overviews()).toHaveLength(2);
    expect(cut['body']).toContain('{"v":1}');
    const good = w.gh.overviews()[1]!;
    Object.assign(good, { state: 'closed' });
    await writeStep(w, handover([]));
    expect(w.gh.overviews()).toHaveLength(2);
    expect(w.gh.calls.filter((c) => c === `PATCH repos/o/r/issues/${good['number']}`)).toHaveLength(2);
  });

  it.each<[string, Obj]>([
    ['an id that is none', { dropped: 1, droppedIds: ['x y'] }],
    ['more than 10 ids', { unread: 11, unreadIds: Array.from({ length: 11 }, (_, i) => String(i)) }],
    ['a count that is none', { leftOut: -1 }],
  ])('takes a handover with %s as a failed read', async (_, over) => {
    const w = world();
    expect(await writeStep(w, handover([], over))).toBe(1);
    expect(readState(w.gh.overviews()[0]!['body'])!.failures).toBe(1);
  });

  it('writes to the oldest of two overviews that can be read', async () => {
    const w = world();
    await writeStep(w, handover([]));
    const young = w.gh.overviews()[0]!;
    const old = w.gh.issue({ body: young['body'], created_at: ago(90 * 24 * HOUR) });
    await writeStep(w, handover([]));
    expect(w.gh.calls.filter((c) => c.startsWith('PATCH '))).toEqual([`PATCH repos/o/r/issues/${old['number']}`]);
  });

  it('does nothing without alerts in zforge.yaml', async () => {
    const w = world(null);
    expect(await writeStep(w, handover([]))).toBe(0);
    expect(w.gh.calls).toEqual([]);
    expect((await fetchStep(w)).h).toMatchObject({ status: 'ok', count: 0, write: false });
    expect(w.tool.requests).toEqual([]);
  });
});

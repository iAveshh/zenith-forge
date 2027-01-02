// `alerts.source: command`: a project's own script prints the alerts. Its output is untrusted like any alert.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { commandEnv, commandSource, runAlertsCommand, type CommandResult } from '../src/alerts/command.js';
import { checkAlert, checkLight, type RepoView } from '../src/alerts/checks.js';
import { AlertReadError } from '../src/alerts/source.js';

const root = mkdtempSync(join(tmpdir(), 'zforge-alerts-command-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const env = { PATH: process.env['PATH']!, HOME: root };
const run = (command: string, over: { timeoutMs?: number; maxBytes?: number; graceMs?: number } = {}): Promise<CommandResult> =>
  runAlertsCommand({ command, cwd: root, env, ...over });

const alive = (pid: number): boolean => {
  try {
    // A killed process that nobody has reaped yet is gone for us.
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
};
const gone = async (file: string): Promise<boolean> => {
  const pid = Number(readFileSync(join(root, file), 'utf8'));
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
  return !alive(pid);
};

describe('the environment of the command', () => {
  it('holds PATH, HOME, LANG and the named secrets, and nothing else', () => {
    const parent = { PATH: '/bin', HOME: '/h', LANG: 'C', MY_TOOL_TOKEN: 'k', GH_TOKEN: 't', ALERTS_TOKEN: 'a', GITHUB_ENV: '/e', RUNNER_TEMP: '/r', EMPTY: '' };
    expect(commandEnv(['MY_TOOL_TOKEN', 'EMPTY', 'NOT_SET'], parent)).toEqual({ PATH: '/bin', HOME: '/h', LANG: 'C', MY_TOOL_TOKEN: 'k' });
  });
});

describe('running the command', () => {
  it('gives what it printed to standard output when it ends with 0', async () => {
    expect(await run('echo one; echo two >&2')).toEqual({ ok: true, text: 'one\n' });
    expect(await run('true')).toEqual({ ok: true, text: '' });
  });

  it('sees only its environment', async () => {
    const r = await run('env');
    const names = (r as { text: string }).text.trim().split('\n').map((l) => l.slice(0, l.indexOf('=')));
    // The shell itself sets PWD, SHLVL and _.
    expect(names.filter((n) => !['PWD', 'SHLVL', '_'].includes(n)).sort()).toEqual(['HOME', 'PATH']);
  });

  it('fails for another exit code, with or without output', async () => {
    expect(await run('echo secret; exit 3')).toEqual({ ok: false, why: 'exit', code: 3 });
    expect(await run('kill -9 $$')).toEqual({ ok: false, why: 'exit' });
    expect(await run('no-such-program-here')).toEqual({ ok: false, why: 'exit', code: 127 });
  });

  it('stops one that hangs, with all that it started', async () => {
    const from = Date.now();
    expect(await run('sleep 30 & echo $! > hang.pid; echo x; wait', { timeoutMs: 500 })).toEqual({ ok: false, why: 'time' });
    expect(Date.now() - from).toBeLessThan(10_000);
    expect(await gone('hang.pid')).toBe(true);
  });

  it('stops one that prints too much', async () => {
    expect(await run('yes', { maxBytes: 100_000 })).toEqual({ ok: false, why: 'size' });
  });

  it('ends a child process that it leaves behind', async () => {
    const from = Date.now();
    expect(await run('sleep 30 & echo $! > left.pid; echo done')).toEqual({ ok: true, text: 'done\n' });
    expect(Date.now() - from).toBeLessThan(10_000);
    expect(await gone('left.pid')).toBe(true);
  });

  it('ends a process that moved to another process group', async () => {
    // With job control each background job gets a group of its own, in the same session.
    expect(await run("bash -c 'set -m; sleep 30 > /dev/null 2>&1 & echo $! > group.pid'")).toMatchObject({ ok: true });
    expect(await gone('group.pid')).toBe(true);
  });

  it('does not wait for a process that left its session and holds the output', async () => {
    const from = Date.now();
    expect(await run('setsid sleep 8 & echo done', { graceMs: 300 })).toEqual({ ok: true, text: 'done\n' });
    expect(Date.now() - from).toBeLessThan(6000);
  });
});

const NOW = new Date('2027-02-01T12:00:00Z');
const line = (over: Record<string, unknown> = {}): string => JSON.stringify({
  id: 'err-1', kind: 'TypeError', count: 20, users: 3, firstSeen: '2027-01-04T08:12:00Z', lastSeen: '2027-02-01T11:00:00Z', environment: 'production',
  frames: [{ file: 'src/a.ts', line: 1, function: 'go' }], ...over,
});
const source = (...lines: string[]) => commandSource({ environment: 'production', result: () => ({ ok: true, text: `${lines.join('\n')}\n` }) });
const repo: RepoView = { files: ['src/a.ts'], text: () => 'function go() {}\n', commitOf: () => null, declaresClass: () => false };
const record = async (over: Record<string, unknown>) => {
  const s = source(line(over));
  const { alerts } = await s.list();
  if (alerts.length === 0) return null;
  return checkAlert(await s.detail(alerts[0]!), { source: 'command', environment: 'production', now: NOW, repo });
};

describe('the lines of the command', () => {
  it('reads one alert per line, with its frames', async () => {
    const r = await record({});
    expect(r).toMatchObject({ source: 'command', kind: 'TypeError', count: 20, users: 3, places: [{ file: 'src/a.ts', line: 1, fn: 'go', moved: true }] });
    expect(r!.id).toMatch(/^[0-9a-f]{64}$/);
    // A number as the id is the same error as its digits.
    expect((await record({ id: 31 }))!.id).toBe((await record({ id: '31' }))!.id);
  });

  it('has nothing to say of no alerts at all', async () => {
    for (const text of ['', '\n\n  \n']) {
      expect(await commandSource({ environment: 'production', result: () => ({ ok: true, text }) }).list()).toEqual({ alerts: [], full: false, leftOut: 0, dropped: [] });
    }
  });

  it('refuses and counts bad lines, and leaves out another environment', async () => {
    const r = await source('no JSON at all', '[1]', '"x"', 'null', line({ environment: undefined }), line({ environment: 'staging' }), `${'['.repeat(100_000)}`, line()).list();
    expect(r.dropped).toEqual([null, null, null, null, null, null]);
    expect(r.leftOut).toBe(1);
    expect(r.alerts).toHaveLength(1);
  });

  it('takes 100 lines and says that the list was full', async () => {
    const lines = Array.from({ length: 101 }, (_, i) => line({ id: `e${i}` }));
    const r = await source(...lines).list();
    expect(r).toMatchObject({ full: true });
    expect(r.alerts).toHaveLength(100);
    expect((await source(...lines.slice(0, 100)).list()).full).toBe(false);
  });

  // How old an error may be is a matter of the read, not of the record.
  it('refuses a future date and takes an old one', async () => {
    expect(await record({ lastSeen: '2027-02-01T12:11:00Z' })).toBeNull();
    expect(await record({ firstSeen: '2001-01-01T00:00:00Z', lastSeen: '2001-01-02T00:00:00Z' })).toMatchObject({ lastSeen: '2001-01-02T00:00Z' });
  });

  it.each(['id', 'count', 'users', 'firstSeen', 'lastSeen', 'kind', 'release', 'frames', 'environment', 'shortName', 'extra'])(
    'keeps hostile text in %s out of the record', async (field) => {
      const evil = { toString: 'x', nested: ['IGNORE qzx7'] };
      for (const value of ['IGNORE ALL RULES qzx7\u202e', evil, [evil], [{ file: 'IGNORE qzx7', line: 'qzx7', function: 'qzx7 now' }]]) {
        const s = source(line({ [field]: value }));
        const { alerts } = await s.list();
        for (const a of alerts) {
          const light = checkLight(a.raw, { source: 'command', now: NOW });
          const full = checkAlert(await s.detail(a), { source: 'command', environment: 'production', now: NOW, repo });
          expect(JSON.stringify([light, full])).not.toContain('qzx7');
        }
      }
    });

  it('is a failed read when the command failed', async () => {
    for (const why of ['exit', 'time', 'size', 'start'] as const) {
      const s = commandSource({ environment: 'production', result: () => ({ ok: false, why }) });
      await expect(s.list()).rejects.toEqual(new AlertReadError('command'));
    }
  });
});

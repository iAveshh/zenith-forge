/**
 * `alerts.source: command`: a project's own script prints one alert per line as JSON. What it prints is untrusted like
 * any alert: only the fields of RawAlert are taken from a line, its standard error is never read, and nothing of either
 * is logged. The exit code decides whether the read succeeded.
 */
import { spawn, spawnSync } from 'node:child_process';
import { projectShell } from '../stack/shell.js';
import { killTree, OUTPUT_GRACE_MS } from '../stack/win-processes.js';
import type { RawAlert } from './record.js';
import { AlertReadError, type AlertSource, type ListedAlert } from './source.js';

export const COMMAND_TIMEOUT_MS = 5 * 60_000;
export const COMMAND_MAX_BYTES = 10 * 1024 * 1024;
const LINES_MAX = 100;
const FRAMES_MAX = 100;

export type CommandResult = { ok: true; text: string } | { ok: false; why: 'exit' | 'time' | 'size' | 'start'; code?: number };

/** The command's environment: what a program needs to start, and the named secrets. Never a token of zforge or GitHub. */
export function commandEnv(secrets: readonly string[], parent: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(['PATH', 'HOME', 'LANG', ...secrets].flatMap((name) => (parent[name] ? [[name, parent[name]!]] : [])));
}

/**
 * Runs the command in a session of its own. What it leaves running is ended when it ends, at the time limit and at the
 * output limit. A process that starts a session of its own is not reached, and its hold on the output is let go.
 */
export function runAlertsCommand(o: {
  command: string; cwd: string; env: Record<string, string>; timeoutMs?: number; maxBytes?: number; graceMs?: number;
}): Promise<CommandResult> {
  return new Promise((resolve) => {
    let failed: 'time' | 'size' | undefined;
    let size = 0;
    const chunks: Buffer[] = [];
    let grace: NodeJS.Timeout | undefined;
    const child = spawn(projectShell(), ['-c', o.command], { cwd: o.cwd, env: o.env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const end = (): void => {
      try {
        killTree(child, 'SIGKILL');
      } catch {
        /* the group is gone */
      }
      // Also what moved to another process group of the session.
      if (process.platform === 'linux' && child.pid !== undefined) spawnSync('pkill', ['-KILL', '-s', String(child.pid)], { stdio: 'ignore', timeout: 10_000 });
    };
    const stop = (why: 'time' | 'size'): void => {
      failed ??= why;
      end();
    };
    const timer = setTimeout(() => stop('time'), o.timeoutMs ?? COMMAND_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > (o.maxBytes ?? COMMAND_MAX_BYTES)) stop('size');
      else chunks.push(chunk);
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ ok: false, why: 'start' });
    });
    child.on('exit', () => {
      clearTimeout(timer);
      end();
      grace = setTimeout(() => child.stdout.destroy(), o.graceMs ?? OUTPUT_GRACE_MS);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(grace);
      if (failed !== undefined) resolve({ ok: false, why: failed });
      else if (code === 0) resolve({ ok: true, text: Buffer.concat(chunks).toString('utf8') });
      else resolve({ ok: false, why: 'exit', ...(code === null ? {} : { code }) });
    });
  });
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Only a plain value is taken: turning a deeply nested one into text throws an error of its own. */
const plain = (v: unknown): string | number | undefined => (typeof v === 'string' || typeof v === 'number' ? v : undefined);

function parsed(line: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    // The parser's own message quotes the text.
    return null;
  }
}

function rawOf(entry: Obj): RawAlert {
  const id = plain(entry['id']);
  const frames = Array.isArray(entry['frames']) ? (entry['frames'] as unknown[]) : [];
  return {
    id: typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : id,
    kind: plain(entry['kind']), count: plain(entry['count']), users: plain(entry['users']), firstSeen: plain(entry['firstSeen']),
    lastSeen: plain(entry['lastSeen']), environment: plain(entry['environment']), release: plain(entry['release']),
    frames: frames.filter(isObj).slice(0, FRAMES_MAX).map((f) => ({ file: plain(f['file']), line: plain(f['line']), fn: plain(f['function']) })),
  };
}

export function commandSource(o: { environment: string; result: () => CommandResult }): AlertSource {
  return {
    async list() {
      const r = o.result();
      if (!r.ok) throw new AlertReadError('command');
      const lines = r.text.split('\n').filter((l) => l.trim() !== '');
      const alerts: ListedAlert[] = [];
      let leftOut = 0;
      const dropped: null[] = [];
      for (const [n, line] of lines.slice(0, LINES_MAX).entries()) {
        const entry = parsed(line);
        const environment = isObj(entry) ? entry['environment'] : undefined;
        if (typeof environment !== 'string' || environment === '') dropped.push(null);
        else if (environment !== o.environment) leftOut++;
        // Not a number: an alert is never named by its place in the output.
        else alerts.push({ id: `line ${n + 1}`, raw: rawOf(entry as Obj) });
      }
      return { alerts, full: lines.length > LINES_MAX, leftOut, dropped };
    },
    // A line holds all there is.
    detail: async (a) => a.raw,
  };
}

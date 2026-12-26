import { spawn as nodeSpawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { forwardedEnv, homeFor, minimalEnv, proxyEnv, sudoPath, type RunAs } from '../cli/run-tests.js';
import { scrubSecrets } from '../evidence/scrub.js';
import { projectShell } from '../stack/shell.js';
import { killTree, stopWindowsApp, type AppContext } from '../stack/win-processes.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { clean, oneLine, PR_DESCRIPTION, type Finding } from './findings.js';
import { ReviewHttpRefused } from './http.js';
import { openOutput } from './outputs.js';

export const E2E_DIR = 'zforge-work/e2e';
export const APP_PID = `${E2E_DIR}/app.pid`;
export const APP_LOG = `${E2E_DIR}/app.log`;
export const COMMAND_OUT = `${E2E_DIR}/command.txt`;
/** Findings the failed `review e2e start` leaves for the CI step to merge into the reviewer's findings. */
export const START_FINDINGS = 'zforge-work/review/e2e-start-findings.json';

const LOG_LINES = 40;
const OUTPUT_CAP = 64 * 1024;
const CHECK_TIMEOUT_MS = 300_000;
/** The most of a log the finding's tail is taken from: the app (PR code) can write without end. */
const TAIL_BYTES = 256 * 1024;

export type FetchFn = (url: string, init: { redirect: 'manual'; signal: AbortSignal }) => Promise<{ status: number }>;
export interface SpawnedApp {
  pid?: number;
  on(event: 'exit', cb: () => void): unknown;
  on(event: 'error', cb: (e: Error) => void): unknown;
  unref(): void;
}
export type AppSpawn = (command: string, args: string[], opts: { cwd: string; env: Record<string, string>; detached: true; stdio: ['ignore', number, number] }) => SpawnedApp;

/**
 * Network limits: the app and the e2e command run as another account, in that account's own copy of the tree (`tree`,
 * which the runner's user cannot enter), and their output goes to files in `out` (the runner's user's, opened by
 * openOutput).
 */
export interface OtherAccount {
  as: RunAs;
  tree: string;
  out: string;
}

/**
 * `sudo -n -u <account> -- env -i <environment> sh -c 'cd into the tree, then sh -c <cmd>'`, to be spawned with cwd `/`.
 * The tree and the command are arguments, never part of the script text. The environment is on a command line other
 * accounts can read, so it holds no token or key; sudo itself gets a PATH only.
 */
export function asSpawn(o: { as: RunAs; tree: string; env: Record<string, string | undefined>; cmd: string; /** sudoPath of the step. */ path: string }): { command: string; args: string[]; env: Record<string, string> } {
  const kv = Object.entries(o.env).filter((e): e is [string, string] => e[1] !== undefined).map(([k, v]) => `${k}=${v}`);
  return {
    command: 'sudo',
    args: ['-n', '-u', o.as.account, '--', 'env', '-i', ...kv, projectShell(), '-c', `cd -- "$1" && exec ${projectShell()} -c "$2"`, 'sh', o.tree, o.cmd],
    env: { PATH: o.path },
  };
}

/** Kills processes of the account through sudo (the runner's user may not signal them): all of them, or one session's. */
function killAs(as: RunAs, path: string, sid?: number): void {
  spawnSync('sudo', ['-n', 'pkill', '-KILL', ...(sid === undefined ? [] : ['-s', String(sid)]), '-u', as.account], { stdio: 'ignore', env: { PATH: path }, timeout: 10_000 });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** `ready` must be a plain http://localhost or http://127.0.0.1 URL. */
export function assertLocalReady(ready: string): void {
  let u: URL;
  try {
    u = new URL(ready);
  } catch {
    throw new ReviewHttpRefused('aiReview.e2e.ready is not a URL');
  }
  if (u.protocol !== 'http:' || (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') || u.username !== '' || u.password !== '') {
    throw new ReviewHttpRefused('aiReview.e2e.ready must be an http://localhost or http://127.0.0.1 URL');
  }
}

/** The last `n` lines of the log, scrubbed ('' when there is no log). */
function logTail(logPath: string, secrets: string[], n = LOG_LINES): string {
  let text = '';
  try {
    const fd = openSync(logPath, 'r');
    try {
      const size = fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, TAIL_BYTES));
      text = buf.subarray(0, readSync(fd, buf, 0, buf.length, size - buf.length)).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
  return scrubSecrets(text.replace(/\n+$/, '').split('\n').slice(-n).join('\n'), secrets);
}

/** The trusted install of the dependencies before the app starts (a local run; CI's deps step does the same). */
export const INSTALL_TIMEOUT_MS = 600_000;

/**
 * Runs `stack.installCommand` in `cwd` with the run-tests minimal environment (no token or key), under a timeout. Its
 * output goes to `logPath` (the app log). Returns null when it succeeded, else the one high finding (last log lines).
 */
export async function installDeps(o: { cmd: string; cwd: string; env: NodeJS.ProcessEnv; logPath?: string; timeoutMs?: number }): Promise<Finding | null> {
  const secrets = secretValuesFrom(o.env);
  const logPath = o.logPath ?? join(o.cwd, APP_LOG);
  const home = join(o.cwd, E2E_DIR, 'home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(logPath, '..'), { recursive: true });
  const r = await runCheck(o.cmd, o.cwd, minimalEnv(home, o.env), o.timeoutMs ?? INSTALL_TIMEOUT_MS);
  writeFileSync(logPath, scrubSecrets(`$ ${o.cmd}\n${r.output}\n[exit ${r.exitCode}]\n`, secrets));
  if (r.exitCode === 0) return null;
  const tail = logTail(logPath, secrets);
  const shown = tail.length > 1500 ? tail.slice(-1500) : tail;
  return {
    id: 'e2e-install-failed', severity: 'high', file: PR_DESCRIPTION, title: 'The dependency install failed', status: 'open',
    body: clean(`The install command (stack.installCommand) exited ${r.exitCode} before the app was started, so the app was not started and the change was not exercised. Last ${LOG_LINES} log lines:\n\n${shown}`, 2000, secrets),
  };
}

/** The finding for an origin that answered before the app was started (computed here, not by the agent). */
function portInUse(ready: string): Finding {
  const origin = new URL(ready).origin;
  return {
    id: PORT_IN_USE_ID, severity: 'high', file: PR_DESCRIPTION, title: "The app's port was already in use", status: 'open',
    body: `Something answered at ${origin} before the app was started, so another process holds the port and the review would not test this change. The app was not started and the reviewer was not given access to ${origin}. Stop that process and run the review again.`,
  };
}

/** The marker next to the trusted log that tells the wrappers the app origin must not be used (empty when unset). */
export function blockedMarker(env: NodeJS.ProcessEnv = process.env): string {
  const p = env[REVIEW_LOG_ENV];
  return p ? `${p}.blocked` : '';
}

function notReady(ready: string, timeoutMs: number, tail: string, secrets: string[], why: string): Finding {
  // The tail matters most: keep the end of the log when it must be cut to fit the finding body.
  const shown = tail.length > 1500 ? tail.slice(-1500) : tail;
  const body = `${why} (${ready}, waited ${Math.round(timeoutMs / 1000)} s). Last ${LOG_LINES} log lines:\n\n${shown === '' ? '(the app wrote no log output)' : shown}`;
  return { id: 'e2e-app-start', severity: 'high', file: PR_DESCRIPTION, title: 'the app did not start', body: clean(body, 2000, secrets), status: 'open' };
}

/**
 * Starts the app in its own session (and process group; `detached` makes the shell a session leader) with the run-tests minimal environment (no token, key or deploy secret),
 * its output going to `logPath`, and polls `ready` every `pollMs` (1 s) until it answers 2xx/3xx or `timeoutMs`
 * passes. A start that fails kills the group and returns the one high finding (last 40 log lines, scrubbed).
 */
export async function startApp(o: {
  cmd: string; ready: string; timeoutMs: number; cwd: string; env: NodeJS.ProcessEnv;
  fetchImpl?: FetchFn; spawnImpl?: AppSpawn; logPath?: string; pollMs?: number; other?: OtherAccount;
  /** A local run's names of the local resources' variables, forwarded as those in ZFORGE_ENV_NAMES. */
  envNames?: string[];
  /** Called once the port is found free, right before the app is started. */
  onSpawn?: () => void;
}): Promise<{ ok: true; pid: number; exited?: () => boolean } | { ok: false; finding: Finding; portInUse?: true }> {
  assertLocalReady(o.ready);
  const secrets = secretValuesFrom(o.env);
  const fetchFn: FetchFn = o.fetchImpl ?? ((url, init) => fetch(url, init));
  // Something that answers before the app is started holds the port: the review would test that, not this change.
  try {
    await fetchFn(o.ready, { redirect: 'manual', signal: AbortSignal.timeout(2000) });
    return { ok: false, portInUse: true, finding: portInUse(o.ready) };
  } catch {
    /* nothing answers: the port is free */
  }
  o.onSpawn?.();
  const other = o.other;
  const logPath = other === undefined ? (o.logPath ?? join(o.cwd, APP_LOG)) : join(other.out, 'app.log');
  // As another account: its own home (made by the limit's set-up), the limit's proxy variables, and nothing written here.
  const home = other === undefined ? join(o.cwd, E2E_DIR, 'home') : homeFor(other.as, 'zforge-app-').home;
  if (other === undefined) {
    mkdirSync(home, { recursive: true });
    mkdirSync(join(logPath, '..'), { recursive: true });
  }
  const env = { ...minimalEnv(home, o.env, other !== undefined), ...(other?.as.proxy === undefined ? {} : proxyEnv(other.as.proxy)), ...forwardedEnv(o.env, o.envNames) };
  const fd = other === undefined ? openSync(logPath, 'w') : openOutput(other.out, 'app.log');
  let child: SpawnedApp;
  let exited = false;
  const startedAt = Date.now();
  let spawnError: string | undefined;
  try {
    const w = other === undefined ? { command: projectShell(), args: ['-c', o.cmd], env } : asSpawn({ as: other.as, tree: other.tree, env, cmd: o.cmd, path: sudoPath(o.env) });
    child = (o.spawnImpl ?? (nodeSpawn as unknown as AppSpawn))(w.command, w.args, { cwd: other === undefined ? o.cwd : '/', env: w.env, detached: true, stdio: ['ignore', fd, fd] });
    child.on('exit', () => { exited = true; });
    child.on('error', (e) => { exited = true; spawnError = e.message; });
  } finally {
    closeSync(fd);
  }
  child.unref();
  const pid = child.pid;
  const deadline = Date.now() + o.timeoutMs;
  const pollMs = o.pollMs ?? 1000;
  let why = 'The app did not answer';
  for (;;) {
    if (pid !== undefined && !exited) {
      try {
        const res = await fetchFn(o.ready, { redirect: 'manual', signal: AbortSignal.timeout(Math.max(500, Math.min(5000, deadline - Date.now()))) });
        if (res.status >= 200 && res.status < 400) return { ok: true, pid, exited: () => exited };
      } catch {
        /* not up yet */
      }
    }
    if (pid === undefined || exited) {
      why = spawnError === undefined ? 'The app exited before it answered' : `The app could not be started (${scrubSecrets(spawnError, secrets)})`;
      break;
    }
    if (Date.now() + pollMs > deadline) {
      await sleep(Math.max(0, deadline - Date.now()));
      break;
    }
    await sleep(pollMs);
  }
  if (other !== undefined) {
    // By user: whatever the app started goes, also what left its session.
    killAs(other.as, sudoPath(o.env));
    if (pid !== undefined) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  } else if (pid !== undefined) {
    const left = stopApp(pid, 500, { cwd: o.cwd, ready: o.ready, startedAt, exited: () => exited });
    if (left !== null) process.stderr.write(`${left}\n`);
  }
  return { ok: false, finding: notReady(o.ready, o.timeoutMs, logTail(logPath, secrets), secrets, why) };
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A process is left in the session `sid` (one that left the app's process group, too). */
function sessionAlive(sid: number): boolean {
  return spawnSync('pgrep', ['-s', String(sid)], { stdio: 'ignore' }).status === 0;
}

/**
 * Kills the app: SIGTERM to its process group, then, when anything is left after `graceMs` (5 s), SIGKILL to the group
 * and to every process of its session (the app is a session leader: a child that moved to another process group is
 * still in the session).
 *
 * Windows has no groups or sessions: see stopWindowsApp, which uses `ctx` and may return a warning to print. Elsewhere
 * the result is always null.
 */
export function stopApp(pid: number, graceMs = 5000, ctx: AppContext = {}): string | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (process.platform === 'win32') return stopWindowsApp(pid, ctx);
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    /* group already gone; the session may not be */
  }
  const end = Date.now() + graceMs;
  const cell = new Int32Array(new SharedArrayBuffer(4));
  while ((groupAlive(pid) || sessionAlive(pid)) && Date.now() < end) Atomics.wait(cell, 0, 0, 50);
  for (let i = 0; i < 3 && (groupAlive(pid) || sessionAlive(pid)); i++) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* gone */
    }
    spawnSync('pkill', ['-KILL', '-s', String(pid)], { stdio: 'ignore' });
    Atomics.wait(cell, 0, 0, 100);
  }
  return null;
}

/**
 * Runs one check command (sh -c) in its own process group with `env` as given; the output is scrubbed and capped. With
 * `other` it runs as that account in its tree (not `cwd`), and when it ends or times out only its own session is killed,
 * so the app of the same account lives on.
 */
export function runCheck(cmd: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs = CHECK_TIMEOUT_MS, other?: OtherAccount): Promise<{ exitCode: number; output: string }> {
  const secrets = secretValuesFrom(env);
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (exitCode: number, extra = ''): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      let text = scrubSecrets(out + extra, secrets);
      if (text.length > OUTPUT_CAP) text = '[output truncated]\n' + text.slice(-OUTPUT_CAP);
      resolve({ exitCode, output: text });
    };
    let sessionKilled = false;
    const kill = (child: ChildProcess): void => {
      // A pid of 0 or 1 would name our own session or init's.
      if (other !== undefined && !sessionKilled && child.pid !== undefined && child.pid > 1) {
        sessionKilled = true;
        killAs(other.as, sudoPath(), child.pid);
      }
      try {
        killTree(child, 'SIGKILL');
      } catch {
        /* gone */
      }
    };
    let child;
    try {
      const w = other === undefined ? { command: projectShell(), args: ['-c', cmd], env: env as Record<string, string> } : asSpawn({ as: other.as, tree: other.tree, env, cmd, path: sudoPath() });
      child = nodeSpawn(w.command, w.args, { cwd: other === undefined ? cwd : '/', env: w.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      finish(-1, `spawn failed: ${(e as Error).message}`);
      return;
    }
    const push = (b: Buffer): void => {
      out += b.toString('utf8');
      // Keep the end: it is what shows why a check failed.
      if (out.length > OUTPUT_CAP * 2) out = out.slice(-OUTPUT_CAP * 2);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (e) => finish(-1, `\nspawn failed: ${e.message}`));
    child.on('close', (code) => {
      kill(child);
      finish(code ?? -1);
    });
    timer = setTimeout(() => {
      kill(child);
      // A process that left the session may still hold the pipes: they must not keep this process running.
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      finish(-1, '\ntimed out');
    }, timeoutMs);
  });
}

/** The stable id of the finding zforge adds when a configured end-to-end check ran nothing. */
export const NO_E2E_ID = 'e2e-none-ran';
export const APP_START_ID = 'e2e-app-start';
export const PORT_IN_USE_ID = 'e2e-port-in-use';
export const INSTALL_FAILED_ID = 'e2e-install-failed';
/**
 * The trusted log of the e2e that ran: the wrappers (`review http`, `review screenshot`) and the trusted step's e2e
 * command run append one JSON line per call to the file this variable names. The trusted step points it outside the
 * repository and outside zforge-work/, where the reviewer's tools cannot write; unset, nothing is logged.
 */
export const REVIEW_LOG_ENV = 'ZFORGE_REVIEW_LOG';

/** Appends one line to the trusted e2e log (a no-op when ZFORGE_REVIEW_LOG is unset). Never throws. */
export function appendReviewLog(entry: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): void {
  const p = env[REVIEW_LOG_ENV];
  if (!p) return;
  try {
    appendFileSync(p, `${JSON.stringify({ ...entry, time: new Date().toISOString() })}\n`);
  } catch {
    /* the log is evidence, not a requirement of the request */
  }
}

/** The number of entries (one JSON object per line) of the e2e log text. */
export function logEntries(text: string): number {
  let n = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const v: unknown = JSON.parse(line);
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) n++;
    } catch {
      /* not a log line */
    }
  }
  return n;
}

/**
 * The trusted record step's check that a configured end-to-end check actually ran. When `aiReview.e2e` has a `use` or a
 * `command` and the trusted log holds no entry (`ran` is false: the agent's own passed/failed counts never decide it),
 * and the app did start (that has its own finding, an open high), one open high finding is added, computed here; the same text each
 * round keeps its fingerprint, so the no-progress pause catches it. An agent finding with the same id is discarded.
 * When checks ran, an earlier open one is carried as fixed.
 */
export function applyNoE2eFinding(validated: { findings: Finding[]; bodyOnly: Finding[]; dropped: number },
  o: { use: readonly string[]; command: string | undefined; ran: boolean; previous: Finding[]; secrets: string[] }): typeof validated {
  const findings = validated.findings.filter((f) => f.id !== NO_E2E_ID);
  const bodyOnly = validated.bodyOnly.filter((f) => f.id !== NO_E2E_ID);
  const configured = o.use.length > 0 || o.command !== undefined;
  // Only an open high counts: zforge's own are always open highs, and the reviewer may write the same id itself.
  const appFailedToStart = [...findings, ...bodyOnly].some((f) => (f.id === APP_START_ID || f.id === PORT_IN_USE_ID || f.id === INSTALL_FAILED_ID)
    && f.severity === 'high' && f.status === 'open');
  const dropped = validated.dropped + (findings.length + bodyOnly.length === validated.findings.length + validated.bodyOnly.length ? 0 : 1);
  const what = o.use.length > 0 ? `use: ${o.use.join(', ')}` : `command: ${clean(oneLine(o.command ?? ''), 200, o.secrets)}`;
  const base: Finding = {
    id: NO_E2E_ID, severity: 'high', file: PR_DESCRIPTION, title: 'No end-to-end check ran', status: 'open',
    body: `End-to-end checks are configured (${what}), but no request reached the app and no e2e command ran, so the change was not exercised end to end. A person can add the label zforge:ai-review-override to accept it without one.`,
  };
  if (configured && !o.ran && !appFailedToStart) return { findings, bodyOnly: [...bodyOnly, base], dropped };
  const was = o.previous.find((f) => f.id === NO_E2E_ID && f.status === 'open');
  return { findings, bodyOnly: was === undefined ? bodyOnly : [...bodyOnly, { ...base, body: was.body, status: 'fixed' }], dropped };
}

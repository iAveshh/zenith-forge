import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { joinStreams, streamCapture } from '../evidence/capture.js';
import { writeEvidence } from '../evidence/folder.js';
import { scrubSecrets } from '../evidence/scrub.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { RESERVED_RESOURCE_NAMES, RESERVED_VARIABLES } from '../env/names.js';
import { stackEnv } from '../stack/env.js';
import { removeTree } from '../stack/remove-tree.js';
import { projectShell } from '../stack/shell.js';
import { killTree, OUTPUT_GRACE_MS, releaseChild } from '../stack/win-processes.js';
import { Blocked, COMMON_OPTS, UsageError, config, folderFor, parse, requireInitialised } from './context.js';

export const MAX_OUTPUT = 256 * 1024;
export const TIMEOUT_MS = 20 * 60 * 1000;

/**
 * The minimal environment for the test and build commands, built explicitly (never inherited): PATH, a fresh HOME,
 * TMPDIR, CI=1 and LANG (in the workflow also stackEnv: the installed packages). No tokens or keys reach the child. This keeps credentials out of test output and evidence;
 * it is NOT a sandbox against the code under test, which the agent wrote and which runs with the runner's uid.
 */
export function minimalEnv(home: string, parent: NodeJS.ProcessEnv = process.env, account = false): Record<string, string> {
  return {
    PATH: parent['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    TMPDIR: home,
    CI: '1',
    LANG: parent['LANG'] ?? 'C.UTF-8',
    ...stackEnv(parent, account ? home : undefined),
  };
}

/**
 * `--as <account>` (network limits): only the client's command is started as this account, `sudo -n -u <account> -- env -i
 * <environment> sh -c <command>`. The environment is the minimal one (no secret: it is on a command line other accounts can
 * read); `proxy` adds the proxy variables of the limit. The CLI's own reads and writes stay with the runner's user.
 */
export interface RunAs {
  account: string;
  proxy?: string | undefined;
}

/**
 * The PATH `sudo` itself is found on (and `env` after it): the step's own, never the stack PATH the account's command gets.
 * A tool folder of the stack PATH can hold a planted `sudo`, which would run as the runner's user.
 */
export function sudoPath(parent: NodeJS.ProcessEnv = process.env): string {
  return parent['PATH'] ?? '/usr/local/bin:/usr/bin:/bin';
}

/** The proxy variables of an account's environment; `NO_PROXY` keeps loopback direct. */
export function proxyEnv(proxy: string): Record<string, string> {
  return { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1' };
}

/** `--as` and `--proxy` from the parsed options, checked (an account name, a loopback proxy URL); undefined without `--as`. */
export function runAsFrom(v: Record<string, unknown>): RunAs | undefined {
  const account = v['as'];
  const proxy = v['proxy'];
  if (account === undefined) {
    if (proxy !== undefined) throw new UsageError('--proxy only goes with --as');
    return undefined;
  }
  if (typeof account !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(account)) throw new UsageError('--as must be an account name such as zforge-code');
  if (proxy === undefined) return { account };
  if (typeof proxy !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(proxy) || Number(proxy.slice(proxy.lastIndexOf(':') + 1)) > 65535) throw new UsageError('--proxy must be http://127.0.0.1:<port>');
  return { account, proxy };
}

/**
 * The home of a run: a fresh folder of our own, or with `--as` the account's home that the limit's set-up made under
 * RUNNER_TEMP (the account owns it and the runner's user cannot enter it, so it is neither created nor removed here).
 * Without that folder the run does not start.
 */
export function homeFor(as: RunAs | undefined, prefix: string): { home: string; done: () => void } {
  if (as === undefined) {
    const home = mkdtempSync(join(tmpdir(), prefix));
    return { home, done: () => removeTree(home) };
  }
  const base = process.env['RUNNER_TEMP'];
  const home = base === undefined || base === '' ? '' : join(base, `home-${as.account}`);
  if (home === '' || !existsSync(home)) throw new UsageError(`--as ${as.account}: its home ${home === '' ? '(RUNNER_TEMP is not set)' : home} does not exist; the network limit's set-up makes it`);
  return { home, done: () => undefined };
}

/** The environment the client's command gets: the minimal one, with the proxy when the limit has one. */
export function childEnv(home: string, as: RunAs | undefined): Record<string, string> {
  return { ...minimalEnv(home, process.env, as !== undefined), ...(as?.proxy === undefined ? {} : proxyEnv(as.proxy)) };
}

const FORWARD_RE = /^ZFORGE_[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/;
/**
 * The local resources' variables the workflow lists in ZFORGE_ENV_NAMES, taken from `parent`; `more` are the names a
 * local run resolved itself (the workflow has them in that list). A name counts only when
 * it is well formed and its first segment is not one of zforge's own (a resource cannot be called `ticket`), so
 * the list can never pull a zforge variable or a token into the tests.
 */
export function forwardedEnv(parent: NodeJS.ProcessEnv = process.env, more: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of [...(parent['ZFORGE_ENV_NAMES'] ?? '').split(' '), ...more]) {
    if (!FORWARD_RE.test(name)) continue;
    if (RESERVED_RESOURCE_NAMES.includes(name.split('_')[1]!.toLowerCase()) || RESERVED_VARIABLES.includes(name)) continue;
    const v = parent[name];
    if (v !== undefined) out[name] = v;
  }
  return out;
}

/**
 * `cwd`: where the command starts, in place of the CLI's own folder. `maxOutput`: characters kept, in place of MAX_OUTPUT.
 * `wrap`: with `as`, what sudo runs in place of `-u <account> --`, and which itself goes on as the account.
 */
export function runOne(command: string, env: Record<string, string>, secrets: string[], timeoutMs: number, as?: RunAs, o: { cwd?: string; maxOutput?: number; wrap?: string[] | undefined } = {}): Promise<{ exitCode: number | null; output: string; timedOut: boolean; cut: boolean }> {
  const max = o.maxOutput ?? MAX_OUTPUT;
  const cwd = o.cwd ?? process.cwd();
  return new Promise((resolve) => {
    let timedOut = false;
    let settled = false;
    const out = streamCapture(max);
    const err = streamCapture(max);
    let grace: NodeJS.Timeout | undefined;
    const finish = (exitCode: number | null, extra = ''): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      const stdout = out.end(secrets);
      const stderr = err.end(secrets);
      const joined = joinStreams(stdout.text, stderr.text, max);
      resolve({ exitCode, output: joined.text + scrubSecrets(extra, secrets), timedOut, cut: stdout.cut || stderr.cut || joined.cut });
    };
    let child;
    try {
      child = as === undefined
        ? spawn(projectShell(), ['-c', command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
        // sudo itself gets only a PATH (sudoPath); the child's environment is the argument list of env -i (nothing secret is in it).
        : spawn('sudo', ['-n', ...(o.wrap ?? ['-u', as.account, '--']), 'env', '-i', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), projectShell(), '-c', command], { cwd, env: { PATH: sudoPath() }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ exitCode: null, output: `spawn failed: ${(e as Error).message}`, timedOut: false, cut: false });
      return;
    }
    child.stdout.on('data', out.push);
    child.stderr.on('data', err.push);
    // After the timeout an `error` is a kill that was refused (EPERM on a process of another account): still a timeout.
    child.on('error', (e) => finish(null, timedOut ? '\ntimed out' : `spawn failed: ${e.message}`));
    child.on('close', (code) => {
      // Kill anything the command left running in its process group.
      try {
        killTree(child, 'SIGKILL');
      } catch {
        /* group already gone */
      }
      finish(code, timedOut ? '\ntimed out' : '');
    });
    // The command has exited. A process it left in the background may hold its output, and `close` then never comes.
    child.on('exit', (code) => {
      if (settled) return;
      clearTimeout(timer);
      grace = setTimeout(() => {
        if (as !== undefined) spawnSync('sudo', ['-n', 'pkill', '-KILL', '-u', as.account], { stdio: 'ignore', env: { PATH: sudoPath() }, timeout: 10_000 });
        try {
          killTree(child, 'SIGKILL');
        } catch {
          /* group already gone */
        }
        // A process that left the group may still hold the output: let go of it.
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code);
      }, OUTPUT_GRACE_MS);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      // An account's process may not be signalled by the runner's user (EPERM): kill it by user through sudo as well.
      if (as !== undefined) spawnSync('sudo', ['-n', 'pkill', '-KILL', '-u', as.account], { stdio: 'ignore', env: { PATH: sudoPath() }, timeout: 10_000 });
      try {
        killTree(child, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      setTimeout(() => {
        releaseChild(child);
        finish(null, '\ntimed out');
      }, 500).unref();
    }, timeoutMs);
  });
}

/**
 * The values the workflow removed from this process's environment, so they can still be masked: NUL-terminated
 * strings on an inherited pipe (or file). Read fully and closed before anything is spawned. Anything short of a
 * complete read fails the run; it never continues unmasked.
 */
export function readRedactions(spec: string, nothingRan = 'no tests were run'): string[] {
  if (!/^([3-9]|[1-9][0-9]+)$/.test(spec)) throw new UsageError('--redact-fd must be a descriptor number, 3 or higher');
  const fd = Number(spec);
  const fail = (why: string): Blocked => {
    const m = `--redact-fd ${fd}: cannot read the values to mask (${why}); ${nothingRan}`;
    return new Blocked(m, [m]);
  };
  let data: string;
  try {
    // A descriptor nobody passed may be one of node's own: only a pipe or a file is read.
    const st = fstatSync(fd);
    if (!st.isFIFO() && !st.isFile()) throw new Error('not a pipe or a file');
    data = readFileSync(fd, 'utf8');
    closeSync(fd);
  } catch (e) {
    throw fail((e as Error).message);
  }
  if (!data.endsWith('\0')) throw fail('the data is empty or not NUL-terminated');
  return data.split('\0').filter((v) => v !== '');
}

/** The last characters of the baseline's output kept in baseline.json (scrubbed). */
export const BASELINE_TAIL = 4000;

/**
 * `run-tests --change <id>` (trusted, workflow only): runs stack.testCommand, then stack.buildCommand when set, with
 * a minimal environment; writes test-output.txt (scrubbed, capped) and test-result.json {command, exitCode,
 * durationMs, at}. A failing test command (not a timeout) runs once more when stack.testRetries is 1: the record then
 * has both exits (`exitCodes`) and `flaky: true` when the retry passed; the build command is never retried.
 * `--baseline`: the same run before the first build, recorded as baseline.json {measured: true, ..., outputTail}
 * instead of the test records. `--code <sig>`: the CODE SIG of the tested code, recorded as `codeSig`. `--redact-fd <n>`: further values to mask, see readRedactions. Exit 0 iff every command
 * passed.
 */
export async function runTestsCmd(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, 'timeout-ms': { type: 'string' }, 'redact-fd': { type: 'string' }, baseline: { type: 'boolean' }, install: { type: 'boolean' }, code: { type: 'string' }, as: { type: 'string' }, proxy: { type: 'string' } });
  const as = runAsFrom(v);
  const removed = typeof v['redact-fd'] === 'string' ? readRedactions(v['redact-fd'], v['install'] === true ? 'nothing was installed' : undefined) : [];
  const folder = folderFor(v);
  const cfg = config(v);
  const timeoutMs = typeof v['timeout-ms'] === 'string' && /^[1-9][0-9]*$/.test(v['timeout-ms']) ? Number(v['timeout-ms']) : TIMEOUT_MS;
  const secrets = [...removed, ...secretValuesFrom(), ...cfg.deploy.secrets.map((n) => process.env[n] ?? '')];
  // C3 (item 8): `--install` runs stack.installCommand again (after an update merge in the job), with the same minimal
  // environment as the tests; it writes no record. Exit 0 when it passed or there is none.
  if (v['install'] === true) {
    const cmd = cfg.stack.installCommand;
    if (cmd === undefined) {
      process.stdout.write('no stack.installCommand: nothing to install\n');
      return 0;
    }
    const h = homeFor(as, 'zforge-install-');
    try {
      const r = await runOne(cmd, childEnv(h.home, as), secrets, timeoutMs, as);
      // r1: as the format step's output, no workflow command reaches the log (`::`, `##[`, control characters blanked).
      const shown = `$ ${cmd}\n${r.output.slice(-4000)}\n[exit ${r.exitCode ?? 'none'}${r.timedOut ? ', timed out' : ''}]`;
      process.stdout.write(`${shown.split('\n').map((l) => `install: ${l.replace(/##\[|::|[\u0000-\u0008\u000a-\u001f\u007f]/g, ' ')}`).join('\n')}\n`);
      return r.exitCode === 0 ? 0 : 1;
    } finally {
      h.done();
    }
  }
  requireInitialised(folder);
  const commands = [cfg.stack.testCommand, ...(cfg.stack.buildCommand ? [cfg.stack.buildCommand] : [])];
  const h = homeFor(as, 'zforge-tests-');
  const started = Date.now();
  let output = '';
  let exitCode: number | null = 0;
  let ran = '';
  let exitCodes: [number, number] | undefined;
  try {
    for (const [i, c] of commands.entries()) {
      ran = c;
      const once = async (): Promise<Awaited<ReturnType<typeof runOne>>> => {
        const r = await runOne(c, { ...childEnv(h.home, as), ...forwardedEnv() }, secrets, timeoutMs, as);
        output += `$ ${c}\n${r.cut ? '[output truncated]\n' : ''}${r.output}\n[exit ${r.exitCode ?? 'none'}${r.timedOut ? ', timed out' : ''}]\n`;
        return r;
      };
      let r = await once();
      // The test command (never the build) once more after a failure, unless it timed out (two long runs would eat the job).
      // m12: never for the baseline (M9: one run).
      if (i === 0 && r.exitCode !== 0 && !r.timedOut && cfg.stack.testRetries > 0 && v['baseline'] !== true) {
        const first = r.exitCode ?? -1;
        output += '[the test command failed; running it once more (stack.testRetries)]\n';
        r = await once();
        exitCodes = [first, r.timedOut ? -1 : (r.exitCode ?? -1)];
      }
      exitCode = r.timedOut ? null : r.exitCode;
      if (exitCode !== 0) break;
    }
  } finally {
    h.done();
  }
  let text = scrubSecrets(output, secrets);
  if (text.length > MAX_OUTPUT) text = '[output truncated]\n' + text.slice(-MAX_OUTPUT);
  const rec = {
    command: commands.join(' && '), failedCommand: exitCode === 0 ? undefined : ran, exitCode: exitCode ?? -1,
    // flaky: the first run failed and the retry passed (a retry that fails differently is a failure, not flakiness).
    ...(exitCodes === undefined ? {} : { exitCodes, ...(exitCodes[1] === 0 ? { flaky: true } : {}) }),
    durationMs: Date.now() - started, at: new Date().toISOString(),
    // The CODE SIG the caller says these tests ran on, so the description can tell an earlier version's result.
    ...(typeof v['code'] === 'string' && /^[0-9a-f]{64}$/.test(v['code']) ? { codeSig: v['code'] } : {}),
  };
  if (v['baseline'] === true) {
    writeEvidence(folder, 'baseline.json', JSON.stringify({ measured: true, ...rec, outputTail: text.slice(-BASELINE_TAIL) }, null, 2), secrets);
    process.stdout.write(`baseline tests ${exitCode === 0 ? 'passed' : 'failed'} (exit ${exitCode ?? 'none'})\n`);
    return exitCode === 0 ? 0 : 1;
  }
  writeEvidence(folder, 'test-output.txt', text, secrets);
  writeEvidence(folder, 'test-result.json', JSON.stringify(rec, null, 2), secrets);
  process.stdout.write(`tests ${exitCode === 0 ? 'passed' : 'failed'} (exit ${exitCode ?? 'none'})${rec.flaky === true ? ' (flaky: the first run failed)' : ''}\n`);
  return exitCode === 0 ? 0 : 1;
}

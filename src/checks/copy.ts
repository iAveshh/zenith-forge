/**
 * A fresh copy of one commit for the lint and type checks, outside the work folder: only committed files count, so what
 * an agent left in the work folder (a changed tool in `node_modules`) does not.
 */
import { execFile, spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { homeFor, sudoPath, type RunAs } from '../cli/run-tests.js';
import { toolPath } from '../cli/runner.js';
import { removeTree } from '../stack/remove-tree.js';

export interface Copy {
  /** The work tree: a repository at the commit, without a remote. */
  root: string;
  /** The HOME of the commands that run in this copy. */
  home: string;
  /** With an account, kills what it still runs first, and throws when something survives. */
  done: () => Promise<void>;
}

/**
 * `git init`, a fetch of the one commit and a detached checkout, then zforge-evidence is taken out. Not `git archive`:
 * it leaves out `export-ignore` files, and some installs need `.git`. No configuration or hooks of anyone.
 */
async function checkout(gitDir: string, commit: string, root: string): Promise<void> {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  Object.assign(env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', XDG_CONFIG_HOME: '/nonexistent' });
  const git = async (...args: string[]): Promise<void> => {
    const options = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null', '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always'];
    try {
      await promisify(execFile)(toolPath('git', env), [...options, ...args], { env, maxBuffer: 64 << 20 });
    } catch {
      // git's own message can hold text of the repository.
      throw new Error(`git ${args.find((a) => a === 'init' || a === 'fetch' || a === 'checkout')} failed`);
    }
  };
  await git('init', '-q', '--template=', root);
  await git('-C', root, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', resolve(gitDir), commit);
  await git('-C', root, 'checkout', '-q', '--detach', commit);
  rmSync(join(root, 'zforge-evidence'), { recursive: true, force: true });
}

const AS_MS = 120_000;
const UNPACK_MS = 5 * 60 * 1000;

const call = (cmd: string, args: string[], limit = AS_MS): SpawnSyncReturns<string> =>
  spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: sudoPath() }, timeout: limit });
/** A command as the account. sudo itself gets only a PATH. */
const sudo = (account: string, args: string[]): boolean => call('sudo', ['-n', '-u', account, '--', ...args]).status === 0;

/** True when every thread of the process has ended; the process only waits to be collected and can do nothing. */
function ended(pid: string): boolean {
  try {
    // A main thread can end while others run on, so each is looked at.
    return readdirSync(`/proc/${pid}/task`).every((t) => /\) [ZX] [^)]*$/.test(readFileSync(`/proc/${pid}/task/${t}/stat`, 'utf8')));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * Kills every process of the account, as net_kill does: by effective and by real user, in up to three rounds, and no
 * crontab or at job may be left. Throws when something is left, so that nothing is recorded as checked.
 */
export async function killAll(account: string): Promise<void> {
  // pgrep: 1 found nothing, 2 knows no such account. Anything else, an error included, counts as a process.
  const gone = (by: string): boolean => {
    const r = call('pgrep', [by, account], 10_000);
    if (r.status === 1 || r.status === 2) return true;
    const pids = (r.stdout ?? '').split('\n').filter(Boolean);
    return r.status === 0 && pids.length > 0 && pids.every(ended);
  };
  for (let round = 0; round < 3; round++) {
    for (const by of ['-u', '-U']) call('sudo', ['-n', 'pkill', '-KILL', by, account], 10_000);
    await new Promise((r) => setTimeout(r, 200));
    if (!gone('-u') || !gone('-U')) continue;
    if ((call('sudo', ['-n', 'crontab', '-l', '-u', account], 10_000).stdout ?? '').trim() !== '') throw new Error(`the account ${account} has a crontab`);
    const jobs = call('sudo', ['-n', 'atq'], 10_000).stdout ?? '';
    if (jobs.split('\n').some((l) => l.trim().split(/\s+/).at(-1) === account)) throw new Error(`the account ${account} has an at job`);
    return;
  }
  throw new Error(`processes of the account ${account} survived`);
}

/** The runner packs `from` and the account unpacks it: the account cannot read the runner's temporary folder. */
function unpack(from: string, to: string, account: string, limit: number): Promise<void> {
  return new Promise((done, fail) => {
    const pack = spawn('tar', ['-C', from, '-cf', '-', '.'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const into = spawn('sudo', ['-n', '-u', account, '--', 'tar', '-C', to, '--no-same-owner', '-xf', '-'], { stdio: ['pipe', 'ignore', 'ignore'], env: { PATH: sudoPath() } });
    const failed = (): void => fail(new Error(`the copy for ${account} could not be made`));
    // What the account still runs of it is killed with the rest of its processes.
    const timer = setTimeout(() => {
      pack.kill('SIGKILL');
      into.kill('SIGKILL');
      into.stdin.destroy();
      failed();
    }, limit);
    const closed = (child: ChildProcess): Promise<boolean> => new Promise((r) => child.on('error', () => r(false)).on('close', (code) => r(code === 0)));
    // The reader can end first; its exit code then says so.
    into.stdin.on('error', () => undefined);
    pack.stdout.pipe(into.stdin);
    void Promise.all([closed(pack), closed(into)]).then((ok) => {
      clearTimeout(timer);
      if (ok.every(Boolean)) done();
      else failed();
    });
  });
}

/**
 * Removes the account's copy in `own`. First all the account still runs is killed, so that nothing of one side lives on to
 * change the other. The account empties its two folders (read-only ones opened first); the runner removes them.
 */
async function removeAs(account: string, own: string): Promise<void> {
  try {
    await killAll(account);
  } finally {
    const folders = [join(own, 'tree'), join(own, 'home')];
    const script = 'for d; do if [ -d "$d" ] && [ ! -L "$d" ]; then find -P "$d" -type d ! -perm -u+rwx -exec chmod u+rwx -- {} \\; ; find -P "$d" -mindepth 1 -delete; fi; done';
    sudo(account, ['sh', '-c', script, 'sh', ...folders]);
    for (const dir of folders) {
      try {
        // Empty, so the owner of `own` may remove it, though it may not enter it.
        rmdirSync(dir);
      } catch {
        /* removeTree says what is left */
      }
    }
    removeTree(own);
  }
}

/** A folder of the runner's own for one copy. Linters print the real path of a file. */
const ownFolder = (parent: string): string => realpathSync(mkdtempSync(join(parent, 'zforge-checks-')));

/**
 * `gitDir`: a trusted copy of the repository that holds the commit. Each copy lies in a fresh folder of the runner's
 * (below RUNNER_TEMP), so that one side finds nothing of the other above its tree. `as`: `tree` and `home` are the
 * account's, and it can write no folder above them.
 */
export async function copyOf(o: { gitDir: string; commit: string; as?: RunAs | undefined; unpackMs?: number }): Promise<Copy> {
  const parent = process.env['RUNNER_TEMP'] || tmpdir();
  if (o.as === undefined) {
    const own = ownFolder(parent);
    const [root, home] = [join(own, 'tree'), join(own, 'home')];
    const done = async (): Promise<void> => removeTree(own);
    try {
      mkdirSync(home, { mode: 0o700 });
      await checkout(o.gitDir, o.commit, root);
    } catch (e) {
      await done();
      throw e;
    }
    return { root, home, done };
  }
  const { account } = o.as;
  // Refuses to start without the network limit's set-up.
  homeFor(o.as, '');
  await killAll(account);
  // The runner's alone: the account gets a packed copy of it.
  const staging = ownFolder(tmpdir());
  try {
    await checkout(o.gitDir, o.commit, join(staging, 'tree'));
    const own = ownFolder(parent);
    const [root, home] = [join(own, 'tree'), join(own, 'home')];
    const done = (): Promise<void> => removeAs(account, own);
    try {
      // Open only while the account makes its two folders; none of its processes run now.
      chmodSync(own, 0o733);
      const made = sudo(account, ['mkdir', '-m', '700', '--', root, home]);
      chmodSync(own, 0o711);
      if (!made || readdirSync(own).sort().join() !== 'home,tree') throw new Error(`the copy for ${account} could not be made`);
      await unpack(join(staging, 'tree'), root, account, o.unpackMs ?? UNPACK_MS);
    } catch (e) {
      await done();
      throw e;
    }
    return { root, home, done };
  } finally {
    removeTree(staging);
  }
}

/**
 * A fresh copy of one commit for the lint and type checks, outside the work folder: only committed files count, so what
 * an agent left in the work folder (a changed tool in `node_modules`) does not.
 */
import { execFile, spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
  /** With an account: how each command of this copy gets a namespace of its own (runOne's `wrap`). */
  namespace?: {
    wrap: string[];
    /** True when the last command's namespace was set up and the command was started. Asked once for each command. */
    started: () => boolean;
  };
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
 * Every process the account may signal, in one call of the kernel, which no fork slips past. It is done as the account,
 * and only as it: a `sudo` that does not change the user must never reach `kill -1`.
 */
const KILL_OWN = 'test "$(id -un)" = "$1" && test "$(id -u)" != 0 && kill -KILL -1';

/**
 * Kills every process of the account, as net_kill does, in up to three rounds, and no crontab or at job may be left. Throws when something is left, so that nothing is recorded as checked.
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
    sudo(account, ['sh', '-c', KILL_OWN, 'sh', account]);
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

/** The folders of a copy that the account owns: its tree and HOME, and what covers the places it may write. */
const FOLDERS = ['tree', 'home', 'acct', 'tmp', 'vartmp', 'shm', 'lock', 'mail', 'mqueue'] as const;

/**
 * Removes the account's copy in `own`. First all the account still runs is killed, so that nothing of one side lives on to
 * change the other. The account empties its folders (read-only ones opened first); the runner removes them. Throws when
 * the copy is still there: what is left takes space from the other side.
 */
async function removeAs(account: string, own: string): Promise<void> {
  try {
    await killAll(account);
  } finally {
    const folders = FOLDERS.map((f) => join(own, f));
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
  if (existsSync(own)) throw new Error(`the copy of the checks could not be removed: ${own}`);
}

/** The account's template of a new home, as net_skel names it. */
const SKEL = '/etc/skel';
/** A new home as net_skel makes the account's: the template without the toolchains, and .rustup as a link to the image's. */
export const NEW_HOME = '[ ! -d "$1" ] || { find "$1" -mindepth 1 -maxdepth 1 ! -name .rustup ! -name .dotnet -exec cp -a -t "$2" -- {} + && { [ ! -d "$1/.rustup" ] || ln -s "$1/.rustup" "$2/.rustup"; }; }';

/**
 * Run by root in new mount, IPC and process namespaces: makes the work tree `$3` read-only, binds each folder over its
 * place, says so in the marker `$1` (in a folder the account cannot write), and runs the command as the account `$2`.
 * The command is a child, not in this shell's place: when it ends, this shell ends, and the kernel kills all that is left
 * in the namespace.
 */
const ENTER = [
  'set -e',
  'marker="$1" account="$2" tree="$3"',
  'shift 3',
  // First, so that the folders of the copy cover what of it lies in the work tree.
  'mount --no-canonicalize --bind "$tree" "$tree"',
  'mount --no-canonicalize -o remount,bind,ro "$tree"',
  'while [ "$1" != -- ]; do mount --no-canonicalize --bind "$1" "$2"; shift 2; done',
  'shift',
  'uid="$(id -u "$account")"',
  'gid="$(id -g "$account")"',
  'setpriv --reuid="$uid" --regid="$gid" --init-groups -- true',
  ': > "$marker"',
  'set +e',
  'setpriv --reuid="$uid" --regid="$gid" --init-groups -- "$@"',
  'exit $?',
].join('\n');

/** The account's home in the system's list, or '' when there is none to cover. */
function passwdHome(account: string): string {
  const home = call('getent', ['passwd', account], 10_000).stdout?.split(':')[5] ?? '';
  return home !== '' && existsSync(home) && statSync(home).isDirectory() ? realpathSync(home) : '';
}

/** True when `path` is `dir` or lies in it. */
const within = (path: string, dir: string): boolean => path === dir || path.startsWith(dir === '/' ? dir : `${dir}/`);

/**
 * The work tree, which the network limit hands to the account and which lies on the disk the copies are made on: the
 * folder zforge runs in, or the one above it when that is the account's too. Only it, not every mount of the machine: on
 * an unknown runner one of those may refuse, and no change would be checked. Throws when `parent` lies in it.
 */
function workTree(account: string, parent: string): string {
  const here = realpathSync(process.cwd());
  const uid = call('id', ['-u', account], 10_000).stdout?.trim() ?? '';
  const tree = uid !== '' && String(statSync(dirname(here)).uid) === uid ? dirname(here) : here;
  if (within(realpathSync(parent), tree)) throw new Error(`RUNNER_TEMP (${parent}) lies below ${tree}, the work tree, which the lint and type checks make read-only; set RUNNER_TEMP outside it`);
  return tree;
}

/**
 * The places the account may write and could leave something in for the next run, each with the copy's folder that covers
 * it. Throws when `parent`, which holds the copies, lies below one of them and would be covered too.
 */
function covered(account: string, parent: string): [(typeof FOLDERS)[number], string][] {
  const places: [(typeof FOLDERS)[number], string][] = [['acct', passwdHome(account)], ['vartmp', '/var/tmp'], ['shm', '/dev/shm'], ['lock', '/run/lock'], ['mail', '/var/mail'], ['mqueue', '/dev/mqueue'], ['tmp', '/tmp']];
  const there = places.filter(([, place]) => place !== '' && existsSync(place)).map(([f, place]): [(typeof FOLDERS)[number], string] => [f, realpathSync(place)]);
  const real = realpathSync(parent);
  const hiding = there.find(([, place]) => within(real, place));
  if (hiding !== undefined) throw new Error(`RUNNER_TEMP (${parent}) lies below ${hiding[1]}, which the lint and type checks cover with a folder of their own; set RUNNER_TEMP outside it`);
  return there;
}

function namespaceIn(own: string, account: string, tree: string, places: [(typeof FOLDERS)[number], string][]): NonNullable<Copy['namespace']> {
  const marker = join(own, 'ready');
  return {
    wrap: ['unshare', '--mount', '--ipc', '--pid', '--fork', '--kill-child', '--mount-proc', '--', 'sh', '-c', ENTER, 'zforge-checks', marker, account, tree, ...places.flatMap(([f, place]) => [join(own, f), place]), '--'],
    started: () => {
      const yes = existsSync(marker);
      rmSync(marker, { force: true });
      return yes;
    },
  };
}

/** A folder of the runner's own for one copy. Linters print the real path of a file. */
const ownFolder = (parent: string): string => realpathSync(mkdtempSync(join(parent, 'zforge-checks-')));

/**
 * `gitDir`: a trusted copy of the repository that holds the commit. Each copy lies in a fresh folder of the runner's
 * (below RUNNER_TEMP), so that one side finds nothing of the other above its tree. `as`: its folders are the account's,
 * it can write no folder above them, and each command sees them in place of the account's home, of /tmp and of the other
 * places it could write, and the work tree read-only.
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
  const places = covered(account, parent);
  const frozen = workTree(account, parent);
  await killAll(account);
  // The runner's alone: the account gets a packed copy of it.
  const staging = ownFolder(tmpdir());
  try {
    await checkout(o.gitDir, o.commit, join(staging, 'tree'));
    const own = ownFolder(parent);
    const [root, home] = [join(own, 'tree'), join(own, 'home')];
    const done = (): Promise<void> => removeAs(account, own);
    try {
      // Open only while the account makes its folders; none of its processes run now.
      chmodSync(own, 0o733);
      const made = sudo(account, ['mkdir', '-m', '700', '--', ...FOLDERS.map((f) => join(own, f))]);
      chmodSync(own, 0o711);
      if (!made || readdirSync(own).sort().join() !== [...FOLDERS].sort().join() || !sudo(account, ['sh', '-c', NEW_HOME, 'sh', SKEL, join(own, 'acct')])) {
        throw new Error(`the copy for ${account} could not be made`);
      }
      await unpack(join(staging, 'tree'), root, account, o.unpackMs ?? UNPACK_MS);
    } catch (e) {
      await done();
      throw e;
    }
    return { root, home, done, namespace: namespaceIn(own, account, frozen, places) };
  } finally {
    removeTree(staging);
  }
}

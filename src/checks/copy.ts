/**
 * A fresh copy of one commit for the lint and type checks, outside the work folder: only committed files count, so what
 * an agent left in the work folder (a changed tool in `node_modules`) does not.
 */
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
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
  done: () => void;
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

/** A command as the account. sudo itself gets only a PATH. */
const sudo = (account: string, args: string[]): boolean =>
  spawnSync('sudo', ['-n', '-u', account, '--', ...args], { stdio: 'ignore', env: { PATH: sudoPath() }, timeout: 120_000 }).status === 0;

/** The runner packs `from` and the account unpacks it: the runner's user cannot enter the account's home. */
function unpack(from: string, to: string, account: string): Promise<void> {
  return new Promise((done, fail) => {
    const pack = spawn('tar', ['-C', from, '-cf', '-', '.'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const into = spawn('sudo', ['-n', '-u', account, '--', 'tar', '-C', to, '--no-same-owner', '-xf', '-'], { stdio: ['pipe', 'ignore', 'ignore'], env: { PATH: sudoPath() } });
    const ended = (child: ChildProcess): Promise<boolean> => new Promise((r) => child.on('error', () => r(false)).on('close', (code) => r(code === 0)));
    // The reader can end first; its exit code then says so.
    into.stdin.on('error', () => undefined);
    pack.stdout.pipe(into.stdin);
    void Promise.all([ended(pack), ended(into)]).then((ok) => (ok.every(Boolean) ? done() : fail(new Error(`the copy for ${account} could not be made`))));
  });
}

/**
 * Removes the account's copy. First all the account still runs is killed, so that nothing of one side lives on to change
 * the other. Read-only folders are opened, as net_review_remove does.
 */
function removeAs(account: string, dir: string): void {
  spawnSync('sudo', ['-n', 'pkill', '-KILL', '-u', account], { stdio: 'ignore', env: { PATH: sudoPath() }, timeout: 10_000 });
  const script = 'if [ -d "$1" ] && [ ! -L "$1" ]; then find -P "$1" -type d ! -perm -u+rwx -exec chmod u+rwx -- {} \\; ; fi; rm -rf -- "$1"';
  if (!sudo(account, ['sh', '-c', script, 'sh', dir])) process.stderr.write(`warning: could not remove ${dir}\n`);
}

/** `gitDir`: a trusted copy of the repository that holds the commit. `as`: the copy is the account's, below its home. */
export async function copyOf(o: { gitDir: string; commit: string; as?: RunAs | undefined }): Promise<Copy> {
  // Linters print the real path of a file.
  const own = realpathSync(mkdtempSync(join(tmpdir(), 'zforge-checks-')));
  if (o.as === undefined) {
    const [root, home] = [join(own, 'tree'), join(own, 'home')];
    const done = (): void => removeTree(own);
    try {
      mkdirSync(home, { mode: 0o700 });
      await checkout(o.gitDir, o.commit, root);
    } catch (e) {
      done();
      throw e;
    }
    return { root, home, done };
  }
  const { account } = o.as;
  try {
    const base = join(realpathSync(homeFor(o.as, '').home), `checks-${randomBytes(8).toString('hex')}`);
    const [root, home] = [join(base, 'tree'), join(base, 'home')];
    await checkout(o.gitDir, o.commit, join(own, 'tree'));
    const done = (): void => removeAs(account, base);
    try {
      if (!sudo(account, ['mkdir', '-m', '700', '--', base, root, home])) throw new Error(`the copy for ${account} could not be made`);
      await unpack(join(own, 'tree'), root, account);
    } catch (e) {
      done();
      throw e;
    }
    return { root, home, done };
  } finally {
    removeTree(own);
  }
}

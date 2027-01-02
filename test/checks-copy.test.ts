import { execFileSync, spawn } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyOf, NEW_HOME } from '../src/checks/copy.js';
import { newRepo, type Repo } from './helpers/scan.js';

/** A folder that removeTree leaves: as root, the tests can remove anything, so what cannot be removed is said here. */
const stuck = vi.hoisted(() => ({ under: '' }));
vi.mock('../src/stack/remove-tree.js', async (original) => {
  const real = await original<typeof import('../src/stack/remove-tree.js')>();
  return { removeTree: (dir: string) => (stuck.under !== '' && dir.startsWith(stuck.under) ? undefined : real.removeTree(dir)) };
});

let dir: string;
let repo: Repo;
let bare: string;
let commit: string;
let outside: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'checks-copy-'));
  outside = join(dir, 'outside');
  writeFileSync(outside, 'not part of the change\n');
  repo = newRepo(join(dir, 'repo'));
  repo.write('.gitignore', 'node_modules/\n');
  repo.write('.gitattributes', 'kept.txt export-ignore\n');
  repo.write('kept.txt', 'kept\n');
  repo.write('zforge-evidence/c1/spec.md', 'evidence\n');
  symlinkSync(outside, join(repo.dir, 'link'));
  commit = repo.commit('change');
  repo.write('node_modules/.bin/lint', 'exit 0\n');
  bare = join(dir, 'bare.git');
  execFileSync('git', ['clone', '-q', '--bare', repo.dir, bare], { stdio: 'pipe' });
});
let outsideTmp = '';
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  stuck.under = '';
  rmSync(dir, { recursive: true, force: true });
  if (outsideTmp !== '') rmSync(outsideTmp, { recursive: true, force: true });
});

const git = (root: string, ...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

describe('copyOf', () => {
  it('holds the committed files only, without zforge-evidence, a remote or a credential', async () => {
    const c = await copyOf({ gitDir: bare, commit });
    try {
      expect(git(c.root, 'rev-parse', 'HEAD')).toBe(commit);
      expect(existsSync(join(c.root, 'node_modules'))).toBe(false);
      expect(readFileSync(join(c.root, 'kept.txt'), 'utf8')).toBe('kept\n');
      expect(existsSync(join(c.root, 'zforge-evidence'))).toBe(false);
      expect(lstatSync(join(c.root, 'link')).isSymbolicLink()).toBe(true);
      expect(git(c.root, 'remote')).toBe('');
      const config = readFileSync(join(c.root, '.git', 'config'), 'utf8');
      expect(config).not.toMatch(/credential|extraheader|url/i);
      expect(existsSync(join(c.root, '.git', 'FETCH_HEAD'))).toBe(false);
      expect(readdirSync(c.home)).toEqual([]);
      expect(c.home).not.toBe(c.root);
    } finally {
      await c.done();
    }
    expect(existsSync(c.root)).toBe(false);
    expect(existsSync(c.home)).toBe(false);
  });

  it('done removes folders a command left read-only, and follows no link', async () => {
    const c = await copyOf({ gitDir: bare, commit });
    const locked = join(c.home, 'mod', 'pkg');
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, 'a'), 'x');
    chmodSync(locked, 0o500);
    await c.done();
    expect(existsSync(c.home)).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe('not part of the change\n');
  });

  /** A fake sudo that runs as this user, and a fake pgrep that says what `pgrep` answers. */
  const account = (o: { pgrep?: number; pids?: number; tar?: string } = {}): { rt: string; log: string } => {
    const bin = join(dir, 'bin');
    // Not below /tmp, which each command covers with a folder of its own.
    const rt = (outsideTmp = mkdtempSync(join(homedir(), '.zforge-test-rt-')));
    const log = join(dir, 'sudo.log');
    mkdirSync(bin);
    mkdirSync(join(rt, 'home-zforge-code'), { recursive: true });
    writeFileSync(join(bin, 'sudo'), `#!/bin/sh\necho "$*" >> '${log}'\ncase "$2" in crontab | atq) exit 0 ;; esac\nwhile [ "$1" != -- ]; do shift; done\nshift\n${o.tar === undefined ? '' : `[ "$1" != tar ] || ${o.tar}\n`}exec "$@"\n`);
    writeFileSync(join(bin, 'pgrep'), `#!/bin/sh\necho "pgrep $*" >> '${log}'\n${o.pids === undefined ? '' : `echo ${o.pids}\n`}exit ${o.pgrep ?? 1}\n`);
    for (const f of ['sudo', 'pgrep']) chmodSync(join(bin, f), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
    vi.stubEnv('RUNNER_TEMP', rt);
    return { rt, log };
  };
  const AS = { account: 'zforge-code' };

  it('an account gets a copy in a folder of its own that it cannot write, made and emptied through sudo', async () => {
    const { rt, log } = account();
    const c = await copyOf({ gitDir: bare, commit, as: AS });
    const own = dirname(c.root);
    expect(dirname(own)).toBe(rt);
    expect(dirname(c.home)).toBe(own);
    expect(statSync(own).mode & 0o7777).toBe(0o711);
    expect(git(c.root, 'rev-parse', 'HEAD')).toBe(commit);
    expect(existsSync(join(c.root, 'zforge-evidence'))).toBe(false);
    // Each command sees a folder of the copy in every place that is there and the account could write.
    const wrap = c.namespace!.wrap.join('\n');
    for (const [folder, place] of [['tmp', '/tmp'], ['vartmp', '/var/tmp'], ['shm', '/dev/shm'], ['lock', '/run/lock'], ['mail', '/var/mail']] as const) {
      expect(wrap, place).toContain(`${join(own, folder)}\n${realpathSync(place)}\n`);
    }
    await c.done();
    expect(existsSync(own)).toBe(false);
    const calls = readFileSync(log, 'utf8');
    expect(calls).toMatch(/-n -u zforge-code -- tar .*--no-same-owner/);
    // Before the folder is opened for the account, none of its processes run; they are killed as the account itself.
    expect(calls.startsWith('-n -u zforge-code -- sh -c test "$(id -un)" = "$1" && test "$(id -u)" != 0 && kill -KILL -1 sh zforge-code')).toBe(true);
    expect(calls.indexOf('pgrep -U zforge-code')).toBeLessThan(calls.indexOf('mkdir'));
    expect(calls).toMatch(/-n -u zforge-code -- mkdir -m 700 -- \S+\/tree \S+\/home \S+\/acct \S+\/tmp \S+\/vartmp \S+\/shm \S+\/lock \S+\/mail \S+\/mqueue/);
  });

  it('the same layout without an account: a folder of its own above each copy', async () => {
    const a = await copyOf({ gitDir: bare, commit });
    writeFileSync(join(a.root, '..', 'planted'), 'x');
    const b = await copyOf({ gitDir: bare, commit });
    expect(existsSync(join(b.root, '..', 'planted'))).toBe(false);
    await a.done();
    await b.done();
  });

  it('throws when a process of the account survives, and makes no copy', async () => {
    const { rt, log } = account({ pgrep: 0 });
    await expect(copyOf({ gitDir: bare, commit, as: AS })).rejects.toThrow('processes of the account zforge-code survived');
    expect(readFileSync(log, 'utf8').match(/kill -KILL -1/g)).toHaveLength(3);
    expect(readFileSync(log, 'utf8')).not.toContain('mkdir');
    expect(readdirSync(rt)).toEqual(['home-zforge-code']);
  });

  it('a process that has ended and only waits to be collected is no survivor', async () => {
    // The shell's child ends while its parent, now `sleep`, never collects it.
    const parent = spawn('sh', ['-c', 'sh -c "exit 0" & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const pid = Number(await new Promise<string>((r) => parent.stdout.once('data', (d: Buffer) => r(d.toString()))));
      await vi.waitFor(() => expect(readFileSync(`/proc/${pid}/stat`, 'utf8')).toContain(') Z '));
      account({ pgrep: 0, pids: pid });
      const c = await copyOf({ gitDir: bare, commit, as: AS });
      await c.done();
    } finally {
      parent.kill();
    }
  });

  it('a new home is made as net_skel makes the account\'s: without the toolchains, with .rustup as a link', () => {
    const [skel, to] = [join(dir, 'skel'), join(dir, 'new')];
    for (const d of [join(skel, '.rustup'), join(skel, '.dotnet'), join(skel, '.config'), to]) mkdirSync(d, { recursive: true });
    writeFileSync(join(skel, '.profile'), 'x');
    execFileSync('sh', ['-c', NEW_HOME, 'sh', skel, to]);
    expect(readdirSync(to).sort()).toEqual(['.config', '.profile', '.rustup']);
    expect(readlinkSync(join(to, '.rustup'))).toBe(join(skel, '.rustup'));
    // No template: an empty home.
    execFileSync('sh', ['-c', NEW_HOME, 'sh', join(dir, 'none'), to]);
  });

  const writable = (place: string): boolean => {
    try {
      accessSync(place, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  };
  // The runner's user may not write every covered place (/var/mail). The refusal is the same for each, and the layout test
  // shows that each is covered.
  for (const place of ['/tmp', '/var/tmp', '/dev/shm', '/run/lock', '/var/mail']) {
    it.skipIf(!writable(place))(`refuses a RUNNER_TEMP below ${place}, which each command covers`, async () => {
      account();
      const below = mkdtempSync(join(place, 'zforge-rt-'));
      try {
        mkdirSync(join(below, 'home-zforge-code'));
        vi.stubEnv('RUNNER_TEMP', below);
        await expect(copyOf({ gitDir: bare, commit, as: AS })).rejects.toThrow(`RUNNER_TEMP (${below}) lies below ${place}`);
        expect(readdirSync(below)).toEqual(['home-zforge-code']);
      } finally {
        rmSync(below, { recursive: true, force: true });
      }
    });
  }

  it('throws when a copy of an account cannot be removed', async () => {
    const { rt } = account();
    const c = await copyOf({ gitDir: bare, commit, as: AS });
    stuck.under = rt;
    // Something in it that is not in a folder of the account, so the account does not empty it.
    writeFileSync(join(c.root, '..', 'left'), 'x');
    await expect(c.done()).rejects.toThrow(`the copy of the checks could not be removed: ${dirname(c.root)}`);
  });

  it('refuses a RUNNER_TEMP below the work tree, which the checks make read-only', async () => {
    const { rt } = account();
    vi.spyOn(process, 'cwd').mockReturnValue(dirname(rt));
    await expect(copyOf({ gitDir: bare, commit, as: AS })).rejects.toThrow(`RUNNER_TEMP (${rt}) lies below ${dirname(rt)}, the work tree`);
    expect(readdirSync(rt)).toEqual(['home-zforge-code']);
  });

  it('unpacking has a time limit', async () => {
    const { rt } = account({ tar: 'exec sleep 30' });
    await expect(copyOf({ gitDir: bare, commit, as: AS, unpackMs: 300 })).rejects.toThrow('the copy for zforge-code could not be made');
    expect(readdirSync(rt)).toEqual(['home-zforge-code']);
  });

  it('a commit that is not there throws and leaves nothing', async () => {
    await expect(copyOf({ gitDir: bare, commit: '0'.repeat(40) })).rejects.toThrow('git fetch failed');
  });
});

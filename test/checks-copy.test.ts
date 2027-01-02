import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyOf } from '../src/checks/copy.js';
import { newRepo, type Repo } from './helpers/scan.js';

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
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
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
    const rt = join(dir, 'rt');
    const log = join(dir, 'sudo.log');
    mkdirSync(bin);
    mkdirSync(join(rt, 'home-zforge-code'), { recursive: true });
    writeFileSync(join(bin, 'sudo'), `#!/bin/sh\necho "$*" >> '${log}'\ncase "$2" in pkill | crontab | atq) exit 0 ;; esac\nwhile [ "$1" != -- ]; do shift; done\nshift\n${o.tar === undefined ? '' : `[ "$1" != tar ] || ${o.tar}\n`}exec "$@"\n`);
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
    await c.done();
    expect(existsSync(own)).toBe(false);
    const calls = readFileSync(log, 'utf8');
    expect(calls).toMatch(/-n -u zforge-code -- tar .*--no-same-owner/);
    // Before the folder is opened for the account, none of its processes run.
    expect(calls.indexOf('-n pkill -KILL -u zforge-code')).toBe(0);
    expect(calls).toContain('-n pkill -KILL -U zforge-code');
    expect(calls.indexOf('pgrep -U zforge-code')).toBeLessThan(calls.indexOf('mkdir'));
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
    expect(readFileSync(log, 'utf8').match(/pkill -KILL -u/g)).toHaveLength(3);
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

  it('unpacking has a time limit', async () => {
    const { rt } = account({ tar: 'exec sleep 30' });
    await expect(copyOf({ gitDir: bare, commit, as: AS, unpackMs: 300 })).rejects.toThrow('the copy for zforge-code could not be made');
    expect(readdirSync(rt)).toEqual(['home-zforge-code']);
  });

  it('a commit that is not there throws and leaves nothing', async () => {
    await expect(copyOf({ gitDir: bare, commit: '0'.repeat(40) })).rejects.toThrow('git fetch failed');
  });
});

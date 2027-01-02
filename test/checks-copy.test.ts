import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
      c.done();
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
    c.done();
    expect(existsSync(c.home)).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe('not part of the change\n');
  });

  it('an account gets its own copy below its home, made and removed through sudo', async () => {
    const bin = join(dir, 'bin');
    const rt = join(dir, 'rt');
    const log = join(dir, 'sudo.log');
    mkdirSync(bin);
    mkdirSync(join(rt, 'home-zforge-code'), { recursive: true });
    writeFileSync(join(bin, 'sudo'), `#!/bin/sh\necho "$*" >> '${log}'\n[ "$2" = pkill ] && exit 0\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`);
    chmodSync(join(bin, 'sudo'), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
    vi.stubEnv('RUNNER_TEMP', rt);
    const c = await copyOf({ gitDir: bare, commit, as: { account: 'zforge-code' } });
    expect(c.root.startsWith(join(rt, 'home-zforge-code'))).toBe(true);
    expect(git(c.root, 'rev-parse', 'HEAD')).toBe(commit);
    expect(existsSync(join(c.root, 'zforge-evidence'))).toBe(false);
    c.done();
    expect(readdirSync(join(rt, 'home-zforge-code'))).toEqual([]);
    const calls = readFileSync(log, 'utf8');
    expect(calls).toMatch(/-n -u zforge-code -- tar .*--no-same-owner/);
    expect(calls).toContain('-n pkill -KILL -u zforge-code');
  });

  it('a commit that is not there throws and leaves nothing', async () => {
    await expect(copyOf({ gitDir: bare, commit: '0'.repeat(40) })).rejects.toThrow('git fetch failed');
  });
});

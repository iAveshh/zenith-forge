// The agents may run a plain `git rm <files>` (src/harness): what git itself refuses there is why -r and -f are denied.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe('a plain git rm', () => {
  let dir = '';
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
  const rm = (path: string) => spawnSync('git', ['-C', dir, 'rm', path], { encoding: 'utf8' });

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'zforge-git-rm-'));
    git('init', '-q');
    mkdirSync(join(dir, 'folder'));
    for (const f of ['gone.txt', 'edited.txt', 'folder/inside.txt']) writeFileSync(join(dir, f), 'committed\n');
    git('add', '-A');
    git('commit', '-qm', 'start');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses a folder', () => {
    expect(rm('folder').status).not.toBe(0);
    expect(existsSync(join(dir, 'folder/inside.txt'))).toBe(true);
  });
  it('refuses a file with a change that is not committed', () => {
    writeFileSync(join(dir, 'edited.txt'), 'not committed\n');
    expect(rm('edited.txt').status).not.toBe(0);
    expect(existsSync(join(dir, 'edited.txt'))).toBe(true);
  });
  it('removes a committed file, which git can bring back', () => {
    expect(rm('gone.txt').status).toBe(0);
    expect(existsSync(join(dir, 'gone.txt'))).toBe(false);
    expect(git('show', 'HEAD:gone.txt')).toBe('committed\n');
  });
});

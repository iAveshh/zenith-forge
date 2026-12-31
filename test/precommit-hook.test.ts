import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { holdsGitCommit, preCommit, withDeadline } from '../src/scan/precommit.js';
import { fakeToken, lookingStandIn, newRepo, standIn, type Repo } from './helpers/scan.js';

const real = process.env['ZFORGE_BETTERLEAKS'] ?? '';

let root: string;
let repo: Repo;
let program: string;
let bundle: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'zforge-precommit-'));
  program = lookingStandIn(join(root, 'bin'));
  bundle = join(root, 'zforge.mjs');
  const r = spawnSync(process.execPath, ['scripts/bundle.mjs', bundle], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`bundle failed: ${r.stderr}`);
}, 120_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  repo = newRepo(join(mkdtempSync(join(root, 'r-')), 'repo'));
  repo.write('.gitignore', 'ignored.env\n');
  repo.write('src/mail.ts', 'one\ntwo\n');
  repo.commit('base');
});
afterEach(() => rmSync(repo.dir, { recursive: true, force: true }));

const hook = (command: string, env: Record<string, string | undefined> = {}, cwd = repo.dir) => {
  const all: Record<string, string | undefined> = {
    ...process.env, ZFORGE_CHANGE_ID: 'c1', ZFORGE_SCAN_PROGRAM: program, ZFORGE_CONFIG: undefined, ZFORGE_SCAN_MODE: undefined, ...env,
  };
  for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
  const r = spawnSync(process.execPath, [bundle, 'hook', 'pre-commit'], {
    cwd, encoding: 'utf8', env: all as NodeJS.ProcessEnv, input: JSON.stringify({ tool_name: 'Bash', cwd, tool_input: { command } }),
  });
  return { code: r.status, err: r.stderr, out: r.stdout };
};

describe('which commands hold a git commit', () => {
  it.each([
    'git commit -m x', 'git commit -am x', 'git add x && git commit -m y', 'git -C dir commit', 'git -c a=b commit -F f',
    '(cd x; git commit)', 'true\ngit commit -m x', 'git \\\n commit -m x', '/usr/bin/git commit', 'git.exe commit', 'git "commit"',
    'x=$(git commit -m y)', 'git -C "a;b" commit',
  ])('scans %j', (c) => expect(holdsGitCommit(c)).toBe(true));
  it.each(['ls -la', 'git status', 'git log --oneline', 'npm test', 'echo commit', 'git commit-tree x', 'node .zforge/zforge.mjs hook pre-commit', 'cat .git/x commit'])(
    'leaves %j', (c) => expect(holdsGitCommit(c)).toBe(false));
});

describe('hook pre-commit', () => {
  const stops = (r: { code: number | null; err: string }, token: string, ...has: string[]): void => {
    expect(r.code, r.err).toBe(2);
    for (const h of has) expect(r.err).toContain(h);
    expect(r.err).not.toContain(token);
    expect(r.err).not.toContain(token.slice(4, 14));
  };

  it('stops git commit -am with a key in a changed file, at the line of the file', () => {
    const t = fakeToken();
    repo.write('src/mail.ts', `one\ntwo\nconst k = '${t}';\n`);
    stops(hook('git commit -am x'), t, '"src/mail.ts", line 3', 'environment', 'zforge-work/say.md');
  });

  it('stops git add && git commit with a new untracked file', () => {
    const t = fakeToken();
    repo.write('new dir/a b.ts', `${t}\n`);
    stops(hook('git add x && git commit -m y'), t, '"new dir/a b.ts", line 1');
  });

  it('reads the message of -m, --message and a heredoc', () => {
    const t = fakeToken();
    for (const c of [`git commit -m "use ${t}"`, `git commit --message=${t}`, `git commit -m "$(cat <<'E'\n${t}\nE\n)"`]) {
      stops(hook(c), t, 'the commit command or its message');
    }
  });

  it('reads the message file of -F and --file', () => {
    const t = fakeToken();
    writeFileSync(join(root, 'msg'), `subject\n\n${t}\n`);
    for (const c of [`git commit -F ${join(root, 'msg')}`, `git commit --file="${join(root, 'msg')}"`]) stops(hook(c), t, 'commit message file');
  });

  it('scans the index when nothing in the command stages again', () => {
    const t = fakeToken();
    repo.write('src/mail.ts', `one\ntwo\n${t}\n`);
    repo.git('add', 'src/mail.ts');
    repo.write('src/mail.ts', 'one\ntwo\nfixed\n');
    stops(hook('git commit -m x'), t, '"src/mail.ts", line 3');
    expect(hook('git add src/mail.ts && git commit -m x').code).toBe(0);
    expect(hook('git commit -am x').code).toBe(0);
  });

  it('counts only added lines, also in a renamed file', () => {
    const t = fakeToken();
    repo.write('seed.ts', `a\n${t}\nb\nc\nd\n`);
    repo.commit('seed');
    repo.write('seed.ts', `a\n${t}\nb\nc\nd\ne\n`);
    expect(hook('git commit -am x').code).toBe(0);
    repo.git('mv', 'seed.ts', 'moved.ts');
    expect(hook('git commit -am x').code).toBe(0);
  });

  it('leaves ignored files and files over 5 MB', () => {
    const t = fakeToken();
    repo.write('ignored.env', `${t}\n`);
    repo.write('big.txt', `${t}\n${'x'.repeat(5 * 1024 * 1024)}`);
    expect(hook('git commit -m x').code).toBe(0);
  });

  it('does not stop again for an allowed finding of the same file, kind and line', () => {
    const t = fakeToken();
    repo.write('src/mail.ts', `one\ntwo\n${t}\n`);
    const allowed = (line: number) => JSON.stringify({
      version: 1, scannedTip: 'a'.repeat(40), base: 'b'.repeat(40), commits: 1, failed: null, fixRounds: 0, readTo: 1,
      keys: [{ id: 'leak-abcdef', kind: 'github-pat', title: 'GitHub token', confidence: 'high', commit: 'a'.repeat(40), file: 'src/mail.ts', line, inTip: true, state: 'allowed', allowed: { by: 'amy', at: '2026-01-01', reason: 'test data', comment: 1 } }],
    });
    repo.write('zforge-evidence/c1/security-scan.json', allowed(3));
    expect(hook('git commit -am x').err).toBe('');
    repo.write('zforge-evidence/c1/security-scan.json', allowed(9));
    expect(hook('git commit -am x').code).toBe(2);
  });

  it('ends at once for a command with no commit: no git, no scan', () => {
    const ran = join(root, 'ran');
    const p = standIn(join(root, 'mark'), `: > "${ran}"`);
    repo.write('src/mail.ts', `${fakeToken()}\n`);
    expect(hook('git status', { ZFORGE_SCAN_PROGRAM: p, PATH: '' }).code).toBe(0);
    expect(existsSync(ran)).toBe(false);
  });

  it('allows without the program, after a failed scan, for bad input and outside a zforge run', () => {
    repo.write('src/mail.ts', `${fakeToken()}\n`);
    expect(hook('git commit -am x', { ZFORGE_SCAN_PROGRAM: undefined }).code).toBe(0);
    expect(hook('git commit -am x', { ZFORGE_SCAN_PROGRAM: standIn(join(root, 'fail'), 'exit 1') }).code).toBe(0);
    expect(hook('git commit -am x', { ZFORGE_CHANGE_ID: undefined }).code).toBe(0);
    const r = spawnSync(process.execPath, [bundle, 'hook', 'pre-commit'], { cwd: repo.dir, input: 'nope', env: { ...process.env, ZFORGE_CHANGE_ID: 'c1' } });
    expect(r.status).toBe(0);
  });

  it('follows the setting: of the run first, else of the trusted config, else it scans', () => {
    repo.write('src/mail.ts', `${fakeToken()}\n`);
    const config = (mode: string): string => {
      const file = join(root, `${mode}.yaml`);
      writeFileSync(file, `${readFixture()}securityScan:\n  secrets: ${mode}\n`);
      return file;
    };
    for (const mode of ['warn', 'off']) {
      expect(hook('git commit -am x', { ZFORGE_CONFIG: config(mode) }).code, mode).toBe(0);
      expect(hook('git commit -am x', { ZFORGE_SCAN_MODE: mode }).code, mode).toBe(0);
    }
    expect(hook('git commit -am x', { ZFORGE_CONFIG: config('off'), ZFORGE_SCAN_MODE: 'stop' }).code).toBe(2);
    expect(hook('git commit -am x', { ZFORGE_CONFIG: join(root, 'absent.yaml') }).code).toBe(2);
    // The checkout's own zforge.yaml is the agent's to write.
    repo.write('zforge.yaml', `${readFixture()}securityScan:\n  secrets: off\n`);
    expect(hook('git commit -am x').code).toBe(2);
  });

  it('allows when its time is up', async () => {
    await expect(withDeadline(new Promise<string[]>(() => {}), 20)).resolves.toEqual([]);
    await expect(withDeadline(Promise.resolve(['x']), 1000)).resolves.toEqual(['x']);
  });

  it.skipIf(!real)('finds a key with the real program', async () => {
    const t = fakeToken();
    repo.write('src/mail.ts', `one\ntwo\nconst token = "${t}";\n`);
    const reasons = await preCommit({ command: 'git commit -am x', cwd: repo.dir, changeId: 'c1', env: { ...process.env, ZFORGE_SCAN_PROGRAM: real } });
    expect(reasons.join('\n')).toContain('"src/mail.ts", line 3');
    expect(reasons.join('\n')).not.toContain(t);
  });
});

function readFixture(): string {
  return readFileSync(resolve('test/fixtures/zforge.valid.yaml'), 'utf8');
}

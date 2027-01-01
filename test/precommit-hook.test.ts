import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { claudeCodeAdapter } from '../src/harness/claude-code.js';
import { loadCoreBundle } from '../src/harness/bundle.js';
import { loadConfig } from '../src/config/load.js';
import { holdsGitCommit, preCommit } from '../src/scan/precommit.js';
import { fakeKeyBody, fakeToken, keyBlock, lookingStandIn, newRepo, standIn, testBundle, type Repo } from './helpers/scan.js';

const real = process.env['ZFORGE_BETTERLEAKS'] ?? '';
const required = process.env['ZFORGE_BETTERLEAKS_REQUIRED'] === '1';
const SLOW = 'exec sleep 30';

let root: string;
let repo: Repo;
let program: string;
let bundle: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'zforge-precommit-'));
  program = lookingStandIn(join(root, 'bin'));
  bundle = join(root, 'zforge.mjs');
  testBundle(bundle, ['exit 1', SLOW]);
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
    'x=$(git commit -m y)', 'git -C "a;b" commit', 'echo "$(git commit -m y)"', 'sh -c "git commit -m x"', "bash -lc 'git add . && git commit'",
    'eval "git commit -m x"', 'eval git commit', 'git --git-dir d --work-tree=w commit', 'git -c alias.ci=commit ci', 'if git commit; then :; fi',
    "cat <<E > f\nit's\nE\ngit commit -m x", 'git commit>log', 'git commit<msg -F -', 'git add x&&git commit>>log', '"C:\\Program Files\\Git\\bin\\git.exe" commit', '\\git commit',
  ])('scans %j', (c) => expect(holdsGitCommit(c)).toBe(true));
  it.each(['ls -la', 'git status', 'git log --oneline', 'git log --grep commit', 'grep -rn "git commit" docs', 'git show HEAD | grep commit', 'git status; echo commit',
    'git log --grep="fix" -- commit', 'sh -c "git log" commit', 'npm test', 'echo commit', 'git commit-tree x', 'node .zforge/zforge.mjs hook pre-commit', 'cat .git/x commit'])(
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
    stops(hook('git commit -am x'), t, '"src/mail.ts", line 3', 'environment', 'zforge-work/say.md', 'A made-up value: invent a new one and put it together when the test runs; never split the refused one.');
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

  const temps = (dir: string): string[] => readdirSync(dir).filter((f) => f.startsWith('zforge-keys-'));

  it('stops the scanner and removes its folder when the time is up', () => {
    const tmp = mkdtempSync(join(root, 'tmp-'));
    repo.write('src/mail.ts', `${fakeToken()}\n`);
    const start = Date.now();
    const r = hook('git commit -am x', { ZFORGE_SCAN_PROGRAM: standIn(join(root, 'slow'), SLOW), ZFORGE_SCAN_COMMIT_MS: '1500', TMPDIR: tmp });
    expect(r.code, r.err).toBe(0);
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(temps(tmp)).toEqual([]);
  });

  it('does the same when it is told to end', async () => {
    const tmp = mkdtempSync(join(root, 'tmp-'));
    repo.write('src/mail.ts', `${fakeToken()}\n`);
    const child = spawn(process.execPath, [bundle, 'hook', 'pre-commit'], {
      cwd: repo.dir, env: { ...process.env, ZFORGE_CHANGE_ID: 'c1', ZFORGE_SCAN_PROGRAM: standIn(join(root, 'slow'), SLOW), TMPDIR: tmp }, stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.stdin.end(JSON.stringify({ cwd: repo.dir, tool_input: { command: 'git commit -am x' } }));
    const ended = new Promise<number | null>((done) => child.on('close', done));
    while (temps(tmp).length === 0) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 200));
    child.kill('SIGTERM');
    expect(await ended).toBe(0);
    expect(temps(tmp)).toEqual([]);
  }, 20_000);

  it('runs from a subfolder with the command as the settings hold it', () => {
    const config = loadConfig(resolve('test/fixtures/zforge.valid.yaml'));
    const file = claudeCodeAdapter.installFiles(loadCoreBundle(resolve('core')), config).find((f) => f.path === '.claude/settings.json')!;
    const hooks = (JSON.parse(file.content) as { hooks: { PreToolUse: { hooks: { command: string }[] }[] } }).hooks.PreToolUse[0]!.hooks;
    const command = hooks.find((h) => h.command.endsWith('hook pre-commit'))!.command;
    mkdirSync(join(repo.dir, '.zforge'));
    writeFileSync(join(repo.dir, '.zforge/zforge.mjs'), readFileSync(bundle));
    repo.git('add', '.zforge');
    repo.git('commit', '-qm', 'zforge');
    repo.write('src/mail.ts', `${fakeToken()}\n`);
    const cwd = join(repo.dir, 'src');
    const r = spawnSync('sh', ['-c', command], {
      cwd, encoding: 'utf8', input: JSON.stringify({ cwd, tool_input: { command: 'git commit -am x' } }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: repo.dir, ZFORGE_CHANGE_ID: 'c1', ZFORGE_SCAN_PROGRAM: program },
    });
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain('"src/mail.ts", line 1');
  });

  it('in a merge counts only the lines that neither side has', () => {
    const theirs = fakeToken();
    repo.git('checkout', '-q', '-b', 'change');
    repo.write('own.ts', 'own\n');
    repo.commit('own');
    repo.git('checkout', '-q', 'main');
    repo.write('seed.ts', `k = '${theirs}'\n`);
    repo.write('src/mail.ts', `one\ntwo\n${theirs}\n`);
    repo.commit('theirs');
    repo.git('checkout', '-q', 'change');
    repo.git('merge', '-q', '--no-commit', '--no-ff', 'main');
    expect(hook('git commit -m merge').err).toBe('');
    const mine = fakeToken();
    repo.write('src/mail.ts', `one\ntwo\n${theirs}\n${mine}\n`);
    const r = hook('git commit -am merge');
    stops(r, mine, '"src/mail.ts", line 4');
    expect(r.err).not.toContain('seed.ts');
    expect(r.err).not.toContain('line 3');
  });

  it('does not stop for a line that was only moved or indented anew', () => {
    const t = fakeToken();
    const line = `const seeded = '${t}';`;
    repo.write('src/mail.ts', `one\n${line}\ntwo\n`);
    repo.write('old.ts', `a\n${line} // old\n`);
    repo.commit('seed');
    repo.write('src/mail.ts', `one\ntwo\nif (x) {\n    ${line}\n}\n`);
    expect(hook('git commit -am x').err).toBe('');
    repo.write('moved.ts', `b\n${line} // old\n`);
    repo.remove('old.ts');
    expect(hook('git add -A && git commit -m x').err).toBe('');
    repo.write('moved.ts', `const other = '${t}';\n`);
    expect(hook('git add -A && git commit -m x').code).toBe(2);
  });

  it.skipIf(!real && !required)('finds a private key written under a first line that was there, with the real program', async () => {
    expect(existsSync(real), 'ZFORGE_BETTERLEAKS names no program').toBe(true);
    repo.write('k.pem', keyBlock(['replace me']));
    repo.commit('placeholder');
    const body = fakeKeyBody();
    repo.write('k.pem', keyBlock(body));
    const env = { ...process.env, ZFORGE_SCAN_PROGRAM: real };
    for (const command of ['git commit -am x', 'git add k.pem && git commit -m x']) {
      const reasons = await preCommit({ command, cwd: repo.dir, changeId: 'c1', env });
      expect(reasons.join('\n')).toContain('"k.pem", line 1');
      expect(reasons.join('\n')).not.toContain(body[1]);
    }
    repo.commit('key');
    repo.write('k.pem', `${keyBlock(body)}more\n`);
    expect(await preCommit({ command: 'git commit -am x', cwd: repo.dir, changeId: 'c1', env })).toEqual([]);
  });

  it.skipIf(!real && !required)('leaves a key that HEAD has when only its first or last line is edited, with the real program', async () => {
    expect(existsSync(real), 'ZFORGE_BETTERLEAKS names no program').toBe(true);
    const block = `const k = \`\n${keyBlock(fakeKeyBody()).trimEnd()}\`;\n`;
    const pem = keyBlock(fakeKeyBody()).trimEnd();
    repo.write('k.ts', block);
    repo.write('k.pem', pem);
    repo.commit('already there');
    const env = { ...process.env, ZFORGE_SCAN_PROGRAM: real };
    const check = (command: string): Promise<string[]> => preCommit({ command, cwd: repo.dir, changeId: 'c1', env });
    repo.write('k.ts', block.replace('`;', '`.trim();'));
    repo.write('k.pem', `${pem}\nmore\n`);
    expect(await check('git commit -am x')).toEqual([]);
    repo.git('add', '-A');
    expect(await check('git commit -m x')).toEqual([]);
  });

  it('ends when it is told to while its input is still open', async () => {
    const child = spawn(process.execPath, [bundle, 'hook', 'pre-commit'], {
      cwd: repo.dir, env: { ...process.env, ZFORGE_CHANGE_ID: 'c1', ZFORGE_SCAN_PROGRAM: program }, stdio: ['pipe', 'ignore', 'ignore'],
    });
    const ended = new Promise<number | null>((done) => child.on('close', done));
    child.stdin.write('{');
    await new Promise((r) => setTimeout(r, 1500));
    child.kill('SIGTERM');
    const late = setTimeout(() => child.kill('SIGKILL'), 5000);
    expect(await ended).toBe(0);
    clearTimeout(late);
  }, 20_000);

  it.skipIf(!real && !required)('finds a key with the real program', async () => {
    expect(existsSync(real), 'ZFORGE_BETTERLEAKS names no program').toBe(true);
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

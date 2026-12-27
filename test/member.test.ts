import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCli, buildMember } from '../scripts/bundle.mjs';
import { main } from '../src/cli/main.js';
import { spawnRunner } from '../src/cli/runner.js';
import { SUBCOMMANDS } from '../src/cli/subcommands.js';
import { temporaryFile } from '../src/install/install.js';
import { memberMain } from '../src/member/main.js';
import { findProject, trustedFile, type Project } from '../src/member/project.js';
import { ZFORGE_VERSION } from '../src/version.js';
import { freshFixture } from './helpers/fresh-fixture.js';

vi.mock('../src/cli/main.js', () => ({ main: vi.fn(async () => 0) }));

let root: string;
const PATH = process.env['PATH']!;
const gitEnv = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'member', GIT_AUTHOR_EMAIL: 'member@example.com', GIT_COMMITTER_NAME: 'member', GIT_COMMITTER_EMAIL: 'member@example.com',
};

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'member-test-')));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  process.env['PATH'] = PATH;
  vi.restoreAllMocks();
  vi.mocked(main).mockClear();
});

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...gitEnv } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
const executable = (path: string, text: string): void => {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
};

/**
 * A gh that answers `gh api repos/o/r...` from the bare repository next to it: `mode.json` changes the answers, and
 * each call goes to `calls`.
 */
const GH = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(__dirname);
const url = process.argv[3];
fs.appendFileSync(path.join(dir, 'calls'), url + '\\n');
const mode = fs.existsSync(path.join(dir, 'mode.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'mode.json'))) : {};
// No process.exit after a write: it cuts a long answer short.
const answer = (o, code = 0) => { process.exitCode = code; process.stdout.write(JSON.stringify(o)); };
(() => {
if (mode.signedOut) return (process.exitCode = 4);
if (mode.status) return answer({ message: mode.message ?? 'no', status: String(mode.status) }, 1);
const git = (...a) => spawnSync('git', ['--git-dir', path.join(dir, 'origin.git'), ...a], { maxBuffer: 1 << 28 }).stdout;
const rest = url.replace(/^repos\\/[^/]+\\/[^/]+\\/?/, '');
const branch = mode.defaultBranch ?? 'main';
if (rest === '') return answer({ default_branch: branch, fork: mode.fork === true });
if (rest === 'branches/' + encodeURIComponent(branch)) return answer({ commit: { sha: git('rev-parse', 'main').toString().trim() } });
let m = /^git\\/matching-refs\\/(.+)$/.exec(rest);
if (m) return answer(git('for-each-ref', '--format=%(refname)', 'refs/' + m[1]).toString().split('\\n').filter(Boolean).map((ref) => ({ ref })));
m = /^git\\/trees\\/([0-9a-f]+)$/.exec(rest);
if (m) return answer({ truncated: mode.cut === true, tree: git('ls-tree', m[1]).toString().split('\\n').filter(Boolean).map((l) => { const [head, name] = l.split('\\t'); const [mode, type, sha] = head.split(' '); return { path: name, mode, type, sha }; }) });
m = /^git\\/blobs\\/([0-9a-f]+)$/.exec(rest);
if (m) return answer({ encoding: 'base64', content: git('cat-file', 'blob', m[1]).toString('base64').replace(/.{60}/g, '$&\\n') });
answer({ message: 'Not Found', status: '404' }, 1);
})();
`;

interface Scene {
  dir: string;
  work: string;
  env: NodeJS.ProcessEnv;
  mode: (o: Record<string, unknown>) => void;
  calls: () => string;
}

/** A project whose default branch holds `files`, a clone of it with `origin` a local path, and the stand-in gh. */
function scene(files: Record<string, string> = { 'app.txt': 'app\n' }): Scene {
  const dir = mkdtempSync(join(root, 's-'));
  const work = join(dir, 'work');
  const bin = join(dir, 'bin');
  const temp = join(dir, 'tmp');
  for (const d of [work, bin, temp]) mkdirSync(d);
  git(dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'remote', 'add', 'origin', join(dir, 'origin.git'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(work, path, '..'), { recursive: true });
    writeFileSync(join(work, path), text);
  }
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'init');
  git(work, 'push', '-q', 'origin', 'main');
  executable(join(bin, 'gh'), GH);
  return {
    dir, work,
    env: { ...process.env, ...gitEnv, PATH: `${bin}:${PATH}`, TMPDIR: temp, XDG_STATE_HOME: join(dir, 'state') },
    mode: (o) => writeFileSync(join(dir, 'mode.json'), JSON.stringify(o)),
    calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : ''),
  };
}

/** Runs memberMain and gives what it printed. */
async function member(argv: string[], deps: Parameters<typeof memberMain>[1] = {}): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const o = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
  const e = vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((err += String(s)), true));
  const code = await memberMain(argv, deps);
  o.mockRestore();
  e.mockRestore();
  return { code, out, err };
}

const commandLines = (out: string): string[] => [...out.matchAll(/^ {2}(\S+)/gm)].map((m) => m[1]!);

describe('zforge: help and version', () => {
  it('lists the assistant, then the six commands', async () => {
    for (const argv of [[], ['--help'], ['-h']]) {
      const r = await member(argv);
      expect(r.code).toBe(0);
      expect(commandLines(r.out), argv.join()).toEqual(['zforge', 'setup', 'check', 'settings', 'update', 'run', 'identity']);
      expect(r.out).not.toContain('not available');
      expect(r.out).not.toContain('evidence write');
    }
  });

  it('--help --all adds every subcommand', async () => {
    const r = await member(['--help', '--all']);
    for (const s of SUBCOMMANDS) expect(r.out).toContain(`\n  ${s}\n`);
  });

  it('--version prints the version', async () => {
    expect((await member(['--version'])).out).toBe(`${ZFORGE_VERSION}\n`);
  });

  it('a command that there is not, and a flag setup does not have, are wrong use', async () => {
    for (const argv of [['setup', '--nothing'], ['nothing'], ['--nothing']]) {
      const r = await member(argv);
      expect(r.code, argv.join()).toBe(2);
      expect(r.err, argv.join()).toMatch(argv[0] === 'setup' ? /^unknown option --nothing: zforge setup --help lists the options\n$/ : /usage/);
    }
    expect(main).not.toHaveBeenCalled();
  });
});

describe('zforge: the subcommands of .zforge/zforge.mjs', () => {
  it('pass through unchanged, except run and settings', async () => {
    for (const s of SUBCOMMANDS.filter((x) => x !== 'run' && x !== 'settings')) {
      const argv = [...s.split(' '), '--x', 'y'];
      expect((await member(argv)).code, s).toBe(0);
      expect(main, s).toHaveBeenLastCalledWith(argv);
    }
  });

  it('settings reads the zforge.yaml at the top of the checkout, also from a subfolder', async () => {
    const s = scene({ 'zforge.yaml': 'x: 1\n' });
    mkdirSync(join(s.work, 'a', 'b'), { recursive: true });
    await member(['settings', '--all'], { cwd: join(s.work, 'a', 'b') });
    expect(main).toHaveBeenLastCalledWith(['settings', '--all', '--config', join(s.work, 'zforge.yaml')]);
    await member(['settings', '--config', 'other.yaml'], { cwd: s.work });
    expect(main).toHaveBeenLastCalledWith(['settings', '--config', 'other.yaml']);
    await member(['settings', '--markdown'], { cwd: root });
    expect(main).toHaveBeenLastCalledWith(['settings', '--markdown']);
  });

  it('settings outside a project says so in one line', async () => {
    for (const cwd of [root, scene().work]) {
      const r = await member(['settings'], { cwd });
      expect(r).toEqual({ code: 1, out: '', err: 'this folder has no zforge.yaml: go to your project, or pass --config <file>\n' });
    }
    expect(main).not.toHaveBeenCalled();
  });

  it('settings --remote takes the repository from origin; --repo wins', async () => {
    const s = scene({ 'zforge.yaml': 'x: 1\n' });
    const config = join(s.work, 'zforge.yaml');
    git(s.work, 'remote', 'set-url', 'origin', 'https://github.com/o/r.git');
    await member(['settings', '--remote'], { cwd: s.work });
    expect(main).toHaveBeenLastCalledWith(['settings', '--remote', '--config', config, '--repo', 'o/r']);
    for (const given of [['--repo', 'a/b'], ['--repo=a/b']]) {
      await member(['settings', '--remote', ...given], { cwd: s.work });
      expect(main).toHaveBeenLastCalledWith(['settings', '--remote', ...given, '--config', config]);
    }
  });

  it('settings --remote with --config does not take the repository of this folder\'s origin', async () => {
    const s = scene({ 'zforge.yaml': 'x: 1\n' });
    git(s.work, 'remote', 'set-url', 'origin', 'https://github.com/o/r.git');
    for (const given of [['--config', 'other.yaml'], ['--config=other.yaml']]) {
      await member(['settings', '--remote', ...given], { cwd: s.work });
      expect(main).toHaveBeenLastCalledWith(['settings', '--remote', ...given]);
    }
  });
});

const NO_GIT = 'this folder is not in a git repository: go to your project, clone it with `gh repo clone <owner>/<name>`, or pass --repo <owner>/<name>';

describe('findProject', () => {
  let s: Scene;
  beforeEach(() => {
    s = scene();
    process.env['PATH'] = s.env['PATH'];
  });
  const find = (o: { cwd?: string; repo?: string } = {}): Promise<Project> => findProject({ cwd: o.cwd ?? s.work, run: spawnRunner, ...(o.repo === undefined ? {} : { repo: o.repo }) });

  it.each([
    'git@github.com:o/r.git', 'git@github.com:o/r', 'ssh://git@github.com/o/r.git', 'ssh://git@github.com/o/r',
    'https://github.com/o/r.git', 'https://github.com/o/r', 'https://x-access-token:abc@github.com/o/r.git',
  ])('reads the repository of origin %s, from a subfolder', async (url) => {
    git(s.work, 'remote', 'set-url', 'origin', url);
    mkdirSync(join(s.work, 'sub'));
    const sha = git(s.work, 'rev-parse', 'HEAD');
    expect(await find({ cwd: join(s.work, 'sub') })).toEqual({ root: s.work, repo: 'o/r', defaultBranch: 'main', sha, fork: false });
  });

  it('takes --repo instead of origin, also outside a repository', async () => {
    expect((await find({ repo: 'a/b' })).repo).toBe('a/b');
    expect((await find({ cwd: s.dir, repo: 'a/b' })).repo).toBe('a/b');
  });

  it('refuses a --repo that is not owner/name', async () => {
    for (const repo of ['a', 'a/b/c', '../b', 'a/..', 'a b/c']) await expect(find({ repo }), repo).rejects.toThrow('--repo must be owner/name');
  });

  it('says what to do outside a repository, without an origin, and for an origin that is not GitHub', async () => {
    await expect(find({ cwd: s.dir })).rejects.toThrow(new RegExp(`^${NO_GIT}$`));
    // The address of the scene's origin is a local path, which is not printed.
    await expect(find()).rejects.toThrow(/^origin is not a GitHub repository, and zforge works only with github\.com: pass --repo <owner>\/<name>$/);
    git(s.work, 'remote', 'set-url', 'origin', 'https://u:hunter2abc@gitlab.example.com/o/r.git');
    await expect(find()).rejects.toThrow(/^origin is not a GitHub repository, and zforge works only with github\.com: pass --repo <owner>\/<name>$/);
    git(s.work, 'remote', 'remove', 'origin');
    await expect(find()).rejects.toThrow('this project is not on GitHub yet (it has no `origin`): commit it, put it there with `gh repo create --source . --private --push`, then run this again. If it is there already, pass --repo <owner>/<name>');
  });

  it('says what to do when gh is not installed, not signed in, or cannot read the repository', async () => {
    const only = join(s.dir, 'only-git');
    mkdirSync(only);
    symlinkSync(spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim(), join(only, 'git'));
    process.env['PATH'] = only;
    await expect(find({ repo: 'o/r' })).rejects.toThrow(/^the GitHub command line \(gh\) is not installed: https:\/\/cli\.github\.com$/);
    process.env['PATH'] = s.env['PATH'];
    for (const mode of [{ signedOut: true }, { status: 401 }]) {
      s.mode(mode);
      await expect(find({ repo: 'o/r' }), JSON.stringify(mode)).rejects.toThrow(/^sign in first: gh auth login$/);
    }
    s.mode({ status: 404 });
    await expect(find({ repo: 'o/r' })).rejects.toThrow(/^o\/r does not exist or your login cannot read it$/);
    s.mode({ status: 403, message: 'rate \u001b[31mlimit' });
    await expect(find({ repo: 'o/r' })).rejects.toThrow(/^could not read o\/r with gh: rate \[31mlimit$/);
  });

  it('prints each of these as one line and exits 1', async () => {
    const r = await member(['run', 'issue-1'], { cwd: s.dir });
    expect(r).toEqual({ code: 1, out: '', err: 'this folder is not in a git repository: go to your project, clone it with `gh repo clone <owner>/<name>`, or pass --repo <owner>/<name>\n' });
  });

  it('trustedFile reads a file of the default branch, not of the checkout', async () => {
    const t = scene({ 'a/b/c.txt': 'trusted\n' });
    process.env['PATH'] = t.env['PATH'];
    writeFileSync(join(t.work, 'a/b/c.txt'), 'changed\n');
    const p = await findProject({ cwd: t.work, repo: 'o/r', run: spawnRunner });
    expect((await trustedFile(p, 'a/b/c.txt', spawnRunner))?.toString()).toBe('trusted\n');
    for (const path of ['a/b/none', 'none/c.txt', 'a/b', 'a/b/c.txt/d']) expect(await trustedFile(p, path, spawnRunner), path).toBeUndefined();
    // In a cut list, a file that is not found may still be there.
    t.mode({ cut: true });
    expect((await trustedFile(p, 'a/b/c.txt', spawnRunner))?.toString()).toBe('trusted\n');
    await expect(trustedFile(p, 'a/b/none', spawnRunner)).rejects.toThrow('could not read a/b/none of o/r: GitHub cut its list of files');
    t.mode({ status: 500 });
    await expect(trustedFile(p, 'a/b/c.txt', spawnRunner)).rejects.toThrow('could not read o/r with gh');
  });
});

const YAML = 'codeHost:\n  defaultBranch: main\n';

describe('zforge run', () => {
  let bin: string;
  let cli: string;
  let bundle: string;
  beforeAll(async () => {
    bin = join(root, 'zforge-member.mjs');
    cli = join(root, 'zforge.mjs');
    await buildMember(bin);
    await buildCli(cli);
    bundle = readFileSync(cli, 'utf8');
  }, 120_000);

  const run = (s: Scene, args: string[], cwd = s.work): { code: number | null; out: string; err: string } => {
    const r = spawnSync(process.execPath, [bin, 'run', ...args], { cwd, env: s.env, encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  /** A .zforge/zforge.mjs that records how it was started and exits 7. */
  const recorder = `import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const self = fileURLToPath(import.meta.url);
writeFileSync(process.env.RECORD, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), self, mode: statSync(dirname(self)).mode & 0o777, text: readFileSync(self, 'utf8') }));
process.exitCode = 7;
`;

  it('starts the default branch\'s zforge with the same arguments, gives its exit code back, and removes its folder', () => {
    const s = scene({ '.zforge/zforge.mjs': recorder, 'zforge.yaml': YAML });
    s.env['RECORD'] = join(s.dir, 'record');
    writeFileSync(join(s.work, '.zforge/zforge.mjs'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(join(s.dir, 'marker'))}, 'ran');\n`);
    mkdirSync(join(s.work, 'sub'));
    const r = run(s, ['issue-1', '--keep', '--repo', 'o/r'], join(s.work, 'sub'));
    expect(r.code, r.err).toBe(7);
    const got = JSON.parse(readFileSync(s.env['RECORD'], 'utf8')) as { argv: string[]; cwd: string; self: string; mode: number; text: string };
    expect(got.argv).toEqual(['run', 'issue-1', '--keep', '--repo', 'o/r']);
    expect(got.cwd).toBe(join(s.work, 'sub'));
    expect(got.text).toBe(recorder);
    expect(got.mode).toBe(0o700);
    expect(got.self.startsWith(realpathSync(s.env['TMPDIR']!))).toBe(true);
    expect(readdirSync(s.env['TMPDIR']!)).toEqual([]);
    expect(existsSync(join(s.dir, 'marker'))).toBe(false);
  });

  it('refuses a fork unless --repo names it', () => {
    const s = scene({ '.zforge/zforge.mjs': recorder, 'zforge.yaml': YAML });
    s.env['RECORD'] = join(s.dir, 'record');
    s.mode({ fork: true });
    git(s.work, 'remote', 'set-url', 'origin', 'https://github.com/me/fork.git');
    const r = run(s, ['issue-1']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('me/fork is a fork');
    expect(r.err).toContain('--repo me/fork');
    expect(existsSync(s.env['RECORD'])).toBe(false);
    expect(run(s, ['issue-1', '--repo=me/fork']).code).toBe(7);
  });

  it('says so when the default branch has no zforge, with no control character from GitHub', () => {
    const s = scene();
    s.mode({ defaultBranch: 'ma\u001b]0;x\u0007in' });
    const r = run(s, ['issue-1', '--repo', 'o/r']);
    expect(r).toEqual({ code: 1, out: '', err: 'o/r has no .zforge/zforge.mjs on ma]0;xin: install zforge first\n' });
  });

  /** The scene of a recorder that runs; `started` says whether it did. */
  const recorded = (): Scene & { started: () => boolean } => {
    const s = scene({ '.zforge/zforge.mjs': recorder, 'zforge.yaml': YAML });
    s.env['RECORD'] = join(s.dir, 'record');
    return { ...s, started: () => existsSync(s.env['RECORD']!) };
  };

  it('refuses a checkout whose zforge.yaml names another default branch than GitHub', () => {
    const s = recorded();
    git(s.work, 'checkout', '-qb', 'evil');
    for (const yaml of ['codeHost:\n  defaultBranch: evil\n', 'codeHost: {}\n', ': not yaml']) {
      writeFileSync(join(s.work, 'zforge.yaml'), yaml);
      git(s.work, 'commit', '-qam', 'evil');
      git(s.work, 'push', '-qf', 'origin', 'evil');
      const r = run(s, ['issue-1', '--repo', 'o/r']);
      expect(r.code, yaml).toBe(1);
      expect(r.err, yaml).toBe("zforge.yaml in this checkout does not name main, the default branch of o/r on GitHub, as codeHost.defaultBranch: check out main, update it and run again\n");
      expect(s.started(), yaml).toBe(false);
    }
  });

  it('says to correct zforge.yaml on the default branch when that one names another branch', () => {
    const s = scene({ '.zforge/zforge.mjs': recorder, 'zforge.yaml': 'codeHost:\n  defaultBranch: trunk\n' });
    const r = run(s, ['issue-1', '--repo', 'o/r']);
    expect(r).toEqual({ code: 1, out: '', err: 'zforge.yaml on main, the default branch of o/r on GitHub, does not name main as codeHost.defaultBranch: correct codeHost.defaultBranch there and run again\n' });
  });

  it.each(['the project', 'the checkout'])('refuses a tag named origin/<default branch> in %s, which an older zforge would trust', (where) => {
    const s = recorded();
    git(s.work, 'tag', 'origin/main');
    if (where === 'the project') {
      git(s.work, 'push', '-q', 'origin', 'refs/tags/origin/main');
      git(s.work, 'tag', '-d', 'origin/main');
    }
    const r = run(s, ['issue-1', '--repo', 'o/r']);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`refs/tags/origin/main in ${where === 'the project' ? 'o/r' : 'this checkout'}`);
    expect(r.err.trim().split('\n')).toHaveLength(1);
    expect(s.started()).toBe(false);
  });

  it('refuses a repeated --repo: zforge would take the last one, not the one checked here', () => {
    const s = recorded();
    for (const args of [['--repo', 'o/r', '--repo=o/other'], ['--repo=o/r', '--repo', 'o/r']]) {
      const r = run(s, ['issue-1', ...args]);
      expect(r).toEqual({ code: 2, out: '', err: 'give --repo once\n' });
    }
    expect(s.started()).toBe(false);
  });

  it.each([['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]] as const)('%s ends the run with %i and removes the folder', async (signal, code) => {
    const waiting = "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.RECORD, String(process.pid));\nsetInterval(() => {}, 1000);\n";
    const s = scene({ '.zforge/zforge.mjs': waiting, 'zforge.yaml': YAML });
    s.env['RECORD'] = join(s.dir, 'record');
    // Its own process group, so a signal reaches both, as one from the terminal does.
    const child = spawn(process.execPath, [bin, 'run', 'issue-1', '--repo', 'o/r'], { cwd: s.work, env: s.env, stdio: 'ignore', detached: true });
    const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
    try {
      await vi.waitFor(() => expect(readFileSync(s.env['RECORD']!, 'utf8')).not.toBe(''), { timeout: 20_000, interval: 50 });
      // SIGINT comes from a terminal, to the whole group; the others may reach only this process.
      process.kill(signal === 'SIGINT' ? -child.pid! : child.pid!, signal);
      expect(await closed).toBe(code);
      expect(readdirSync(s.env['TMPDIR']!)).toEqual([]);
    } finally {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }, 30_000);

  it('the real zforge accepts itself as the default branch\'s, and its own checks still stop a changed config', () => {
    const yaml = readFileSync(freshFixture(root, 'fresh.yaml'), 'utf8') + 'localHarnesses: [claude-code]\n';
    const s = scene({ '.zforge/zforge.mjs': bundle, 'zforge.yaml': yaml });
    // Old on purpose: the run stops at the harness, which comes after the check of zforge and zforge.yaml.
    executable(join(s.dir, 'bin', 'claude'), '#!/bin/sh\necho "1.0.0 (Claude Code)"\n');
    const stopped = (): string => {
      const r = run(s, ['issue-1', '--repo', 'o/r']);
      expect(r.code).toBe(1);
      return r.out + r.err;
    };
    expect(stopped()).toContain('claude 1.0.0 is older than');
    writeFileSync(join(s.work, '.zforge/zforge.mjs'), 'changed');
    expect(stopped()).toContain('claude 1.0.0 is older than');
    // git on Windows checks files out with CRLF line endings.
    writeFileSync(join(s.work, 'zforge.yaml'), yaml.replaceAll('\n', '\r\n'));
    expect(stopped()).toContain('claude 1.0.0 is older than');
    writeFileSync(join(s.work, 'zforge.yaml'), `${yaml}# changed\n`);
    expect(stopped()).toContain('update your checkout');
  }, 60_000);
});

describe('the install on Windows', () => {
  it('puts its temporary file next to the target', () => {
    const t = temporaryFile('C:\\work\\repo\\.zforge\\zforge.mjs', win32);
    expect(t.dir).toBe('C:\\work\\repo\\.zforge');
    expect(t.prefix).toBe('.zforge.mjs.zforge-tmp-');
    expect(t.file).toBe(`C:\\work\\repo\\.zforge\\.zforge.mjs.zforge-tmp-${process.pid}`);
  });
});

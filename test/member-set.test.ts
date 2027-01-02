import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, lstatSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fullRunner, type FullRunner } from '../src/cli/runner.js';
import { installZforge } from '../src/install/install.js';
import { memberMain } from '../src/member/main.js';
import { previewDigest, type Preview } from '../src/member/preview.js';
import { SETTINGS } from '../src/settings/catalog.js';
import { ZFORGE_VERSION } from '../src/version.js';
import { freshRegistry } from './helpers/fresh-fixture.js';

let root: string;
let cli: string;
let registry: string;
/** A project with zforge installed, not yet in git. */
let template: string;
const before = { ...process.env };

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'member-set-')));
  cli = join(root, 'zforge.mjs');
  writeFileSync(cli, '// zforge of this test\n');
  registry = freshRegistry(root);
  template = join(root, 'template');
  mkdirSync(template);
  writeFileSync(join(template, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  installZforge({ target: template, harness: 'claude-code', client: 'acme', owner: '@octo', cliPath: cli, registryPath: registry, defaultBranch: 'main' });
});
afterAll(() => rmSync(root, { recursive: true, force: true }), 60_000);
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
  Object.assign(process.env, before);
  vi.restoreAllMocks();
});

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=seed', '-c', 'user.email=seed@example.com', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.replace(/\n$/, '');
}

const GH = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(__dirname);
const args = process.argv.slice(2);
if (args[0] === 'auth') process.exit(0);
fs.appendFileSync(path.join(dir, 'calls'), args.join(' ').split('\\n')[0] + '\\n');
const mode = fs.existsSync(path.join(dir, 'mode.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'mode.json'))) : {};
const answer = (o, code = 0) => { process.exitCode = code; process.stdout.write(JSON.stringify(o)); };
(() => {
if (args[1] === '-i') return process.stdout.write('HTTP/2.0 200 OK\\r\\n' + (mode.scopes === undefined ? '' : 'X-Oauth-Scopes: ' + mode.scopes + '\\r\\n') + '\\r\\n{"login":"m"}');
const git = (...a) => spawnSync('git', ['--git-dir', path.join(dir, 'github/o/r.git'), ...a], { maxBuffer: 1 << 28 }).stdout;
const branch = mode.defaultBranch ?? 'main';
const rest = args[1].replace(/^repos\\/[^/]+\\/[^/]+\\/?/, '');
if (args.includes('-f')) {
  fs.writeFileSync(path.join(dir, 'posted.json'), JSON.stringify(Object.fromEntries(args.filter((a, i) => args[i - 1] === '-f').map((a) => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]))));
  if (mode.hang) { fs.writeFileSync(path.join(dir, 'hanging'), 'x'); return setInterval(() => {}, 1000); }
  if (mode.noPull) return answer({ message: 'Validation Failed', status: '422' }, 1);
  return answer({ number: 12, html_url: 'https://github.com/o/r/pull/12' });
}
if (rest === '') return answer({ default_branch: branch });
if (rest === 'branches/' + encodeURIComponent(branch)) return answer({ commit: { sha: git('rev-parse', 'refs/heads/' + branch).toString().trim() } });
if (rest.startsWith('pulls?state=open&head=')) return answer(mode.pulls ?? []);
if (rest.startsWith('pulls?')) return answer(args.includes('--slurp') ? [mode.open ?? []] : mode.open ?? []);
let m = /^git\\/trees\\/([0-9a-f]+)$/.exec(rest);
if (m) return answer({ tree: git('ls-tree', m[1]).toString().split('\\n').filter(Boolean).map((l) => { const [head, name] = l.split('\\t'); const [mode, type, sha] = head.split(' '); return { path: name, mode, type, sha }; }) });
m = /^git\\/blobs\\/([0-9a-f]+)$/.exec(rest);
if (m) return answer({ encoding: 'base64', content: git('cat-file', 'blob', m[1]).toString('base64') });
answer({ message: 'Not Found', status: '404' }, 1);
})();
`;

interface Scene {
  dir: string;
  work: string;
  origin: string;
  temp: string;
  global: string;
  mode: (o: Record<string, unknown>) => void;
  calls: () => string;
  posted: () => { title: string; head: string; base: string; body: string };
  /** A file of a branch of GitHub. */
  show: (ref: string, path: string) => string;
  branches: () => string[];
}

/** The template, changed by `edit`, as the default branch of the stand-in GitHub, and a member's checkout of it. */
/** A version newer than this one, so that a new version never breaks these tests. */
const NEWER = `${ZFORGE_VERSION.split('.')[0]}.${Number(ZFORGE_VERSION.split('.')[1]) + 1}.0`;

function scene(edit: (dir: string) => void = () => {}, branch = 'main'): Scene {
  const dir = mkdtempSync(join(root, 's-'));
  const work = join(dir, 'work');
  const bin = join(dir, 'bin');
  const temp = join(dir, 'tmp');
  const origin = join(dir, 'github', 'o', 'r.git');
  for (const d of [bin, temp, origin]) mkdirSync(d, { recursive: true });
  cpSync(template, work, { recursive: true });
  edit(work);
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'add', '-A', '-f');
  git(work, 'commit', '-qm', 'init');
  git(work, 'push', '-q', origin, `main:refs/heads/${branch}`);
  git(work, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
  git(work, 'config', 'user.name', 'Mem Ber');
  git(work, 'config', 'user.email', 'member@example.com');
  writeFileSync(join(bin, 'gh'), GH);
  chmodSync(join(bin, 'gh'), 0o755);
  const global = join(dir, 'gitconfig');
  writeFileSync(global, '');
  Object.assign(process.env, { PATH: `${bin}:${before['PATH']}`, TMPDIR: temp, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_SYSTEM: '/dev/null' });
  return {
    dir, work, origin, temp, global,
    mode: (o) => writeFileSync(join(dir, 'mode.json'), JSON.stringify(o)),
    calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : ''),
    posted: () => JSON.parse(readFileSync(join(dir, 'posted.json'), 'utf8')) as ReturnType<Scene['posted']>,
    show: (ref, path) => git(origin, 'show', `${ref}:${path}`),
    branches: () => git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n'),
  };
}

/** Every file of the checkout, .git included, with its content and mode. */
function snapshot(dir: string): string {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const path = join(d, name);
      const st = lstatSync(path);
      if (st.isDirectory()) walk(path);
      else out.push(`${relative(dir, path)} ${st.mode} ${st.isSymbolicLink() ? readlinkSync(path) : createHash('sha256').update(readFileSync(path)).digest('hex')}`);
    }
  };
  walk(dir);
  return out.join('\n');
}

/** Runs `zforge settings <args>`; the checkout must stay byte for byte and no temporary folder may remain. */
async function zforge(s: Scene, args: string[], deps: { settingsRun?: FullRunner } = {}): Promise<{ code: number; out: string; err: string }> {
  const was = snapshot(s.work);
  let out = '';
  let err = '';
  const o = vi.spyOn(process.stdout, 'write').mockImplementation((x) => ((out += String(x)), true));
  const e = vi.spyOn(process.stderr, 'write').mockImplementation((x) => ((err += String(x)), true));
  const code = await memberMain(['settings', ...args], { cwd: s.work, host: pathToFileURL(join(s.dir, 'github')).href, cli, registry, ...deps });
  o.mockRestore();
  e.mockRestore();
  expect(snapshot(s.work), 'the checkout').toBe(was);
  expect(readdirSync(s.temp), 'temporary folders').toEqual([]);
  return { code, out, err };
}

const added = (s: Scene): string => s.branches().filter((b) => b !== 'main').join();
/** The files of the one commit of the new branch, and its changed lines. */
const changed = (s: Scene): string[] => git(s.origin, 'diff', '--name-only', 'main', added(s)).split('\n');
const lines = (s: Scene, path: string): string[] => git(s.origin, 'diff', '-U0', 'main', added(s), '--', path).split('\n').filter((l) => /^[-+](?![-+])/.test(l));
/** Refused: one line, nothing on GitHub. */
function refused(s: Scene, r: { code: number; err: string }, code: number, message: RegExp): void {
  expect(r.code, r.err).toBe(code);
  expect(r.err).toMatch(message);
  expect(added(s)).toBe('');
  expect(existsSync(join(s.dir, 'posted.json'))).toBe(false);
}

const WF = '.github/workflows/zforge.yml';
const MANIFEST = '.zforge/MANIFEST.json';

describe('zforge settings set', () => {
  it('a model: one commit of one line, a branch and a pull request', async () => {
    const s = scene();
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6']);
    expect(r, r.err).toMatchObject({ code: 0, err: '' });
    expect(r.out).toBe('model: not set -> "claude-sonnet-5-6"\nThis also changes the model of the AI reviewer and the advisor.\nOpened pull request #12: https://github.com/o/r/pull/12\nThe change applies after you merge it into main.\n');
    const branch = added(s);
    expect(branch).toMatch(/^zforge-settings\/model-[0-9a-f]{8}$/);
    expect(changed(s)).toEqual(['zforge.yaml']);
    expect(lines(s, 'zforge.yaml')).toEqual(['+model: "claude-sonnet-5-6"'.replaceAll('"', '')]);
    expect(git(s.origin, 'rev-list', '--count', `main..${branch}`)).toBe('1');
    expect(git(s.origin, 'log', '-1', '--format=%an <%ae> %cn <%ce>', branch)).toBe('Mem Ber <member@example.com> Mem Ber <member@example.com>');
    expect(s.posted()).toMatchObject({ title: 'zforge: set model', head: branch, base: 'main' });
    expect(s.posted().body).toBe([
      '**This also changes the model of the AI reviewer and the advisor.**', '',
      '`zforge settings set` changes `zforge.yaml`.', '',
      '- `model`: The model every agent uses, unless a setting below names another.', '  - Old: `not set`', '  - New: `"claude-sonnet-5-6"`', '',
      'The workflow was not written again: this change needs only `zforge.yaml`.',
    ].join('\n'));
    expect(s.calls()).not.toContain('api -i user');
  });

  it('the same change again finds its pull request; a change back gets another branch', async () => {
    const s = scene();
    await zforge(s, ['set', 'model', 'claude-sonnet-5-6']);
    const branch = added(s);
    s.mode({ pulls: [{ number: 12, html_url: 'https://github.com/o/r/pull/12' }] });
    const again = await zforge(s, ['set', 'model', 'claude-sonnet-5-6']);
    expect(again.out).toBe('Pull request #12 is already open for this change: https://github.com/o/r/pull/12\n');
    expect(s.calls()).toContain(`pulls?state=open&head=o:${branch}`);
    // Merged, then changed back: the base is another commit, so another branch.
    git(s.origin, 'update-ref', 'refs/heads/main', branch);
    git(s.origin, 'update-ref', '-d', `refs/heads/${branch}`);
    s.mode({});
    await zforge(s, ['unset', 'model']);
    expect(added(s)).toMatch(/^zforge-settings\/model-/);
    expect(added(s)).not.toBe(branch);
    expect(s.posted().title).toBe('zforge: unset model');
  });

  it('a command: the workflow and the manifest are in the same pull request, and their versions stay', async () => {
    const s = scene();
    s.mode({ scopes: 'repo, workflow', open: [{ head: { ref: 'zforge/issue-1', repo: { full_name: 'o/r' } } }] });
    const r = await zforge(s, ['set', 'stack.testCommand', 'pnpm test']);
    expect(r.code, r.err).toBe(0);
    expect(changed(s).sort()).toEqual([MANIFEST, WF, 'zforge.yaml'].sort());
    expect(s.show(added(s), WF)).toContain('pnpm test');
    const manifest = JSON.parse(s.show(added(s), MANIFEST)) as { zforgeVersion: string; cliSha256: string };
    expect(manifest.zforgeVersion).toBe(ZFORGE_VERSION);
    expect(manifest.cliSha256).toBe(JSON.parse(s.show('main', MANIFEST)).cliSha256);
    expect(s.posted().body.split('\n')[0]).toBe('**This can lower a protection:** `stack.testCommand`');
    expect(s.posted().body).toContain(`The workflow and the zforge files were written again with zforge ${ZFORGE_VERSION}. Files in this pull request: \`zforge.yaml\`, `);
    expect(s.posted().body).toContain('Zforge changes are open: after you merge this, run `zforge update --open-changes` to bring them up to date.');
    expect(s.calls()).toContain('api -i user');
  });

  it('says nothing about open changes when there are none', async () => {
    const s = scene();
    await zforge(s, ['set', 'stack.testCommand', 'pnpm test']);
    expect(s.posted().body).not.toContain('are open');
  });

  it('two settings make one commit and one pull request, also when only the pair is valid', async () => {
    const s = scene();
    refused(s, await zforge(s, ['set', 'agents[0].auth', 'openrouter-key']), 1, /zforge\.yaml would not be valid.*anthropic/);
    const r = await zforge(s, ['set', 'agents[0].auth', 'openrouter-key', 'agents[0].model', 'anthropic/claude-sonnet-5-6']);
    expect(r.code, r.err).toBe(0);
    expect(added(s)).toMatch(/^zforge-settings\/agents-0-auth-agents-0-model-[0-9a-f]{8}$/);
    expect(git(s.origin, 'rev-list', '--count', `main..${added(s)}`)).toBe('1');
    expect(s.posted().body).toContain('**This can lower a protection:** `agents[0].auth`\n');
  });

  it('safe is on exactly these settings, and on no new one', () => {
    expect(SETTINGS.filter((x) => x.safe === true).map((x) => x.path).sort()).toEqual(['agents[].model', 'ci.waitMinutes', 'client', 'localModel', 'model', 'stack.testRetries']);
  });

  it('masks a password in the old value', async () => {
    const s = scene((d) => writeFileSync(join(d, 'zforge.yaml'), readFileSync(join(d, 'zforge.yaml'), 'utf8').replace(/command: 'echo.*'/, 'command: deploy --token hunter22')));
    const r = await zforge(s, ['set', 'deploy.command', 'node deploy.mjs']);
    expect(r.code, r.err).toBe(0);
    expect(r.out + s.posted().body).not.toContain('hunter22');
    expect(s.posted().body).toContain('Old: `"deploy --token ***"`');
  });

  it('warns about a model setting that does not reach, also in the body', async () => {
    const s = scene((d) => writeFileSync(join(d, 'zforge.yaml'), readFileSync(join(d, 'zforge.yaml'), 'utf8').replace('    auth: anthropic-key\n', '    auth: anthropic-key\n    model: claude-haiku-5-5\n')));
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6']);
    expect(r.err).toContain('warning: model: claude-sonnet-5-6 does not reach CI: agents[0].model is claude-haiku-5-5');
    expect(s.posted().body).toContain('Warnings:\n\n```\nmodel: claude-sonnet-5-6 does not reach CI');
  });

  // Usage and secrets are refused before any call. Names and values are judged after the project is read: a newer
  // project has its own version do that.
  it.each([
    [['set'], 2, /usage: zforge settings set/],
    [['set', 'deploy.command', 'deploy --token ghp_abcdefghijklmnopqrstuvwxyz123456'], 1, /looks like a secret/],
    [['set', 'model', 'x', '--replace', 'ghp_abcdefghijklmnopqrstuvwxyz123456'], 1, /looks like a secret/],
  ] as const)('refuses %j before anything is read', async (args, code, message) => {
    const s = scene();
    const r = await zforge(s, [...args]);
    refused(s, r, code, message);
    expect(r.err).not.toContain('ghp_');
    expect(s.calls()).toBe('');
  });

  it.each([
    [['set', 'nothing', 'x'], /there is no setting `nothing`; did you mean \S+, \S+ or \S+\?/],
    [['set', 'modle', 'x'], /did you mean model, /],
    [['set', 'model'], /model has no value/],
    [['set', 'model', 'a', 'model', 'b'], /name model once/],
    [['set', 'reviewers', '[a'], /the value of reviewers is not valid YAML/],
    [['set', 'model', 'x', '--replace', 'README.md'], /--replace takes one of/],
  ] as const)('refuses %j before anything is cloned', async (args, message) => {
    const s = scene();
    refused(s, await zforge(s, [...args]), 2, message);
  });

  it('refuses without the workflow permission when a workflow file will change', async () => {
    const s = scene();
    s.mode({ scopes: 'repo, read:org' });
    const r = await zforge(s, ['set', 'stack.testCommand', 'pnpm test']);
    refused(s, r, 1, /^your GitHub login may not change workflow files: run `gh auth refresh -s workflow`/);
    expect((await zforge(s, ['set', 'model', 'claude-sonnet-5-6'])).code).toBe(0);
  });

  it('a push refused for the workflow permission says the same', async () => {
    const s = scene();
    const run: FullRunner = async (cmd, args, env) => (cmd === 'git' && args.includes('push')
      ? { stdout: "!\tHEAD:refs/heads/x\t[remote rejected] (refusing to allow an OAuth App to create or update workflow `a.yml` without `workflow` scope)\n", stderr: '', exitCode: 1 }
      : fullRunner(cmd, args, env));
    refused(s, await zforge(s, ['set', 'stack.testCommand', 'pnpm test'], { settingsRun: run }), 1, /gh auth refresh -s workflow/);
  });

  it('a release that is too old to install says to update', async () => {
    const s = scene();
    const old = join(s.dir, 'third-party.json');
    writeFileSync(old, readFileSync(registry, 'utf8').replace(/"reviewedAt":"[^"]+"/g, '"reviewedAt":"2020-01-01"'));
    let err = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((x) => ((err += String(x)), true));
    const code = await memberMain(['settings', 'set', 'stack.testCommand', 'pnpm test'], { cwd: s.work, host: pathToFileURL(join(s.dir, 'github')).href, cli, registry: old });
    refused(s, { code, err }, 1, /too old to write the workflow: run `zforge update`/);
    expect(readdirSync(s.temp)).toEqual([]);
  });

  it('refuses a zforge.yaml that is a link', async () => {
    const s = scene((d) => {
      cpSync(join(d, 'zforge.yaml'), join(d, 'real.yaml'));
      rmSync(join(d, 'zforge.yaml'));
      symlinkSync('real.yaml', join(d, 'zforge.yaml'));
    });
    refused(s, await zforge(s, ['set', 'model', 'claude-sonnet-5-6']), 1, /zforge\.yaml on main of o\/r is damaged or missing \(a link is not followed\)/);
  });

  it('refuses the value it already has', async () => {
    const s = scene();
    const r = await zforge(s, ['set', 'deploy.timeoutSeconds', '600']);
    expect(r).toEqual({ code: 0, out: 'nothing to change: deploy.timeoutSeconds is 600\n', err: '' });
    expect((await zforge(s, ['unset', 'model'])).out).toBe('nothing to change: model is not set\n');
    expect(added(s)).toBe('');
  });

  it('refuses new problems only, not those the file had', async () => {
    // The installed file has no reviewer yet, which validate-config refuses.
    const s = scene();
    refused(s, await zforge(s, ['set', 'stack.testCommand', 'zforge-test-command-not-set']), 1, /would not be valid/);
    refused(s, await zforge(s, ['set', 'ci.waitMinutes', '99']), 1, /would not be valid.*ci\.waitMinutes/);
    refused(s, await zforge(s, ['unset', 'client']), 1, /would not be valid.*client/);
  });

  it.each([WF, '.zforge/prelude.sh', '.zforge/zforge.mjs'])('shows an edited %s and takes --replace', async (file) => {
    const s = scene((d) => writeFileSync(join(d, file), `${readFileSync(join(d, file), 'utf8')}${Array.from({ length: 600 }, (_, i) => `# mine ${i}`).join('\n')}\n`));
    const r = await zforge(s, ['set', 'stack.testCommand', 'pnpm test']);
    refused(s, r, 1, /edited by hand/);
    expect(r.err).toContain('-# mine 0\n');
    expect(r.err).toContain(`--replace ${file}`);
    expect(r.err).toMatch(/\(\d+ more lines\)\n/);
    // The install here is not in the history: every line that would be lost is shown, up to 500.
    expect(r.err).toContain('-# mine 400\n');
    // One line says that the history is read, then the head, the diff and how many more.
    expect(r.err.trim().split('\n').length).toBeLessThanOrEqual(504);
    const ok = await zforge(s, ['set', 'stack.testCommand', 'pnpm test', '--replace', file]);
    expect(ok.code, ok.err).toBe(0);
    expect(s.show(added(s), file)).not.toContain('# mine');
    // Without a render there is nothing to replace.
    expect((await zforge(s, ['set', 'model', 'x', '--replace', file])).code).toBe(2);
  });

  it('--dry-run prints the diff and opens nothing', async () => {
    const s = scene();
    s.mode({ scopes: 'repo' });
    const r = await zforge(s, ['set', 'stack.testCommand', 'pnpm test', '--dry-run']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('+  testCommand: pnpm test');
    expect(r.out).toContain(`+++ b/${WF}`);
    expect(r.out).toContain('--dry-run: nothing was pushed');
    expect(added(s)).toBe('');
    expect(existsSync(join(s.dir, 'posted.json'))).toBe(false);
  });

  it('runs no hook, and keeps ignored files and line endings, with the member\'s global git settings', async () => {
    const s = scene();
    const hooks = join(s.dir, 'hooks');
    mkdirSync(hooks);
    for (const h of ['pre-commit', 'commit-msg', 'post-checkout', 'pre-push', 'post-commit']) {
      writeFileSync(join(hooks, h), `#!/bin/sh\ntouch ${join(s.dir, 'hook-ran')}\n`);
      chmodSync(join(hooks, h), 0o755);
    }
    writeFileSync(join(s.dir, 'ignore'), '.claude/\n.github/\nzforge.yaml\n.zforge/\n');
    writeFileSync(s.global, `[core]\n\thooksPath = ${hooks}\n\texcludesFile = ${join(s.dir, 'ignore')}\n\tautocrlf = true\n`);
    const r = await zforge(s, ['set', 'advisor.model', 'claude-sonnet-5-6', 'stack.testCommand', 'pnpm test']);
    expect(r.code, r.err).toBe(0);
    expect(existsSync(join(s.dir, 'hook-ran'))).toBe(false);
    expect(changed(s).sort()).toEqual(['.claude/settings.json', MANIFEST, WF, 'zforge.yaml'].sort());
    expect(git(s.origin, 'cat-file', 'blob', `${added(s)}:zforge.yaml`)).not.toContain('\r');
  });

  it('pushes nothing when the commit cannot be signed', async () => {
    const s = scene();
    writeFileSync(s.global, '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n');
    refused(s, await zforge(s, ['set', 'model', 'claude-sonnet-5-6']), 1, /^could not commit, so nothing was pushed: .+\n$/);
  });

  it.each(['insteadOf', 'pushInsteadOf'])('refuses git settings that change the address (%s)', async (key) => {
    const s = scene();
    writeFileSync(s.global, `[url "file:///elsewhere/"]\n\t${key} = ${pathToFileURL(join(s.dir, 'github')).href}/\n`);
    refused(s, await zforge(s, ['set', 'model', 'claude-sonnet-5-6']), 1, /your git settings change the address/);
  });

  it('gives a branch name, a value and a title with odd characters to git, gh and the body as text', async () => {
    const s = scene((d) => writeFileSync(join(d, 'zforge.yaml'), readFileSync(join(d, 'zforge.yaml'), 'utf8').replace('"main"', JSON.stringify('x`$(y)'))), 'x`$(y)');
    s.mode({ defaultBranch: 'x`$(y)' });
    const r = await zforge(s, ['set', 'client', '-a ``b`` $(touch pwned)\n@someone']);
    expect(r.code, r.err).toBe(0);
    expect(s.posted().base).toBe('x`$(y)');
    expect(s.posted().body).toContain('  - New: ```"-a ``b`` $(touch pwned)\\n@someone"```');
    expect(parse(s.show(s.posted().head, 'zforge.yaml')).client).toBe('-a ``b`` $(touch pwned)\n@someone');
    for (const d of [s.work, s.dir, process.cwd()]) expect(existsSync(join(d, 'pwned'))).toBe(false);
  });

  it('names the branch and the command when the pull request cannot be opened', async () => {
    const s = scene();
    s.mode({ noPull: true });
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6']);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`the branch ${added(s)} is on GitHub, but the pull request was not opened (Validation Failed): open it with \`gh pr create --repo o/r --base main --head ${added(s)} --fill\``);
    expect(git(s.origin, 'log', '-1', '--format=%B', added(s))).toBe('zforge: set model\n\nSettings: model\n\n`zforge settings set` wrote this. The diff of zforge.yaml has the old and new values.\n');
    // Again, without a pull request: the branch is there with another commit.
    await new Promise((done) => setTimeout(done, 1100));
    s.mode({});
    const again = await zforge(s, ['set', 'model', 'claude-sonnet-5-6']);
    expect(again.code).toBe(1);
    expect(again.err).toContain('is already on GitHub with other commits');
  });

  it('reads the project again once when the default branch moved', async () => {
    const s = scene();
    const move = (): void => {
      writeFileSync(join(s.dir, 'other'), 'x');
      const clone = mkdtempSync(join(s.dir, 'c-'));
      git(s.dir, 'clone', '-q', s.origin, clone);
      writeFileSync(join(clone, `moved-${Date.now()}`), 'x');
      git(clone, 'add', '-A');
      git(clone, 'commit', '-qm', 'moved');
      git(clone, 'push', '-q', 'origin', 'main');
    };
    let moves = 1;
    const run: FullRunner = async (cmd, args, env) => {
      if (cmd === 'git' && args.includes('clone') && moves-- > 0) move();
      return fullRunner(cmd, args, env);
    };
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6'], { settingsRun: run });
    expect(r.code, r.err).toBe(0);
    expect(git(s.origin, 'rev-parse', `${added(s)}^`)).toBe(git(s.origin, 'rev-parse', 'main'));
    moves = 5;
    const keeps = await zforge(s, ['set', 'ci.waitMinutes', '5'], { settingsRun: run });
    expect(keeps.err).toContain('the default branch changed while this ran, twice');
  });

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('%s removes the temporary folder', async (signal) => {
    const s = scene();
    s.mode({ hang: true });
    const script = join(s.dir, 'run.mjs');
    writeFileSync(script, `import { memberMain } from ${JSON.stringify(pathToFileURL(resolve('src/member/main.ts')).href)};
await memberMain(['settings', 'set', 'model', 'claude-sonnet-5-6'], ${JSON.stringify({ cwd: s.work, host: pathToFileURL(join(s.dir, 'github')).href, cli, registry })});
`);
    const child = spawn(process.execPath, ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, script], { env: process.env, stdio: 'ignore', detached: true });
    const closed = new Promise<number | null>((done) => child.on('close', done));
    try {
      await vi.waitFor(() => expect(existsSync(join(s.dir, 'hanging'))).toBe(true), { timeout: 30_000, interval: 50 });
      expect(readdirSync(s.temp).filter((f) => f.startsWith('zforge-member-'))).toHaveLength(1);
      process.kill(child.pid!, signal);
      expect(await closed).toBe({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal]);
      expect(readdirSync(s.temp).filter((f) => f.startsWith('zforge-member-'))).toEqual([]);
    } finally {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }, 60_000);
});

/** A runner that looks at, or changes, what a command does. */
const spy = (seen: (cmd: string, args: string[], env: Record<string, string | undefined> | undefined) => void | Promise<void>, after?: (args: string[]) => void): FullRunner => async (cmd, args, env) => {
  await seen(cmd, args, env);
  const r = await fullRunner(cmd, args, env);
  after?.(args);
  return r;
};
const append = (file: string, text: string) => (d: string): void => writeFileSync(join(d, file), readFileSync(join(d, file), 'utf8') + text);
const swap = (file: string, from: string | RegExp, to: string) => (d: string): void => {
  const was = readFileSync(join(d, file), 'utf8');
  const is = was.replace(from, to);
  expect(is, `${file}: ${from}`).not.toBe(was);
  writeFileSync(join(d, file), is);
};

describe('line endings of the clone', () => {
  it('a text=auto project and a global core.eol=crlf are not taken for hand edits', async () => {
    const s = scene((d) => writeFileSync(join(d, '.gitattributes'), '* text=auto\n'));
    writeFileSync(s.global, '[core]\n\teol = crlf\n');
    const r = await zforge(s, ['set', 'stack.testCommand', 'pnpm test']);
    expect(r.code, r.err).toBe(0);
    expect(changed(s).sort()).toEqual([MANIFEST, WF, 'zforge.yaml'].sort());
  });

  it('the files of the clone have no CRLF, also with a global core.autocrlf=true, and the clone says so itself', async () => {
    const s = scene();
    writeFileSync(s.global, '[core]\n\tautocrlf = true\n\teol = crlf\n');
    const seen: string[] = [];
    const run = spy((cmd, args) => {
      if (cmd !== 'git' || !args.includes('commit')) return;
      const dir = args[1]!;
      for (const f of ['zforge.yaml', WF, '.zforge/prelude.sh']) if (readFileSync(join(dir, f), 'utf8').includes('\r')) seen.push(`CRLF in ${f}`);
      const local = (key: string): string => spawnSync('git', ['-C', dir, 'config', '--local', key], { encoding: 'utf8' }).stdout.trim();
      seen.push(`${local('core.autocrlf')} ${local('core.eol')}`);
    });
    const r = await zforge(s, ['set', 'stack.testCommand', 'pnpm test'], { settingsRun: run });
    expect(r.code, r.err).toBe(0);
    expect(seen).toEqual(['false lf']);
  });
});

describe('comments', () => {
  it('refuses to replace a list with a comment inside, and pushes nothing', async () => {
    const s = scene(swap('zforge.yaml', 'reviewers: []', 'reviewers:\n  # security team must stay\n  - alice # lead'));
    refused(s, await zforge(s, ['set', 'reviewers', '["bob","alice"]']), 1, /comment.*change line \d+ of zforge\.yaml by hand/);
    refused(s, await zforge(s, ['unset', 'reviewers']), 1, /comment.*line \d+ /);
  });
});

describe('the title of the pull request', () => {
  it('names the first setting and counts the others', async () => {
    const s = scene();
    const r = await zforge(s, ['set', 'ci.waitMinutes', '5', 'stack.testRetries', '0', 'telemetry.optIn', 'true']);
    expect(r.code, r.err).toBe(0);
    expect(s.posted().title).toBe('zforge: set ci.waitMinutes and 2 more');
  });

  // A list index may be written with any number of zeros: a name of any length.
  const long = `tiers.rules[${'0'.repeat(300)}].paths`;
  it.each([[[] as string[], /^zforge: set tiers\.rules\[0+\.\.\.$/], [['ci.waitMinutes', '5'], /^zforge: set tiers\.rules\[0+\.\.\. and 1 more$/]])('is at most 200 characters with a very long name (%j)', async (more, title) => {
    const s = scene();
    s.mode({ scopes: 'repo, workflow' });
    const r = await zforge(s, ['set', long, '["x/**"]', ...more]);
    expect(r.code, r.err).toBe(0);
    expect(s.posted().title).toHaveLength(200);
    expect(s.posted().title).toMatch(title);
  });
});

describe('the sign-in and the checks around git', () => {
  it('git signs in through gh, with its path quoted, on clone and push only, and no token is an argument', async () => {
    const s = scene();
    const gh = join(s.dir, 'Program Files', 'gh');
    mkdirSync(join(s.dir, 'Program Files'));
    writeFileSync(gh, GH);
    chmodSync(gh, 0o755);
    Object.assign(process.env, { ZFORGE_GH: gh, GH_TOKEN: 'ghp_abcdefghijklmnopqrstuvwxyz123456', GITHUB_TOKEN: 'ghp_abcdefghijklmnopqrstuvwxyz123456' });
    const calls: string[][] = [];
    const prompts = new Set<string | undefined>();
    const run = spy((cmd, args, env) => {
      calls.push([cmd, ...args]);
      if (cmd === 'git' && env !== undefined) prompts.add(env['GIT_TERMINAL_PROMPT']);
    });
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6'], { settingsRun: run });
    expect(r.code, r.err).toBe(0);
    const helper = ['-c', 'credential.helper=', '-c', `credential.helper=!'${gh}' auth git-credential`];
    for (const command of ['clone', 'push']) {
      const args = calls.find((c) => c[0] === 'git' && c.includes(command))!;
      expect(args.slice(args.indexOf(command) - 4, args.indexOf(command)), command).toEqual(helper);
    }
    expect(calls.filter((c) => c.some((a) => a.startsWith('credential.')))).toHaveLength(2);
    expect(calls.flat().join('\n')).not.toMatch(/ghp_|x-access-token|\/\/[^/\n]*@github/);
    // git never asks on the terminal.
    expect([...prompts]).toEqual(['0']);
    expect(calls.find((c) => c.includes('clone'))!.join(' ')).toContain(' clone -q -o origin ');
  });

  it('variables that point git at another repository do not reach the clone', async () => {
    const s = scene();
    Object.assign(process.env, { GIT_DIR: join(s.work, '.git'), GIT_WORK_TREE: s.work, GIT_INDEX_FILE: join(s.work, '.git', 'index') });
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6']);
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete process.env[k];
    expect(r.code, r.err).toBe(0);
    expect(changed(s)).toEqual(['zforge.yaml']);
  });

  it('pushes nothing when the commit does not hold exactly the files written', async () => {
    const s = scene();
    const run = spy((cmd, args) => {
      if (cmd !== 'git' || !args.includes('commit')) return;
      writeFileSync(join(args[1]!, 'extra'), 'x');
      git(args[1]!, 'add', 'extra');
    });
    refused(s, await zforge(s, ['set', 'model', 'claude-sonnet-5-6'], { settingsRun: run }), 1, /does not hold exactly the files.*nothing was pushed/);
  });

  it('does not write through a zforge.yaml that is a link in the clone only', async () => {
    const s = scene();
    const outside = join(s.dir, 'outside.yaml');
    const content = readFileSync(join(s.work, 'zforge.yaml'), 'utf8');
    writeFileSync(outside, content);
    const run = spy(() => {}, (args) => {
      if (!args.includes('clone')) return;
      const file = join(args[1]!, 'zforge.yaml');
      rmSync(file);
      symlinkSync(outside, file);
    });
    refused(s, await zforge(s, ['set', 'model', 'claude-sonnet-5-6'], { settingsRun: run }), 1, /zforge\.yaml is a link, which is not followed/);
    expect(readFileSync(outside, 'utf8')).toBe(content);
  });

  it('works with a global clone.defaultRemoteName', async () => {
    const s = scene();
    writeFileSync(s.global, '[clone]\n\tdefaultRemoteName = upstream\n');
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6']);
    expect(r.code, r.err).toBe(0);
  });

  it('says so when a signed push fails', async () => {
    const s = scene();
    writeFileSync(s.global, '[push]\n\tgpgSign = true\n');
    refused(s, await zforge(s, ['set', 'model', 'claude-sonnet-5-6']), 1, /^could not push to o\/r: your git setting push\.gpgSign asks for a signed push.*signed push/);
  });

  it('puts a name with backticks, a newline and $(...) into the title and the body as text', async () => {
    // The file already has this key, which validate-config refuses: a change of it adds no new problem.
    const key = 'a``b`\n$(touch pwned)';
    const s = scene(append('zforge.yaml', `jira:\n  site: https://o.atlassian.net\n  projectKey: ABC\n  people:\n    ${JSON.stringify(key)}: octo\n`));
    s.mode({ scopes: 'repo, workflow' });
    const name = `jira.people["${key}"]`;
    const r = await zforge(s, ['set', name, 'hubot']);
    expect(r.code, r.err).toBe(0);
    const flat = name.replace('\n', '');
    // GitHub reads a title as it is, so a key that a person chose is not in it.
    expect(s.posted().title).toBe('zforge: set jira.people.<name>');
    expect(s.posted().body).toContain(`**This can lower a protection:** \`\`\`${flat}\`\`\`\n`);
    expect(s.posted().body).toContain(`\n- \`\`\`${flat}\`\`\`: `);
    expect(existsSync(join(s.dir, 'pwned'))).toBe(false);
  });
});

describe('the text of the commit', () => {
  it('holds the names and no value, and no value stands outside code', async () => {
    const s = scene();
    s.mode({ scopes: 'repo, workflow' });
    const r = await zforge(s, ['set', 'stack.testCommand', 'echo "[skip ci] Fixes #12"']);
    expect(r.code, r.err).toBe(0);
    expect(git(s.origin, 'log', '-1', '--format=%B', added(s))).toBe('zforge: set stack.testCommand\n\nSettings: stack.testCommand\n\n`zforge settings set` wrote this. The diff of zforge.yaml has the old and new values.\n');
    expect(s.posted().body).toContain('Fixes #12');
    const outside = s.posted().body.replace(/^(`{3,}).*?^\1$/gms, '').replace(/(`+)(?:(?!\1).)+?\1/g, '');
    expect(`${s.posted().title}\n${outside}`).not.toMatch(/skip ci|fixes #/i);
  });
});

describe('secrets in names and values', () => {
  const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz123456';
  it.each([
    [['set', `jira.people["${TOKEN}"]`, 'octo']],
    [['set', `jira.people["${TOKEN}"]`]],
    [['unset', `jira.people.${TOKEN}`]],
    [['set', TOKEN, 'x']],
    [['set', `jira.people["\\${TOKEN}"]`, 'octo']],
    [['set', 'reviewers', '["\\x67hp_abcdefghijklmnopqrstuvwxyz123456"]']],
    [['set', 'reviewers', '{"\\x67hp_abcdefghijklmnopqrstuvwxyz123456": "octo"}']],
  ])('refuses %j before anything is read, and does not repeat it', async (args) => {
    const s = scene();
    const r = await zforge(s, args);
    refused(s, r, 1, /looks like a secret/);
    expect(r.out + r.err).not.toContain('abcdefghijklmnop');
    expect(s.calls()).toBe('');
  });
});

describe('the value shown is the value written', () => {
  it('shows escapes and no control character', async () => {
    const s = scene();
    s.mode({ scopes: 'repo, workflow' });
    const r = await zforge(s, ['set', 'deploy.command', 'a\nb\u001b[31m\u202e\u061c\u200b\u2060\ufeff']);
    expect(r.code, r.err).toBe(0);
    const value = '"a\\nb\\u001b[31m\\u202e\\u061c\\u200b\\u2060\\ufeff"';
    expect(r.out).toContain(` -> ${value}\n`);
    expect(s.posted().body).toContain(`  - New: \`${value}\``);
    expect(r.out + r.err + s.posted().body).not.toMatch(/[\u001b\u202e\u061c\u200b\u2060\ufeff]/);
  });

  it('a long value is shown whole', async () => {
    const s = scene();
    const long = `node ${'a'.repeat(5)} ${'b c '.repeat(100)}end`;
    const r = await zforge(s, ['set', 'deploy.command', long]);
    expect(r.out).toContain(JSON.stringify(long));
  });
});

describe('the --force text of the installer', () => {
  it('is said with --replace, and that file is taken', async () => {
    const skill = '.claude/skills/zforge-build/SKILL.md';
    const s = scene(append(skill, '\nmine\n'));
    s.mode({ scopes: 'repo, workflow' });
    const r = await zforge(s, ['set', 'stack.testCommand', 'pnpm test']);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain(`run this again with --replace ${skill}`);
    expect(r.err + s.posted().body).not.toContain('--force');
    const s2 = scene(append(skill, '\nmine\n'));
    s2.mode({ scopes: 'repo, workflow' });
    const again = await zforge(s2, ['set', 'stack.testCommand', 'pnpm test', '--replace', skill]);
    expect(again.code, again.err).toBe(0);
    expect(s2.show(added(s2), skill)).not.toContain('mine');
  });
});

describe('what --replace names', () => {
  it.each(['.claude/mine.md', '.claude//skills/zforge-build/SKILL.md'])('refuses %s, which zforge does not write', async (file) => {
    const s = scene();
    s.mode({ scopes: 'repo, workflow' });
    const r = await zforge(s, ['set', 'stack.testCommand', 'pnpm test', '--replace', file]);
    refused(s, r, 2, new RegExp(`^--replace ${file.replaceAll('.', '\\.')}: zforge writes no such file here, so nothing was changed\n$`));
  });
});

describe('the size of the pull request text', () => {
  const long = (c: string): string => `echo ${`${c} `.repeat(2500)}end`;
  const rules = [0, 1, 2, 3, 4, 5, 6];
  const seed = (d: string): void => {
    swap('zforge.yaml', /command: 'echo.*'/, `command: ${long('a')}`)(d);
    append('zforge.yaml', `\n`)(d);
    swap('zforge.yaml', /aiReview:\n/, `aiReview:\n  rules:\n${rules.map(() => `    - paths: ["a/**"]\n      check: ${long('a')}\n`).join('')}`)(d);
  };

  it('shortens long values so GitHub takes the text', async () => {
    const s = scene(seed);
    const r = await zforge(s, ['set', 'deploy.command', long('b'), ...rules.flatMap((i) => [`aiReview.rules[${i}].check`, long('b')])]);
    expect(r.code, r.err).toBe(0);
    expect(s.posted().body.length).toBeLessThanOrEqual(65_000);
    expect(s.posted().body).toContain('- `aiReview.rules[6].check`: ');
    expect(s.posted().body).toContain('...`');
  });

  it('refuses before the push when even short values are too much', async () => {
    const s = scene(append('zforge.yaml', 'jira:\n  site: https://o.atlassian.net\n  projectKey: ABC\n'));
    const r = await zforge(s, ['set', ...Array.from({ length: 330 }, (_, i) => [`jira.people.id${i}-${'x-'.repeat(25)}`, 'octo']).flat()]);
    refused(s, r, 1, /^too many settings for one pull request: change fewer at once\n$/);
  }, 60_000);
});

describe('a change of model that reaches the reviewer or the advisor', () => {
  const OFF = { advisor: swap('zforge.yaml', 'advisor:\n  enabled: true', 'advisor:\n  enabled: false'), review: swap('zforge.yaml', /aiReview:\n {2}enabled: true/, 'aiReview:\n  enabled: false') };
  const own = swap('zforge.yaml', 'advisor:\n  enabled: true', 'advisor:\n  enabled: true\n  model: claude-opus-5-5');
  const review = (line: string) => swap('zforge.yaml', /aiReview:\n {2}enabled: true/, `aiReview:\n  enabled: true\n  ${line}`);
  const ci = swap('zforge.yaml', '    auth: anthropic-key\n', '    auth: anthropic-key\n    model: claude-haiku-5-5\n');
  const local = append('zforge.yaml', 'localModel: claude-haiku-5-5\n');
  const members = append('zforge.yaml', 'localHarnesses: [claude-code]\n');
  const all = (...edits: ((d: string) => void)[]) => (d: string): void => edits.forEach((e) => e(d));
  const BOTH = 'the AI reviewer and the advisor';
  const REVIEWER = 'the AI reviewer';
  const ADVISOR = 'the advisor';
  const MODEL = ['set', 'model', 'claude-sonnet-5-6'];
  const CI = ['set', 'agents[0].model', 'claude-sonnet-5-6'];
  const LOCAL = ['set', 'localModel', 'claude-sonnet-5-6'];

  it.each([
    ['the installed file', MODEL, all(), BOTH],
    ['both off', MODEL, all(OFF.advisor, OFF.review), undefined],
    ['both with a model of their own', MODEL, all(own, review('model: claude-opus-5-5')), undefined],
    ['the reviewer with no model', MODEL, all(OFF.advisor), REVIEWER],
    ['aiReview.model', MODEL, all(OFF.advisor, review('model: claude-opus-5-5')), undefined],
    ['a model for the level in use', MODEL, all(OFF.advisor, review('levels:\n    balanced:\n      model: claude-opus-5-5')), undefined],
    ['a model for another level only', MODEL, all(OFF.advisor, review('levels:\n    max:\n      model: claude-opus-5-5')), REVIEWER],
    ['a tier whose level has no model', MODEL, all(OFF.advisor, review('levels:\n    balanced:\n      model: claude-opus-5-5\n  levelByTier:\n    high: max')), REVIEWER],
    ['a second look whose level has no model', MODEL, all(OFF.advisor, review('levels:\n    balanced:\n      model: claude-opus-5-5\n  secondLook:\n    enabled: true\n    level: low')), REVIEWER],
    ['agents[0].model and localModel', MODEL, all(ci, local, members), undefined],
    ['agents[0].model only: local runs still follow model', MODEL, all(ci, members), BOTH],
    ['agents[0].model and no local runs', MODEL, all(ci), undefined],
    ['localModel only: CI still follows model', MODEL, all(local), BOTH],
    ['the advisor with no model', MODEL, all(OFF.review), ADVISOR],
    ['advisor.model', MODEL, all(OFF.review, own), undefined],
    ['agents[0].model, set', CI, all(), BOTH],
    ['agents[0].model, unset', ['unset', 'agents[0].model'], all(ci), BOTH],
    ['agents[0].model, both with their own', CI, all(own, review('model: claude-opus-5-5')), undefined],
    ['agents[0].model to the model it already resolves to', CI, all(append('zforge.yaml', 'model: claude-sonnet-5-6\n')), undefined],
    ['agents[0].model, both off', CI, all(OFF.advisor, OFF.review), undefined],
    ['localModel without local runs', LOCAL, all(), undefined],
    ['localModel with local runs', LOCAL, all(members), BOTH],
    ['localModel, unset', ['unset', 'localModel'], all(members, local), BOTH],
    // The advisor's own model is a setting of Claude Code, which this local agent has: only the reviewer moves.
    ['localModel, the advisor with its own model', LOCAL, all(members, own), REVIEWER],
    ['localModel, a copilot member: no reviewer, and advisor.model is not its', LOCAL, all(append('zforge.yaml', 'localHarnesses: [copilot]\n'), own, review('model: claude-opus-5-5')), ADVISOR],
    ['advisor.model set in the same change', [...CI, 'advisor.model', 'claude-opus-5-5'], all(OFF.review), undefined],
  ] as const)('%s', async (_name, args, edit, reach) => {
    const s = scene(edit);
    const r = await zforge(s, [...args]);
    expect(r.code, r.err).toBe(0);
    const body = s.posted().body;
    if (reach === undefined) {
      expect(body).not.toContain('also changes the model');
      expect(r.out).not.toContain('also changes the model');
    } else {
      const sentence = `This also changes the model of ${reach}.`;
      expect(body).toContain(`**${sentence}**`);
      expect(body.match(/also changes the model/g)).toHaveLength(1);
      expect(r.out).toContain(`\n${sentence}\n`);
      // advisor.model is itself a setting that can lower a protection; otherwise this is the first line.
      if (!(args as readonly string[]).includes('advisor.model')) expect(body.split('\n')[0]).toBe(`**${sentence}**`);
    }
  });

  it('with another unsafe setting the protection line comes first and this one second', async () => {
    const s = scene();
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6', 'deploy.timeoutSeconds', '900']);
    expect(r.code, r.err).toBe(0);
    expect(s.posted().body.split('\n').slice(0, 4)).toEqual(['**This can lower a protection:** `deploy.timeoutSeconds`', '', '**This also changes the model of the AI reviewer and the advisor.**', '']);
  });

  it('says both when the file cannot be read in full', async () => {
    const s = scene(all(OFF.advisor, OFF.review, swap('zforge.yaml', 'reviewers: []', 'reviewers: 5')));
    const r = await zforge(s, MODEL);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`\nThis also changes the model of ${BOTH}.\n`);
  });

  it('--dry-run prints the sentence too', async () => {
    const s = scene();
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6', '--dry-run']);
    expect(r.out).toContain('\nThis also changes the model of the AI reviewer and the advisor.\n');
  });
});

describe('a setting that needs a neighbour', () => {
  it('jira.people without Jira settings names what is missing and what to give together', async () => {
    const s = scene();
    const r = await zforge(s, ['set', 'jira.people.abc123', 'octo']);
    refused(s, r, 1, /nothing was changed/);
    expect(r.err).toContain('jira.projectKey is not set, and jira.people.abc123 needs it, so nothing was changed. Give them together: zforge settings set jira.projectKey <value> jira.people.abc123 <value>');
    expect(r.err).not.toContain('undefined');
    const both = await zforge(s, ['set', 'jira.projectKey', 'ABC', 'jira.people.abc123', 'octo']);
    expect(both.code, both.err).toBe(0);
  });

  it.each([
    [['set', 'tiers.rules[1].paths', '["a/**"]'], 'tiers.rules[1].tier is not set, and tiers.rules[1].paths needs it'],
    [['set', 'aiReview.rules[0].check', 'look'], 'aiReview.rules[0].paths is not set, and aiReview.rules[0].check needs it'],
    [['set', 'thirdParty[3].name', 'x'], 'thirdParty[3].version, thirdParty[3].license, thirdParty[3].reviewedAt and thirdParty[3].source are not set, and thirdParty[3].name needs them'],
  ])('%j', async (args, message) => {
    const s = scene();
    const r = await zforge(s, args);
    refused(s, r, 1, /nothing was changed/);
    expect(r.err).toContain(message);
    expect(r.err).not.toContain('undefined');
  });

  it.each([
    ['stack.testCommand', 'stack'],
    ['jira.projectKey', 'jira'],
  ])('unset %s says it is needed', async (name, parent) => {
    const s = scene(append('zforge.yaml', 'jira:\n  projectKey: ABC\n  site: acme.atlassian.net\n'));
    const r = await zforge(s, ['unset', name]);
    refused(s, r, 1, /nothing was changed/);
    expect(r.err).toContain(`nothing was changed: ${name} is needed while ${parent} has other settings`);
    expect(r.err).not.toContain('undefined');
  });
});

describe('a .gitattributes with eol=crlf for zforge files', () => {
  const attributes = (text: string) => (d: string): void => writeFileSync(join(d, '.gitattributes'), text);
  const stored = (s: Scene, path: string): string => git(s.origin, 'cat-file', 'blob', `${added(s)}:${path}`);

  it.each([
    '.zforge/** text eol=crlf\n.github/** text eol=crlf\nzforge.yaml text eol=crlf\n',
    '* text=auto eol=crlf\n',
    `${WF} text eol=crlf\n`,
  ])('works with eol=crlf, and commits the line endings that git stores (%j)', async (text) => {
    const s = scene(attributes(text));
    const r = await zforge(s, ['set', 'stack.testCommand', 'pnpm test']);
    expect(r.code, r.err).toBe(0);
    expect(changed(s)).toEqual([WF, MANIFEST, 'zforge.yaml']);
    for (const f of changed(s)) expect(stored(s, f), f).not.toContain('\r');
    expect(r.err).not.toMatch(/local edits|edited by hand/);
  });

  it('a change of zforge.yaml alone changes one line', async () => {
    const s = scene(attributes('* text=auto eol=crlf\n'));
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6']);
    expect(r.code, r.err).toBe(0);
    expect(lines(s, 'zforge.yaml')).toEqual(['+model: claude-sonnet-5-6']);
  });

  it('a file that is stored with CRLF keeps it', async () => {
    const s = scene((d) => writeFileSync(join(d, 'zforge.yaml'), readFileSync(join(d, 'zforge.yaml'), 'utf8').replaceAll('\n', '\r\n')));
    git(s.work, 'config', 'core.autocrlf', 'false');
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6']);
    expect(r.code, r.err).toBe(0);
    expect(lines(s, 'zforge.yaml')).toEqual(['+model: claude-sonnet-5-6\r']);
  });
});

describe('zforge settings set in a project of another zforge', () => {
  const as = (version: string, hash = 'f'.repeat(64)) => (d: string): void => {
    const path = join(d, MANIFEST);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), zforgeVersion: version, cliSha256: hash }));
  };

  it('goes on when zforge.mjs is the same file, whatever the number', async () => {
    const hash = createHash('sha256').update('// zforge of this test\n').digest('hex');
    const s = scene(as('9.0.0', hash));
    expect((await zforge(s, ['set', 'model', 'claude-sonnet-5-6'])).code).toBe(0);
  });

  it('asks for an update when another build has the number of yours', async () => {
    const s = scene(as(ZFORGE_VERSION));
    refused(s, await zforge(s, ['set', 'model', 'claude-sonnet-5-6']), 1, /another build of zforge .*run `zforge update` first/);
  });

  it('gets the release of a newer project', async () => {
    const s = scene(as(NEWER));
    refused(s, await zforge(s, ['set', 'model', 'claude-sonnet-5-6']), 1, new RegExp(`^getting zforge ${NEWER.replaceAll('.', '\\.')}: .*\\n.*\\n$`));
    expect(s.calls()).toContain('attestation verify --help');
  });

  it('a damaged install is not answered with "install"', async () => {
    const s = scene((d) => writeFileSync(join(d, MANIFEST), '<<<<<<< HEAD\n'));
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6']);
    refused(s, r, 1, /is damaged or missing/);
    expect(r.err).not.toContain('zforge install');
  });

  it('says `run zforge setup` on a project without zforge', async () => {
    const s = scene((d) => {
      for (const path of ['.zforge', 'zforge.yaml', WF]) rmSync(join(d, path), { recursive: true });
    });
    refused(s, await zforge(s, ['set', 'model', 'claude-sonnet-5-6']), 1, /^zforge is not installed here: o\/r has no zforge on main; run `zforge setup`\n$/);
  });

  it('refuses a project without an install', async () => {
    const s = scene((d) => rmSync(join(d, MANIFEST)));
    refused(s, await zforge(s, ['set', 'model', 'claude-sonnet-5-6']), 1, /^\.zforge\/MANIFEST\.json on main of o\/r is damaged or missing.*git checkout <commit> -- \.zforge\/MANIFEST\.json/);
  });
});

describe('zforge settings set: attributes and secrets', () => {
  /** A second commit on the default branch with this .gitattributes. */
  const attributes = (s: Scene, text: string): void => {
    writeFileSync(join(s.work, '.gitattributes'), text);
    git(s.work, 'add', '.gitattributes');
    git(s.work, 'commit', '-qm', 'attributes');
    git(s.work, 'push', '-q', s.origin, 'main');
  };
  /** The file of a branch, byte for byte. */
  const blob = (s: Scene, ref: string): string => spawnSync('git', ['--git-dir', s.origin, 'cat-file', 'blob', `${ref}:zforge.yaml`], { encoding: 'utf8' }).stdout;

  it.each([
    ['ident', 'zforge.yaml ident\n'],
    ['working-tree-encoding', 'zforge.yaml working-tree-encoding=UTF-16\n'],
    ['a filter', 'zforge.yaml filter=shout\n'],
  ])('commits zforge.yaml as git stores it, whatever %s says', async (_name, text) => {
    // `ident` would cut what stands between the dollar signs when the file is committed.
    const s = scene((d) => writeFileSync(join(d, 'zforge.yaml'), `# $Id: mine $\n${readFileSync(join(d, 'zforge.yaml'), 'utf8')}`));
    attributes(s, text);
    writeFileSync(s.global, '[filter "shout"]\n\tclean = tr a-z A-Z\n\tsmudge = tr A-Z a-z\n\trequired = true\n');
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6']);
    expect(r.code, r.err).toBe(0);
    expect(blob(s, added(s))).toBe(`${blob(s, 'main')}model: claude-sonnet-5-6\n`);
  });

  const TOKEN_LIKE = `ghp_${'a1B2'.repeat(9)}`;
  it.each([
    [['set', 'newthing.token', TOKEN_LIKE]],
    [['set', 'newthing.list', `["g\\u0068p_${'a1B2'.repeat(9)}"]`]],
    [['set', 'newthing.enabled', 'true', 'other', TOKEN_LIKE]],
  ])('refuses a secret of a setting it does not know before any call, and does not repeat it (%#)', async (argv) => {
    const s = scene();
    const r = await zforge(s, argv);
    refused(s, r, 1, /looks like a secret/);
    expect(r.err).not.toContain('a1B2a1B2');
    expect(s.calls()).toBe('');
  });
});

describe('zforge settings set: what confused a newcomer', () => {
  it('newcomer 8: a name is compared with the last part of the setting names too', async () => {
    const s = scene();
    refused(s, await zforge(s, ['set', 'tests', 'x']), 2, /there is no setting `tests`; did you mean stack\.testCommand, /);
  });

  it('newcomer 8: one plain word for a list is a list with one entry', async () => {
    const s = scene();
    const r = await zforge(s, ['set', 'reviewers', 'alice']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('-> ["alice"]');
  });

  it.each<[string[], string]>([
    [['set', 'reviewers', 'alice', 'bob'], '[alice, bob]'],
    [['set', 'reviewers', 'alice', 'bob', 'carol'], '[alice, bob, carol]'],
    [['set', 'reviewers', 'alice,bob'], '[alice, bob]'],
    [['set', 'reviewers', 'alice bob'], '[alice, bob]'],
    [['set', 'tiers.rules[0].paths', 'src/** **/*.sql'], '["src/**", "**/*.sql"]'],
  ])('newcomer 8: several values for a list are explained with an example to copy: %j', async (args, list) => {
    const s = scene();
    const r = await zforge(s, args);
    const example = process.platform === 'win32' ? `"${list.replaceAll('"', "'")}"` : `'${list}'`;
    refused(s, r, 2, /takes a list/);
    expect(r.err).toBe(`${args[1]!} takes a list: zforge settings set ${args[1]!.includes('[') ? `'${args[1]!}'` : args[1]!} ${example}\n`);
  });

  it('newcomer 9: a change that can lower a protection says so on the terminal too', async () => {
    const s = scene();
    const r = await zforge(s, ['set', 'stack.testCommand', 'pnpm test']);
    expect(r.out).toContain('This can lower a protection: stack.testCommand\n');
    expect(s.posted().body).toContain('**This can lower a protection:** `stack.testCommand`');
    const t = scene();
    expect((await zforge(t, ['set', 'model', 'claude-sonnet-5-6'])).out).not.toContain('lower a protection');
  });
});

/** The JSON object on the last line of a preview. */
const previewOf = (out: string): Preview => (JSON.parse(out.trimEnd().split('\n').at(-1)!) as { preview: Preview }).preview;

describe('zforge settings set --preview and --expect', () => {
  const MOVED = /^this is not what was previewed: the project changed since then\. Preview it again\n$/;
  const open = async (s: Scene, args: string[]): Promise<string> => {
    const r = await zforge(s, [...args, '--preview']);
    expect(r.code, r.err).toBe(0);
    return previewOf(r.out).digest;
  };
  /** One more commit on the default branch. */
  const move = (s: Scene, change: () => void): void => {
    change();
    git(s.work, 'add', '-A');
    git(s.work, 'commit', '-qm', 'moved');
    git(s.work, 'push', '-q', s.origin, 'main');
  };

  it('a preview is the dry run with one more line, and pushes nothing', async () => {
    const s = scene();
    const dry = await zforge(s, ['set', 'model', 'claude-sonnet-5-6', '--dry-run']);
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6', '--preview']);
    expect(r.code, r.err).toBe(0);
    expect(dry.out).toMatch(/--dry-run: nothing was pushed, and no pull request was opened\n$/);
    expect(r.out.startsWith(`${dry.out}{"preview":{`)).toBe(true);
    expect(r.out.slice(dry.out.length).split('\n')).toHaveLength(2);
    expect(previewOf(r.out)).toEqual({
      digest: expect.stringMatching(/^[0-9a-f]{64}$/), repo: 'o/r', title: 'zforge: set model',
      changes: [{ name: 'model', old: 'not set', new: '"claude-sonnet-5-6"' }],
      lowers: [], reach: ['the AI reviewer', 'the advisor'],
    });
    expect(added(s)).toBe('');
    expect(existsSync(join(s.dir, 'posted.json'))).toBe(false);
  });

  it('--expect with the digest of the preview opens that pull request', async () => {
    const s = scene();
    const digest = await open(s, ['set', 'model', 'claude-sonnet-5-6']);
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6', '--expect', digest]);
    expect(r, r.err).toMatchObject({ code: 0, err: '' });
    expect(r.out).toContain('Opened pull request #12');
    expect(r.out).not.toContain('"preview"');
    expect(changed(s)).toEqual(['zforge.yaml']);
  });

  it('a preview of unset, with a workflow and a login without the workflow permission, names what it lowers and shortens no value', async () => {
    const long = `node ${'x'.repeat(5000)}`;
    const s = scene((d) => swap('zforge.yaml', /^( *testCommand: ).*$/m, `$1${long}`)(d));
    s.mode({ scopes: 'repo' });
    const r = await zforge(s, ['set', 'stack.testCommand', 'pnpm test', '--preview']);
    expect(r.code, r.err).toBe(0);
    const p = previewOf(r.out);
    expect(p.lowers).toEqual(['stack.testCommand']);
    expect(p.changes).toEqual([{ name: 'stack.testCommand', old: JSON.stringify(long), new: '"pnpm test"' }]);
  });

  it('a preview of unset says that the new value is not set, and --expect opens it', async () => {
    const s = scene((d) => append('zforge.yaml', 'model: claude-sonnet-5-6\n')(d));
    const r = await zforge(s, ['unset', 'model', '--preview']);
    expect(r.code, r.err).toBe(0);
    expect(previewOf(r.out)).toMatchObject({ title: 'zforge: unset model', changes: [{ name: 'model', old: '"claude-sonnet-5-6"', new: 'not set' }] });
    expect((await zforge(s, ['unset', 'model', '--expect', previewOf(r.out).digest])).out).toContain('Opened pull request #12');
  });

  it('a default branch with one more commit is refused, and nothing is pushed', async () => {
    const s = scene();
    const digest = await open(s, ['set', 'model', 'claude-sonnet-5-6']);
    move(s, () => writeFileSync(join(s.work, 'more'), 'x'));
    refused(s, await zforge(s, ['set', 'model', 'claude-sonnet-5-6', `--expect=${digest}`]), 1, MOVED);
  });

  it('a default branch where only a file mode differs is refused', async () => {
    const s = scene();
    const digest = await open(s, ['set', 'model', 'claude-sonnet-5-6']);
    move(s, () => chmodSync(join(s.work, 'zforge.yaml'), 0o755));
    refused(s, await zforge(s, ['set', 'model', 'claude-sonnet-5-6', '--expect', digest]), 1, MOVED);
  });

  it('another value than the previewed one is refused', async () => {
    const s = scene();
    const digest = await open(s, ['set', 'model', 'claude-sonnet-5-6']);
    refused(s, await zforge(s, ['set', 'model', 'claude-opus-5-6', '--expect', digest]), 1, MOVED);
  });

  it('the digest is the same on another day', async () => {
    const s = scene();
    const first = await open(s, ['set', 'stack.testCommand', 'pnpm test']);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3 * 86_400_000 });
    try {
      expect(await open(s, ['set', 'stack.testCommand', 'pnpm test'])).toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the digest covers the repository, the commit, the branch, the title and the tree', () => {
    const base = { repo: 'o/r', sha: 'a', branch: 'b', title: 't', tree: 'c' };
    const all = [base, ...Object.keys(base).map((k) => ({ ...base, [k]: 'other' }))].map(previewDigest);
    expect(new Set(all).size).toBe(6);
  });

  it('--expect with the pull request open already gives the answer of today', async () => {
    const s = scene();
    const digest = await open(s, ['set', 'model', 'claude-sonnet-5-6']);
    s.mode({ pulls: [{ number: 12, html_url: 'https://github.com/o/r/pull/12' }] });
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6', '--expect', digest]);
    expect(r).toMatchObject({ code: 0, out: 'Pull request #12 is already open for this change: https://github.com/o/r/pull/12\n' });
  });

  it('--preview with the pull request open already says so and prints no preview; --dry-run does not ask', async () => {
    const s = scene();
    s.mode({ pulls: [{ number: 12, html_url: 'https://github.com/o/r/pull/12' }] });
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6', '--preview']);
    expect(r).toMatchObject({ code: 0, out: 'Pull request #12 is already open for this change: https://github.com/o/r/pull/12\n', err: '' });
    const dry = await zforge(s, ['set', 'model', 'claude-sonnet-5-6', '--dry-run']);
    expect(dry.out).toMatch(/--dry-run: nothing was pushed, and no pull request was opened\n$/);
    expect(s.branches()).toEqual(['main']);
  });

  it('with nothing to change there is no preview line', async () => {
    const s = scene((d) => append('zforge.yaml', 'model: claude-sonnet-5-6\n')(d));
    const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6', '--preview']);
    expect(r).toMatchObject({ code: 0, out: 'nothing to change: model is "claude-sonnet-5-6"\n' });
  });

  it.each([
    [['--expect', 'abc']],
    [['--expect', 'G'.repeat(64)]],
    [['--expect']],
    [['--expect', 'a'.repeat(64), '--expect', 'a'.repeat(64)]],
    [['--preview', '--expect', 'a'.repeat(64)]],
  ])('%j is wrong use', async (args) => {
    const s = scene();
    refused(s, await zforge(s, ['set', 'model', 'claude-sonnet-5-6', ...args]), 2, /--expect|--preview|^usage: /);
    expect(s.calls()).toBe('');
  });

  it.each(['', '1'])('a project that another release serves stops before any download (ZFORGE_HANDED_OVER=%j)', async (handed) => {
    const path = (d: string): string => join(d, MANIFEST);
    const s = scene((d) => writeFileSync(path(d), JSON.stringify({ ...JSON.parse(readFileSync(path(d), 'utf8')), zforgeVersion: NEWER, cliSha256: 'f'.repeat(64) })));
    process.env['ZFORGE_HANDED_OVER'] = handed;
    for (const option of [['--preview'], ['--expect', 'a'.repeat(64)]]) {
      const r = await zforge(s, ['set', 'model', 'claude-sonnet-5-6', ...option]);
      refused(s, r, 1, new RegExp(`^this project has zforge ${NEWER.replaceAll('.', '\\.')}, yours is ${ZFORGE_VERSION.replaceAll('.', '\\.')}: run zforge update first\\n$`));
    }
    expect(s.calls()).not.toMatch(/release|attestation/);
  });
});

describe('approvals.reviewersOnly', () => {
  it('is set to true when a reviewer is named, and unset again', async () => {
    const s = scene(swap('zforge.yaml', 'reviewers: []', 'reviewers: [alice]'));
    const r = await zforge(s, ['set', 'approvals.reviewersOnly', 'true']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('approvals.reviewersOnly: not set -> true');
    expect(r.out).toContain('This can lower a protection: approvals.reviewersOnly');
  });

  it('is refused while reviewers is empty', async () => {
    const s = scene();
    refused(s, await zforge(s, ['set', 'approvals.reviewersOnly', 'true']), 1, /approvals\.reviewersOnly: true needs at least one login in reviewers/);
  });

  it('goes together with the first reviewer', async () => {
    const s = scene();
    const r = await zforge(s, ['set', 'reviewers', 'alice', 'approvals.reviewersOnly', 'true']);
    expect(r.code, r.err).toBe(0);
  });
});

describe('zforge settings and the alerts workflow', () => {
  const ALERTS_WF = '.github/workflows/zforge-alerts.yml';
  const BLOCK = '\nalerts:\n  source: sentry\n  url: https://sentry.io\n  organization: acme\n  project: shop\n';
  const alerts = (d: string): void => {
    append('zforge.yaml', BLOCK)(d);
    installZforge({ target: d, harness: 'claude-code', client: 'acme', cliPath: cli, registryPath: registry, defaultBranch: 'main' });
  };
  const files = (s: Scene): string[] => git(s.origin, 'diff', '--name-status', 'main', added(s)).split('\n');

  it('alerts.everyMinutes: the workflow is written again in the same pull request', async () => {
    const s = scene(alerts);
    const r = await zforge(s, ['set', 'alerts.everyMinutes', '30']);
    expect(r.code, r.err).toBe(0);
    expect(files(s)).toContain(`M\t${ALERTS_WF}`);
    expect(s.show(added(s), ALERTS_WF)).toContain('17,47 * * * *');
  });

  it('unsetting the last of `alerts` deletes the file, also under --preview and --expect', async () => {
    const s = scene(alerts);
    const args = ['unset', 'alerts.source', 'alerts.url', 'alerts.organization', 'alerts.project'];
    const preview = await zforge(s, [...args, '--preview']);
    expect(preview.code, preview.err).toBe(0);
    const { digest } = (JSON.parse(preview.out.trimEnd().split('\n').pop()!) as { preview: Preview }).preview;
    const r = await zforge(s, [...args, '--expect', digest]);
    expect(r.code, r.err).toBe(0);
    expect(files(s)).toContain(`D\t${ALERTS_WF}`);
    expect(s.show(added(s), 'zforge.yaml')).not.toContain('alerts');
  });
});

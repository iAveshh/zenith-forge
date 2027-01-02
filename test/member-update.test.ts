import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fullRunner, type FullRunner } from '../src/cli/runner.js';
import { installZforge } from '../src/install/install.js';
import { memberMain } from '../src/member/main.js';
import type { Preview } from '../src/member/preview.js';
import { needWorkflowScope, signIn, WORKFLOW_ADVICE } from '../src/member/propose.js';
import { whatIsNew } from '../src/member/update.js';
import { ZFORGE_VERSION } from '../src/version.js';
import { freshRegistry } from './helpers/fresh-fixture.js';

const WF = '.github/workflows/zforge.yml';
const MANIFEST = '.zforge/MANIFEST.json';
const CLI = '.zforge/zforge.mjs';
const PRELUDE = '.zforge/prelude.sh';
const SKILL = '.claude/skills/zforge-intake/SKILL.md';
const [major, minor] = ZFORGE_VERSION.split('.').map(Number) as [number, number];
/** A release that is newer than this program. */
const NEXT = `${major}.${minor + 1}.0`;

let root: string;
let cli: string;
let registry: string;
/** A project with this zforge installed and a valid zforge.yaml, not yet in git. */
let template: string;
const before = { ...process.env };

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'member-update-')));
  cli = join(root, 'zforge.mjs');
  writeFileSync(cli, '// zforge of this test\n');
  registry = freshRegistry(root);
  template = join(root, 'template');
  mkdirSync(template);
  writeFileSync(join(template, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const install = (): void => void installZforge({ target: template, harness: 'claude-code', client: 'acme', owner: '@octo', cliPath: cli, registryPath: registry, defaultBranch: 'main' });
  install();
  const yaml = join(template, 'zforge.yaml');
  writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('reviewers: []', 'reviewers: [alice]'));
  install();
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

/** A gh with a project `o/r` in a local repository, and releases served from a folder; `mode.json` changes it. */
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
const missing = () => answer({ message: 'Not Found', status: '404' }, 1);
(() => {
if (args[0] === 'attestation') return args[2] === '--help' ? process.stdout.write('--repo --signer-workflow --source-ref --bundle --deny-self-hosted-runners') : undefined;
if (args[0] === 'release') {
  const from = path.join(dir, 'releases', args[2]);
  const to = args[args.indexOf('--dir') + 1];
  for (const name of args.filter((a, i) => args[i - 1] === '--pattern')) fs.copyFileSync(path.join(from, name), path.join(to, name));
  return;
}
if (args[1] === '-i') return process.stdout.write('HTTP/2.0 200 OK\\r\\n' + (mode.scopes === undefined ? '' : 'X-Oauth-Scopes: ' + mode.scopes + '\\r\\n') + '\\r\\n{"login":"m"}');
if (args[1].startsWith('repos/iAveshh/')) {
  if (mode.noReleases) return missing();
  if (args[1].includes('/releases?')) return answer(mode.list ?? []);
  const tag = /releases\\/tags\\/(.+)$/.exec(args[1]);
  return tag && fs.existsSync(path.join(dir, 'releases', tag[1])) ? answer({ tag_name: tag[1] }) : missing();
}
const git = (...a) => spawnSync('git', ['--git-dir', path.join(dir, 'github/o/r.git'), ...a], { maxBuffer: 1 << 28 });
const branch = mode.defaultBranch ?? 'main';
const rest = args[1].replace(/^repos\\/[^/]+\\/[^/]+\\/?/, '');
if (args.includes('-f')) {
  fs.writeFileSync(path.join(dir, 'posted.json'), JSON.stringify(Object.fromEntries(args.filter((a, i) => args[i - 1] === '-f').map((a) => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]))));
  return answer({ number: 40, html_url: 'https://github.com/o/r/pull/40' });
}
if (rest === '') return answer({ default_branch: branch });
if (rest.startsWith('branches/')) {
  const at = git('rev-parse', '--verify', '-q', 'refs/heads/' + decodeURIComponent(rest.slice(9)));
  return at.status === 0 ? answer({ commit: { sha: at.stdout.toString().trim() } }) : missing();
}
if (rest.startsWith('pulls?state=open&head=')) return mode.noHeadPulls ? missing() : answer(mode.pulls ?? []);
if (rest.startsWith('pulls?')) return mode.noPulls ? missing() : answer(args.includes('--slurp') ? [mode.open ?? []] : mode.open ?? []);
if (rest.startsWith('actions/runs?status=')) return answer({ workflow_runs: (mode.runs ?? {})[/status=(\\w+)/.exec(rest)[1]] ?? [] });
let m = /^git\\/trees\\/([0-9a-f]+)$/.exec(rest);
if (m) return answer({ tree: git('ls-tree', m[1]).stdout.toString().split('\\n').filter(Boolean).map((l) => { const [head, name] = l.split('\\t'); const [mode, type, sha] = head.split(' '); return { path: name, mode, type, sha }; }) });
m = /^git\\/blobs\\/([0-9a-f]+)$/.exec(rest);
if (m) return answer({ encoding: 'base64', content: git('cat-file', 'blob', m[1]).stdout.toString('base64') });
missing();
})();
`;

const NOTES: Record<string, string> = {
  '1.1.0': '- The first numbered release.\n\n### Needs your attention\n\n- Old advice of 1.1.0.\n',
  [ZFORGE_VERSION]: '- `zforge update` moves a project to a newer version.\n\n### Needs your attention\n\n- Let zforge runs that are going finish before you merge.\n',
  [NEXT]: '- Something newer.\n\n### Needs your attention\n\n- Read about the newer thing.\n',
};
const listed = (...versions: string[]): unknown[] => versions.map((v) => ({ tag_name: `v${v}`, body: NOTES[v], draft: false, prerelease: false }));

interface Scene {
  dir: string;
  work: string;
  origin: string;
  temp: string;
  mode: (o: Record<string, unknown>) => void;
  calls: () => string;
  posted: () => { title: string; head: string; base: string; body: string };
  show: (ref: string, path: string) => string;
  branches: () => string[];
}

type Edit = (dir: string) => void;

/** The template, changed by `edits`, as the default branch of the stand-in GitHub, and a member's checkout of it. */
function scene(...edits: Edit[]): Scene {
  const dir = mkdtempSync(join(root, 's-'));
  const work = join(dir, 'work');
  const bin = join(dir, 'bin');
  const temp = join(dir, 'tmp');
  const origin = join(dir, 'github', 'o', 'r.git');
  for (const d of [bin, temp, origin]) mkdirSync(d, { recursive: true });
  cpSync(template, work, { recursive: true });
  for (const edit of edits) edit(work);
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'add', '-A', '-f');
  git(work, 'commit', '-qm', 'init');
  git(work, 'push', '-q', origin, 'main');
  git(work, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
  git(work, 'config', 'user.name', 'Mem Ber');
  git(work, 'config', 'user.email', 'member@example.com');
  writeFileSync(join(bin, 'gh'), GH);
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(dir, 'mode.json'), JSON.stringify({ list: listed(ZFORGE_VERSION, '1.1.0') }));
  Object.assign(process.env, { PATH: `${bin}:${before['PATH']}`, TMPDIR: temp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
  delete process.env['ZFORGE_HANDED_OVER'];
  return {
    dir, work, origin, temp,
    mode: (o) => writeFileSync(join(dir, 'mode.json'), JSON.stringify({ list: listed(ZFORGE_VERSION, '1.1.0'), ...o })),
    calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : ''),
    posted: () => JSON.parse(readFileSync(join(dir, 'posted.json'), 'utf8')) as ReturnType<Scene['posted']>,
    show: (ref, path) => git(origin, 'show', `${ref}:${path}`),
    branches: () => git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n'),
  };
}

const read = (d: string, file: string): string => readFileSync(join(d, file), 'utf8');
const swap = (file: string, from: string | RegExp, to: string): Edit => (d) => {
  const is = read(d, file).replace(from, to);
  expect(is, `${file}: ${from}`).not.toBe(read(d, file));
  writeFileSync(join(d, file), is);
};
const append = (file: string, text: string): Edit => (d) => writeFileSync(join(d, file), read(d, file) + text);
const manifest = (change: (m: Record<string, any>) => void): Edit => (d) => {
  const m = JSON.parse(read(d, MANIFEST)) as Record<string, any>;
  change(m);
  writeFileSync(join(d, MANIFEST), JSON.stringify(m, null, 2));
};
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
/** As an install of an older release left it: another zforge.mjs and workflow, recorded in the manifest. */
const older = (version: string): Edit => (d) => {
  writeFileSync(join(d, CLI), `// zforge ${version}\n`);
  writeFileSync(join(d, WF), `${read(d, WF)}# from ${version}\n`);
  manifest((m) => {
    m['zforgeVersion'] = version;
    m['cliSha256'] = sha256(read(d, CLI));
    m['files'][WF] = sha256(read(d, WF));
  })(d);
};

/** Every file of the checkout, with its content. */
function snapshot(dir: string): string {
  return (readdirSync(dir, { recursive: true, withFileTypes: true }) as import('node:fs').Dirent[])
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .sort()
    .map((p) => `${relative(dir, p)} ${sha256(readFileSync(p, 'latin1'))}`)
    .join('\n');
}

interface Ran { code: number; out: string; err: string; asked: string[] }

/** Runs `zforge update <args>`; the checkout must stay as it was and no temporary folder may remain. */
async function update(s: Scene, args: string[] = [], o: { ask?: boolean; registry?: string } = {}): Promise<Ran> {
  const was = snapshot(s.work);
  let out = '';
  let err = '';
  const asked: string[] = [];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((x) => ((out += String(x)), true));
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((x) => ((err += String(x)), true));
  const ask = async (q: string): Promise<boolean | undefined> => (asked.push(q), o.ask);
  const code = await memberMain(['update', ...args], { cwd: s.work, host: pathToFileURL(join(s.dir, 'github')).href, cli, registry: o.registry ?? registry, ask });
  stdout.mockRestore();
  stderr.mockRestore();
  expect(snapshot(s.work), 'the checkout').toBe(was);
  expect(readdirSync(s.temp), 'temporary folders').toEqual([]);
  return { code, out, err, asked };
}

const BRANCH = `zforge-update/${ZFORGE_VERSION}`;
const pull = (number: number, ref: string, repo = 'o/r'): unknown => ({ number, head: { ref, sha: 'abc', repo: { full_name: repo } }, base: { ref: 'main' } });
const changed = (s: Scene): string[] => git(s.origin, 'diff', '--name-only', 'main', BRANCH).split('\n');
function refused(s: Scene, r: Ran, code: number, message: RegExp): void {
  expect(r.code, r.err).toBe(code);
  expect(r.err).toMatch(message);
  expect(s.branches()).toEqual(['main']);
  expect(existsSync(join(s.dir, 'posted.json'))).toBe(false);
}

describe('zforge update, in the version of this program', () => {
  it('a project of 1.1.0: no download, one commit, one branch, one pull request', async () => {
    const s = scene(older('1.1.0'));
    const r = await update(s);
    expect(r, r.err).toMatchObject({ code: 0, asked: [] });
    expect(r.out).toBe([
      `o/r: zforge 1.1.0 -> ${ZFORGE_VERSION}`,
      '',
      'What is new:',
      `  ${ZFORGE_VERSION}:`,
      '  - `zforge update` moves a project to a newer version.',
      '',
      'Needs your attention:',
      `  ${ZFORGE_VERSION}:`,
      '  - Let zforge runs that are going finish before you merge.',
      '',
      'Opened pull request #40: https://github.com/o/r/pull/40',
      'Nothing changes until you merge it into main. Read it first.',
      '',
    ].join('\n'));
    expect(s.calls()).not.toContain('release download');
    expect(s.calls()).toContain('api -i user');
    expect(changed(s)).toEqual([WF, MANIFEST, CLI]);
    expect(git(s.origin, 'rev-list', '--count', `main..${BRANCH}`)).toBe('1');
    expect(git(s.origin, 'log', '-1', '--format=%an <%ae>', BRANCH)).toBe('Mem Ber <member@example.com>');
    expect(JSON.parse(s.show(BRANCH, MANIFEST))).toMatchObject({ zforgeVersion: ZFORGE_VERSION, owner: '@octo' });
    expect(s.posted()).toMatchObject({ title: `zforge: update to ${ZFORGE_VERSION}`, head: BRANCH, base: 'main' });
    expect(s.posted().body).toBe([
      '**Read "Needs your attention" below before you merge.**',
      '',
      `This moves the project from zforge \`1.1.0\` to zforge \`${ZFORGE_VERSION}\`. \`zforge update\` wrote it. Nothing changes until you merge it.`,
      '',
      '## Needs your attention',
      '',
      '```text',
      `${ZFORGE_VERSION}:`,
      '- Let zforge runs that are going finish before you merge.',
      '```',
      '',
      '## What is new',
      '',
      '```text',
      `${ZFORGE_VERSION}:`,
      '- `zforge update` moves a project to a newer version.',
      '```',
      '',
      '## Files in this pull request',
      '',
      `- \`${WF}\``,
      `- \`${CLI}\``,
      `- \`${MANIFEST}\``,
      '',
      '## Settings your project suggests',
      '',
      '- `stack.lintCommand, stack.typeCommand`: zforge can run your linter and type checker on every change: a new problem stops it, and old ones are only counted. To set them, add them under stack in zforge.yaml, each with the command that runs the check, and run the install again.',
      '',
      '## After the merge',
      '',
      '- Run `zforge check`: it lists anything that is still missing.',
    ].join('\n'));
  });

  it('a project of 1.0.0: the owner and the pins come from CODEOWNERS and the workflow', async () => {
    const mine = 'a'.repeat(40);
    const s = scene(swap(WF, /(uses: actions\/checkout@)[0-9a-f]{40}/g, `$1${mine}`), older('1.0.0'), manifest((m) => {
      delete m['owner'];
      delete m['pins'];
      delete m['writtenPins'];
    }));
    s.mode({ list: listed(ZFORGE_VERSION, '1.1.0') });
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`o/r: zforge 1.0.0 -> ${ZFORGE_VERSION}\n`);
    // Every version in between, newest first.
    expect(r.out).toContain('  - Old advice of 1.1.0.\n');
    expect(r.out.indexOf(`${ZFORGE_VERSION}:`)).toBeLessThan(r.out.indexOf('1.1.0:'));
    expect(JSON.parse(s.show(BRANCH, MANIFEST))).toMatchObject({ owner: '@octo' });
    expect(s.show(BRANCH, WF)).toContain(`actions/checkout@${mine}`);
    expect(changed(s)).not.toContain('.github/CODEOWNERS');
    // The installer's own options are put in terms a member can run.
    expect(r.err).toContain(`the pinned version of actions/checkout (${mine}) was kept; in a clone: zforge install --target . --pins shipped takes the reviewed ones`);
    expect(s.posted().body).toContain('zforge install --target . --pins shipped takes the reviewed ones');
  });

  it('when the owner cannot be told, prints the question and --owner, and passes --owner on', async () => {
    const s = scene(older('1.0.0'), manifest((m) => delete m['owner']), swap('.github/CODEOWNERS', '/zforge.yaml @octo', '/zforge.yaml @other'));
    refused(s, await update(s), 1, /names more than one owner.*pass --owner/);
    const r = await update(s, ['--owner', '@octo/team']);
    expect(r.code, r.err).toBe(0);
    expect(s.show(BRANCH, '.github/CODEOWNERS')).toContain('/zforge.yaml @octo/team');
  });

  it('with no owner anywhere, says how to give one', async () => {
    const s = scene(older('1.1.0'), manifest((m) => delete m['owner']), (d) => rmSync(join(d, '.github/CODEOWNERS')));
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain('no owner is known (--owner <@you> gives one): no CODEOWNERS written');
    expect(r.err).not.toContain('no --owner given');
  });

  it('already there: says so, and opens nothing', async () => {
    const s = scene();
    const r = await update(s);
    expect(r).toMatchObject({ code: 0, out: `o/r already has zforge ${ZFORGE_VERSION}: there is nothing to update\n`, err: '' });
    expect(s.branches()).toEqual(['main']);
  });

  it('the same version from another build is updated', async () => {
    const s = scene(older(ZFORGE_VERSION));
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`o/r has zforge ${ZFORGE_VERSION}, but its files are not the ones yours writes: they are written again.\n`);
    expect(changed(s)).toEqual([WF, MANIFEST, CLI]);
    expect(s.posted().body).toContain(`This writes the files of zforge \`${ZFORGE_VERSION}\` again.`);
    expect(s.posted().body).not.toContain('Needs your attention');
  });

  it('an open pull request of this version: its address, and nothing is pushed', async () => {
    const s = scene(older('1.1.0'));
    s.mode({ pulls: [{ number: 40, html_url: 'https://github.com/o/r/pull/40' }] });
    const r = await update(s);
    expect(r).toMatchObject({ code: 0, out: `Pull request #40 is already open for zforge ${ZFORGE_VERSION}: https://github.com/o/r/pull/40\nMerge it, or close it and delete its branch to start again.\n` });
    expect(s.calls()).toContain(`pulls?state=open&head=o:${BRANCH}`);
    expect(s.branches()).toEqual(['main']);
  });

  it('the branch without a pull request: refused, with the command that deletes it', async () => {
    const s = scene(older('1.1.0'));
    git(s.origin, 'branch', BRANCH, 'main');
    const r = await update(s);
    expect(r.code).toBe(1);
    expect(r.err).toBe(`the branch ${BRANCH} is already on GitHub, with no open pull request, so nothing was pushed. It is left from an earlier try: delete it with \`gh api -X DELETE repos/o/r/git/refs/heads/${BRANCH}\`, then run this again\n`);
    expect(git(s.origin, 'rev-parse', BRANCH)).toBe(git(s.origin, 'rev-parse', 'main'));
    expect(existsSync(join(s.dir, 'posted.json'))).toBe(false);
  });

  it.each([WF, PRELUDE, CLI])('%s edited by hand: refused with the difference, and --replace overwrites it', async (file) => {
    const s = scene(older('1.1.0'), append(file, '# mine\n'));
    const r = await update(s);
    refused(s, r, 1, /edited by hand/);
    expect(r.out).toContain(`o/r: zforge 1.1.0 -> ${ZFORGE_VERSION}\n`);
    expect(r.err).toContain('-# mine\n');
    expect(r.err).toContain(`--replace ${file}`);
    const ok = await update(s, ['--replace', file]);
    expect(ok.code, ok.err).toBe(0);
    expect(s.show(BRANCH, file)).not.toContain('# mine');
  });

  it('another edited file is left alone, and named', async () => {
    const s = scene(older('1.1.0'), append(SKILL, 'my own line\n'));
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain([
      'Left as they are, because they were edited by hand:',
      `  ${SKILL}`,
      `The pull request does not have the new text of these. To take it: close the pull request, delete its branch (\`gh api -X DELETE repos/o/r/git/refs/heads/${BRANCH}\`), then run \`zforge update --replace <file>\`.`,
    ].join('\n'));
    expect(r.err).not.toContain('--force');
    expect(changed(s)).not.toContain(SKILL);
    expect(s.posted().body).toContain([
      '## Left as they are',
      '',
      'These were edited by hand, so this pull request does not change them:',
      '',
      `- \`${SKILL}\``,
      '',
      `To take the new text of one instead: close this pull request, delete its branch and run \`zforge update --replace <file>\`.`,
    ].join('\n'));
    expect(s.posted().body).not.toContain('--force');
  });

  it('--replace of a file zforge does not write here is wrong use', async () => {
    const s = scene(older('1.1.0'));
    refused(s, await update(s, ['--replace', 'README.md']), 2, /--replace takes one of/);
    refused(s, await update(s, ['--replace', '.claude/nothing.md']), 2, /zforge writes no such file here/);
  });

  it.each([
    ['codeHost.defaultBranch', swap('zforge.yaml', 'defaultBranch: "main"', 'defaultBranch: "trunk"'), /codeHost\.defaultBranch is trunk, but the default branch on GitHub is main/],
    ['a setting this version does not know', append('zforge.yaml', 'oldSetting: 1\n'), /Unrecognized key.*oldSetting.*remove the line of a setting that this version does not know/],
    ['no reviewer', swap('zforge.yaml', 'reviewers: [alice]', 'reviewers: []'), /at least one human reviewer/],
    ['not YAML', append('zforge.yaml', '{{\n'), /zforge\.yaml is not valid YAML/],
  ])('refuses before the push: %s', async (_name, edit, message) => {
    const s = scene(older('1.1.0'), edit);
    const r = await update(s);
    refused(s, r, 1, message);
    expect(r.err.trim().split('\n')).toHaveLength(1);
  });

  it('a project without zforge: says so, with the install line', async () => {
    const s = scene((d) => ['zforge.yaml', '.zforge', WF].forEach((f) => rmSync(join(d, f), { recursive: true })));
    refused(s, await update(s), 1, /^zforge is not installed here: o\/r has no zforge on main; run `zforge setup`\n$/);
  });

  it.each([
    ['a merge conflict in the manifest', append(MANIFEST, '<<<<<<< HEAD\n'), MANIFEST],
    ['no manifest', (d: string) => rmSync(join(d, MANIFEST)), MANIFEST],
    ['no manifest and no zforge.yaml, only .zforge/', (d: string) => ['zforge.yaml', MANIFEST, WF].forEach((f) => rmSync(join(d, f))), MANIFEST],
    ['no manifest and no .zforge/, only the workflow', (d: string) => ['zforge.yaml', '.zforge'].forEach((f) => rmSync(join(d, f), { recursive: true })), MANIFEST],
    ['no zforge.yaml', (d: string) => rmSync(join(d, 'zforge.yaml')), 'zforge.yaml'],
  ])('a damaged install (%s): says how to restore it, and never to install', async (_name, edit, file) => {
    const s = scene(edit);
    const r = await update(s);
    refused(s, r, 1, /is damaged or missing.*, so nothing was changed\. Restore it from git/);
    expect(r.err.startsWith(`${file} on main of o/r is damaged`), r.err).toBe(true);
    expect(r.err).toContain(`git checkout <commit> -- ${file}`);
    expect(r.err).not.toContain('zforge install');
  });

  it('asks for the workflow permission before it clones', async () => {
    const s = scene(older('1.1.0'));
    s.mode({ scopes: 'repo' });
    refused(s, await update(s), 1, /gh auth refresh -s workflow/);
  });

  it('a zforge too old to install says that a newer release is needed', async () => {
    const s = scene(older('1.1.0'));
    const old = join(s.dir, 'third-party.json');
    writeFileSync(old, readFileSync(registry, 'utf8').replace(/"reviewedAt":"[^"]+"/g, '"reviewedAt":"2020-01-01"'));
    refused(s, await update(s, [], { registry: old }), 1, new RegExp(`zforge ${ZFORGE_VERSION} is too old to write the files, a newer release is needed`));
  });

  it('names open changes and going runs; neither stops it', async () => {
    const s = scene(older('1.1.0'));
    const run = { path: WF };
    s.mode({
      open: [pull(1, 'zforge/issue-1'), pull(2, 'zforge/issue-2'), pull(3, 'other')],
      runs: { in_progress: [run, { path: '.github/workflows/ci.yml' }], waiting: [run] },
    });
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain('warning: 1 zforge run is going and 1 waits for an approval: let them finish, and approve or cancel what waits, before you merge the update\n');
    expect(r.out).toContain('Then run `zforge update --open-changes`: 2 zforge changes are open.\n');
    expect(s.posted().body).toContain('- Run `zforge update --open-changes`: 2 zforge changes are open, and each needs the new files on its branch.');
  });

  it('--dry-run lists the files and the text, and opens nothing', async () => {
    const s = scene(older('1.1.0'));
    s.mode({ scopes: 'repo' });
    const r = await update(s, ['--dry-run']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('## Files in this pull request');
    expect(r.out).toContain('--dry-run: nothing was pushed, and no pull request was opened\n');
    expect(r.out).toContain('## Settings your project suggests\n\n- `stack.lintCommand, stack.typeCommand`: ');
    expect(s.branches()).toEqual(['main']);
  });

  const migration: Edit = (d) => {
    mkdirSync(join(d, 'migrations'));
    writeFileSync(join(d, 'migrations', '001_a.sql'), 'a\n');
  };

  it('the pull request and --dry-run carry the settings the project suggests', async () => {
    const s = scene(older('1.1.0'), migration);
    const dry = await update(s, ['--dry-run']);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain('## Settings your project suggests\n\n- ');
    expect(dry.out).toContain('- `numberedFiles`: `migrations/*.sql` hold files');
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    // Line for line, so that it can be copied into zforge.yaml.
    expect(s.posted().body).toContain('\n  ```yaml\n  numberedFiles:\n    - files:\n');
  });

  it('names the lint and type check settings to a project that has none, and changes nothing in zforge.yaml', async () => {
    const s = scene(older('1.1.0'), (d) => writeFileSync(join(d, 'go.mod'), 'module x\n'), (d) => rmSync(join(d, 'package.json'), { force: true }));
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(s.posted().body.match(/`stack\.lintCommand, stack\.typeCommand`/g)).toHaveLength(1);
    expect(s.posted().body).toContain('lintCommand: go vet ./...');
    expect(changed(s)).not.toContain('zforge.yaml');
  });

  it('with nothing found, still says once that the two settings exist', async () => {
    const s = scene(older('1.1.0'));
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(s.posted().body.match(/`stack\.lintCommand, stack\.typeCommand`/g)).toHaveLength(1);
    expect(s.posted().body).toContain('add them under stack in zforge.yaml');
    expect(s.posted().body).not.toContain('```yaml');
  });

  it('a suggestion alone makes no pull request', async () => {
    const s = scene(migration);
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('there is nothing to update');
    expect(s.branches()).toEqual(['main']);
  });

  it('goes on without the change list when it cannot be read', async () => {
    const s = scene(older('1.1.0'));
    s.mode({ noReleases: true });
    const r = await update(s, ['--version', ZFORGE_VERSION]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('What is new could not be read');
    expect(s.posted().body).toContain('The change list could not be read: read `CHANGELOG.md` of zforge before you merge.');
  });

  it("puts the release notes into a block that they cannot leave, without control characters", async () => {
    const s = scene(older('1.1.0'));
    s.mode({ list: [{ tag_name: `v${ZFORGE_VERSION}`, body: '- a ``` fence\u001b[31m @someone\n', draft: false, prerelease: false }] });
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(r.out).not.toContain('\u001b');
    expect(s.posted().body).toContain(`\`\`\`\`text\n${ZFORGE_VERSION}:\n- a \`\`\` fence[31m @someone\n\`\`\`\``);
  });
});

/** A second commit on the default branch: what happened after the install. */
function later(s: Scene, edit: Edit): void {
  git(s.origin, 'config', 'uploadpack.allowFilter', 'true');
  edit(s.work);
  git(s.work, 'commit', '-qam', 'later');
  git(s.work, 'push', '-q', s.origin, 'main');
}
/** An install whose workflow, prelude and tool differ from the new ones in far more than 60 lines, as 1.0.0's do. */
const muchOlder: Edit = (d) => {
  const old = Array.from({ length: 100 }, (_, i) => `# old line ${i}\n`).join('');
  writeFileSync(join(d, CLI), `// zforge 1.0.0\n${old}`);
  writeFileSync(join(d, WF), `${old}${read(d, WF)}`);
  writeFileSync(join(d, PRELUDE), `${old}${read(d, PRELUDE)}`);
  manifest((m) => {
    m['zforgeVersion'] = '1.0.0';
    m['cliSha256'] = sha256(read(d, CLI));
    for (const f of [WF, PRELUDE]) m['files'][f] = sha256(read(d, f));
  })(d);
};
/** The pull request's body without its code blocks and spans, where GitHub acts on no word. */
const outsideCode = (body: string): string => body.replace(/^(`{3,}).*?^\1$/gms, '').replace(/(`+)(?:(?!\1).)+?\1/g, '');

describe('zforge update: review fixes', () => {
  it('no release note is in the commit, and none stands outside a code block', async () => {
    const s = scene(older('1.1.0'));
    s.mode({ list: [{ tag_name: `v${ZFORGE_VERSION}`, body: '- Fixes #12 and closes o/r#3, @octo [skip ci]\n\n### Needs your attention\n\n- [skip ci] Fixes #12\n', draft: false, prerelease: false }] });
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(git(s.origin, 'log', '-1', '--format=%B', BRANCH)).toBe(`zforge: update to ${ZFORGE_VERSION}\n\n\`zforge update\` wrote this. Before you merge, read "Needs your attention" for ${ZFORGE_VERSION} in CHANGELOG.md of zforge.\n`);
    expect(s.posted().body).toContain('Fixes #12');
    expect(`${s.posted().title}\n${outsideCode(s.posted().body)}`).not.toMatch(/skip ci|fixes #|closes|@octo/i);
  });

  it('shows the member\'s own edits of a file, against the version zforge wrote', async () => {
    const s = scene(muchOlder);
    later(s, (d) => [WF, PRELUDE, CLI].forEach((f) => append(f, `# my own step in ${f}\n`)(d)));
    const r = await update(s);
    refused(s, r, 1, /edited by hand/);
    for (const f of [WF, PRELUDE, CLI]) expect(r.err).toContain(`${f}: your edits since zforge wrote it ("+" is yours):\n`);
    for (const f of [WF, PRELUDE, CLI]) expect(r.err).toContain(`\n+# my own step in ${f}\n`);
    expect(r.err).not.toContain('-# old line');
    expect(r.err).not.toContain('more lines');
    const ok = await update(s, [WF, PRELUDE, CLI].flatMap((f) => ['--replace', f]));
    expect(ok.code, ok.err).toBe(0);
  });

  it('when that version is not in the history, says so and shows every line that would be lost first', async () => {
    const s = scene(muchOlder, append(PRELUDE, '# my own step\n'));
    const r = await update(s);
    refused(s, r, 1, /edited by hand/);
    const lines = r.err.split('\n').slice(1);
    expect(lines[0]).toBe(`${PRELUDE}: the file as zforge wrote it is not in the history, so every "-" line would be lost, and some may be old lines of the zforge:`);
    expect(lines[1]).toBe('-# old line 0');
    expect(r.err).toContain('\n-# my own step\n');
  });

  /** `.claude/skills` made a link to `.agents/skills` after the install. */
  const linked: Edit = (d) => {
    mkdirSync(join(d, '.agents'), { recursive: true });
    renameSync(join(d, '.claude/skills'), join(d, '.agents/skills'));
    symlinkSync('../.agents/skills', join(d, '.claude/skills'));
  };

  it('a file that is reached through a link is not one zforge no longer writes', async () => {
    const s = scene(older('1.1.0'), linked);
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(s.posted().body).not.toContain('no longer writes');
  });

  it('an edited file that is reached through a link is not called the client\'s own', async () => {
    const s = scene(older('1.1.0'), append(SKILL, 'mine\n'), linked);
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('Left as they are, because they were edited by hand:\n  .agents/skills/zforge-intake/SKILL.md\n');
    expect(r.out).not.toContain('Your own files');
    expect(s.posted().body).not.toContain('no longer writes');
  });

  it.each([['the commits', '--depth=2147483647'], ['the versions of the file', 'origin']])('says that the history could not be read when the fetch of %s fails', async (_what, arg) => {
    const s = scene(muchOlder);
    later(s, append(PRELUDE, '# my own step\n'));
    const run: FullRunner = async (cmd, args, env) => {
      const at = args.indexOf('--filter=blob:none');
      if (cmd === 'git' && at >= 0 && args[at + 1] === arg) return { exitCode: 128, stdout: '', stderr: 'fatal: no network' };
      return fullRunner(cmd, args, env);
    };
    let err = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((x) => ((err += String(x)), true));
    expect(await memberMain(['update'], { cwd: s.work, host: pathToFileURL(join(s.dir, 'github')).href, cli, registry, settingsRun: run })).toBe(1);
    expect(err).toContain(`${PRELUDE}: the file as zforge wrote it could not be read from the history, so every "-" line would be lost`);
    expect(err).not.toContain('is not in the history');
  });

  it('says that it reads the history before it does, and every fetch of it signs in', async () => {
    const s = scene(older('1.1.0'));
    later(s, (d) => [WF, PRELUDE].forEach((f) => append(f, '# mine\n')(d)));
    let err = '';
    const fetches: { args: string[]; said: string }[] = [];
    const run: FullRunner = async (cmd, args, env) => {
      if (cmd === 'git' && args.includes('fetch')) fetches.push({ args, said: err });
      return fullRunner(cmd, args, env);
    };
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((x) => ((err += String(x)), true));
    expect(await memberMain(['update'], { cwd: s.work, host: pathToFileURL(join(s.dir, 'github')).href, cli, registry, settingsRun: run })).toBe(1);
    const line = 'Reading the history of the default branch, to show your edits (a long history takes a while)...\n';
    expect(err.split(line)).toHaveLength(2);
    expect(fetches).toHaveLength(4);
    for (const f of fetches) {
      expect(f.said.startsWith(line)).toBe(true);
      expect(f.args.join(' ')).toContain(signIn().join(' '));
    }
  });

  it('advises --replace for every edited file at once', async () => {
    const s = scene(older('1.1.0'), append(WF, '# mine\n'), append(PRELUDE, '# mine\n'));
    const r = await update(s, ['--replace', WF]);
    refused(s, r, 1, /edited by hand/);
    expect(r.err).toContain(`run again with --replace ${WF} --replace ${PRELUDE}\n`);
  });

  const FORM = '.github/ISSUE_TEMPLATE/zforge-change.yml';
  it('a file of the client at a path zforge now writes is named as theirs, and left alone', async () => {
    const s = scene(older('1.1.0'), manifest((m) => delete m['files'][FORM]), (d) => writeFileSync(join(d, FORM), 'name: ours\n'));
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`Your own files, left alone; zforge has files of these names:\n  ${FORM}\n`);
    expect(s.posted().body).toContain(`## Your own files\n\nzforge now has files of these names. Yours are left alone:\n\n- \`${FORM}\``);
    expect(`${r.out}${r.err}${s.posted().body}`).not.toMatch(/edited by hand|--replace|--force/);
    expect(changed(s)).not.toContain(FORM);
  });

  it('names the files this version no longer writes, and keeps them', async () => {
    const gone = '.claude/skills/zforge-old/SKILL.md';
    const s = scene(older('1.1.0'), (d) => {
      mkdirSync(join(d, gone, '..'), { recursive: true });
      writeFileSync(join(d, gone), 'old\n');
    }, manifest((m) => (m['files'][gone] = sha256('old\n'))));
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(s.posted().body).toContain(`## Files zforge no longer writes\n\nThey are still in your project. Delete them if you do not need them:\n\n- \`${gone}\``);
    expect(s.show(BRANCH, gone)).toBe('old');
  });

  it.each(['.claude/settings.json', MANIFEST])('--replace %s, which zforge writes anyway, is wrong use', async (file) => {
    const s = scene(older('1.1.0'));
    refused(s, await update(s, ['--replace', file]), 2, /zforge always writes or merges this file, so --replace does nothing for it/);
  });

  it('cuts long release notes, and says where the rest is', async () => {
    const s = scene(older('1.1.0'));
    s.mode({ list: [{ tag_name: `v${ZFORGE_VERSION}`, body: `- ${'x'.repeat(90_000)}\n\n### Needs your attention\n\n- ${'y'.repeat(90_000)}\n`, draft: false, prerelease: false }] });
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(s.posted().body.length).toBeLessThan(20_000);
    expect(s.posted().body.split('...\nThe rest is in CHANGELOG.md of zforge.\n```')).toHaveLength(3);
  });

  it('names another open update pull request', async () => {
    const s = scene(older('1.1.0'));
    s.mode({ open: [pull(7, 'zforge-update/1.2.1')] });
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    const note = 'pull request #7 (zforge-update/1.2.1) is also an open update of the same files: merge only one, and close the other';
    expect(r.err).toContain(`warning: ${note}\n`);
    expect(s.posted().body).toContain(note);
  });

  it('a pull request from a fork is neither another update nor an open change', async () => {
    const s = scene(older('1.1.0'));
    s.mode({ open: [pull(8, 'zforge-update/9.9.9', 'me/r'), pull(9, 'zforge/x', 'me/r')] });
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(r.err).not.toContain('open update');
    expect(s.posted().body).not.toContain('open update');
    expect(r.out).not.toContain('--open-changes');
  });

  it('pull requests that cannot be read are not taken for none', async () => {
    const s = scene(older('1.1.0'));
    s.mode({ noHeadPulls: true });
    refused(s, await update(s), 1, /could not read the pull requests of o\/r/);
    s.mode({ noPulls: true });
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(s.posted().body).toContain('Run `zforge update --open-changes`: If zforge changes are open.');
  });

  it('does not write through, or read, a zforge.yaml that is a link', async () => {
    const s = scene(older('1.1.0'));
    const elsewhere = join(s.dir, 'elsewhere.yaml');
    const run: FullRunner = async (cmd, args, env) => {
      const r = await fullRunner(cmd, args, env);
      if (cmd === 'git' && args.includes('rev-parse') && args.includes('HEAD')) {
        const file = join(args[1]!, 'zforge.yaml');
        writeFileSync(elsewhere, readFileSync(file));
        rmSync(file);
        symlinkSync(elsewhere, file);
      }
      return r;
    };
    let err = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((x) => ((err += String(x)), true));
    expect(await memberMain(['update'], { cwd: s.work, host: pathToFileURL(join(s.dir, 'github')).href, cli, registry, settingsRun: run })).toBe(1);
    expect(err).toBe('zforge.yaml is a link, which is not followed\n');
    expect(s.branches()).toEqual(['main']);
  });

  it('counts a queued run as going', async () => {
    const s = scene(older('1.1.0'));
    s.mode({ runs: { queued: [{ path: WF }] } });
    const r = await update(s);
    expect(r.err).toContain('warning: 1 zforge run is going: let them finish');
  });

  it('masks a password of an install warning in the pull request', async () => {
    const s = scene(older('1.1.0'), swap('zforge.yaml', 'advisor:\n  enabled: true\n', 'advisor:\n  enabled: true\n  model: claude-opus-5-6\n'), (d) => {
      const file = '.claude/settings.json';
      writeFileSync(join(d, file), JSON.stringify({ ...JSON.parse(read(d, file)), advisorModel: 'https://me:hunter2secret@example.com' }));
    });
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(s.posted().body).toContain('advisorModel changed from');
    expect(s.posted().body).not.toContain('hunter2secret');
  });

  it('says the change list once when the default branch moved', async () => {
    const s = scene(older('1.1.0'));
    let moves = 1;
    const run: FullRunner = async (cmd, args, env) => {
      if (cmd === 'git' && args.includes('clone') && moves-- > 0) {
        writeFileSync(join(s.work, 'moved'), 'x');
        git(s.work, 'add', 'moved');
        git(s.work, 'commit', '-qm', 'moved');
        git(s.work, 'push', '-q', s.origin, 'main');
      }
      return fullRunner(cmd, args, env);
    };
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((x) => ((out += String(x)), true));
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await memberMain(['update'], { cwd: s.work, host: pathToFileURL(join(s.dir, 'github')).href, cli, registry, settingsRun: run })).toBe(0);
    expect(out.split('What is new:')).toHaveLength(2);
  });
});

const HINT = '(`zforge update` refreshes an entry only when it is still as the last install recorded it, with no comment at its date: review these again and set their reviewedAt)';

describe('zforge update, 180 days after the install', () => {
  afterEach(() => vi.useRealTimers());
  /** The clock 200 days on, and the registry of a release reviewed then. */
  function aged(): string {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 200 * 86_400_000);
    return freshRegistry(root, 'later-third-party.json');
  }

  it('refreshes the entries the installer wrote and nobody changed, keeping comments', async () => {
    const s = scene(older('1.1.0'), swap('zforge.yaml', /(  - name: zod\n)/, '  # our note\n$1'));
    const before = s.show('main', 'zforge.yaml');
    const later = aged();
    const r = await update(s, [], { registry: later });
    expect(r.code, r.err).toBe(0);
    const day = new Date().toISOString().slice(0, 10);
    expect(s.show(BRANCH, 'zforge.yaml')).toBe(before.replace(/reviewedAt: .*/g, `reviewedAt: ${day}`));
    expect(s.show(BRANCH, 'zforge.yaml')).toContain('  # our note\n');
    expect(changed(s)).toContain('zforge.yaml');
    const versions = (JSON.parse(readFileSync(later, 'utf8')) as { name: string; version: string }[]).filter((e) => ['zod', 'yaml', 'picomatch'].includes(e.name)).map((e) => `\`${e.name}@${e.version}\``);
    expect(s.posted().body).toContain(`\`zforge.yaml\` had these dependency entries as the last install recorded them, with no comment at the date. They now have this release's version and review date: ${versions.join(', ')}.`);
  });

  it('refreshes a new version too, whose address names it', async () => {
    const s = scene(older('1.1.0'));
    const later = aged();
    writeFileSync(later, readFileSync(later, 'utf8').replace(/4\.6\.7/g, '4.7.0'));
    const r = await update(s, [], { registry: later });
    expect(r.code, r.err).toBe(0);
    expect(s.show(BRANCH, 'zforge.yaml')).toContain('version: 4.7.0');
    expect(s.show(BRANCH, 'zforge.yaml')).toContain('source: https://www.npmjs.com/package/zod/v/4.7.0');
  });

  it.each([
    ['a changed entry', swap('zforge.yaml', 'license: MIT', 'license: Apache-2.0'), /zod@4\.6\.7: reviewedAt is older than 180 days/],
    ['an entry the client added', swap('zforge.yaml', 'thirdParty:\n', 'thirdParty:\n  - name: leftpad\n    version: 1.0.0\n    license: MIT\n    reviewedAt: 2026-01-01\n    source: https://example.com/leftpad\n'), /leftpad@1\.0\.0: reviewedAt is older than 180 days/],
  ])('never touches %s, and names it with what to do', async (_name, edit, message) => {
    const s = scene(older('1.1.0'), edit);
    const r = await update(s, [], { registry: aged() });
    refused(s, r, 1, message);
    expect(r.err).toContain(HINT);
    expect(r.err).not.toContain('yaml@');
  });

  /** The date the install of the template wrote for zod, and the line that holds it. */
  const zod = (): { day: string; line: string } => {
    const day = /name: zod\n(?:.*\n)*?\s*reviewedAt: "?([\d-]+)/.exec(read(template, 'zforge.yaml'))![1]!;
    return { day, line: /name: zod\n(?:.*\n)*?(\s*reviewedAt: .*)\n/.exec(read(template, 'zforge.yaml'))![1]! };
  };
  const zodIs = (change: (entry: string) => string): Edit => (d) => swap('zforge.yaml', /  - name: zod\n(    .*\n){4}/, change(/  - name: zod\n(    .*\n){4}/.exec(read(d, 'zforge.yaml'))![0]))(d);

  it.each<[string, () => Edit, RegExp]>([
    ['the version and address a person changed', () => zodIs((e) => e.replaceAll('4.6.7', '3.25.0')), /zod@3\.25\.0: reviewedAt is older/],
    ['a date a person set, with their note', () => zodIs((e) => e.replace(/reviewedAt: .*/, 'reviewedAt: 2026-01-01 # reviewed by Bob')), /zod@4\.6\.7: reviewedAt is older/],
    ['a comment on the date', () => zodIs((e) => e.replace(/reviewedAt: .*/, '$& # reviewed by Bob')), /zod@4\.6\.7: reviewedAt is older/],
    ['a comment directly above the date', () => zodIs((e) => e.replace(/( *)reviewedAt:/, '$1# reviewed by Bob\n$&')), /zod@4\.6\.7: reviewedAt is older/],
    ['an install that recorded no list', () => manifest((m) => delete m['thirdParty']), /zod@4\.6\.7: reviewedAt is older/],
    ['an install that recorded no date', () => manifest((m) => m['thirdParty'].forEach((e: Record<string, unknown>) => delete e['reviewedAt'])), /zod@4\.6\.7: reviewedAt is older/],
    ['a release with another address for it', () => () => {}, /zod@4\.6\.7: reviewedAt is older/],
    ['a release with another licence for it', () => () => {}, /zod@4\.6\.7: reviewedAt is older/],
  ])('does not refresh: %s', async (name, edit, message) => {
    const s = scene(older('1.1.0'), edit());
    const later = aged();
    if (name.startsWith('a release')) {
      const list = JSON.parse(readFileSync(later, 'utf8')) as { name: string; license: string; source: string }[];
      const e = list.find((x) => x.name === 'zod')!;
      if (name.includes('address')) e.source = 'https://example.com/zod';
      else e.license = 'Apache-2.0';
      writeFileSync(later, JSON.stringify(list));
    }
    const r = await update(s, [], { registry: later });
    refused(s, r, 1, message);
    expect(r.err).toContain(HINT);
  });

  it('leaves an entry of the client beside the installed one alone, with no duplicate', async () => {
    const s = scene(older('1.1.0'), swap('zforge.yaml', 'thirdParty:\n', `thirdParty:\n  - name: zod\n    version: 3.25.0\n    license: MIT\n    reviewedAt: ${zod().day}\n    source: https://www.npmjs.com/package/zod/v/3.25.0\n`));
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(changed(s)).not.toContain('zforge.yaml');
  });
});

describe('zforge update and another version', () => {
  const RECORDER = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.RECORD, JSON.stringify({ argv: process.argv.slice(2), handedOver: process.env.ZFORGE_HANDED_OVER ?? null }));
`;
  let tarball: Buffer;
  beforeAll(() => {
    const dir = mkdtempSync(join(root, 'p-'));
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'zenith-forge', version: NEXT, type: 'module', files: ['dist'] }));
    writeFileSync(join(dir, 'dist', 'zforge-member.mjs'), RECORDER);
    expect(spawnSync('npm', ['pack', '--ignore-scripts', '--pack-destination', dir], { cwd: dir }).status).toBe(0);
    tarball = readFileSync(join(dir, `zenith-forge-${NEXT}.tgz`));
  });

  /** A project on 1.1.0, and NEXT released. */
  function released(): Scene & { record: () => { argv: string[]; handedOver: string } | undefined } {
    const s = scene(older('1.1.0'));
    s.mode({ list: listed(NEXT, ZFORGE_VERSION, '1.1.0') });
    const at = join(s.dir, 'releases', `v${NEXT}`);
    mkdirSync(at, { recursive: true });
    const name = `zenith-forge-${NEXT}.tgz`;
    writeFileSync(join(at, name), tarball);
    writeFileSync(join(at, `${name}.sha256`), `${createHash('sha256').update(tarball).digest('hex')}  ${name}\n`);
    const record = join(s.dir, 'record');
    process.env['RECORD'] = record;
    return { ...s, record: () => (existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')) as { argv: string[]; handedOver: string } : undefined) };
  }

  it('shows what is new, asks, and lets that release do the update', async () => {
    const s = released();
    const r = await update(s, ['--repo', 'o/r', '--allow-older', '--replace', PRELUDE, '--owner=@a'], { ask: true });
    expect(r.code, r.err).toBe(0);
    expect(r.asked).toEqual([`Download and use zforge ${NEXT}? [y/N] `]);
    expect(r.out).toContain(`o/r: zforge 1.1.0 -> ${NEXT}\n`);
    expect(r.out).toContain('  - Something newer.\n');
    expect(r.out).toContain('  - Read about the newer thing.\n');
    expect(r.out).toContain('  - Let zforge runs that are going finish before you merge.\n');
    expect(r.out).toContain(`Zforge ${NEXT} does this update itself (yours is ${ZFORGE_VERSION}). It is downloaded, checked, and then runs on this computer with your GitHub login.\n`);
    expect(s.record()).toEqual({ argv: ['update', '--repo', 'o/r', '--allow-older', '--replace', PRELUDE, '--owner=@a', '--version', NEXT], handedOver: '1' });
    expect(s.branches()).toEqual(['main']);
  });

  it('--yes answers the question; a --version that was given is passed on once', async () => {
    const s = released();
    const r = await update(s, ['--yes', `--version=${NEXT}`]);
    expect(r.code, r.err).toBe(0);
    expect(r.asked).toEqual([]);
    expect(s.record()?.argv).toEqual(['update', '--yes', '--version', NEXT]);
  });

  it('no: nothing is downloaded', async () => {
    const s = released();
    const r = await update(s, [], { ask: false });
    refused(s, { ...r, err: r.out }, 1, /Nothing was downloaded or changed\.\n$/);
    expect(s.calls()).not.toContain('release download');
    expect(s.record()).toBeUndefined();
  });

  it('without a terminal and without --yes: exit 2, and names --yes', async () => {
    const s = released();
    refused(s, await update(s), 2, /there is no terminal to ask on: add --yes to download and use zforge/);
    expect(s.calls()).not.toContain('release download');
  });

  it('started for that version already, it does not say the change list again and hands over to nothing', async () => {
    const s = scene(older('1.1.0'));
    process.env['ZFORGE_HANDED_OVER'] = '1';
    const r = await update(s, ['--version', ZFORGE_VERSION]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).not.toContain('What is new');
    expect(s.posted().body).toContain('## What is new');
  });

  it('a project that already has the target version: says so, and asks for no download', async () => {
    const s = released();
    manifest((m) => (m['zforgeVersion'] = NEXT))(s.work);
    git(s.work, 'commit', '-qam', 'newer');
    git(s.work, 'push', '-q', s.origin, 'main');
    for (const args of [[], ['--version', NEXT, '--yes'], ['--dry-run']]) {
      const r = await update(s, args);
      expect(r).toMatchObject({ code: 0, out: `o/r already has zforge ${NEXT}: there is nothing to update\n`, err: '', asked: [] });
    }
    expect(s.calls()).not.toContain('release download');
    expect(s.record()).toBeUndefined();
    expect(s.branches()).toEqual(['main']);
  });

  it.each([['--replace', PRELUDE], ['--owner', '@me']])('a project newer than yours is not "nothing to update" with %s: that release does it', async (option, value) => {
    const s = released();
    manifest((m) => (m['zforgeVersion'] = NEXT))(s.work);
    git(s.work, 'commit', '-qam', 'newer');
    git(s.work, 'push', '-q', s.origin, 'main');
    const r = await update(s, [option, value, '--yes']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).not.toContain('nothing to update');
    expect(s.record()?.argv).toEqual(['update', option, value, '--yes', '--version', NEXT]);
  });

  it('refuses a --version with a leading zero', async () => {
    const s = scene();
    refused(s, await update(s, ['--version', '01.2.0']), 2, /--version takes a version such as/);
  });

  it('reads the project again once when the default branch moved', async () => {
    const s = scene(older('1.1.0'));
    let moves = 1;
    const run: FullRunner = async (cmd, args, env) => {
      if (cmd === 'git' && args.includes('clone') && moves-- > 0) {
        writeFileSync(join(s.work, 'moved'), 'x');
        git(s.work, 'add', 'moved');
        git(s.work, 'commit', '-qm', 'moved');
        git(s.work, 'push', '-q', s.origin, 'main');
      }
      return fullRunner(cmd, args, env);
    };
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await memberMain(['update'], { cwd: s.work, host: pathToFileURL(join(s.dir, 'github')).href, cli, registry, settingsRun: run })).toBe(0);
    expect(git(s.origin, 'rev-parse', `${BRANCH}^`)).toBe(git(s.origin, 'rev-parse', 'main'));
  });

  const newer = manifest((m) => (m['zforgeVersion'] = '2.10.0'));

  it('a project that is newer than the target is refused; --allow-older goes back', async () => {
    const s = scene(older('1.1.0'), newer);
    refused(s, await update(s, ['--version', ZFORGE_VERSION]), 1, new RegExp(`o/r has zforge 2\\.10\\.0, which is newer than ${ZFORGE_VERSION}, so nothing was changed: add --allow-older`));
    const r = await update(s, ['--version', ZFORGE_VERSION, '--allow-older']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`o/r: zforge 2.10.0 -> ${ZFORGE_VERSION} (an older version)\n`);
    expect(s.posted().body).toContain(`**This goes back to an older version of zforge.**`);
  });

  it('without --version, a project that is newer than the newest release: says which is which', async () => {
    const s = scene(older('1.1.0'), newer);
    s.mode({ list: listed(ZFORGE_VERSION) });
    refused(s, await update(s), 1, new RegExp(`the newest release is ${ZFORGE_VERSION}, and o/r already has the newer 2\\.10\\.0, so nothing was changed: add --allow-older to go back to ${ZFORGE_VERSION}`));
  });

  it('never goes below 2.0.0, the oldest release there is', async () => {
    const s = scene(older('1.1.0'));
    refused(s, await update(s, ['--version', '1.4.0']), 1, /there is no zforge 1\.4\.0: the oldest you can update to is 2\.0\.0\n$/);
    expect(s.calls()).not.toContain('release download');
    s.mode({ list: listed('1.1.0') });
    refused(s, await update(s), 1, new RegExp(`the newest release is 1\\.1\\.0, and the oldest you can update to is 2\\.0\\.0: to use yours, run \`zforge update --version ${ZFORGE_VERSION}\``));
    expect(s.calls()).not.toContain('release download');
    const over = scene(older('1.1.0'), newer);
    refused(over, await update(over, ['--version', '1.4.0', '--allow-older']), 1, /there is no zforge 1\.4\.0: the oldest you can update to is 2\.0\.0\n$/);
    expect(over.calls()).not.toContain('release download');
  });

  it.each(['1.2', 'v1.2.0', 'latest'])('refuses --version %s', async (v) => {
    const s = scene();
    refused(s, await update(s, ['--version', v]), 2, /--version takes a version such as \d+\.\d+\.\d+/);
  });

  it('without any release, a newer version of yours is used, with no question of a download', async () => {
    const s = scene(older('1.1.0'));
    s.mode({ list: [] });
    const r = await update(s);
    expect(r, r.err).toMatchObject({ code: 0, asked: [] });
    expect(r.out.split('\n')[0]).toBe(`iAveshh/zenith-forge has no release yet: yours (${ZFORGE_VERSION}) is newer than the project's, so it is used.`);
    expect(r.out).toContain('Opened pull request #40');
    expect(s.calls()).not.toContain('release download');
  });

  it.each([
    ['the same', (): Edit[] => [], `to write the files of yours again, add \`--version ${ZFORGE_VERSION}\` to this command`],
    ['newer', (): Edit[] => [manifest((m) => { m['zforgeVersion'] = '99.0.0'; })], 'update your checkout of zforge, run `npm run bundle` there, then run `node <zforge folder>/dist/zforge-member.mjs update` here'],
  ])('without any release, a project of %s version: says so, and what to do', async (_name, edits, todo) => {
    const s = scene(...edits());
    s.mode({ list: [] });
    const r = await update(s);
    refused(s, r, 1, /has no release yet/);
    expect(r.err).toContain(todo);
  });

  it('--replace of a file that the new version no longer writes is left out, with a warning', async () => {
    const gone = '.claude/skills/zforge-old/SKILL.md';
    const s = scene(older('1.1.0'), (d) => {
      mkdirSync(join(d, '.claude/skills/zforge-old'), { recursive: true });
      writeFileSync(join(d, gone), 'mine\n');
      manifest((m) => { m['files'][gone] = sha256('as installed\n'); })(d);
    });
    const r = await update(s, ['--replace', gone]);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain(`warning: ${gone}: zforge no longer writes this file, so --replace does nothing for it\n`);
    expect(changed(s)).not.toContain(gone);
  });

  it('an option it does not know is wrong use', async () => {
    const s = scene();
    refused(s, await update(s, ['--force']), 2, /usage: zforge update/);
    refused(s, await update(s, ['now']), 2, /usage: zforge update/);
  });
});

describe('whatIsNew', () => {
  it('splits each version into the news and what needs attention', () => {
    expect(whatIsNew([
      { version: '1.3.0', notes: '- c\r\n\r\n### Needs your attention\r\n\r\n- d\r\n' },
      { version: '1.2.1', notes: '- only news\n' },
      { version: '1.2.0', notes: '- a\n\n### Needs your attention\n\n- b\n' },
    ])).toEqual({ news: '1.3.0:\n- c\n\n1.2.1:\n- only news\n\n1.2.0:\n- a', attention: '1.3.0:\n- d\n\n1.2.0:\n- b' });
    expect(whatIsNew([])).toEqual({ news: '', attention: '' });
  });
});

/** The JSON object on the last line of a preview. */
const previewOf = (out: string): Preview => (JSON.parse(out.trimEnd().split('\n').at(-1)!) as { preview: Preview }).preview;

describe('zforge update --preview and --expect', () => {
  const MOVED = /this is not what was previewed: the project changed since then\. Preview it again\n$/;
  const open = async (s: Scene): Promise<string> => {
    const r = await update(s, ['--preview']);
    expect(r.code, r.err).toBe(0);
    return previewOf(r.out).digest;
  };

  it('a preview is the dry run with one more line, and pushes nothing', async () => {
    const s = scene(older('1.1.0'));
    s.mode({ scopes: 'repo' });
    const dry = await update(s, ['--dry-run']);
    const r = await update(s, ['--preview']);
    expect(r.code, r.err).toBe(0);
    expect(r.out.startsWith(`${dry.out}{"preview":{`)).toBe(true);
    expect(r.out.slice(dry.out.length).split('\n')).toHaveLength(2);
    expect(previewOf(r.out)).toEqual({
      digest: expect.stringMatching(/^[0-9a-f]{64}$/), repo: 'o/r', title: `zforge: update to ${ZFORGE_VERSION}`,
      changes: [{ name: 'zforge', old: '1.1.0', new: ZFORGE_VERSION }], lowers: [], reach: [],
    });
    expect(s.branches()).toEqual(['main']);
    expect(existsSync(join(s.dir, 'posted.json'))).toBe(false);
  });

  it('--expect with the digest of the preview, also of another day, opens that pull request', async () => {
    const s = scene(older('1.1.0'));
    const digest = await open(s);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3 * 86_400_000 });
    try {
      expect(await open(s)).toBe(digest);
      const r = await update(s, ['--expect', digest]);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain('Opened pull request #40');
      expect(r.out).not.toContain('"preview"');
    } finally {
      vi.useRealTimers();
    }
    expect(s.branches().sort()).toEqual(['main', BRANCH]);
  });

  it.each([
    ['one more commit', (s: Scene) => writeFileSync(join(s.work, 'more'), 'x')],
    ['another file mode', (s: Scene) => chmodSync(join(s.work, 'zforge.yaml'), 0o755)],
  ])('a default branch with %s is refused, and nothing is pushed', async (_, change) => {
    const s = scene(older('1.1.0'));
    const digest = await open(s);
    change(s);
    git(s.work, 'add', '-A');
    git(s.work, 'commit', '-qm', 'moved');
    git(s.work, 'push', '-q', s.origin, 'main');
    refused(s, await update(s, ['--expect', digest]), 1, MOVED);
  });

  it('--expect with the pull request open already gives the answer of today', async () => {
    const s = scene(older('1.1.0'));
    s.mode({ pulls: [{ number: 9, html_url: 'https://github.com/o/r/pull/9' }] });
    const r = await update(s, ['--expect', 'a'.repeat(64)]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('Pull request #9 is already open');
    expect(s.branches()).toEqual(['main']);
  });

  it('--preview with the pull request open already says so and prints no preview; --dry-run does not ask', async () => {
    const s = scene(older('1.1.0'));
    s.mode({ pulls: [{ number: 9, html_url: 'https://github.com/o/r/pull/9' }] });
    const r = await update(s, ['--preview']);
    expect(r).toMatchObject({ code: 0, out: `Pull request #9 is already open for zforge ${ZFORGE_VERSION}: https://github.com/o/r/pull/9\nMerge it, or close it and delete its branch to start again.\n` });
    const dry = await update(s, ['--dry-run']);
    expect(dry.out).toContain('--dry-run: nothing was pushed, and no pull request was opened\n');
    expect(s.branches()).toEqual(['main']);
  });

  it('with nothing to update there is no preview line', async () => {
    const r = await update(scene(), ['--preview']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('there is nothing to update');
    expect(r.out).not.toContain('"preview"');
  });

  it.each([
    [['--expect', 'abc']],
    [['--preview', '--expect', 'a'.repeat(64)]],
  ])('%j is wrong use', async (args) => {
    const s = scene(older('1.1.0'));
    refused(s, await update(s, args), 2, /--expect|--preview/);
    expect(s.calls()).toBe('');
  });

  it.each(['', '1'])('a release that is not yours does not get downloaded (ZFORGE_HANDED_OVER=%j)', async (handed) => {
    const s = scene(older('1.1.0'));
    s.mode({ list: listed(NEXT, ZFORGE_VERSION, '1.1.0') });
    process.env['ZFORGE_HANDED_OVER'] = handed;
    for (const args of [['--preview'], ['--expect', 'a'.repeat(64)], ['--preview', '--version', NEXT, '--yes']]) {
      const r = await update(s, args);
      refused(s, r, 1, new RegExp(`^zforge ${NEXT.replaceAll('.', '\\.')} does this update: run \`zforge update\` yourself\\n$`));
      expect(r.asked).toEqual([]);
    }
    expect(s.calls()).not.toContain('release download');
  });
});

describe('needWorkflowScope', () => {
  const answering = (header: string) => async () => ({ stdout: `HTTP/2.0 200 OK\r\n${header}Date: now\r\n\r\n{}`, stderr: '', exitCode: 0 });

  it('lets the push tell when the list of scopes is empty or not there', async () => {
    for (const header of ['X-Oauth-Scopes: \r\n', 'X-Oauth-Scopes:\r\n', '']) await expect(needWorkflowScope(answering(header))).resolves.toBeUndefined();
  });

  it('refuses a list of scopes without workflow', async () => {
    await expect(needWorkflowScope(answering('X-Oauth-Scopes: repo, read:org\r\n'))).rejects.toThrow(WORKFLOW_ADVICE);
  });
});

describe('zforge update and the alerts workflow', () => {
  const ALERTS_WF = '.github/workflows/zforge-alerts.yml';
  const BLOCK = '\nalerts:\n  source: sentry\n  url: https://sentry.io\n  organization: acme\n  project: shop\n';
  /** A project that has the workflow, as an install with `alerts` left it. */
  const alerts: Edit = (d) => {
    append('zforge.yaml', BLOCK)(d);
    installZforge({ target: d, harness: 'claude-code', client: 'acme', cliPath: cli, registryPath: registry, defaultBranch: 'main' });
  };
  const files = (s: Scene): string[] => git(s.origin, 'diff', '--name-status', 'main', BRANCH).split('\n');

  it('brings the file along in its pull request', async () => {
    const s = scene(older('1.1.0'), append('zforge.yaml', BLOCK));
    const r = await update(s);
    expect(r.code, r.err).toBe(0);
    expect(files(s)).toContain(`A\t${ALERTS_WF}`);
    expect(s.posted().body).toContain(`- \`${ALERTS_WF}\``);
  });

  it('brings its deletion, and --preview with --expect covers it', async () => {
    const s = scene(alerts, swap('zforge.yaml', BLOCK, ''));
    const preview = await update(s, ['--preview']);
    expect(preview.code, preview.err).toBe(0);
    const r = await update(s, ['--expect', previewOf(preview.out).digest]);
    expect(r.code, r.err).toBe(0);
    expect(files(s)).toContain(`D\t${ALERTS_WF}`);
    expect(s.posted().body).toContain(`- \`${ALERTS_WF}\` (deleted)`);
  });

  it('takes --replace for an edited file that goes', async () => {
    const s = scene(alerts, swap('zforge.yaml', BLOCK, ''), append(ALERTS_WF, '# mine\n'));
    const r = await update(s, ['--replace', ALERTS_WF]);
    expect(r.code, r.err).toBe(0);
    expect(files(s)).toContain(`D\t${ALERTS_WF}`);
  });

  it('refuses an edited file that would be written, as zforge.yml', async () => {
    const s = scene(alerts, append(ALERTS_WF, '# mine\n'), swap('zforge.yaml', 'project: shop', 'project: shop\n  everyMinutes: 30'));
    refused(s, await update(s), 1, /zforge-alerts\.yml: edited by hand/);
  });
});

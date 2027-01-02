import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnRunner } from '../src/cli/runner.js';
import type { CommandRunner } from '../src/github/client.js';
import { installZforge, PROTECTED_OWNED_PATHS, type InstallOptions } from '../src/install/install.js';
import { exitCode, inspect, render, type CheckLine } from '../src/member/check.js';
import { memberMain } from '../src/member/main.js';
import type { Project } from '../src/member/project.js';
import { ZFORGE_VERSION } from '../src/version.js';
import { freshRegistry } from './helpers/fresh-fixture.js';

const NOW = new Date();
const CLI = '// the member\'s zforge.mjs\n';
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const OWN = sha256(CLI);
const FOOTER = 'Some things could not be read with your login: ask an admin to run zforge check.';
const UPDATE = 'zforge update';
const WORKFLOW = '.github/workflows/zforge.yml';

type Files = Record<string, string>;
let root: string;
let healthy: Files;

function walk(dir: string, at = dir): Files {
  return Object.fromEntries(readdirSync(at).flatMap((n) => {
    const p = join(at, n);
    if (n === '.git' || lstatSync(p).isSymbolicLink()) return [];
    return statSync(p).isDirectory() ? Object.entries(walk(dir, p)) : [[relative(dir, p), readFileSync(p, 'utf8')]];
  }));
}

/** The files of a set-up project; a link is left out. */
function project(name: string, extra: Partial<InstallOptions> = {}, before: (target: string) => void = () => {}): Files {
  const target = join(root, name);
  mkdirSync(target);
  before(target);
  const options = { target, harness: 'claude-code' as const, client: 'acme', owner: '@alice', cliPath: join(root, 'zforge.mjs'), registryPath: freshRegistry(root), ...extra };
  installZforge(options);
  const yaml = join(target, 'zforge.yaml');
  writeFileSync(yaml, readFileSync(yaml, 'utf8')
    .replace(/testCommand: .*/, 'testCommand: npm test')
    .replace(/command: '.*'/, "command: 'node deploy.mjs'")
    .replace('reviewers: []', 'reviewers: [alice]')
    .replace('"TODO-pin-the-version"', '"1.0.0"'));
  installZforge(options);
  return walk(target);
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'check-test-')));
  writeFileSync(join(root, 'zforge.mjs'), CLI);
  healthy = project('project');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Answer { status: number; message: string }
interface Hub {
  files: Files;
  run: CommandRunner;
  /** Every request that was not a GET. */
  writes: string[];
  calls: string[];
}

const blobId = (s: string): string => createHash('sha1').update(`blob ${Buffer.byteLength(s)}\0`).update(s).digest('hex');
const HEAD = 'a'.repeat(40);

/**
 * A GitHub that answers GET from `files` and a healthy repository. `answers` come first: a body for a path, or an
 * error. Anything but `gh api <path> [--paginate --slurp]` is refused and noted.
 */
function hub(files: Files = {}, answers: [RegExp, unknown][] = [], base: Files = healthy, links: Files = {}): Hub {
  const all = { ...base, ...files };
  for (const [k, v] of Object.entries(files)) if (v === '') delete all[k];
  const writes: string[] = [];
  const calls: string[] = [];
  const paged = (body: unknown): unknown => [body];
  const secrets = (...names: string[]): unknown => paged({ total_count: names.length, secrets: names.map((name) => ({ name })) });
  const healthyAnswers: [RegExp, unknown][] = [
    [/^$/, { default_branch: 'main', owner: { type: 'User' } }],
    [/^actions\/secrets/, secrets('ANTHROPIC_API_KEY')],
    [/secrets/, secrets()],
    [/^labels\//, { name: 'x' }],
    [/^environments\/[^/]+$/, { protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User' }] }] }],
    [/^actions\/permissions\/workflow$/, { can_approve_pull_request_reviews: true }],
    [/^branches\/main\/protection$/, { required_pull_request_reviews: { dismiss_stale_reviews: true, required_approving_review_count: 1 } }],
    [/^rules\/branches\/main/, paged([])],
    [/^pulls\?/, paged([])],
    [/^contents\/\.github/, [{ name: 'workflows', type: 'dir', sha: 'w1' }]],
    [/^contents(\?|$)/, [{ name: '.zforge', type: 'dir', sha: 'f1' }]],
  ];
  const answer = (path: string): unknown => {
    const own = [...answers, ...healthyAnswers].find(([re]) => re.test(path));
    if (/^git\/trees\/.*recursive=1$/.test(path) && !answers.some(([re]) => re.test(path))) {
      const entry = (mode: string) => ([p, s]: [string, string]): unknown => ({ path: p, type: 'blob', mode, sha: blobId(s) });
      return { truncated: false, tree: [...Object.entries(all).map(entry('100644')), ...Object.entries(links).map(entry('120000'))] };
    }
    // One folder, as GitHub gives it when the list of the whole tree is cut.
    const folder = /^git\/trees\/([0-9a-f]+)$/.exec(path);
    if (folder !== null && own === undefined) {
      const folders = new Set(['', ...Object.keys(all).flatMap((p) => p.split('/').slice(0, -1).map((_, i, parts) => `${parts.slice(0, i + 1).join('/')}/`))]);
      const at = folder[1] === HEAD ? '' : [...folders].find((f) => blobId(f) === folder[1])!;
      const tree = new Map<string, unknown>();
      for (const [p, s] of Object.entries(all)) {
        if (!p.startsWith(at)) continue;
        const [name, ...rest] = p.slice(at.length).split('/') as [string, ...string[]];
        tree.set(name, rest.length === 0 ? { path: name, type: 'blob', mode: '100644', sha: blobId(s) } : { path: name, type: 'tree', mode: '040000', sha: blobId(`${at}${name}/`) });
      }
      return { truncated: false, tree: [...tree.values()] };
    }
    const blob = /^git\/blobs\/(.+)$/.exec(path);
    if (blob !== null && !answers.some(([re]) => re.test(path))) {
      const text = Object.values(all).find((s) => blobId(s) === blob[1]);
      if (text !== undefined) return { encoding: 'base64', content: Buffer.from(text).toString('base64') };
    }
    return own === undefined ? { status: 404, message: 'Not Found' } : own[1];
  };
  const run: CommandRunner = async (cmd, args) => {
    const [api, url, ...flags] = args;
    if (cmd !== 'gh' || api !== 'api' || url === undefined || flags.some((f) => f !== '--paginate' && f !== '--slurp')) {
      writes.push(`${cmd} ${args.join(' ')}`);
      return { stdout: '', exitCode: 1 };
    }
    calls.push(url);
    const body = answer(url.replace(/^repos\/o\/r\/?/, ''));
    if (typeof body === 'string') return { stdout: body, exitCode: 0 };
    const error = body as Partial<Answer>;
    if (typeof error.status === 'number') return { stdout: JSON.stringify({ message: error.message, status: String(error.status) }), exitCode: 1 };
    return { stdout: JSON.stringify(body), exitCode: 0 };
  };
  return { files: all, run, writes, calls };
}

const PROJECT: Project = { root: '/nowhere', repo: 'o/r', defaultBranch: 'main', sha: HEAD };

async function check(h: Hub, own: string | null = OWN): Promise<CheckLine[]> {
  const lines = (await inspect(PROJECT, h.run, NOW, own)).lines;
  expect(h.writes).toEqual([]);
  return lines;
}
const notOk = (lines: CheckLine[]): CheckLine[] => lines.filter((l) => l.mark !== 'ok');

const yamlWith = (from: string | RegExp, to: string): Files => {
  const changed = healthy['zforge.yaml']!.replace(from, to);
  expect(changed).not.toBe(healthy['zforge.yaml']);
  return { 'zforge.yaml': changed };
};
type Manifest = { zforgeVersion: string; cliSha256: string; files: Files };
const manifestWith = (change: (m: Manifest) => void): Files => {
  const m = JSON.parse(healthy['.zforge/MANIFEST.json']!) as Manifest;
  change(m);
  return { '.zforge/MANIFEST.json': JSON.stringify(m) };
};

describe('zforge check: a healthy project', () => {
  it('says ok for every fact, in the order of the groups, and exits 0', async () => {
    const lines = await check(hub());
    expect(notOk(lines)).toEqual([]);
    expect(exitCode(lines)).toBe(0);
    expect([...new Set(lines.map((l) => l.group))]).toEqual(['Files', 'Settings', 'Sign-in', 'GitHub', 'Changes']);
    const files = Object.keys((JSON.parse(healthy['.zforge/MANIFEST.json']!) as Manifest).files).length + 1;
    expect(lines.filter((l) => l.group === 'Files').map((l) => l.what)).toEqual([
      `version ${ZFORGE_VERSION}`, `${files} zforge files are as the install left them`, 'prelude.sh matches the workflow', 'the workflow matches zforge.yaml',
    ]);
  });

  it('costs one request for the tree and one for each file it reads, and only GET', async () => {
    const h = hub();
    await check(h);
    expect(h.calls.filter((c) => c.includes('git/trees/'))).toHaveLength(1);
    const files = Object.keys((JSON.parse(healthy['.zforge/MANIFEST.json']!) as Manifest).files).length;
    // The managed files, zforge.mjs, zforge.yaml, the manifest, and AGENTS.md for its project notes.
    expect(h.calls.filter((c) => c.includes('git/blobs/'))).toHaveLength(files + 4);
  });
});

describe('zforge check: files', () => {
  it('without zforge.yaml says only that zforge is not installed', async () => {
    const lines = await check(hub({ 'zforge.yaml': '' }));
    expect(lines).toEqual([{ group: 'Files', mark: 'missing', what: 'zforge is not installed', fix: 'zforge setup', stopsRuns: true }]);
    expect(exitCode(lines)).toBe(1);
  });

  it('warns when the project has an older version, with the command that updates it', async () => {
    const lines = await check(hub(manifestWith((m) => (m.zforgeVersion = '1.0.0'))));
    expect(notOk(lines)).toEqual([{ group: 'Files', mark: 'warning', what: `the project has zforge 1.0.0, older than yours (${ZFORGE_VERSION})`, fix: UPDATE }]);
  });

  it('with an older version and an edited file, the version line offers both forms, to choose one', async () => {
    const lines = await check(hub({ ...manifestWith((m) => (m.zforgeVersion = '1.0.0')), '.claude/agents/reviewer.md': 'mine\n' }));
    expect(notOk(lines)[0]!.fix).toBe('choose one: zforge update, or, to also replace every edited zforge file: zforge update --replace .claude/agents/reviewer.md');
  });

  it('warns when the project has a newer version, with the line that installs it', async () => {
    const lines = await check(hub(manifestWith((m) => (m.zforgeVersion = '99.0.0'))));
    expect(notOk(lines)).toEqual([{
      group: 'Files', mark: 'warning', what: `the project has zforge 99.0.0, newer than yours (${ZFORGE_VERSION}), which may not know a new setting`,
      fix: 'run `gh release download v99.0.0 --repo iAveshh/zenith-forge --pattern zenith-forge-99.0.0.tgz --dir zforge-99.0.0`; when that worked, run `npm install -g ./zforge-99.0.0/zenith-forge-99.0.0.tgz`',
    }]);
  });

  it('warns about a managed file and zforge.mjs that are not as installed, and names them', async () => {
    const lines = await check(hub({ '.claude/agents/reviewer.md': 'mine\n', '.zforge/zforge.mjs': 'edited\n' }));
    const fix = 'to replace every edited zforge file: zforge update --replace .claude/agents/reviewer.md --replace .zforge/zforge.mjs';
    expect(notOk(lines)).toEqual([
      { group: 'Files', mark: 'warning', what: '.claude/agents/reviewer.md is not as the install left it', fix },
      { group: 'Files', mark: 'warning', what: '.zforge/zforge.mjs is not as the install left it', fix },
    ]);
  });

  it('a workflow with other action versions only is ok', async () => {
    const workflow = healthy[WORKFLOW]!.replace(/(uses: actions\/checkout@)\S+( #.*)?/g, '$1v99');
    expect(workflow).not.toBe(healthy[WORKFLOW]);
    expect(notOk(await check(hub({ [WORKFLOW]: workflow })))).toEqual([]);
  });

  it('a workflow or zforge.mjs that is not there stops runs', async () => {
    const lines = await check(hub({ [WORKFLOW]: '', '.zforge/zforge.mjs': '' }));
    expect(notOk(lines)).toEqual([
      { group: 'Files', mark: 'missing', what: `${WORKFLOW} is not on main`, fix: UPDATE, stopsRuns: true },
      { group: 'Files', mark: 'missing', what: '.zforge/zforge.mjs is not on main', fix: UPDATE, stopsRuns: true },
    ]);
  });

  it('a prelude.sh without the hash written in the workflow stops runs; ending newlines do not count', async () => {
    const what = '.zforge/prelude.sh does not match the workflow';
    const lines = await check(hub({ '.zforge/prelude.sh': 'other\n' }));
    expect(notOk(lines)).toContainEqual({ group: 'Files', mark: 'missing', what, fix: `${UPDATE} --replace .zforge/prelude.sh`, stopsRuns: true });
    const more = await check(hub({ '.zforge/prelude.sh': `${healthy['.zforge/prelude.sh']!}\n\n` }));
    expect(more.map((l) => l.what)).not.toContain(what);
  });

  it('says nothing about prelude.sh when the workflow has no hash', async () => {
    const lines = await check(hub({ [WORKFLOW]: healthy[WORKFLOW]!.replace(/ZFORGE_PRELUDE: \S+/g, '') }));
    expect(lines.filter((l) => l.what.includes('prelude'))).toEqual([]);
  });

  it.each([
    ['sign-in', /auth: anthropic-key/, 'auth: claude-licence'],
    ['command', /testCommand: npm test/, 'testCommand: npm run all'],
  ])('a workflow rendered for another %s setting stops runs', async (_name, from, to) => {
    const lines = await check(hub(yamlWith(from, to)));
    expect(lines).toContainEqual({ group: 'Files', mark: 'missing', what: 'the workflow was rendered for other sign-in or command settings than zforge.yaml has', fix: UPDATE, stopsRuns: true });
  });

  it.each(['ZFORGE_SIGN_IN', 'ZFORGE_COMMANDS'])('a workflow without the %s lines stops runs', async (name) => {
    const workflow = healthy[WORKFLOW]!.replace(new RegExp(`${name}: \\S+`, 'g'), '');
    expect(workflow).not.toBe(healthy[WORKFLOW]);
    const lines = await check(hub({ [WORKFLOW]: workflow }));
    expect(lines).toContainEqual({ group: 'Files', mark: 'missing', what: 'the workflow was rendered for other sign-in or command settings than zforge.yaml has', fix: `${UPDATE} --replace ${WORKFLOW}`, stopsRuns: true });
    expect(lines.map((l) => l.what)).not.toContain('the workflow matches zforge.yaml');
  });

  it('finds the files one folder at a time when GitHub cuts the list of the whole tree', async () => {
    const h = hub({}, [[/recursive=1$/, { truncated: true, tree: [] }]]);
    expect(notOk(await check(h))).toEqual([]);
    expect(h.calls.filter((c) => c.includes('git/trees/')).length).toBeGreaterThan(1);
  });

  it('a project with a linked CLAUDE.md and .claude/skills is healthy, and a link is no file', async () => {
    const files = project('linked', {}, (target) => {
      writeFileSync(join(target, 'AGENTS.md'), '# Agents\n');
      symlinkSync('AGENTS.md', join(target, 'CLAUDE.md'));
      mkdirSync(join(target, '.agents', 'skills'), { recursive: true });
      mkdirSync(join(target, '.claude'));
      symlinkSync('../.agents/skills', join(target, '.claude', 'skills'));
    });
    expect(Object.keys(files).filter((f) => f === 'CLAUDE.md' || f.startsWith('.claude/skills'))).toEqual([]);
    expect(Object.keys(files).filter((f) => f.startsWith('.agents/skills/')).length).toBeGreaterThan(0);
    const links = { 'CLAUDE.md': 'AGENTS.md', '.claude/skills': '../.agents/skills' };
    expect(notOk(await check(hub({}, [], files, links)))).toEqual([]);
  });

  it('a Copilot project is healthy', async () => {
    const files = project('copilot', { harness: 'copilot' });
    const lines = await check(hub({}, [[/^actions\/secrets/, [{ total_count: 1, secrets: [{ name: 'COPILOT_GITHUB_TOKEN' }] }]]], files));
    expect(notOk(lines)).toEqual([]);
    expect(lines).toContainEqual({ group: 'Sign-in', mark: 'ok', what: 'secret COPILOT_GITHUB_TOKEN (only its name can be checked)' });
  });

  it('a project with no agent in CI needs no secret, and says so', async () => {
    const files = project('no-agent', {}, () => {});
    const yaml = files['zforge.yaml']!.replace(/^agents:\n(?:[ #].*\n)+/m, 'agents: []\nlocalHarnesses: [claude-code]\n');
    expect(yaml).not.toBe(files['zforge.yaml']);
    writeFileSync(join(root, 'no-agent', 'zforge.yaml'), yaml);
    installZforge({ target: join(root, 'no-agent'), cliPath: join(root, 'zforge.mjs'), registryPath: freshRegistry(root) });
    const lines = await check(hub({}, [], walk(join(root, 'no-agent'))));
    expect(lines.filter((l) => l.group === 'Sign-in')).toEqual([{ group: 'Sign-in', mark: 'ok', what: 'no agent runs in CI, so no secret is needed' }]);
    expect(lines).toContainEqual({ group: 'Files', mark: 'ok', what: 'the workflow matches zforge.yaml' });
  });

  it('does not judge the fingerprints of a project installed by another build', async () => {
    for (const h of [hub(), hub(yamlWith(/testCommand: npm test/, 'testCommand: npm run all'))]) {
      const lines = await check(h, sha256('another build'));
      expect(lines.filter((l) => l.group === 'Files' && l.mark !== 'ok')).toEqual([{ group: 'Files', mark: 'unknown', what: 'whether the workflow matches zforge.yaml: your zforge is another version than the project\'s' }]);
      expect(lines.filter((l) => l.mark === 'missing')).toEqual([]);
    }
    expect((await check(hub(), null)).filter((l) => l.mark === 'missing')).toEqual([]);
  });

  it('two builds of one version and a healthy project: nothing is missing', async () => {
    const lines = await check(hub(manifestWith((m) => (m.zforgeVersion = '1.0.0'))), sha256('another 1.0.0'));
    expect(lines.filter((l) => l.mark === 'missing')).toEqual([]);
  });

  it('a MANIFEST.json that cannot be read is unknown', async () => {
    const lines = await check(hub({ '.zforge/MANIFEST.json': '{' }));
    expect(lines.filter((l) => l.group === 'Files')).toContainEqual({ group: 'Files', mark: 'unknown', what: '.zforge/MANIFEST.json could not be read, so the zforge files were not checked' });
  });
});

const OTHER_FIX = "correct zforge.yaml on main; your zforge is another version, so check with the project's own: node .zforge/zforge.mjs validate-config";

describe('zforge check: settings', () => {
  const unknownSetting = (): Files => ({ 'zforge.yaml': `${healthy['zforge.yaml']!}newSetting: 1\n` });

  it('a zforge.yaml this version cannot read stops runs, and the needs are unknown', async () => {
    const lines = await check(hub(unknownSetting()));
    const settings = lines.filter((l) => l.group === 'Settings');
    expect(settings).toEqual([{ group: 'Settings', mark: 'missing', what: 'zforge.yaml: (root): Unrecognized key: "newSetting"', fix: 'correct zforge.yaml on main', stopsRuns: true }]);
    expect(lines.filter((l) => l.group === 'Sign-in')).toEqual([{ group: 'Sign-in', mark: 'unknown', what: "the agent's secret: not checked until zforge.yaml can be read" }]);
    expect(lines).toContainEqual({ group: 'GitHub', mark: 'unknown', what: 'secrets, labels, environment and Actions settings: not checked until zforge.yaml can be read' });
    expect(exitCode(lines)).toBe(1);
  });

  it('only warns about it when the versions differ', async () => {
    const lines = await check(hub({ ...unknownSetting(), ...manifestWith((m) => (m.zforgeVersion = '99.0.0')) }));
    expect(lines.filter((l) => l.group === 'Settings')).toEqual([{ group: 'Settings', mark: 'warning', what: 'zforge.yaml: (root): Unrecognized key: "newSetting"', fix: OTHER_FIX }]);
    expect(exitCode(lines)).toBe(0);
  });

  it('a file that is not YAML is one line, without the text of the file', async () => {
    const lines = await check(hub({ 'zforge.yaml': 'token: "s3cret\n' }));
    expect(lines.filter((l) => l.group === 'Settings')).toEqual([{ group: 'Settings', mark: 'missing', what: 'zforge.yaml is not valid YAML', fix: 'correct zforge.yaml on main', stopsRuns: true }]);
  });

  it('each problem of validate-config stops runs, an old third-party review among them; with another version it warns', async () => {
    const old = yamlWith(/reviewedAt: .*/, 'reviewedAt: "2020-01-01"');
    const line = (await check(hub(old))).find((l) => l.group === 'Settings')!;
    expect(line).toMatchObject({ mark: 'missing', stopsRuns: true, fix: 'zforge update (it renews the entries that the installer wrote and nobody changed)' });
    expect(line.what).toMatch(/^thirdParty: \S+: reviewedAt is older than 180 days, re-review$/);
    const other = (await check(hub(old), sha256('another'))).find((l) => l.group === 'Settings')!;
    expect(other).toEqual({ group: 'Settings', mark: 'warning', what: line.what, fix: OTHER_FIX });
  });

  it('warns about an effort that has no effect, and stops no run', async () => {
    const lines = await check(hub({ 'zforge.yaml': `${healthy['zforge.yaml']!}model: claude-haiku-4-5\neffort: high\n` }));
    expect(lines.filter((l) => l.group === 'Settings')).toContainEqual({ group: 'Settings', mark: 'warning', what: 'effort: high has no effect with claude-haiku-4-5', fix: 'correct or remove effort in zforge.yaml on main' });
    expect(exitCode(lines)).toBe(0);
  });

  it('the placeholder deploy command stops runs when a gate deploys, and only then', async () => {
    const placeholder = yamlWith(/command: 'node deploy.mjs'/, `command: 'echo "TODO: set the deploy command" && exit 1'`);
    const what = 'deploy.command is still the placeholder, and a gate deploys';
    expect(await check(hub(placeholder))).toContainEqual({ group: 'Settings', mark: 'missing', what, fix: "zforge settings set deploy.command '<the command that deploys>'", stopsRuns: true });
    const none = { 'zforge.yaml': `${placeholder['zforge.yaml']!}gates:\n  low: []\n  medium: []\n  high: []\n` };
    expect((await check(hub(none))).map((l) => l.what)).not.toContain(what);
  });

  it('a codeHost.defaultBranch that is not GitHub\'s stops runs, also with another version', async () => {
    const lines = await check(hub(yamlWith(/defaultBranch: .*/, 'defaultBranch: "trunk"')), sha256('another'));
    expect(lines).toContainEqual({ group: 'Settings', mark: 'missing', what: 'codeHost.defaultBranch is trunk, but the default branch on GitHub is main, so `zforge run` stops', fix: 'set codeHost.defaultBranch to main in zforge.yaml on main', stopsRuns: true });
  });

  const branchFix = async (own: string, version = ZFORGE_VERSION): Promise<string | undefined> => {
    const files = { ...yamlWith(/defaultBranch: .*/, 'defaultBranch: "trunk"'), ...manifestWith((m) => (m.zforgeVersion = version)) };
    return (await check(hub(files), own)).find((l) => l.what.startsWith('codeHost.defaultBranch'))?.fix;
  };
  it('names `settings set` where that command works for the project', async () => {
    const command = 'zforge settings set codeHost.defaultBranch main';
    expect(await branchFix(OWN)).toBe(command);
    // A release of another version does it itself; another build of yours cannot.
    expect(await branchFix(sha256('another'), '99.0.0')).toBe(command);
    expect(await branchFix(sha256('another'))).toBe('set codeHost.defaultBranch to main in zforge.yaml on main');
  });

  it.each([
    ['a schema problem', () => yamlWith(/auth: .*/, 'auth: nothing'), "zforge settings set 'agents[0].auth' <value>"],
    ['no reviewer', () => yamlWith('reviewers: [alice]', 'reviewers: []'), 'zforge settings set reviewers <value>'],
    ['no test command', () => yamlWith(/testCommand: .*/, 'testCommand: zforge-test-command-not-set'), 'zforge settings set stack.testCommand <value>'],
  ])('names the setting to change: %s', async (name, files, fix) => {
    const lines = (await check(hub(files()))).filter((l) => l.group === 'Settings' && l.mark === 'missing');
    expect(lines.map((l) => l.fix), name).toContain(fix);
  });
});

const SECRET = 'secret ANTHROPIC_API_KEY';
const none = { total_count: 0, secrets: [] };

describe('zforge check: sign-in', () => {
  const line = async (answers: [RegExp, unknown][]): Promise<CheckLine> => (await check(hub({}, answers))).find((l) => l.group === 'Sign-in')!;

  it("says ok for the agent's secret, and that only its name can be checked", async () => {
    expect(await line([])).toEqual({ group: 'Sign-in', mark: 'ok', what: `${SECRET} (only its name can be checked)` });
  });

  it('a missing secret stops runs', async () => {
    expect(await line([[/secrets/, [none]]])).toEqual({ group: 'Sign-in', mark: 'missing', what: SECRET, fix: 'gh secret set ANTHROPIC_API_KEY --repo o/r', stopsRuns: true });
  });

  it('secrets that cannot be read are unknown', async () => {
    expect(await line([[/secrets/, { status: 403, message: 'Forbidden' }]])).toEqual({ group: 'Sign-in', mark: 'unknown', what: SECRET, admin: true });
  });
});

const GONE = { status: 404, message: 'Not Found' };
const SOLE = 'one code owner cannot approve their own pull request';

describe('zforge check: GitHub', () => {
  const github = async (answers: [RegExp, unknown][], files: Files = {}): Promise<CheckLine[]> => notOk(await check(hub(files, answers))).filter((l) => l.group === 'GitHub');

  it('a missing label, or Actions that may not open pull requests, stops runs', async () => {
    expect(await github([[/^labels\/zforge$/, GONE], [/^actions\/permissions/, { can_approve_pull_request_reviews: false }]])).toEqual([
      { group: 'GitHub', mark: 'missing', what: 'label zforge', fix: 'gh label create zforge --repo o/r', stopsRuns: true },
      { group: 'GitHub', mark: 'missing', what: '"Allow GitHub Actions to create and approve pull requests"', fix: 'turn it on at https://github.com/o/r/settings/actions', stopsRuns: true },
    ]);
  });

  it('a label in another case is renamed, not made again', async () => {
    expect(await github([[/^labels\/zforge$/, { name: 'Zforge' }]])).toEqual([
      { group: 'GitHub', mark: 'missing', what: 'label zforge (there is one in another case, which zforge does not accept: rename it at https://github.com/o/r/labels)', fix: 'rename it to zforge at https://github.com/o/r/labels', stopsRuns: true },
    ]);
  });

  it('an optional thing that is missing does not stop runs', async () => {
    const lines = await check(hub({}, [[/^labels\/zforge%3Aai-review-override$/, GONE]]));
    expect(notOk(lines)).toEqual([{ group: 'GitHub', mark: 'missing', what: 'label zforge:ai-review-override (optional)', fix: 'gh label create zforge:ai-review-override --repo o/r' }]);
    expect(exitCode(lines)).toBe(0);
  });

  it('warns when stale approvals are not dismissed', async () => {
    expect(await github([[/protection$/, { required_pull_request_reviews: { required_approving_review_count: 1 } }]])).toEqual([
      { group: 'GitHub', mark: 'warning', what: 'approvals stay valid after new commits on main', fix: 'turn it on at https://github.com/o/r/settings/branches' },
    ]);
  });

  const unprotected: [RegExp, unknown] = [/protection$/, { status: 404, message: 'Branch not protected' }];

  it('reads "Branch not protected" as no', async () => {
    expect(await github([unprotected])).toEqual([
      { group: 'GitHub', mark: 'warning', what: 'approvals stay valid after new commits on main', fix: 'turn it on at https://github.com/o/r/settings/branches' },
      { group: 'GitHub', mark: 'warning', what: 'no pull request with approval is required on main', fix: 'turn it on at https://github.com/o/r/settings/branches' },
    ]);
  });

  it('is unknown when the protection may not be read (403, or a 404 that hides it), unless a ruleset answers', async () => {
    for (const status of [403, 404]) {
      expect(await github([[/protection$/, { status, message: 'Not Found' }]])).toEqual([
        { group: 'GitHub', mark: 'unknown', what: 'whether main dismisses stale pull request approvals', admin: true },
        { group: 'GitHub', mark: 'unknown', what: 'whether a pull request with approval is required on main', admin: true },
        { group: 'GitHub', mark: 'unknown', what: "whether a code owner's approval is required on main", admin: true },
      ]);
    }
    const rules = [[{ type: 'pull_request', parameters: { dismiss_stale_reviews_on_push: true, required_approving_review_count: 1, require_code_owner_review: true } }]];
    expect((await github([[/protection$/, { status: 403, message: 'no' }], [/^rules/, rules]])).map((l) => l.what)).toEqual([expect.stringContaining(SOLE)]);
  });

  const zero = [[{ type: 'pull_request', parameters: { dismiss_stale_reviews_on_push: true, required_approving_review_count: 0, require_code_owner_review: false } }]];

  it.each<[string, [RegExp, unknown][]]>([
    ['a rule', [unprotected, [/^rules/, zero]]],
    ['classic protection', [[/protection$/, { required_pull_request_reviews: { dismiss_stale_reviews: true, required_approving_review_count: 0 } }]]],
  ])('%s with 0 approvals requires a pull request, and says that nobody else has to approve', async (_name, answers) => {
    const lines = await check(hub({}, answers));
    expect(notOk(lines)).toEqual([]);
    expect(lines).toContainEqual({ group: 'GitHub', mark: 'ok', what: 'main requires a pull request, with no approval: nobody else has to approve a change' });
  });

  it('a rule with 0 approvals, where the classic protection cannot be read, leaves the approval unknown', async () => {
    expect(await github([[/protection$/, { status: 403, message: 'no' }], [/^rules/, zero]])).toEqual([
      { group: 'GitHub', mark: 'unknown', what: 'whether a pull request with approval is required on main', admin: true },
      { group: 'GitHub', mark: 'unknown', what: "whether a code owner's approval is required on main", admin: true },
    ]);
    expect((await check(hub({}, [[/protection$/, { status: 403, message: 'no' }], [/^rules/, zero]]))).map((l) => l.what)).toContain('main requires a pull request');
  });

  it('mutation 7 (I4): 0 approvals with code-owner review require a pull request, without saying nobody has to approve', async () => {
    const lines = await check(hub({}, [unprotected, [/^rules/, [[{ type: 'pull_request', parameters: { dismiss_stale_reviews_on_push: true, required_approving_review_count: 0, require_code_owner_review: true } }]]]]));
    expect(lines).toContainEqual({ group: 'GitHub', mark: 'ok', what: 'main requires a pull request' });
    expect(lines.map((l) => l.what).join('\n')).not.toMatch(/no pull request with approval|nobody else has to approve/);
  });

  const owners: [RegExp, unknown] = [/protection$/, { required_pull_request_reviews: { dismiss_stale_reviews: true, required_approving_review_count: 1, require_code_owner_reviews: true } }];

  it('warns when code-owner review is required and one person owns the zforge files', async () => {
    expect(await github([owners])).toEqual([{ group: 'GitHub', mark: 'warning', what: `${SOLE}: /.zforge/, /zforge-packs/, /.claude/ and ${PROTECTED_OWNED_PATHS.length - 2 - 3} more`, fix: 'add a second owner, or a team, to the zforge lines of .github/CODEOWNERS' }]);
  });

  const two = (): string => healthy['.github/CODEOWNERS']!.replaceAll('@alice', '@alice @bob');
  const whats = async (codeowners: string): Promise<string[]> => (await github([owners], { '.github/CODEOWNERS': codeowners })).map((l) => l.what);

  it('judges each zforge path by itself, and the last matching rule wins', async () => {
    expect(await whats(`${two()}/zforge.yaml @alice\n`)).toEqual([`${SOLE}: /zforge.yaml`]);
    expect(await whats(`${two()}/zforge.yaml @alice\n/AGENTS.md @alice\n/CLAUDE.md @alice\n`)).toEqual([`${SOLE}: /zforge.yaml, /AGENTS.md, /CLAUDE.md`]);
    expect(await whats(`${two()}/zforge.yaml @alice\n/AGENTS.md @alice\n/CLAUDE.md @alice\n/.npmrc @alice\n`)).toEqual([`${SOLE}: /zforge.yaml, /AGENTS.md, /CLAUDE.md and 1 more`]);
    for (const rule of ['*.yaml @alice', '/.claude/** @alice', '.github/ @a@example.com']) expect((await whats(`${two()}${rule}\n`))[0], rule).toMatch(new RegExp(`^${SOLE}: /`));
    expect(await whats(`${healthy['.github/CODEOWNERS']!}* @alice @bob\n`)).toEqual([]);
    // A rule for one file inside a zforge folder is not the folder's.
    expect(await whats(`${two()}/.claude/settings.json @alice\n/docs/guide/ @alice\n`)).toEqual([]);
    expect((await whats('* @alice\n'))[0]).toMatch(new RegExp(`^${SOLE}: /`));
  });

  it('leaves out the CODEOWNERS files GitHub does not read, after the one in force', async () => {
    expect(await whats(`${two()}/docs/ @alice\n`)).toEqual([]);
    expect(await whats(`${two()}/CODEOWNERS @alice\n`)).toEqual([]);
    expect(await whats(`${two()}/.github/CODEOWNERS @alice\n`)).toEqual([`${SOLE}: /.github/CODEOWNERS`]);
    // With the root file in force, one added in .github/ would take its place, so its path still counts.
    const atRoot = async (rule: string): Promise<string[]> => (await github([owners], { '.github/CODEOWNERS': '', CODEOWNERS: `${two()}${rule}\n` })).map((l) => l.what);
    expect(await atRoot('/docs/ @alice')).toEqual([]);
    expect(await atRoot('/.github/CODEOWNERS @alice')).toEqual([`${SOLE}: /.github/CODEOWNERS`]);
  });

  it('warns when a later rule without owners leaves a zforge path unowned', async () => {
    const fix = `to move the zforge block back to the end of .github/CODEOWNERS, ${UPDATE}`;
    expect(await github([owners], { '.github/CODEOWNERS': `${two()}/zforge.yaml\n` })).toEqual([{ group: 'GitHub', mark: 'warning', what: '/zforge.yaml has no code owner', fix }]);
    expect(await whats(`${two()}/zforge.yaml # ours\n/AGENTS.md\n`)).toEqual(['/zforge.yaml, /AGENTS.md have no code owner']);
    // Before the block it is overruled; a file GitHub does not read is not judged.
    expect(await whats(`/zforge.yaml\n${two()}`)).toEqual([]);
    expect(await whats(`${two()}/docs/\n`)).toEqual([]);
  });

  it('the fix for a path without an owner works: the install moves the block to the end', async () => {
    const files = project('unowned', {}, () => {});
    const co = join(root, 'unowned', '.github', 'CODEOWNERS');
    writeFileSync(co, `${files['.github/CODEOWNERS']!}/zforge.yaml\n`);
    installZforge({ target: join(root, 'unowned'), cliPath: join(root, 'zforge.mjs'), registryPath: freshRegistry(root) });
    expect(readFileSync(co, 'utf8').indexOf('/zforge.yaml\n')).toBeLessThan(readFileSync(co, 'utf8').indexOf('/.zforge/ @alice'));
  });

  it('does not warn for two owners or a team', async () => {
    for (const names of ['@alice @bob', '@acme/team']) {
      expect(await github([owners], { '.github/CODEOWNERS': healthy['.github/CODEOWNERS']!.replaceAll('@alice', names) }), names).toEqual([]);
    }
  });
});

describe('zforge check: the App of github.app', () => {
  const APP = 'github:\n  app:\n    slug: zforge-o\n    clientId: Iv23liAbCdEf\n    botId: 4242\n';
  const withApp = (more = ''): Files => {
    const yaml = healthy['zforge.yaml']!;
    return { 'zforge.yaml': `${yaml}\n${/^network:/m.test(yaml) ? '' : 'network:\n  mode: report\n  deps: [registry.npmjs.org]\n'}${APP}${more}` };
  };
  const stored: [RegExp, unknown] = [/^actions\/secrets/, [{ total_count: 2, secrets: [{ name: 'ANTHROPIC_API_KEY' }, { name: 'ZFORGE_GITHUB_APP_KEY' }] }]];
  const bot: [RegExp, unknown] = [/^users\/zforge-o\[bot\]$/, { id: 4242, type: 'Bot' }];
  const ADMIN: [RegExp, unknown] = [/^$/, { default_branch: 'main', owner: { type: 'User' }, permissions: { admin: true } }];
  const aboutApp = (lines: CheckLine[]): CheckLine[] => lines.filter((l) => /ZFORGE_GITHUB_APP|zforge-o/.test(l.what));
  const fix = 'zforge identity --key-file <file.pem> --client-id Iv23liAbCdEf';

  it('with the secret and the same bot id, both are ok', async () => {
    const lines = await check(hub(withApp(), [stored, bot]));
    expect(lines.filter((l) => l.group === 'Settings')).toEqual([{ group: 'Settings', mark: 'ok', what: 'zforge.yaml is valid' }]);
    expect(aboutApp(lines)).toEqual([
      { group: 'GitHub', mark: 'ok', what: 'secret ZFORGE_GITHUB_APP_KEY' },
      { group: 'GitHub', mark: 'ok', what: 'the App posts as zforge-o[bot] (user 4242)' },
    ]);
  });

  it('a missing secret is a line with the way out, also for an admin, and stops no run', async () => {
    const lines = await check(hub(withApp(), [ADMIN, bot]));
    expect(notOk(aboutApp(lines))).toEqual([{ group: 'GitHub', mark: 'missing', what: 'secret ZFORGE_GITHUB_APP_KEY', fix }]);
    expect(exitCode(aboutApp(lines))).toBe(0);
  });

  it.each([['with enabled: false', true], ['without an App', false]])('%s there is no line', async (_name, disabled) => {
    const h = hub(disabled ? withApp('    enabled: false\n') : {});
    expect(aboutApp(await check(h))).toEqual([]);
    expect(h.calls.filter((c) => c.startsWith('users/'))).toEqual([]);
  });

  it('another user under that name is a warning that names both', async () => {
    const lines = await check(hub(withApp(), [stored, [/^users\//, { id: 99 }]]));
    expect(notOk(aboutApp(lines))).toEqual([{ group: 'GitHub', mark: 'warning', what: 'zforge-o[bot] is user 99 on GitHub, and github.app.botId is 4242, so zforge does not know its posts as its own', fix }]);
    expect(exitCode(aboutApp(lines))).toBe(0);
  });

  it('no user under that name is a warning that names both', async () => {
    const lines = await check(hub(withApp(), [stored]));
    expect(notOk(aboutApp(lines))).toEqual([{ group: 'GitHub', mark: 'warning', what: 'GitHub has no user zforge-o[bot] (github.app.botId is 4242): was the App renamed or deleted?', fix }]);
  });

  it('a user that cannot be read is unknown', async () => {
    const lines = await check(hub(withApp(), [stored, [/^users\//, { status: 500, message: 'no' }]]));
    expect(notOk(aboutApp(lines))).toEqual([{ group: 'GitHub', mark: 'unknown', what: 'the user zforge-o[bot]: could not be read, try again' }]);
  });
});

describe('zforge check: what `zforge setup` repairs', () => {
  const ADMIN: [RegExp, unknown] = [/^$/, { default_branch: 'main', owner: { type: 'User' }, permissions: { admin: true } }];
  const BARE: [RegExp, unknown][] = [[/secrets/, [none]], [/^labels\//, GONE], [/^environments\/[^/]+$/, GONE], [/^actions\/permissions/, { can_approve_pull_request_reviews: false }]];
  const fixes = async (answers: [RegExp, unknown][], files: Files = {}): Promise<Record<string, string>> =>
    Object.fromEntries(notOk(await check(hub(files, [ADMIN, ...answers]))).map((l) => [l.what, l.fix ?? '']));

  it('every missing label, switch, environment and secret', async () => {
    const lines = await fixes(BARE, yamlWith('environment: staging', 'environment: staging\n  secrets: [DEPLOY_TOKEN]'));
    expect(Object.keys(lines)).toEqual(expect.arrayContaining(['secret ANTHROPIC_API_KEY', 'secret DEPLOY_TOKEN', 'label zforge', 'label zforge:ai-review-override (optional)', 'environment staging', '"Allow GitHub Actions to create and approve pull requests"']));
    expect(new Set(Object.values(lines))).toEqual(new Set(['zforge setup']));
  });

  it('with --repo when check was given one, also for a project without zforge', async () => {
    const gone = await inspect(PROJECT, hub({ 'zforge.yaml': '' }).run, NOW, OWN, true);
    expect(gone.lines[0]!.fix).toBe('zforge setup --repo o/r');
    const bare = await inspect(PROJECT, hub({}, [ADMIN, [/^labels\/zforge$/, GONE]]).run, NOW, OWN, true);
    expect(notOk(bare.lines)[0]!.fix).toBe('zforge setup --repo o/r');
  });

  it('not for a login that is not an admin, who changes nothing with it', async () => {
    const lines = notOk(await check(hub({}, [[/^labels\/zforge$/, GONE], [/^actions\/permissions/, { can_approve_pull_request_reviews: false }]])));
    expect(lines.map((l) => l.fix)).toEqual(['gh label create zforge --repo o/r', 'turn it on at https://github.com/o/r/settings/actions']);
  });

  it('not for a label in another case, an environment without reviewers, or one that would be made without them', async () => {
    const lines = await fixes([[/^labels\/zforge$/, { name: 'Zforge' }], [/^environments\/[^/]+$/, { protection_rules: [] }]]);
    expect(Object.values(lines)).not.toContain('zforge setup');
    const nobody = await fixes(BARE, { 'zforge.yaml': healthy['zforge.yaml']!.replace('reviewers: [alice]', 'reviewers: []').replace('environment: staging', 'environment: staging\n  secrets: [DEPLOY_TOKEN]') });
    expect(nobody['environment staging']).toMatch(/^create it/);
    expect(nobody['secret DEPLOY_TOKEN']).toBe('gh secret set DEPLOY_TOKEN --env staging --repo o/r');
    expect(nobody['secret ANTHROPIC_API_KEY']).toBe('zforge setup');
  });

  it('the branch rule, only where no rule requires a pull request', async () => {
    const open = await fixes([[/protection$/, { status: 404, message: 'Branch not protected' }]]);
    expect(open['no pull request with approval is required on main']).toBe('zforge setup');
    expect(open['approvals stay valid after new commits on main']).toBe('zforge setup');
    const weak = await fixes([[/protection$/, { required_pull_request_reviews: { required_approving_review_count: 1 } }]]);
    expect(weak['approvals stay valid after new commits on main']).toBe('turn it on at https://github.com/o/r/settings/branches');
  });

  it('a rule of that name that is there but requires nothing: the rules page, which setup does not change', async () => {
    const lines = await fixes([[/protection$/, { status: 404, message: 'Branch not protected' }], [/^rulesets/, [[{ name: 'zforge: protect main' }]]]]);
    const fix = 'the rule "zforge: protect main" is there but requires no pull request (it may be off): turn it on at https://github.com/o/r/settings/rules';
    expect(lines['no pull request with approval is required on main']).toBe(fix);
    expect(lines['approvals stay valid after new commits on main']).toBe(fix);
  });

  it('not without the workflow, which setup refuses', async () => {
    const lines = await fixes([[/^labels\/zforge$/, GONE]], { [WORKFLOW]: '' });
    expect(lines['label zforge']).toBe('gh label create zforge --repo o/r');
  });
});

describe('zforge check: open changes', () => {
  const pull = (number: number, ref: string, sha: string, repo = 'o/r', base = 'main'): unknown => ({ number, head: { ref, sha, repo: { full_name: repo } }, base: { ref: base } });
  /** The head started from a commit with the same files, so what differs is behind. */
  const from = (head: string, at = head): [RegExp, unknown] => [new RegExp(`^compare/main\\.\\.\\.${head}\\?`), { merge_base_commit: { sha: at } }];
  const deployNone: [RegExp, unknown] = [/^contents\/zforge-evidence/, { status: 404, message: 'Not Found' }];
  const changes = async (pulls: unknown[], answers: [RegExp, unknown][] = []): Promise<CheckLine[]> =>
    (await check(hub({}, [[/^pulls\?/, [pulls]], ...answers]))).filter((l) => l.group === 'Changes');

  it('counts the zforge branches', async () => {
    expect(await changes([])).toEqual([{ group: 'Changes', mark: 'ok', what: 'no open zforge changes' }]);
    expect(await changes([pull(1, 'zforge/issue-1', 'h1'), pull(2, 'feature', 'h2')])).toEqual([{ group: 'Changes', mark: 'ok', what: '1 open zforge change' }]);
  });

  it('warns for a change that is behind the workflow or zforge files, not for one of a fork', async () => {
    const lines = await changes([pull(31, 'zforge/issue-3', 'old'), pull(32, 'zforge/issue-4', 'new'), pull(33, 'zforge/x', 'old', 'me/r')], [
      [/^contents\/\.github\?ref=old/, [{ name: 'workflows', type: 'dir', sha: 'w0' }]], from('old'), deployNone,
    ]);
    expect(lines).toEqual([
      { group: 'Changes', mark: 'ok', what: '3 open zforge changes' },
      { group: 'Changes', mark: 'warning', what: '#31 (zforge/issue-3) is behind the workflow or zforge files of main', fix: 'zforge update --open-changes' },
    ]);
  });

  it('a change behind the zforge files alone is behind too', async () => {
    const lines = await changes([pull(31, 'zforge/issue-3', 'old')], [
      [/^contents$/, [{ name: '.zforge', type: 'dir', sha: 'f1' }]],
      [/^contents\?ref=old/, [{ name: '.zforge', type: 'dir', sha: 'f0' }]], from('old'), deployNone,
    ]);
    expect(lines.map((l) => l.what)).toContain('#31 (zforge/issue-3) is behind the workflow or zforge files of main');
  });

  const oldWorkflow: [RegExp, unknown] = [/^contents\/\.github\?ref=old/, [{ name: 'workflows', type: 'dir', sha: 'w0' }]];

  it('a change that edited the files itself gets no command that cannot repair it', async () => {
    const lines = await changes([pull(31, 'zforge/issue-3', 'old')], [oldWorkflow, from('old', 'start'), deployNone]);
    expect(lines.slice(1)).toEqual([{
      group: 'Changes', mark: 'warning', what: '#31 (zforge/issue-3) changed the workflow or zforge files itself, which stops zforge',
      fix: 'revert its own changes to .github/workflows and .zforge on zforge/issue-3, then comment /zforge on its pull request',
    }]);
  });

  it('a change that is deployed is to be merged, not updated', async () => {
    const record = { encoding: 'base64', content: Buffer.from('{"success":true}').toString('base64') };
    const lines = await changes([pull(31, 'zforge/issue-3', 'old')], [oldWorkflow, from('old'), [/^contents\/zforge-evidence\/issue-3\/deploy\.json\?ref=old$/, record]]);
    expect(lines.slice(1)).toEqual([{
      group: 'Changes', mark: 'warning', what: '#31 (zforge/issue-3) is behind the workflow or zforge files of main, and is already deployed',
      fix: 'merge it, do not update it: a change deploys once',
    }]);
  });

  it('a change that goes into another branch is not compared', async () => {
    expect(await changes([pull(31, 'zforge/issue-3', 'old', 'o/r', 'release')], [oldWorkflow])).toHaveLength(1);
  });

  it('looks at 50 and says there are more', async () => {
    const lines = await changes(Array.from({ length: 60 }, (_, i) => pull(i + 1, `zforge/issue-${i}`, 'new')));
    expect(lines).toEqual([{ group: 'Changes', mark: 'ok', what: '50 open zforge changes and more' }]);
  });

  it('is unknown when the list, or a branch, cannot be read', async () => {
    const unknown = [{ group: 'Changes', mark: 'unknown', what: 'open zforge changes: could not be read, try again' }];
    expect((await check(hub({}, [[/^pulls\?/, { status: 500, message: 'x' }]]))).filter((l) => l.group === 'Changes')).toEqual(unknown);
    expect((await check(hub({}, [[/^pulls\?/, [[pull(1, 'zforge/a', 'old')]]], [/ref=old/, 'not json']]))).filter((l) => l.group === 'Changes')).toEqual(unknown);
  });
});

describe('zforge check: what cannot be read', () => {
  const reads = /^(?!git\/)/;
  const failures: [string, unknown][] = [
    ['403', { status: 403, message: 'Resource not accessible by integration' }],
    ['network', { status: 0, message: 'connect refused' }],
    ['rate limit', { status: 403, message: 'API rate limit exceeded' }],
    ['bad JSON', 'not json {'],
    ['plan', { status: 403, message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' }],
  ];
  const remoteOf = (lines: CheckLine[]): CheckLine[] => lines.filter((l) => l.group === 'Sign-in' || l.group === 'GitHub' || l.group === 'Changes');

  it.each(failures)('%s: no ok line but those from files and zforge.yaml, and exit 0', async (_name, body) => {
    const lines = await check(hub({}, [[reads, body]]));
    expect(remoteOf(lines).filter((l) => l.mark !== 'unknown')).toEqual([]);
    expect(exitCode(lines)).toBe(0);
    expect(render(lines, 'o/r')).not.toMatch(/^ {19}/m);
  });

  it('403: the admin line is last, and no line repeats it', async () => {
    const out = render(await check(hub({}, [[reads, failures[0]![1]]])), 'o/r');
    expect(out.trimEnd().split('\n').at(-1)).toBe(FOOTER);
    expect(out.match(/ask an admin/g)).toHaveLength(1);
    expect(out).not.toContain('try again');
  });

  it.each(failures.slice(1, 4))('%s: each line says to try again, and no admin is named', async (_name, body) => {
    const lines = await check(hub({}, [[reads, body]]));
    for (const l of remoteOf(lines)) expect(l.what).toMatch(/: could not be read, try again$/);
    expect(render(lines, 'o/r')).not.toContain('admin to run');
  });

  it("a plan limit says that GitHub's plan does not have it", async () => {
    const lines = await check(hub({}, [[reads, failures[4]![1]]]));
    for (const l of remoteOf(lines)) expect(l.what).toMatch(/: the repository's GitHub plan does not offer this for private repositories$/);
    expect(render(lines, 'o/r')).not.toContain('admin to run');
  });

  it('files that cannot be read are unknown, not a crash', async () => {
    for (const path of [/^git\/trees/, /^git\/blobs/]) {
      for (const [status, files] of [[500, { what: 'the files of main: could not be read, try again' }], [403, { what: 'the files of main could not be read', admin: true }]] as const) {
        const lines = await check(hub({}, [[path, { status, message: 'x' }]]));
        expect(lines.filter((l) => l.group === 'Files')).toEqual([{ group: 'Files', mark: 'unknown', ...files }]);
        expect(lines.filter((l) => l.group === 'Settings')).toEqual([{ group: 'Settings', mark: 'unknown', what: 'zforge.yaml: not checked, the files could not be read', ...(status === 403 ? { admin: true } : {}) }]);
      }
    }
  });

  it('prints names without control characters', async () => {
    const lines = await check(hub(
      yamlWith(/secret: .*|auth: anthropic-key/, 'auth: anthropic-key\n    secret: "KEY\\u001b]0;x\\u0007"'),
      [[/^pulls\?/, [[{ number: 1, head: { ref: 'zforge/a\u001b[31m', sha: 'old', repo: { full_name: 'o/r' } } }]]], [/ref=old/, []]],
    ));
    expect(render(lines, 'o/\u001br')).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
    expect(JSON.stringify(lines)).not.toMatch(/\\u00[01]/);
  });
});

describe('zforge check: the report', () => {
  const lines: CheckLine[] = [
    { group: 'Files', mark: 'ok', what: 'version 1.1.0' },
    { group: 'Files', mark: 'warning', what: 'a file', fix: 'do this' },
    { group: 'GitHub', mark: 'missing', what: 'label zforge', fix: 'gh label create zforge', stopsRuns: true },
  ];

  it('has one line per fact, the fix under it, and counts at the end', () => {
    expect(render(lines, 'o/r')).toBe(`Checked o/r on GitHub, its default branch.

Files     ok       version 1.1.0
          warning  a file
                   fix: do this
GitHub    missing  label zforge
                   fix: gh label create zforge

1 ok, 1 missing, 1 warning, 0 unknown.
`);
    expect(exitCode(lines)).toBe(1);
  });
});

describe('zforge check: the command', () => {
  const env = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'm', GIT_AUTHOR_EMAIL: 'm@example.com', GIT_COMMITTER_NAME: 'm', GIT_COMMITTER_EMAIL: 'm@example.com' };
  const git = (cwd: string, ...args: string[]): string => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  };

  async function command(argv: string[], h: Hub, cwd: string): Promise<{ code: number; out: string; err: string; git: string[][] }> {
    let out = '';
    let err = '';
    const gitCalls: string[][] = [];
    const run: CommandRunner = (cmd, args) => {
      if (cmd === 'gh' && args[1] === 'repos/o/r/branches/main') return Promise.resolve({ stdout: JSON.stringify({ commit: { sha: HEAD } }), exitCode: 0 });
      if (cmd !== 'git') return h.run(cmd, args);
      gitCalls.push(args);
      return spawnRunner(cmd, args);
    };
    const o = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
    const e = vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((err += String(s)), true));
    const code = await memberMain(argv, { run, cwd });
    o.mockRestore();
    e.mockRestore();
    return { code, out, err, git: gitCalls };
  }

  /** The bytes of every file under .git and the work tree. */
  const snapshot = (dir: string): Files => Object.fromEntries(readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((p) => statSync(join(dir, p)).isFile()).sort().map((p) => [p, `${statSync(join(dir, p)).mtimeMs} ${sha256(readFileSync(join(dir, p), 'latin1'))}`]));

  it('prints the report for the repository of origin and changes nothing', async () => {
    const work = join(root, 'work');
    cpSync(join(root, 'project'), work, { recursive: true });
    git(work, 'init', '-q', '-b', 'main');
    git(work, 'config', 'maintenance.auto', 'false'); // the commit's upkeep in the background would change .git during the check
    git(work, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
    git(work, 'add', '-A');
    git(work, 'commit', '-qm', 'init');
    writeFileSync(join(work, 'zforge.yaml'), 'changed here only\n');
    const before = snapshot(work);
    const h = hub();
    const r = await command(['check'], h, work);
    expect(snapshot(work)).toEqual(before);
    expect(h.writes).toEqual([]);
    expect(r.git.map((a) => a.slice(2).join(' '))).toEqual(['rev-parse --show-toplevel', 'remote get-url origin']);
    expect(r.err).toBe('');
    expect(r.out).toMatch(/^Checked o\/r on GitHub, its default branch\.\n/);
    expect(r.out).toMatch(/\n\d+ ok, \d+ missing, 0 warnings?, \d+ unknown\.\n/);
    expect(r.out).not.toContain('\u001b');
  });

  it('--json holds the same marks, the versions and the exit code', async () => {
    const h = hub({}, [[/^labels\/zforge$/, GONE]]);
    const r = await command(['check', '--json', '--repo', 'o/r'], h, root);
    const json = JSON.parse(r.out) as { repo: string; version: string; projectVersion: string; lines: CheckLine[] };
    expect(json).toMatchObject({ repo: 'o/r', version: ZFORGE_VERSION, projectVersion: ZFORGE_VERSION });
    expect(json.lines).toContainEqual({ group: 'GitHub', mark: 'missing', what: 'label zforge', fix: 'gh label create zforge --repo o/r', stopsRuns: true });
    expect(r.code).toBe(1);
  });

  it('with --repo, the zforge commands in the fixes name it too', async () => {
    const h = hub(manifestWith((m) => (m.zforgeVersion = '1.0.0')));
    const r = await command(['check', '--json', '--repo', 'o/r'], h, root);
    expect((JSON.parse(r.out) as { lines: CheckLine[] }).lines.map((l) => l.fix)).toContain('zforge update --repo o/r');
  });

  it('exits 2 for wrong use, and reads nothing', async () => {
    for (const [argv, err] of [
      [['check', '--x'], 'unknown option --x: zforge check --help lists the options'],
      [['check', 'extra'], 'check takes only options: zforge check --help lists them'],
      [['check', '--repo'], '--repo needs a value: zforge check --help lists the options'],
      [['check', '--repo', 'a'], 'usage: zforge check [--repo <owner>/<name>] [--json]'],
    ] as [string[], string][]) {
      const h = hub();
      const r = await command(argv, h, root);
      expect(r.code, argv.join(' ')).toBe(2);
      expect(r.err).toBe(`${err}\n`);
      expect(h.calls).toEqual([]);
    }
  });
});

describe('zforge check: newcomer 11, the set-up pull request is open', () => {
  it('names it by number instead of saying to run setup', async () => {
    const pull = [{ number: 12, html_url: 'https://github.com/o/r/pull/12' }];
    const lines = await check(hub({ 'zforge.yaml': '' }, [[/^pulls\?state=open&head=o:zforge-setup\/install$/, pull]]));
    expect(lines).toEqual([{ group: 'Files', mark: 'missing', what: 'zforge is not installed: pull request #12 sets it up and is not merged', fix: 'read zforge.yaml in https://github.com/o/r/pull/12 and merge it, then run zforge setup', stopsRuns: true }]);
  });
});

describe('check: workflows that start on a push to the default branch (the merge line starts none)', () => {
  const CD = '.github/workflows/cd.yml';
  const warned = async (on: string, files: Files = {}): Promise<CheckLine[]> =>
    (await check(hub({ [CD]: `name: cd\n${on}\njobs: {}\n`, ...files }))).filter((l) => l.what.includes(CD));

  it.each([
    'on: push',
    'on: [pull_request, push]',
    'on:\n  push:',
    'on:\n  push:\n    branches: [main]',
    "on:\n  push:\n    branches: ['ma*']",
    "on:\n  push:\n    branches: ['**']\n    paths: ['src/**']",
    'on:\n  push:\n    branches-ignore: [release]',
  ])('warns for %j', async (on) => {
    const lines = await warned(on);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ group: 'GitHub', mark: 'warning' });
    expect(lines[0]!.what).toContain('a push to main');
    expect(lines[0]!.fix).toContain('mergeLine.enabled');
  });

  it.each([
    'on: pull_request',
    'on:\n  push:\n    tags: [v*]',
    'on:\n  push:\n    branches: [release]',
    "on:\n  push:\n    branches: ['**', '!main']",
    'on:\n  push:\n    branches-ignore: [main]',
    'on: [',
  ])('is silent for %j', async (on) => {
    expect(await warned(on)).toEqual([]);
  });

  it('is silent with the merge line off', async () => {
    const off = { 'zforge.yaml': `${healthy['zforge.yaml']!}mergeLine:\n  enabled: false\n` };
    expect(await warned('on: push', off)).toEqual([]);
  });
});

describe('zforge check: numbered files', () => {
  const rules = (...files: string[]): Files => ({ 'zforge.yaml': `${healthy['zforge.yaml']!}numberedFiles:\n${files.map((f) => `  - files: ['${f}']\n`).join('')}` });
  const found = async (extra: Files): Promise<CheckLine[]> => notOk(await check(hub(extra))).filter((l) => l.what.includes('number'));

  it('says nothing without the setting, and nothing when every name is one zforge can use', async () => {
    expect(await found({ 'migrations/V1.2__x.sql': 'x' })).toEqual([]);
    expect(await found({ ...rules('migrations/*.sql'), 'migrations/001_a.sql': 'x', 'migrations/README.sql': 'y' })).toEqual([]);
  });

  it('names at most 5 files it cannot renumber, on one line, and stops no run', async () => {
    const names = ['2024_01_15_add', 'V1.2__x', 'V1_2__y', '1.0.1_z', '2.1__a', '3.1__b', '4.1__c'];
    const lines = await found({ ...rules('migrations/*.sql'), ...Object.fromEntries(names.map((n) => [`migrations/${n}.sql`, n])) });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ group: 'Settings', mark: 'warning' });
    expect(lines[0]!.what.match(/migrations\/[^,]+\.sql/g)).toHaveLength(5);
    expect(lines[0]!.what).toContain('and 2 more');
    expect(lines[0]!.stopsRuns).toBeUndefined();
    expect((await found({ ...rules('migrations/*.sql'), 'migrations/V1.2__x.sql': 'x' }))[0]!.what).toContain('migrations/V1.2__x.sql');
  });

  it('warns about a rule that matches no file', async () => {
    const lines = await found({ ...rules('migrations/*.sql', 'db/*.sql'), 'migrations/001_a.sql': 'x' });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.mark).toBe('warning');
    expect(lines[0]!.what).toContain('db/*.sql');
    expect(lines[0]!.what).not.toContain('migrations/*.sql');
  });

  it('does not say that a rule matches no file when GitHub cut the list of files', async () => {
    const h = hub(rules('db/*.sql'), [[/recursive=1$/, { truncated: true, tree: [] }]]);
    expect((await check(h)).filter((l) => l.what.includes('matches no file'))).toEqual([]);
  });
});

describe('zforge check: project notes', () => {
  const found = async (agentsMd: string): Promise<CheckLine[]> => notOk(await check(hub({ 'AGENTS.md': agentsMd }))).filter((l) => l.what.includes('notes'));
  const block = (inside = 'zforge rules'): string => `<!-- BEGIN zforge -->\n# zenith-forge\n\n${inside}\n<!-- END zforge -->\n`;
  /** Notes of exactly `n` characters. */
  const notes = (n: number): string => `## Project notes\n\n${'x'.repeat(n)}\n`;
  it('finds the heading also with more spaces, an indent or closing marks', async () => {
    for (const h of ['##  Project notes', '   ## Project notes', '## Project notes ##', '## Project notes ##  ']) {
      expect(await found(`${h}\n\n${'x'.repeat(3001)}\n`), h).toHaveLength(1);
    }
    expect(await found(`    ## Project notes\n\n${'x'.repeat(3001)}\n`)).toEqual([]);
  });

  it('is silent without notes, and with notes of 3,000 characters or less', async () => {
    expect(await found(block())).toEqual([]);
    expect(await found(`${notes(3000)}\n${block()}`)).toEqual([]);
    expect(await found(`${block()}\n${notes(3000)}\n## Other\n\n${'y'.repeat(5000)}\n`)).toEqual([]);
    expect(await found(`${notes(10)}${block('y'.repeat(5000))}`)).toEqual([]);
  });

  it('warns over 3,000 characters: the length, the limit and that every agent run pays for it', async () => {
    const lines = await found(`## project NOTES  \r\n\r\n${'x'.repeat(3001)}\r\n\r\n${block()}`);
    expect(lines).toEqual([{ group: 'Settings', mark: 'warning', what: 'the project notes in AGENTS.md have 3001 characters, more than 3000; every agent run pays for this text', fix: 'shorten "## Project notes" in AGENTS.md on main' }]);
  });

  it('warns about notes inside zforge\'s block, which the next update removes', async () => {
    const lines = await found(block('## Project notes\n\n- a fact'));
    expect(lines).toEqual([{ group: 'Settings', mark: 'warning', what: 'the project notes in AGENTS.md are inside the zforge block, so the next zforge update removes them', fix: 'move "## Project notes" below the line <!-- END zforge --> in AGENTS.md on main' }]);
  });

  it('ignores headings inside a code fence', async () => {
    expect(await found(`\`\`\`\n${notes(4000)}\`\`\`\n${block()}`)).toEqual([]);
    // Nor does a heading in a fence end the notes.
    expect((await found(`## Project notes\n\n~~~\n## not a heading\n~~~\n${'x'.repeat(3000)}\n`))).toHaveLength(1);
  });

  it('says nothing of an AGENTS.md that cannot be read', async () => {
    const text = notes(4000);
    const h = hub({ 'AGENTS.md': text }, [[new RegExp(`^git/blobs/${blobId(text)}$`), { status: 500, message: 'Server Error' }]]);
    expect(notOk(await check(h)).filter((l) => l.what.includes('notes'))).toEqual([]);
  });
});

describe('zforge check: alerts', () => {
  const ALERTS_WF = '.github/workflows/zforge-alerts.yml';
  let base: Files;
  beforeAll(() => {
    base = project('alerts', {}, (target) => {
      installZforge({ target, harness: 'claude-code', client: 'acme', owner: '@alice', cliPath: join(root, 'zforge.mjs'), registryPath: freshRegistry(root) });
      const yaml = join(target, 'zforge.yaml');
      writeFileSync(yaml, `${readFileSync(yaml, 'utf8')}\nalerts:\n  source: sentry\n  url: https://sentry.io\n  organization: acme\n  project: shop\n`);
    });
  });
  const at = (hours: number): string => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
  const secrets = (...names: string[]): unknown => [{ total_count: names.length, secrets: names.map((name) => ({ name })) }];
  /** A project whose alerts are set up; `answers` come before these. */
  const good = (answers: [RegExp, unknown][] = [], files: Files = {}): Hub => hub(files, [
    ...answers,
    [/^environments\/zforge-alerts$/, { protection_rules: [], deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } }],
    [/^environments\/zforge-alerts\/deployment-branch-policies/, { branch_policies: [{ name: 'main' }] }],
    [/^environments\/zforge-alerts\/secrets/, secrets('ALERTS_TOKEN')],
    [/^actions\/workflows\/zforge-alerts\.yml$/, { state: 'active' }],
    [/^actions\/workflows\/zforge-alerts\.yml\/runs/, { workflow_runs: [{ created_at: at(3) }] }],
  ], base);

  it('is ok when all is there, and says when the alerts were last read', async () => {
    const lines = await check(good());
    expect(notOk(lines)).toEqual([]);
    expect(lines.map((l) => l.what)).toContain(`the alerts were last read on ${at(3).slice(0, 16).replace('T', ' ')} UTC`);
  });

  it('names a missing secret, which stops no change', async () => {
    const lines = await check(good([[/^environments\/zforge-alerts\/secrets/, secrets()]]));
    expect(notOk(lines)).toEqual([{ group: 'GitHub', mark: 'missing', what: 'secret ALERTS_TOKEN', fix: 'gh secret set ALERTS_TOKEN --env zforge-alerts --repo o/r' }]);
    expect(exitCode(lines)).toBe(0);
  });

  it.each([
    ['is missing', [/^environments\/zforge-alerts$/, { status: 404, message: 'Not Found' }], 'environment zforge-alerts'],
    ['is open to other branches', [/^environments\/zforge-alerts\/deployment-branch-policies/, { branch_policies: [{ name: 'main' }, { name: '*' }] }], 'open to other branches than main'],
    ['has reviewers', [/^environments\/zforge-alerts$/, { protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User' }] }] }], 'required reviewers'],
  ] as const)('warns when the environment %s', async (_, answer, what) => {
    // The token is a repository secret too, so that only the environment is wrong.
    const lines = await check(good([[...answer], [/^actions\/secrets/, secrets('ANTHROPIC_API_KEY', 'ALERTS_TOKEN')]]));
    expect(notOk(lines)).toEqual([expect.objectContaining({ group: 'GitHub', mark: 'warning', what: expect.stringContaining(what) })]);
    expect(exitCode(lines)).toBe(0);
  });

  it('tells when the plan has no environments for private repositories', async () => {
    const lines = await check(good([
      [/^$/, { default_branch: 'main', private: true, owner: { type: 'Organization', login: 'o' } }],
      [/^orgs\/o$/, { plan: { name: 'free' } }],
      [/^environments\/zforge-alerts$/, { status: 404, message: 'Not Found' }],
      [/^actions\/secrets/, secrets('ANTHROPIC_API_KEY', 'ALERTS_TOKEN')],
    ]));
    expect(notOk(lines)).toEqual([expect.objectContaining({ mark: 'warning', what: expect.stringContaining('has no environments'), fix: 'gh secret set ALERTS_TOKEN --repo o/r' })]);
  });

  it.each([
    ['are more than two days old', [/^actions\/workflows\/zforge-alerts\.yml\/runs/, { workflow_runs: [{ created_at: at(49) }] }], /more than two days ago/],
    ['never happened', [/^actions\/workflows\/zforge-alerts\.yml\/runs/, { workflow_runs: [] }], /never read/],
    ['are switched off', [/^actions\/workflows\/zforge-alerts\.yml$/, { state: 'disabled_inactivity' }], /switched off/],
    ['have no workflow on GitHub', [/^actions\/workflows\/zforge-alerts\.yml$/, { status: 404, message: 'Not Found' }], /GitHub has no workflow/],
  ] as const)('warns when the reads %s', async (_, answer, what) => {
    const lines = await check(good([[...answer]]));
    expect(notOk(lines)).toEqual([expect.objectContaining({ group: 'GitHub', mark: 'warning', what: expect.stringMatching(what) })]);
  });

  it('warns about an edited workflow, as about zforge.yml', async () => {
    const lines = await check(good([], { [ALERTS_WF]: `${base[ALERTS_WF]!}# mine\n` }));
    expect(notOk(lines)).toEqual([expect.objectContaining({ what: `${ALERTS_WF} is not as the install left it` })]);
  });
});

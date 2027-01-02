import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { fullRunner, type FullRunner, type OnTerminal } from '../src/cli/runner.js';
import { askTerminal, Stopped } from '../src/member/ask.js';
import { UNTESTED } from '../src/member/setup/text.js';
import { memberMain } from '../src/member/main.js';
import { freshRegistry } from './helpers/fresh-fixture.js';
import { SETUP_GH, startState } from './helpers/setup-gh.js';

let root: string;
let cli: string;
let registry: string;
const before = { ...process.env };

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'member-setup-')));
  cli = join(root, 'zforge.mjs');
  writeFileSync(cli, '// zforge of this test\n');
  registry = freshRegistry(root);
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

const NODE = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test', build: 'tsc' } }),
  'package-lock.json': '{}',
  '.gitignore': 'node_modules/\n',
  'src/index.js': '',
};
const WITH_AUTH = { ...NODE, 'src/auth/login.js': '' };

type State = ReturnType<typeof startState> & Record<string, any>;

interface Scene {
  dir: string;
  work: string;
  origin: string;
  state: () => State;
  set: (o: Record<string, unknown>) => void;
  calls: () => string;
  posted: () => { title: string; head: string; base: string; body: string };
  show: (ref: string, path: string) => string;
  branches: () => string[];
  merge: () => void;
}

/** `files` as the default branch of the stand-in GitHub (none: a repository without a commit), and a member's checkout. */
function scene(files: Record<string, string> = NODE, state: Record<string, unknown> = {}): Scene {
  const dir = mkdtempSync(join(root, 's-'));
  const work = join(dir, 'work');
  const bin = join(dir, 'bin');
  const temp = join(dir, 'tmp');
  const origin = join(dir, 'github', 'o', 'r.git');
  for (const d of [work, bin, temp, origin]) mkdirSync(d, { recursive: true });
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  git(work, 'init', '-q', '-b', 'main');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(work, name)), { recursive: true });
    writeFileSync(join(work, name), text);
  }
  if (Object.keys(files).length > 0) {
    git(work, 'add', '-A', '-f');
    git(work, 'commit', '-qm', 'init');
    git(work, 'push', '-q', origin, 'main');
  }
  git(work, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
  git(work, 'config', 'user.name', 'Mem Ber');
  git(work, 'config', 'user.email', 'member@example.com');
  writeFileSync(join(bin, 'gh'), SETUP_GH);
  chmodSync(join(bin, 'gh'), 0o755);
  const file = join(dir, 'state.json');
  writeFileSync(file, JSON.stringify({ ...startState(), ...state }));
  Object.assign(process.env, { PATH: `${bin}:${before['PATH']}`, TMPDIR: temp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
  const read = (): State => JSON.parse(readFileSync(file, 'utf8')) as State;
  return {
    dir, work, origin,
    state: read,
    set: (o) => writeFileSync(file, JSON.stringify({ ...read(), ...o })),
    calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : ''),
    posted: () => JSON.parse(readFileSync(join(dir, 'posted.json'), 'utf8')) as ReturnType<Scene['posted']>,
    show: (ref, path) => git(origin, 'show', `${ref}:${path}`),
    branches: () => git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter((b) => b !== ''),
    merge: () => {
      git(origin, 'update-ref', 'refs/heads/main', 'refs/heads/zforge-setup/install');
      writeFileSync(file, JSON.stringify({ ...read(), pulls: [] }));
    },
  };
}

interface Ran { code: number; out: string; err: string; asked: string[]; secrets: string[] }
interface Person {
  /** The answers, in the order of the questions; `^C` is Ctrl-C. A question without one is a failure. */
  say?: string[];
  /** No terminal at all. */
  none?: boolean;
  /** Something to ask, but no terminal on both sides (the output is piped). */
  piped?: boolean;
  /** Ctrl-C at the secret prompt. */
  leaveSecret?: boolean;
}

/** Runs `zforge setup <args>`; the checkout must stay as it was and no temporary folder may remain. */
async function setup(s: Scene, args: string[] = [], person: Person = {}): Promise<Ran> {
  const answers = [...(person.say ?? [])];
  let out = '';
  let err = '';
  const asked: string[] = [];
  const secrets: string[] = [];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((x) => ((out += String(x)), true));
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((x) => ((err += String(x)), true));
  const line = async (q: string): Promise<string | undefined> => {
    if (person.none) return undefined;
    asked.push(q);
    const a = answers.shift();
    if (a === undefined) throw new Error(`no answer for: ${q}`);
    out += `${q}${a}\n`;
    if (a === '^C') throw new Stopped();
    return a;
  };
  const terminal: OnTerminal = async (_file, argv) => {
    secrets.push(argv.slice(2).join(' '));
    if (person.leaveSecret) return 130;
    const st = s.state();
    const at = argv.indexOf('--env');
    s.set(at < 0 ? { secrets: [...st['secrets'], argv[2]] } : { envSecrets: { ...st['envSecrets'], [argv[at + 1]!]: [argv[2]] } });
    return 0;
  };
  const code = await memberMain(['setup', ...args], { cwd: s.work, host: pathToFileURL(join(s.dir, 'github')).href, cli, registry, line, terminal, tty: person.none !== true && person.piped !== true });
  stdout.mockRestore();
  stderr.mockRestore();
  expect(readdirSync(join(s.dir, 'tmp')), 'temporary folders').toEqual([]);
  expect(git(s.work, 'status', '--porcelain'), 'the checkout').toBe('');
  return { code, out, err, asked, secrets };
}

const BRANCH = 'zforge-setup/install';
const writes = (s: Scene): string[] => s.calls().split('\n').filter((l) => / api -X | secret set | -f title/.test(l)).map((l) => l.replace(/ --input .*$/, '').replace(/^\S+ /, ''));
/** Words of zforge's insides, which a newcomer does not meet. */
const JARGON = /\b(harness|gates?|tiers?|render\w*|fingerprint\w*|evidence)\b/i;
/** Enter at every question of a project without risky folders: commands, agents, deploy, then go ahead. */
const ENTER = ['', '', '', 'y'];

function refused(s: Scene, r: Ran, code: number, message: RegExp): void {
  expect(r.code, r.err).toBe(code);
  expect(r.err).toMatch(message);
  expect(r.err.trimEnd().split('\n').length, r.err).toBe(1);
  expect(writes(s)).toEqual([]);
  expect(s.branches()).not.toContain(BRANCH);
}

describe('zforge setup, the first run', () => {
  it('asks, lists, makes the GitHub changes, opens one pull request and says what is next', async () => {
    const s = scene(WITH_AUTH);
    const r = await setup(s, [], { say: ['', '', '', '', '', 'y'] });
    expect(r, r.err).toMatchObject({ code: 0, secrets: ['ANTHROPIC_API_KEY --repo o/r'] });
    expect(r.asked).toHaveLength(6);
    expect(r.out).toBe(FIRST_RUN);
    expect(r.out).not.toMatch(JARGON);
    expect(r.err).toBe('');

    expect(s.branches().sort()).toEqual(['main', BRANCH]);
    expect(git(s.origin, 'rev-list', '--count', `main..${BRANCH}`)).toBe('1');
    const cfg = parse(s.show(BRANCH, 'zforge.yaml')) as Record<string, any>;
    expect(cfg).toMatchObject({ client: 'r', agents: [{ harness: 'claude-code', auth: 'anthropic-key' }], reviewers: ['octo'], stack: { testCommand: 'npm test', installCommand: 'npm ci', buildCommand: 'npm run build' } });
    expect(cfg['tiers'].rules).toEqual([{ tier: 'high', paths: ['src/auth/**'] }]);
    expect(s.show(BRANCH, '.github/CODEOWNERS')).toContain('/zforge.yaml @octo');
    expect(s.posted()).toMatchObject({ head: BRANCH, base: 'main', title: 'zforge: set up' });
    expect(s.posted().body).not.toMatch(JARGON);
    expect(s.posted().body).toContain('- secret ANTHROPIC_API_KEY\n');
    // No branch rule before the files are merged, the secret last, then the push.
    // (The secret is asked for by the terminal of this test, not by the stand-in gh.)
    expect(writes(s).map((w) => w.split(' -f ')[0])).toEqual([
      'api -X POST repos/o/r/labels', 'api -X POST repos/o/r/labels', 'api -X POST repos/o/r/labels', 'api -X POST repos/o/r/labels', 'api -X POST repos/o/r/labels',
      'api -X PUT repos/o/r/actions/permissions/workflow', 'api repos/o/r/pulls',
    ]);
    expect(s.state()['rules']).toEqual([]);
  });

  it('every gh call of setup goes to github.com, whatever host gh is set to', async () => {
    const s = scene();
    process.env['GH_HOST'] = 'github.example.com';
    expect((await setup(s, [], { say: ENTER })).code).toBe(0);
    expect(new Set(s.calls().trim().split('\n').map((l) => l.split(' ')[0]))).toEqual(new Set(['github.com']));
  });

  it('answers by flag, and asks nothing', async () => {
    const s = scene(WITH_AUTH);
    const r = await setup(s, ['--test', 'make test', '--install', 'none', '--build', 'make', '--agents', 'licence', '--deploy', 'node deploy.mjs && echo ok', '--environment', 'sandbox', '--deploy-secret', 'DEPLOY_TOKEN',
      '--owner', '@o/team', '--reviewer', '@Alice', '--reviewer', 'bob', '--high-risk', 'src/index.js', '--high-risk', 'src/auth', '--client', 'acme', '--yes-github']);
    expect(r, r.err).toMatchObject({ code: 0, asked: [], secrets: ['CLAUDE_CODE_OAUTH_TOKEN --repo o/r', 'DEPLOY_TOKEN --repo o/r --env sandbox'] });
    const cfg = parse(s.show(BRANCH, 'zforge.yaml')) as Record<string, any>;
    expect(cfg).toMatchObject({ client: 'acme', agents: [{ auth: 'claude-licence' }], reviewers: ['Alice', 'bob'], stack: { testCommand: 'make test', buildCommand: 'make' }, deploy: { command: 'node deploy.mjs && echo ok', environment: 'sandbox', approval: 'environment', secrets: ['DEPLOY_TOKEN'] } });
    expect(cfg['stack'].installCommand).toBeUndefined();
    expect(cfg['tiers'].rules[0].paths).toEqual(['src/index.js', 'src/auth/**']);
    expect(s.show(BRANCH, '.github/CODEOWNERS')).toContain('/zforge.yaml @o/team');
    expect(s.state()['environments']).toEqual({ sandbox: true });
    expect(r.out).toContain('claude setup-token');
    expect(r.out).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(r.out).toContain('node deploy.mjs && echo ok');
  });

  it('a typed deploy command is shown again, "no" is not one, and the reviewers get the environment', async () => {
    const s = scene();
    const r = await setup(s, [], { say: ['', '', 'yes', 'node scripts/deploy.mjs', 'alice', 'y'] });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toContain('which asks alice to approve each deploy');
    expect(r.out.slice(0, r.out.indexOf('Go ahead?'))).toContain('Deploy command: node scripts/deploy.mjs');
    expect(s.state()['environments']).toEqual({ staging: true });
    expect(parse(s.show(BRANCH, 'zforge.yaml'))).toMatchObject({ reviewers: ['alice'], deploy: { command: 'node scripts/deploy.mjs' } });
  });

  it('"no deploy" typed as a word is no deploy, and no environment is made', async () => {
    const s = scene();
    const r = await setup(s, ['--deploy-secret', 'X'], { say: ['', '', 'no'] });
    refused(s, r, 2, /--deploy-secret/);
    const t = scene();
    expect((await setup(t, [], { say: ['', '', 'no', 'y'] })).code).toBe(0);
    expect(t.state()['environments']).toEqual({});
    expect(parse(t.show(BRANCH, 'zforge.yaml'))).toMatchObject({ gates: { medium: ['spec', 'plan'] } });
  });

  it('other commands can be typed; a command with shell characters is refused with what to do', async () => {
    const s = scene();
    const r = await setup(s, [], { say: ['n', 'npm run ci && echo', 'npm run ci', '-', '', '', '', 'y'] });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toMatch(/npm run ci && echo.*one plain command/s);
    const cfg = parse(s.show(BRANCH, 'zforge.yaml')) as Record<string, any>;
    expect(cfg['stack']).toMatchObject({ testCommand: 'npm run ci', buildCommand: 'npm run build' });
    expect(cfg['stack'].installCommand).toBeUndefined();
    const t = scene();
    refused(t, await setup(t, ['--test', 'a; b', '--yes']), 2, /"a; b" is not one plain command.*one script of your project and give that$/m);
  });

  it('nothing detected: the test command is asked without a suggestion, and --yes does not guess one', async () => {
    const t = scene({ 'README.md': 'x' });
    refused(t, await setup(t, ['--yes']), 2, /--test/);
    const u = scene({ 'README.md': 'x' });
    const r = await setup(u, [], { say: ['make test', '', '', '', 'y'] });
    expect(r.code, r.err).toBe(0);
    expect(r.asked[0]).not.toContain('[');
    expect(parse(u.show(BRANCH, 'zforge.yaml'))).toMatchObject({ stack: { testCommand: 'make test' } });
  });

  it('names the other project types of a monorepo', async () => {
    const s = scene({ ...NODE, 'go.mod': 'module x\n' });
    const r = await setup(s, [], { say: ENTER });
    expect(r.out).toContain('go.mod');
    expect(r.asked[0]).toContain('[Y/n]');
  });

  it('without a terminal a missing answer names its flag, and --yes does not accept the GitHub changes', async () => {
    const s = scene();
    refused(s, await setup(s, [], { none: true }), 2, /--yes/);
    refused(s, await setup(s, ['--yes'], { none: true }), 2, /--yes-github/);
    const r = await setup(s, ['--yes', '--yes-github'], { none: true });
    expect(r, r.err).toMatchObject({ code: 1, secrets: [] });
    expect(r.out).toContain('gh secret set ANTHROPIC_API_KEY --repo o/r');
    expect(r.out).toContain(NOT_SET);
    expect(s.posted().body).toContain('**The secret ANTHROPIC_API_KEY is not set');
  });

  it('Go ahead: the suggested answer is no, and no changes nothing', async () => {
    const s = scene();
    const r = await setup(s, [], { say: ['', '', '', ''] });
    expect(r.code).toBe(1);
    expect(r.out).toContain('Nothing was changed');
    expect(writes(s)).toEqual([]);
    expect(s.branches()).toEqual(['main']);
  });

  it('Ctrl-C at a question changes nothing', async () => {
    for (const say of [['^C'], ['', '', '', '^C']]) {
      const s = scene();
      const r = await setup(s, [], { say });
      expect(r.code).toBe(130);
      expect(r.err).toContain('nothing was changed');
      expect(writes(s)).toEqual([]);
      expect(s.branches()).toEqual(['main']);
    }
  });

  it('--dry-run asks, shows the file and the list, and writes nothing', async () => {
    const s = scene(NODE, { scopes: 'repo' });
    const r = await setup(s, ['--dry-run'], { say: ['', '', ''] });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toContain('testCommand: npm test');
    expect(r.out).toContain('+ label zforge');
    expect(r.out).toContain('--dry-run: nothing was changed');
    expect(writes(s)).toEqual([]);
    expect(s.branches()).toEqual(['main']);
  });

  it('a secret prompt that is left: the pull request is still opened, and says that the secret is missing', async () => {
    const s = scene();
    const r = await setup(s, [], { say: ENTER, leaveSecret: true });
    expect(r.code, r.err).toBe(1);
    expect(s.posted().body).toContain('**The secret ANTHROPIC_API_KEY is not set');
    expect(r.out.trimEnd().split('\n').at(-1)).toMatch(/ANTHROPIC_API_KEY.*`zforge setup`/);
  });

  it('a later step on GitHub fails: it says what was done and what a second run does, and still opens the pull request', async () => {
    const s = scene(NODE, { fail: ['PUT .*actions/permissions', 409, 'Conflict'] });
    const r = await setup(s, [], { say: ENTER });
    expect(r.code).toBe(1);
    expect(r.out).toContain('Done: label zforge');
    expect(r.out).toContain('GitHub said: Conflict (409)');
    expect(r.out).toMatch(/Not done: .*secret ANTHROPIC_API_KEY/);
    expect(r.out).toContain('zforge setup');
    expect(s.branches()).toContain(BRANCH);
    expect(r.secrets).toEqual([]);
    expect(s.posted().body).toContain('is not set');
  });

  it('an organisation that forbids the Actions switch: says who can change it, and goes on with the rest', async () => {
    const s = scene(NODE, { fail: ['PUT .*actions/permissions', 409, 'Conflict'], organisation: true });
    const r = await setup(s, [], { say: ENTER });
    expect(r).toMatchObject({ code: 1, secrets: ['ANTHROPIC_API_KEY --repo o/r'] });
    expect(r.out).toContain('Not allowed: let GitHub Actions create and approve pull requests\n  your organisation does not allow it: an organisation owner must turn on');
    expect(s.posted().body).toMatch(/## GitHub settings not made yet\n\n- let GitHub Actions create and approve pull requests: your organisation/);
    s.merge();
    const again = await setup(s, [], { say: ['y'] });
    expect(again.code).toBe(1);
    expect(s.state()['rules']).toHaveLength(1);
    expect(again.out).toContain('an organisation owner');
    expect(again.out).not.toContain('zforge is set up');
  });

  it('--deploy-approval answers the label question', async () => {
    const flags = ['--agents', 'key', '--deploy', 'node d.mjs', '--reviewer', 'alice', '--test', 'npm test', '--yes', '--yes-github'];
    const s = scene(NODE, { private: true, organisation: true });
    const r = await setup(s, [...flags, '--deploy-approval', 'label'], { none: true });
    // Without a terminal gh cannot ask for the secret.
    expect(r, r.err).toMatchObject({ code: 1, asked: [] });
    expect(r.out).toContain(NOT_SET);
    expect(r.out).toContain('anyone who can add labels can approve a deploy');
    expect(parse(s.show(BRANCH, 'zforge.yaml'))).toMatchObject({ deploy: { approval: 'label' } });
    const t = scene(NODE, { private: true, organisation: true });
    const no = await setup(t, [...flags, '--deploy-approval', 'environment'], { none: true });
    expect(no).toMatchObject({ code: 1, asked: [] });
    expect(no.out).toContain('Nothing was changed');
    expect(writes(t)).toEqual([]);
    const u = scene(NODE, { refuseReviewers: true });
    const refusedByGithub = await setup(u, [...flags, '--deploy-approval', 'environment'], { none: true });
    expect(refusedByGithub).toMatchObject({ code: 1, asked: [] });
    expect(refusedByGithub.out).toContain('Nothing was pushed');
    expect(u.branches()).toEqual(['main']);
    refused(scene(), await setup(scene(), ['--deploy-approval', 'weak']), 2, /--deploy-approval takes environment or label/);
    const v = scene();
    refused(v, await setup(v, ['--deploy', 'none', '--deploy-approval', 'label', '--yes'], { none: true }), 2, /--deploy-approval needs a deploy/);
  });

  it('a private repository whose plan has no required reviewers: asks before the list, and "no" changes nothing', async () => {
    const s = scene(NODE, { private: true, organisation: true });
    const r = await setup(s, [], { say: ['', '', 'node d.mjs', '', ''] });
    expect(r.code).toBe(1);
    expect(r.asked.at(-1)).toContain('zforge:deploy-approved');
    expect(r.asked.at(-1)).toContain('[y/N]');
    expect(writes(s)).toEqual([]);
    const t = scene(NODE, { private: true, organisation: true });
    const yes = await setup(t, [], { say: ['', '', 'node d.mjs', '', 'y', 'y'] });
    expect(yes.code, yes.err).toBe(0);
    expect(parse(t.show(BRANCH, 'zforge.yaml'))).toMatchObject({ deploy: { approval: 'label' } });
    expect(t.state()['labels']).toContain('zforge:deploy-approved');
    expect(t.state()['environments']).toEqual({});
  });

  // The repository is o/r: with the login `o` it is the member's own account.
  const OWN = { private: true, login: 'o', plan: null, refuseReviewers: true };

  it('a private repository of a personal account: the label is asked before the list, though GitHub names no plan', async () => {
    for (const state of [OWN, { ...OWN, plan: 'refused' }, { ...OWN, login: 'octo' }, { ...OWN, plan: 'pro' }]) {
      const s = scene(NODE, state);
      const r = await setup(s, [], { say: ['', '', 'node d.mjs', '', 'n'] });
      expect(r.code, JSON.stringify(state)).toBe(1);
      expect(r.asked.at(-1), JSON.stringify(state)).toContain('zforge:deploy-approved');
      expect(r.out).not.toContain('I will change these GitHub settings');
      expect(writes(s)).toEqual([]);
    }
    const t = scene(NODE, OWN);
    const yes = await setup(t, [], { say: ['', '', 'node d.mjs', '', 'y', 'y'] });
    expect(yes.code, yes.err).toBe(0);
    expect(yes.out.split('I will change these GitHub settings')).toHaveLength(2);
    expect(yes.out).not.toContain('GitHub does not take required reviewers');
    expect(t.state()['environments']).toEqual({});
    expect(parse(t.show(BRANCH, 'zforge.yaml'))).toMatchObject({ deploy: { approval: 'label' } });
  });

  it('the label is not asked ahead for a public repository, a plan with another name, or an organisation with no plan to read', async () => {
    for (const state of [{ ...OWN, private: false }, { ...OWN, plan: 'something-new' }, { ...OWN, organisation: true }]) {
      const s = scene(NODE, state);
      const r = await setup(s, [], { say: ['', '', 'node d.mjs', '', 'n'] });
      expect(r.code, JSON.stringify(state)).toBe(1);
      expect(r.asked.at(-1), JSON.stringify(state)).toContain('Make these changes');
    }
  });

  it('--deploy-approval environment with no plan to read is left to GitHub', async () => {
    const s = scene(NODE, OWN);
    const r = await setup(s, ['--deploy-approval', 'environment'], { say: ['', '', 'node d.mjs', '', 'y'] });
    expect(r.code).toBe(1);
    expect(r.out).toContain('GitHub does not take required reviewers');
    expect(writes(s).join('\n')).toContain('environments/staging');
  });

  it('a plan GitHub did not name is told as a guess, and a named plan as a fact', async () => {
    const guess = await setup(scene(NODE, OWN), [], { say: ['', '', 'node d.mjs', '', 'n'] });
    expect(guess.out).toContain("GitHub did not name this account's plan. Personal accounts normally cannot require a person to approve a deploy in a private repository. If yours can, run setup again with --deploy-approval environment.");
    expect(guess.out).not.toContain('its plan has no environment reviewers');
    const known = await setup(scene(NODE, { ...OWN, plan: 'free' }), [], { say: ['', '', 'node d.mjs', '', 'n'] });
    expect(known.out).toContain('its plan has no environment reviewers');
    expect(known.out).not.toContain('--deploy-approval environment');
  });

  it('the no-terminal error names --deploy-approval environment only for a plan GitHub did not name', async () => {
    const flags = ['--agents', 'key', '--deploy', 'node d.mjs', '--reviewer', 'alice', '--test', 'npm test', '--high-risk', 'none'];
    const guess = await setup(scene(NODE, OWN), flags, { none: true });
    expect(guess.code).toBe(2);
    expect(guess.err).toContain('--deploy-approval environment if your account can require reviewers');
    const known = await setup(scene(NODE, { ...OWN, plan: 'free' }), flags, { none: true });
    expect(known.code).toBe(2);
    expect(known.err).toContain('--deploy-approval label');
    expect(known.err).not.toContain('--deploy-approval environment');
  });

  it('--yes, and --dry-run without a terminal, stop when GitHub names no plan and change nothing', async () => {
    for (const mode of [['--yes', '--yes-github'], ['--dry-run']]) {
      const s = scene(NODE, OWN);
      const r = await setup(s, [...mode, '--deploy', 'node d.mjs', '--test', 'npm test'], { none: true });
      expect(r, r.err).toMatchObject({ code: 1, asked: [] });
      expect(r.out, mode[0]).toContain('Nothing was changed');
      expect(writes(s), mode[0]).toEqual([]);
      expect(s.branches()).toEqual(['main']);
    }
  });

  it('an owner type GitHub does not name is left to its refusal', async () => {
    const s = scene(NODE, { ...OWN, noOwnerType: true });
    const r = await setup(s, [], { say: ['', '', 'node d.mjs', '', 'n'] });
    expect(r.code).toBe(1);
    expect(r.asked.at(-1)).toContain('Make these changes');
  });

  it('a pull request that was not opened after --deploy-approval environment names that flag again', async () => {
    const s = scene(NODE, { ...OWN, refuseReviewers: false, fail: ['GET repos/o/r/pulls$', 422, 'Validation Failed'] });
    const r = await setup(s, ['--deploy-approval', 'environment'], { say: ['', '', 'node d.mjs', '', 'y'] });
    expect(r.code).toBe(1);
    expect(r.err).toContain('run `zforge setup` again with --deploy-approval environment and give the same answers');
    s.set({ fail: null });
    const again = await setup(s, ['--deploy-approval', 'environment'], { say: ['', '', 'node d.mjs', '', 'y'] });
    expect(again, again.err).toMatchObject({ code: 0 });
    expect(again.out).toContain('Opened pull request #12');
  });

  it('who runs the agents is said before the list, and each secret prompt says what the value looks like', async () => {
    const s = scene();
    const r = await setup(s, ['--deploy-secret', 'DEPLOY_TOKEN'], { say: ['', '2', 'node d.mjs', 'alice', 'y'] });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("\nAI agents: GitHub runs them, paid with one person's Claude subscription\nDeploy command: node d.mjs");
    expect(r.out).toContain('CLAUDE_CODE_OAUTH_TOKEN: gh now asks for the token that `claude setup-token` printed (it starts with `sk-ant-oat`).');
    expect(r.out).toContain('DEPLOY_TOKEN: gh now asks for its value.');
    expect(s.posted().body).toContain("- AI agents: GitHub runs them, paid with one person's Claude subscription");
  });

  it('the label approval is never taken by itself', async () => {
    const s = scene(NODE, { private: true, organisation: true });
    const flags = ['--agents', 'key', '--deploy', 'node d.mjs', '--reviewer', 'alice', '--test', 'npm test'];
    refused(s, await setup(s, flags, { none: true }), 2, /on a terminal.*--deploy none/);
    const r = await setup(s, [...flags, '--yes', '--yes-github'], { none: true });
    expect(r.code).toBe(1);
    expect(r.out).toContain('Nothing was changed');
    expect(writes(s)).toEqual([]);
  });

  it('GitHub refuses the reviewers: the label approval is asked, the files are written again; "no" stops before the push', async () => {
    const s = scene(NODE, { refuseReviewers: true, private: true, organisation: true, plan: 'something-new' });
    const r = await setup(s, [], { say: ['', '', 'node d.mjs', '', 'y', 'n'] });
    expect(r.code).toBe(1);
    expect(r.out).toContain('Nothing was pushed');
    expect(s.branches()).toEqual(['main']);
    const t = scene(NODE, { refuseReviewers: true });
    const yes = await setup(t, [], { say: ['', '', 'node d.mjs', '', 'y', 'y', 'y'] });
    expect(yes.code, yes.err).toBe(0);
    expect(parse(t.show(BRANCH, 'zforge.yaml'))).toMatchObject({ deploy: { approval: 'label' } });
    expect(t.state()['labels']).toContain('zforge:deploy-approved');
    expect(yes.secrets).toEqual(['ANTHROPIC_API_KEY --repo o/r']);
  });

  it('members\' own computers with nobody else: no folder is high risk, with the reason', async () => {
    const s = scene(WITH_AUTH);
    const r = await setup(s, [], { say: ['', '3', '', '', '', 'y'] });
    expect(r, r.err).toMatchObject({ code: 0, secrets: [] });
    expect(r.out).toContain('cannot approve');
    expect(parse(s.show(BRANCH, 'zforge.yaml'))).toMatchObject({ agents: [], localHarnesses: ['claude-code'], reviewers: [], tiers: { default: 'medium' } });
    expect((parse(s.show(BRANCH, 'zforge.yaml')) as any).tiers.rules).toBeUndefined();
    expect(s.posted().body).toContain('src/auth/**');
    expect(r.out.trimEnd().split('\n').at(-1)).toContain('zforge setup');
  });

  it('members\' own computers with a deploy: the member approves the deploys, and still no folder is high risk', async () => {
    const s = scene(WITH_AUTH);
    const r = await setup(s, ['--agents', 'local', '--deploy', 'node d.mjs', '--reviewer', 'octo', '--yes', '--yes-github']);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(parse(s.show(BRANCH, 'zforge.yaml'))).toMatchObject({ reviewers: ['octo'] });
    expect((parse(s.show(BRANCH, 'zforge.yaml')) as any).tiers.rules).toBeUndefined();
  });

  it('a reviewer must be a known person with write access, and at most six', async () => {
    const s = scene(WITH_AUTH);
    refused(s, await setup(s, ['--reviewer', 'ghost', '--yes', '--yes-github']), 2, /ghost cannot review/);
    refused(s, await setup(s, ['--reviewer', 'reader', '--yes', '--yes-github']), 2, /reader cannot review/);
    refused(s, await setup(s, ['--reviewer', 'a b', '--yes', '--yes-github']), 2, /cannot review/);
    refused(s, await setup(s, [...'abcdefg'].flatMap((n) => ['--reviewer', n])), 2, /at most six/);
    const r = await setup(s, [], { say: ['', '', '', '', 'ghost', 'alice bob', 'y'] });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('ghost cannot review');
  });

  it('a login that is not an admin: the pull request is opened, and the settings are a list for an admin', async () => {
    const s = scene(NODE, { admin: false });
    const r = await setup(s, [], { say: ['', '', '', ''] });
    expect(r, r.err).toMatchObject({ code: 0, secrets: [] });
    expect(r.out).toContain('not an admin');
    expect(r.out).toContain('+ label zforge');
    expect(r.out).toContain('gh secret set ANTHROPIC_API_KEY --repo o/r');
    expect(writes(s).filter((w) => !w.includes('/pulls '))).toEqual([]);
    expect(s.posted().body).toContain('admin');
  });

  it('a project with required checks: says how to start them on zforge\'s pull requests', async () => {
    const s = scene(NODE, { checks: ['ci'] });
    const r = await setup(s, [], { say: ENTER });
    expect(r.out).toMatch(/does not start them.*close and reopen/s);
    expect(r.out).toContain('docs/guides/set-up-by-hand.md');
  });

  it('warnings of the install are in the pull request, not on the terminal', async () => {
    const s = scene({ ...NODE, '.prettierrc': '{}', 'eslint.config.js': '' });
    const r = await setup(s, [], { say: ENTER });
    expect(r.out + r.err).not.toContain('ESLint');
    expect(s.posted().body).toContain('ESLint');
  });

  it('refused in one line: a fork, an empty repository, no write access, no workflow permission, a left branch', async () => {
    let s = scene(NODE, { fork: true });
    refused(s, await setup(s), 1, /fork/);
    s = scene({});
    refused(s, await setup(s), 1, /no commit/);
    s = scene(NODE, { push: false, admin: false });
    refused(s, await setup(s), 1, /cannot write to o\/r/);
    s = scene(NODE, { scopes: 'repo' });
    refused(s, await setup(s), 1, /workflow/);
    s = scene();
    git(s.work, 'push', '-q', s.origin, `main:${BRANCH}`);
    const r = await setup(s);
    expect(r).toMatchObject({ code: 1, asked: [] });
    expect(r.err).toMatch(OTHER_CONTENT);
    expect(writes(s)).toEqual([]);
  });
});

describe('zforge setup, run again', () => {
  it('with the pull request open it is named, and nothing is asked or changed', async () => {
    const s = scene();
    await setup(s, [], { say: ENTER });
    const was = writes(s);
    const r = await setup(s);
    expect(r).toMatchObject({ code: 0, asked: [] });
    expect(r.out).toContain('#12');
    expect(r.out).toContain('https://github.com/o/r/pull/12');
    expect(writes(s)).toEqual(was);
  });

  it('after the merge only what is missing is asked, with the branch rule; then it says zforge is set up', async () => {
    const s = scene(NODE, { checks: ['ci'] });
    await setup(s, [], { say: ENTER, leaveSecret: true });
    s.merge();
    const r = await setup(s, [], { say: ['y'] });
    expect(r, r.err).toMatchObject({ code: 0, secrets: ['ANTHROPIC_API_KEY --repo o/r'] });
    expect(r.out).toBe(SECOND_RUN);
    expect(r.asked).toHaveLength(1);
    expect(s.state()['rules']).toHaveLength(1);
    const again = await setup(s);
    expect(again).toMatchObject({ code: 0, asked: [], secrets: [] });
    expect(again.out).toContain('zforge is set up.');
    expect(again.out.trimEnd().split('\n').at(-1)).toContain('https://github.com/o/r/issues/new?template=zforge-change.yml');
  });

  it('the key of github.app is not asked for: zforge identity is named, and it is finished', async () => {
    const s = scene();
    await setup(s, [], { say: ENTER });
    s.merge();
    git(s.work, 'pull', '-q', s.origin, 'main');
    const yaml = join(s.work, 'zforge.yaml');
    writeFileSync(yaml, `${readFileSync(yaml, 'utf8')}\ngithub:\n  app:\n    slug: zforge-o\n    clientId: Iv23liAbCdEf\n    botId: 4242\n`);
    git(s.work, 'commit', '-qam', 'the App');
    git(s.work, 'push', '-q', s.origin, 'HEAD:main');
    const r = await setup(s, [], { say: ['y'] });
    expect(r, r.err).toMatchObject({ code: 0, secrets: [] });
    expect(r.out).toContain('zforge identity --key-file <file.pem> --client-id Iv23liAbCdEf');
    expect(r.out).toContain('zforge is set up');
  });

  it('with approvals.reviewersOnly a missing approval label is explained with who adds it', async () => {
    const s = scene();
    await setup(s, [], { say: ENTER, leaveSecret: true });
    s.merge();
    git(s.work, 'pull', '-q', s.origin, 'main');
    const yaml = join(s.work, 'zforge.yaml');
    writeFileSync(yaml, `${readFileSync(yaml, 'utf8').replace(/^reviewers:.*(\n +- .*)*/m, 'reviewers: [octo]')}\napprovals:\n  reviewersOnly: true\n`);
    git(s.work, 'commit', '-qam', 'only reviewers approve');
    git(s.work, 'push', '-q', s.origin, 'HEAD:main');
    s.set({ labels: ['zforge'] });
    const r = await setup(s, ['--dry-run']);
    expect(r.out).toContain('(a reviewer with write access (octo) adds it to approve the spec: the written description of what will be built)');
    expect(r.out).toContain('(a reviewer with write access (octo) adds it to approve the plan: how it will be built)');
  });

  it('a wrong setting is named with its fix, and zforge.yaml is not changed', async () => {
    const s = scene();
    await setup(s, [], { say: ENTER });
    s.merge();
    git(s.work, 'fetch', '-q', s.origin, 'main');
    git(s.work, 'reset', '-q', '--hard', 'FETCH_HEAD');
    const yaml = join(s.work, 'zforge.yaml');
    writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('defaultBranch: "main"', 'defaultBranch: "trunk"'));
    git(s.work, 'commit', '-qam', 'x');
    git(s.work, 'push', '-q', s.origin, 'HEAD:main');
    const r = await setup(s, [], { say: ['y'] });
    expect(r.out).toContain('codeHost.defaultBranch');
    expect(r.out).toContain('zforge settings set codeHost.defaultBranch main');
    expect(r.out).not.toContain('zforge is set up');
    expect(r.code).toBe(1);
    expect(s.branches().sort()).toEqual(['main', BRANCH]);
  });

  it('a deploy environment that nobody is named to approve is not finished', async () => {
    const s = scene();
    await setup(s, [], { say: ['', '', 'node d.mjs', 'alice', 'y'] });
    s.merge();
    git(s.work, 'fetch', '-q', s.origin, 'main');
    git(s.work, 'reset', '-q', '--hard', 'FETCH_HEAD');
    const yaml = join(s.work, 'zforge.yaml');
    writeFileSync(yaml, readFileSync(yaml, 'utf8').replace(/^reviewers:.*(\n +- .*)*/m, 'reviewers: []'));
    git(s.work, 'commit', '-qam', 'x');
    git(s.work, 'push', '-q', s.origin, 'HEAD:main');
    s.set({ environments: {} });
    const r = await setup(s, [], { say: ['y'] });
    expect(r.out).toContain('zforge.yaml names none in reviewers');
    expect(r.out).toContain('Not finished: name reviewers in zforge.yaml as above, then run `zforge setup` again.');
    expect(r.out).not.toContain('zforge is set up');
    expect(r.code).toBe(1);
  });

  it('a login that is not an admin gets the list, and nothing is changed', async () => {
    const s = scene();
    await setup(s, [], { say: ENTER });
    s.merge();
    s.set({ admin: false });
    const was = writes(s);
    const r = await setup(s);
    expect(r).toMatchObject({ code: 0, asked: [] });
    expect(r.out).toContain('admin');
    expect(r.out).not.toContain('zforge is set up.');
    expect(writes(s)).toEqual(was);
  });
});

describe('zforge setup: questions on the terminal', () => {
  it('without a terminal there is no answer', async () => {
    const tty = process.stdin.isTTY;
    process.stdin.isTTY = false;
    expect(await askTerminal('x? ')).toBeUndefined();
    process.stdin.isTTY = tty;
  });
});

const AGENT = ['--agents', 'key', '--test', 'npm test'];
const YES = [...AGENT, '--yes', '--yes-github'];
const BOTH = 'Make these changes and open the pull request';

/** Runs `zforge setup` and, at the first gh or git call that matches `at`, does what a signal does. */
async function stopped(s: Scene, at: RegExp, say: string[]): Promise<{ code: number | undefined; err: string; left: string[] }> {
  const before = new Set(process.listeners('SIGINT'));
  let code: number | undefined;
  let left: string[] = [];
  let err = '';
  let snapshot: string | undefined;
  vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { code = c; }) as never);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation((x) => ((err += String(x)), true));
  const run: FullRunner = async (file, args, env) => {
    const result = await fullRunner(file, args, env);
    if (snapshot === undefined && at.test(`${file} ${args.join(' ')}`)) {
      for (const h of process.listeners('SIGINT')) if (!before.has(h)) h('SIGINT');
      snapshot = err;
      left = readdirSync(join(s.dir, 'tmp'));
    }
    return result;
  };
  const answers = [...say];
  await memberMain(['setup'], { cwd: s.work, host: pathToFileURL(join(s.dir, 'github')).href, cli, registry, line: async () => answers.shift(), terminal: async () => 0, tty: true, settingsRun: run });
  vi.restoreAllMocks();
  return { code, err: snapshot ?? '', left };
}

describe('zforge setup: review findings', () => {
  it('I1: a password in a command is refused before anything, and is not printed', async () => {
    for (const flags of [['--deploy', 'deploy --token hunter2abc'], ['--deploy', 'curl https://u:pw9zz@h.x/'], ['--test', 'make test TOKEN=hunter2abc'], ['--install', 'pip install --password hunter2abc'], ['--build', 'make API_KEY=hunter2abc']]) {
      const s = scene();
      const r = await setup(s, [...flags, '--yes', '--yes-github']);
      refused(s, r, 2, /password or token/);
      expect(r.out + r.err).not.toMatch(/hunter2abc|pw9zz/);
      if (flags[0] === '--deploy') expect(r.err).toContain('--deploy-secret');
    }
    // Typed: asked again.
    const t = scene();
    const r = await setup(t, [], { say: ['n', 'make TOKEN=hunter2abc', 'npm test', '', '', '', 'd --token hunter2abc', 'curl -H "Authorization: Bearer $TOKEN" https://h.x', 'alice', 'y'] });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out.match(/password or token/g)).toHaveLength(2);
    expect(t.show(BRANCH, 'zforge.yaml')).not.toContain('hunter2abc');
  });

  it('I2: a high-risk path that matches no tracked file is refused, and asked again on a terminal', async () => {
    for (const path of ['src/Auth', 'nope/x', '**/*.tf', '/']) {
      const s = scene(WITH_AUTH);
      refused(s, await setup(s, ['--high-risk', path, ...YES]), 2, /--high-risk.*matches no file/);
    }
    const s = scene({ ...WITH_AUTH, 'src/[id]/page.js': '' });
    const r = await setup(s, ['--high-risk', '/src/auth', '--high-risk', './src/auth/', '--high-risk', '**/*.js', '--high-risk', 'src/[id]', ...YES]);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect((parse(s.show(BRANCH, 'zforge.yaml')) as any).tiers.rules[0].paths).toEqual(['src/auth/**', '**/*.js', 'src/\\[id\\]/**']);
    const t = scene(WITH_AUTH);
    const asked = await setup(t, [], { say: ['', '', '', 'n', 'src/auth nope', './src/auth', '', 'y'] });
    expect(asked, asked.err).toMatchObject({ code: 0 });
    expect(asked.out).toContain('No file of the project matches: nope');
    expect((parse(t.show(BRANCH, 'zforge.yaml')) as any).tiers.rules[0].paths).toEqual(['src/auth/**']);
  });

  it('I3: with nothing to change on GitHub, and for a non-admin, the pull request is asked; --yes accepts it', async () => {
    const all = { labels: ['zforge', 'zforge:spec-approved', 'zforge:plan-approved', 'zforge:ai-review-override', 'zforge:small'], actions: true, secrets: ['ANTHROPIC_API_KEY'] };
    for (const state of [all, { admin: false }]) {
      const s = scene(NODE, state);
      const no = await setup(s, [], { say: ['', '', '', 'n'] });
      expect(no.code).toBe(1);
      expect(no.asked.at(-1)).toBe('Open the pull request? [Y/n] ');
      expect(s.branches()).toEqual(['main']);
      refused(s, await setup(s, AGENT.concat('--deploy', 'none'), { none: true }), 2, /--yes/);
      const yes = await setup(s, ['--yes'], { none: true });
      expect(yes, yes.err).toMatchObject({ code: 0 });
      expect(s.branches()).toContain(BRANCH);
    }
    const t = scene();
    const one = await setup(t, [], { say: ENTER });
    expect(one.asked.at(-1)).toContain(BOTH);
    expect(one.asked).toHaveLength(4);
  });

  it('I4: a signal while GitHub is changed says what was made and to run setup again', async () => {
    const s = scene();
    const r = await stopped(s, /-X PUT repos\/o\/r\/actions/, ENTER);
    expect(r.code).toBe(130);
    expect(r.err).toContain('Made: label zforge, label zforge:spec-approved, label zforge:plan-approved, label zforge:ai-review-override, label zforge:small.');
    expect(r.err).toContain('let GitHub Actions create and approve pull requests may or may not be made');
    expect(r.err).toContain('run `zforge setup` again');
    expect(r.err).not.toContain('nothing was changed');
    const t = scene();
    const pushed = await stopped(t, /api repos\/o\/r\/pulls -f/, ENTER);
    expect(pushed.err).toContain('The branch zforge-setup/install is on GitHub');
    expect(pushed.err).toContain('run `zforge setup` again');
  });

  it('M11: a signal during a write leaves no temporary folder', async () => {
    const s = scene();
    // The body of the request is on disk while gh runs.
    const r = await stopped(s, /-X POST repos\/o\/r\/labels/, ENTER);
    expect(r.code).toBe(130);
    expect(r.left).toEqual([]);
  });

  it('I5: a zforge.yaml that setup did not write: what to do, with no other command', async () => {
    const s = scene({ ...NODE, 'zforge.yaml': 'client: x\n' });
    const r = await setup(s);
    refused(s, r, 1, /zforge\.yaml.*move it away on main, then run this again/);
    expect(r.err).not.toMatch(JARGON);
    expect(r.err).not.toContain('zforge install');
  });

  it('I6: what makes the first run fail is on the terminal and in the pull request, and a missing install command is asked', async () => {
    const s = scene({ 'pyproject.toml': '[project]\nname = "x"\n', '.gitignore': '*.egg-info/\n' });
    const r = await setup(s, [], { say: ENTER });
    expect(r.out.slice(0, r.out.indexOf('Use these commands?'))).toContain('lists pytest neither');
    expect(s.posted().body).toContain('lists pytest neither');
    const t = scene({ Gemfile: '' });
    const ruby = await setup(t, [], { say: ['bundle exec rspec', 'bundle install', '', '', 'y'] });
    expect(ruby, ruby.err).toMatchObject({ code: 0 });
    expect(ruby.asked[1]).toContain('installs');
    expect(ruby.out).toContain('Bundler');
    expect(ruby.out).not.toContain('no commands were written');
    expect(t.posted().body).toContain('Bundler');
    expect(t.posted().body).not.toContain('no commands were written');
    expect(parse(t.show(BRANCH, 'zforge.yaml'))).toMatchObject({ stack: { testCommand: 'bundle exec rspec', installCommand: 'bundle install' } });
    // Detected without an install command.
    const u = scene({ 'pom.xml': '<project/>' });
    expect((await setup(u, [], { say: ['', 'make deps', '', '', 'y'] })).code).toBe(0);
    expect(parse(u.show(BRANCH, 'zforge.yaml'))).toMatchObject({ stack: { testCommand: 'mvn -B test', installCommand: 'make deps' } });
  });

  it('I7: says where to get a key and that Ctrl-C at its prompt is fine', async () => {
    const r = await setup(scene(), [], { say: ENTER });
    expect(r.out.slice(0, r.out.indexOf('Type 1, 2 or 3'))).toMatch(/console\.anthropic\.com\/settings\/keys.*claude setup-token.*Ctrl-C.*zforge setup/);
  });

  it('M1: flags about the project are named as ignored on a project that is set up', async () => {
    const s = scene();
    await setup(s, [], { say: ENTER });
    s.merge();
    const r = await setup(s, ['--agents', 'local', '--deploy', 'x', '--reviewer', 'alice', '--yes-github']);
    expect(r.out).toMatch(/Ignored.*--agents, --deploy, --reviewer.*zforge settings set/);
  });

  it('M2: flags that contradict are refused', async () => {
    const s = scene(WITH_AUTH);
    for (const [flags, message] of [
      [['--test', 'none'], /--test/], [['--test', ''], /--test/], [['--environment', 'e', '--deploy', 'none'], /--environment needs a deploy/],
      [['--environment', 'e', '--yes'], /--environment needs a deploy/],
      [['--high-risk', 'none', '--high-risk', 'src/auth'], /--high-risk/], [['--high-risk', 'src/auth', '--reviewer', ''], /reviewer/],
      [['--high-risk', 'src/auth', '--agents', 'local', '--reviewer', 'octo'], /reviewer/],
    ] as [string[], RegExp][]) refused(s, await setup(s, [...flags, '--yes-github'], { say: ['', '', '', ''] }), 2, message);
  });

  it('M3: a missing deploy secret stops the deploys, not every change', async () => {
    const s = scene(NODE, { secrets: ['ANTHROPIC_API_KEY'] });
    const r = await setup(s, [...AGENT, '--deploy', 'node d.mjs', '--deploy-secret', 'DEPLOY_TOKEN', '--reviewer', 'alice', '--yes', '--yes-github'], { leaveSecret: true });
    expect(r.out + s.posted().body).toContain('no deploy can run');
    expect(r.out + s.posted().body).not.toContain('no change can run');
    // M4: and the list names its environment.
    expect(r.out).toContain('+ secret DEPLOY_TOKEN in environment staging');
    const t = scene();
    await setup(t, [...AGENT, '--deploy', 'node d.mjs', '--deploy-secret', 'DEPLOY_TOKEN', '--reviewer', 'alice', '--yes', '--yes-github']);
    expect(t.posted().body).toContain('- secret DEPLOY_TOKEN in environment staging');
  });

  it('M5: a pull request that was not opened is opened by the next run, with its full text', async () => {
    const s = scene(NODE, { fail: ['GET repos/o/r/pulls$', 422, 'Validation Failed'] });
    const r = await setup(s, [], { say: ENTER, leaveSecret: true });
    expect(r.code).toBe(1);
    expect(r.err).toContain('run `zforge setup` again');
    expect(r.err).not.toContain('--fill');
    const tip = git(s.origin, 'rev-parse', BRANCH);
    // Other answers: it says so, and changes nothing.
    s.set({ fail: null });
    const was = writes(s);
    const other = await setup(s, [], { say: ['', '3', '', 'y'] });
    expect(other.code).toBe(1);
    expect(other.err).toMatch(OTHER_CONTENT);
    expect(writes(s)).toEqual(was);
    const again = await setup(s, [], { say: ['', '', '', 'y'], leaveSecret: true });
    expect(again, again.err).toMatchObject({ code: 1 });
    expect(again.out).toContain(NOT_SET);
    expect(again.out).toContain('Opened pull request #12');
    expect(s.posted().body).toContain('## Your answers');
    expect(s.posted().body).toContain('**The secret ANTHROPIC_API_KEY is not set');
    expect(git(s.origin, 'rev-parse', BRANCH)).toBe(tip);
  });

  it('M5: GitHub refusing the reviewers does not open a branch that holds another approval', async () => {
    const s = scene(NODE, { fail: ['GET repos/o/r/pulls$', 422, 'Validation Failed'] });
    await setup(s, [], { say: ['', '', 'node d.mjs', 'alice', 'y'] });
    s.set({ fail: null, refuseReviewers: true, environments: {} });
    const r = await setup(s, [], { say: ['', '', 'node d.mjs', 'alice', 'y', 'y'] });
    expect(r.code).toBe(1);
    expect(r.err).toContain('with other content than setup would push now, so no pull request was opened');
    expect(r.out).not.toContain('Opened pull request');
  });

  it('M5: a branch with more than what setup pushes is not opened', async () => {
    const s = scene(NODE, { fail: ['GET repos/o/r/pulls$', 422, 'Validation Failed'] });
    await setup(s, [], { say: ENTER });
    s.set({ fail: null });
    git(s.work, 'fetch', '-q', s.origin, BRANCH);
    git(s.work, 'checkout', '-q', '--detach', 'FETCH_HEAD');
    writeFileSync(join(s.work, 'extra.txt'), 'x');
    git(s.work, 'add', 'extra.txt');
    git(s.work, 'commit', '-qm', 'mine');
    git(s.work, 'push', '-q', s.origin, `HEAD:${BRANCH}`);
    git(s.work, 'checkout', '-q', 'main');
    const r = await setup(s);
    expect(r).toMatchObject({ code: 1, asked: [] });
    expect(r.err).toMatch(OTHER_CONTENT);
  });

  it('M6: what cannot work is refused before the questions', async () => {
    let s = scene({ ...NODE, '.github/workflows/zforge.yml': 'mine\n' });
    let r = await setup(s);
    refused(s, r, 1, /its own \.github\/workflows\/zforge\.yml/);
    expect(r.asked).toEqual([]);
    s = scene({ ...NODE, '.claude/settings.json': '{' });
    r = await setup(s);
    refused(s, r, 1, /settings\.json is not valid JSON/);
    expect(r.asked).toEqual([]);
    s = scene();
    for (const flags of [['--client', ''], ['--environment', ''], ['--environment', '${{x}}']]) {
      r = await setup(s, flags);
      refused(s, r, 2, new RegExp(flags[0]!));
      expect(r.asked).toEqual([]);
    }
    s = scene();
    git(s.origin, 'branch', '-m', 'main', 'v2+dev');
    s.set({ defaultBranch: 'v2+dev' });
    r = await setup(s);
    refused(s, r, 1, /default branch named v2\+dev.*only letters/);
    expect(r.asked).toEqual([]);
  });

  it('M7, M8: the project\'s own files: no --force in the pull request, and no link to a form that is not zforge\'s', async () => {
    const s = scene({ ...NODE, '.github/ISSUE_TEMPLATE/zforge-change.yml': 'name: mine\n' });
    await setup(s, [], { say: ENTER });
    expect(s.posted().body).toContain('## Your own files, left alone');
    expect(s.posted().body).not.toMatch(/--force|local edits/);
    s.merge();
    const r = await setup(s, [], { say: ['y'] });
    expect(r.out).toContain('https://github.com/o/r/issues/new');
    expect(r.out).not.toContain('template=zforge-change.yml');
  });

  it('M9: a non-admin is told that an admin finishes', async () => {
    const s = scene(NODE, { admin: false });
    const r = await setup(s, [], { say: ['', '', '', ''] });
    expect(r.out).toContain('an admin runs `zforge setup`');
    expect(r.out).not.toContain('again to finish');
    expect(s.posted().body).toContain('An admin runs `zforge setup`');
    expect(s.posted().body).not.toContain('- Run `zforge setup` again');
    const open = await setup(s);
    expect(open.out).toContain('an admin runs `zforge setup`');
  });

  it('M10: yes, no or idk is not a command', async () => {
    const s = scene({ 'README.md': 'x' });
    const r = await setup(s, [], { say: ['yes', 'no', 'idk', 'make test', 'ok', '', '', 'idk', '', 'y'] });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(parse(s.show(BRANCH, 'zforge.yaml'))).toMatchObject({ stack: { testCommand: 'make test' } });
    for (const flags of [['--test', 'yes'], ['--deploy', 'y'], ['--build', 'idk']]) refused(scene(), await setup(scene(), flags), 2, new RegExp(flags[0]!));
  });

  it('M12: each change says why', async () => {
    const r = await setup(scene(), [...AGENT, '--deploy', 'node d.mjs', '--reviewer', 'alice', '--yes', '--yes-github']);
    expect(r.out).toMatch(/\+ environment staging.*\(GitHub holds the deploy's approval and secrets there\)/);
  });

  it('a secret that appeared after the list: only says that it is there', async () => {
    const s = scene();
    const say = ['', '', ''];
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((x) => ((out += String(x)), true));
    await memberMain(['setup'], {
      cwd: s.work, host: pathToFileURL(join(s.dir, 'github')).href, cli, registry, tty: true,
      line: async (q) => { if (q.startsWith('Make')) { s.set({ secrets: ['ANTHROPIC_API_KEY'] }); return 'y'; } return say.shift(); },
      terminal: async () => { throw new Error('gh must not ask'); },
    });
    vi.restoreAllMocks();
    expect(out).toContain('secret ANTHROPIC_API_KEY is already there');
    expect(out).not.toContain('gh now asks');
  });
});

describe('zforge setup: third review', () => {
  it('a label in another case: the later run is not finished, and says to rename it', async () => {
    const s = scene();
    await setup(s, [], { say: ENTER });
    s.merge();
    s.set({ labels: ['Zforge', 'zforge:spec-approved', 'zforge:plan-approved', 'zforge:ai-review-override', 'zforge:small'] });
    const r = await setup(s, [], { say: ['y'] });
    expect(r.code, r.err).toBe(1);
    expect(r.out).toContain('Not finished: rename the label as above, then run `zforge setup` again.');
    expect(r.out).not.toContain('zforge is set up');
  });

  it('a secret that cannot be read right before is not called unset', async () => {
    const s = scene(NODE, { failAfter: ['^GET repos/o/r/actions/secrets', 502, 'Bad Gateway'] });
    const r = await setup(s, [], { say: ENTER });
    expect(r, r.err).toMatchObject({ code: 1, secrets: [] });
    expect(r.out).toContain('Not finished: whether the secret ANTHROPIC_API_KEY is set could not be read. Run `zforge setup` again after the merge: it looks again.');
    expect(r.out).not.toContain('is not set');
    expect(s.posted().body).toContain('**Whether the secret ANTHROPIC_API_KEY is set could not be read.**');
    expect(s.posted().body).not.toContain('is not set');
  });

  const UNREAD = 'Not finished: whether the secret ANTHROPIC_API_KEY is set could not be read.';
  const FORBIDDEN = ['^GET repos/o/r/actions/secrets', 403, 'Forbidden'];

  it('M1: an admin whose secret cannot be read at the first look is not finished, and the pull request says so', async () => {
    const s = scene(NODE, { fail: FORBIDDEN });
    const r = await setup(s, [], { say: ENTER });
    expect(r, r.err).toMatchObject({ code: 1, secrets: [] });
    expect(r.out.trimEnd().split('\n').at(-1)).toBe(`${UNREAD} Run \`zforge setup\` again after the merge: it looks again.`);
    expect(s.posted().body).toContain('**Whether the secret ANTHROPIC_API_KEY is set could not be read.**');
  });

  it('M1: so is a later run, which does not say that zforge is set up', async () => {
    const s = scene();
    await setup(s, [], { say: ENTER });
    s.merge();
    s.set({ fail: FORBIDDEN });
    const r = await setup(s, ['--yes-github']);
    expect(r.code, r.err).toBe(1);
    expect(r.out.trimEnd().split('\n').at(-1)).toBe(`${UNREAD} Run \`zforge setup\` again to check it.`);
    expect(r.out).not.toContain('zforge is set up');
  });

  it('a later run with a secret that cannot be read right before is not finished', async () => {
    const s = scene();
    await setup(s, [], { say: ENTER, leaveSecret: true });
    s.merge();
    s.set({ actions: false, failAfter: ['^GET repos/o/r/actions/secrets', 502, 'Bad Gateway'] });
    const r = await setup(s, [], { say: ['y'] });
    expect(r.code, r.err).toBe(1);
    expect(r.out).toContain('Not finished: whether the secret ANTHROPIC_API_KEY is set could not be read.');
    expect(r.out).not.toContain('is not set');
  });

  it('an environment name with a colon or a dash is taken, an expression is not', async () => {
    for (const environment of ['prod:eu', 'Production – my-app']) {
      const s = scene(NODE, { private: false });
      const r = await setup(s, ['--deploy', 'node d.mjs', '--environment', environment, '--reviewer', 'alice', ...YES]);
      expect(r, r.err).toMatchObject({ code: 0 });
      expect((parse(s.show(BRANCH, 'zforge.yaml')) as any).deploy.environment).toBe(environment);
    }
    const s = scene();
    refused(s, await setup(s, ['--deploy', 'node d.mjs', '--environment', '${{ secrets.X }}', ...YES]), 2, /--environment/);
  });

  it('a numeric -u of docker is no password', async () => {
    for (const command of ['docker run -u 1000:1000 img ./deploy.sh', 'docker run -u 1000 img ./deploy.sh']) {
      const s = scene();
      const r = await setup(s, ['--deploy', command, '--reviewer', 'alice', ...YES]);
      expect(r, r.err).toMatchObject({ code: 0 });
      expect(s.posted().body).toContain(command);
    }
    const s = scene();
    refused(s, await setup(s, ['--deploy', 'curl -u 1000:hunter2abc https://h.x', ...YES]), 2, /password or token/);
  });
});

describe('zforge setup: what a mutation must not survive', () => {
  it('a bot is not a reviewer', async () => {
    const s = scene(WITH_AUTH, { bots: ['robo'] });
    refused(s, await setup(s, ['--reviewer', 'robo', '--yes', '--yes-github']), 2, /robo cannot review/);
  });

  it('the project\'s own zforge.yml or zforge.mjs stops it', async () => {
    for (const file of ['.github/workflows/zforge.yml', '.zforge/zforge.mjs']) {
      const s = scene({ ...NODE, [file]: 'mine\n' });
      refused(s, await setup(s, [...YES, '--deploy', 'none']), 1, new RegExp(`its own ${file.replaceAll('.', '\\.')}`));
    }
  });

  it('a public repository has reviewers on every plan: the label is not asked', async () => {
    const s = scene(NODE, { private: false, organisation: true, plan: 'free' });
    const r = await setup(s, [], { say: ['', '', 'node d.mjs', 'alice', 'y'] });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.asked.join('')).not.toContain('zforge:deploy-approved');
  });

  it('a value in the pull request cannot leave its code span, and a password in it is hidden', async () => {
    const s = scene({ ...NODE, 'x/api_key=zzz123/a.js': '' });
    const r = await setup(s, ['--high-risk', 'x', '--high-risk', 'x/api_key=zzz123', '--deploy', 'node d.mjs `id` @octo', '--reviewer', 'alice', ...YES]);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(s.posted().body).toContain('- Deploy: ``node d.mjs `id` @octo`` in');
    expect(s.posted().body).not.toContain('zzz123');
  });

  it('a later run whose secret is not set does not say that zforge is set up', async () => {
    const s = scene();
    await setup(s, [], { say: ENTER, leaveSecret: true });
    s.merge();
    const r = await setup(s, [], { say: ['y'], leaveSecret: true });
    expect(r.code).toBe(1);
    expect(r.out).toContain('Not finished: the secret ANTHROPIC_API_KEY is not set');
    expect(r.out).not.toContain('zforge is set up');
  });

  it('a command is printed without hidden characters', async () => {
    const r = await setup(scene(), ['--test', 'make \u202Etest', '--agents', 'key', '--deploy', 'none', '--yes', '--yes-github']);
    expect(r.out).toContain('Tests:   make test');
    expect(r.out).not.toContain('\u202E');
  });
});

/** The one message about a branch that is not what setup would push: its link and the two ways on. */
const OTHER_CONTENT = /zforge-setup\/install is on GitHub with other content.*https:\/\/github\.com\/o\/r\/tree\/zforge-setup\/install.*gh api -X DELETE.*run this again.*gh pr create/;

/** A branch that setup pushed, whose pull request was not opened. */
async function leftBranch(files: Record<string, string> = NODE): Promise<Scene> {
  const s = scene(files, { fail: ['GET repos/o/r/pulls$', 422, 'Validation Failed'] });
  await setup(s, [], { say: ENTER });
  s.set({ fail: null });
  expect(s.branches()).toContain(BRANCH);
  return s;
}

/** Changes the one commit of the left branch, so that it keeps its parent. */
function amend(s: Scene, change: () => void): void {
  git(s.work, 'fetch', '-q', s.origin, BRANCH);
  git(s.work, 'checkout', '-q', '--detach', 'FETCH_HEAD');
  change();
  git(s.work, 'commit', '-q', '--amend', '--no-edit');
  git(s.work, 'push', '-q', '-f', s.origin, `HEAD:${BRANCH}`);
  git(s.work, 'checkout', '-q', 'main');
}

const evil = (s: Scene) => (): void => {
  writeFileSync(join(s.work, 'evil.js'), 'x');
  git(s.work, 'add', 'evil.js');
};

describe('zforge setup: a left branch is taken over only when it is what setup would push', () => {
  const changed: [string, (s: Scene) => () => void][] = [
    ['another file, with the same zforge.yaml', evil],
    ['another file mode', (s) => () => {
      chmodSync(join(s.work, 'zforge.yaml'), 0o755);
      git(s.work, 'add', 'zforge.yaml');
    }],
    ['a project file that is deleted', (s) => () => git(s.work, 'rm', '-q', 'src/index.js')],
    ['a project file that is renamed', (s) => () => git(s.work, 'mv', 'src/index.js', 'src/other.js')],
  ];
  it.each(changed)('%s: no pull request', async (_name, change) => {
    const s = await leftBranch({ ...NODE, 'src/index.js': 'export const one = 1;\n' });
    amend(s, change(s));
    const was = writes(s);
    const r = await setup(s, [], { say: ENTER });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(OTHER_CONTENT);
    expect(r.err).toContain('nothing was changed');
    expect(r.err.trimEnd().split('\n')).toHaveLength(1);
    // N2: the flags that give the same answers.
    for (const flag of ['--test', '--install', '--build', '--agents', '--deploy', '--environment', '--deploy-approval label', 'or environment (when a reviewer does)', '--deploy-secret', '--owner', '--reviewer', '--high-risk', '--client']) expect(r.err).toContain(flag);
    expect(writes(s)).toEqual(was);
  });

  it('the default branch has moved on: refused before the questions', async () => {
    const s = await leftBranch();
    writeFileSync(join(s.work, 'later.txt'), 'x');
    git(s.work, 'add', 'later.txt');
    git(s.work, 'commit', '-qm', 'later');
    git(s.work, 'push', '-q', s.origin, 'main');
    const r = await setup(s);
    expect(r).toMatchObject({ code: 1, asked: [] });
    expect(r.err).toMatch(OTHER_CONTENT);
  });

  it('a push during the questions: no pull request', async () => {
    const s = await leftBranch();
    const was = writes(s).filter((w) => w.includes('/pulls ')).length;
    let out = '';
    let err = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((x) => ((out += String(x)), true));
    vi.spyOn(process.stderr, 'write').mockImplementation((x) => ((err += String(x)), true));
    const say = ['', '', ''];
    const code = await memberMain(['setup'], {
      cwd: s.work, host: pathToFileURL(join(s.dir, 'github')).href, cli, registry, tty: true, terminal: async () => 0,
      line: async (q) => {
        if (!q.startsWith('Make') && !q.startsWith('Open')) return say.shift();
        amend(s, evil(s));
        return 'y';
      },
    });
    vi.restoreAllMocks();
    expect(code, out).toBe(1);
    expect(err).toMatch(OTHER_CONTENT);
    expect(err).toContain('no pull request was opened');
    expect(writes(s).filter((w) => w.includes('/pulls '))).toHaveLength(was);
  });

  it('N2: a pull request that was not opened after the label was chosen names --deploy-approval label', async () => {
    const s = scene(NODE, { refuseReviewers: true, fail: ['GET repos/o/r/pulls$', 422, 'Validation Failed'] });
    const r = await setup(s, [], { say: ['', '', 'node d.mjs', 'alice', 'y', 'y', 'y'] });
    expect(r.code).toBe(1);
    expect(r.err).toContain('run `zforge setup` again with --deploy-approval label and give the same answers');
    s.set({ fail: null });
    const again = await setup(s, ['--deploy-approval', 'label'], { say: ['', '', 'node d.mjs', 'alice', 'y'] });
    expect(again, again.err).toMatchObject({ code: 0 });
    expect(again.out).toContain('Opened pull request #12');
  });
});

describe('zforge setup: fourth review', () => {
  it('N3: a signal right after the push names the branch', async () => {
    const s = scene();
    const r = await stopped(s, /push --porcelain/, ENTER);
    expect(r.code).toBe(130);
    expect(r.err).toContain('the branch zforge-setup/install may or may not be made');
  });

  it('N4: what makes the first run fail is on the terminal with --test too', async () => {
    const s = scene({ Gemfile: '' });
    const r = await setup(s, ['--test', 'bundle exec rspec', ...YES.filter((f) => f !== '--test' && f !== 'npm test')]);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toContain('Bundler');
    expect(s.posted().body).toContain('Bundler');
  });

  it('a high-risk pattern that starts with ! is refused: it would match everything else', async () => {
    const s = scene(WITH_AUTH);
    refused(s, await setup(s, ['--high-risk', '!src/auth', ...YES]), 2, /--high-risk !src\/auth matches no file/);
  });
});

/** The whole terminal text, with what was typed. */
const DAILY = 'zforge also runs by itself for a moment every day: it starts a change that still waits to be merged, if there is one, and checks its own settings once a week. Without such a change no AI agent runs.';
const WEEKLY = 'zforge also runs by itself for a moment once a week, without an AI agent: it checks its own settings.';
/** The end of a first run whose secret is not set. */
const NOT_SET = 'Not finished: the secret ANTHROPIC_API_KEY is not set, so no change can run yet. Set it with `gh secret set ANTHROPIC_API_KEY --repo o/r`, or run `zforge setup` again after the merge: it asks for it.';

const FIRST_RUN = [
  "Setting up zforge in o/r, branch main.",
  "",
  "Commands for this project, guessed from package.json and package-lock.json. Check them:",
  "  Install: npm ci",
  "  Tests:   npm test",
  "  Build:   npm run build",
  "Use these commands? [Y/n] ",
  "",
  "Who runs the AI agents that write the code?",
  "  1  GitHub, paid with an Anthropic API key",
  "  2  GitHub, paid with one person's Claude subscription",
  "  3  Each team member's own computer",
  "For 1 you need an API key (https://console.anthropic.com/settings/keys), for 2 the token of `claude setup-token`; no key yet? Ctrl-C when asked for it is fine: run `zforge setup` again.",
  "Type 1, 2 or 3 [1]: ",
  "",
  "Can zforge deploy a change to a place for trying it out (staging or a sandbox) before you merge it?",
  "Type the command that deploys, or press Enter for no: ",
  "",
  "A mistake in these folders would likely be costly:",
  "  src/auth/**",
  "Have a person approve every change in them? [Y/n] ",
  "",
  "Who approves changes in those folders? GitHub logins, separated by spaces.",
  "Their logins [octo]: ",
  "",
  "I name @octo as the owner of zforge's files: GitHub's CODEOWNERS file then asks for their review when those files change (--owner names someone else).",
  "AI agents: GitHub runs them, paid with an Anthropic API key",
  "",
  "I will change these GitHub settings with your login. I only add:",
  "  + label zforge  (put it on an issue to start zforge)",
  "  + label zforge:spec-approved  (you add it to approve the spec: the written description of what will be built)",
  "  + label zforge:plan-approved  (you add it to approve the plan: how it will be built)",
  "  + label zforge:ai-review-override  (you add it to accept a change although the AI reviewer, a second agent, still objects)",
  "  + label zforge:small  (you add it to a small ticket to skip the plan and the builder's own check)",
  "  + let GitHub Actions create and approve pull requests  (zforge opens its pull requests this way)",
  "  + secret ANTHROPIC_API_KEY (gh asks you for its value)",
  "Make these changes and open the pull request with zforge's files? [y/N] y",
  "",
  "Done: label zforge, label zforge:spec-approved, label zforge:plan-approved, label zforge:ai-review-override, label zforge:small, let GitHub Actions create and approve pull requests.",
  "",
  "ANTHROPIC_API_KEY: gh now asks for your Anthropic API key (it starts with `sk-ant-api`). It goes straight to GitHub; I never see it.",
  "secret ANTHROPIC_API_KEY is set. GitHub shows only names: if the value was empty or wrong, set it again with: gh secret set ANTHROPIC_API_KEY --repo o/r",
  "",
  "Opened pull request #12: https://github.com/o/r/pull/12",
  "",
  "Next: read zforge.yaml in the pull request (the other files are zforge's own, and lines it adds to yours), merge it and press \"Delete branch\" there, then run `zforge setup` again to finish.",
  "",
].join('\n');

const SECOND_RUN = [
  "zforge's files are on main of o/r. Checking what GitHub still needs.",
  "",
  "I will change these GitHub settings with your login. I only add:",
  "  + rule \"zforge: protect main\": one other person must approve each pull request; new commits need a new approval; no force push or deletion (3 people can write)",
  "  + secret ANTHROPIC_API_KEY (gh asks you for its value)",
  "Go ahead? [y/N] y",
  "",
  "Done: rule \"zforge: protect main\".",
  "",
  "ANTHROPIC_API_KEY: gh now asks for your Anthropic API key (it starts with `sk-ant-api`). It goes straight to GitHub; I never see it.",
  "secret ANTHROPIC_API_KEY is set. GitHub shows only names: if the value was empty or wrong, set it again with: gh secret set ANTHROPIC_API_KEY --repo o/r",
  "",
  "main requires checks to pass. GitHub does not start them on pull requests zforge opens: close and reopen such a pull request to start them (https://github.com/iAveshh/zenith-forge/blob/main/docs/guides/set-up-by-hand.md#what-you-need, point 5).",
  "The branch zforge-setup/install is still on GitHub. zforge does not need it any more: you can delete it at https://github.com/o/r/branches",
  "",
  "zforge is set up.",
  DAILY,
  "Run `git pull` in your clone first: zforge.yaml is on GitHub, not in this folder yet.",
  "Start your first ticket: open https://github.com/o/r/issues/new?template=zforge-change.yml and add the label zforge.",
  "",
].join('\n');

const NO_TESTS = 'No tests yet? Type true: every change then counts as tested. Set the real command later with zforge settings set stack.testCommand.';

describe('zforge setup, what stopped or confused a newcomer', () => {
  it.each(['', 'none'])('newcomer 1: "%s" for the test command is asked again, and `true` sets up with no tests, which is said', async (no) => {
    const s = scene({ 'README.md': 'x' });
    const r = await setup(s, [], { say: [no, 'true', '', '', '', 'y'] });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toContain(`Command that runs all its tests: ${no}\n${NO_TESTS}\nCommand that runs all its tests: true\n`);
    expect(parse(s.show(BRANCH, 'zforge.yaml'))).toMatchObject({ stack: { testCommand: 'true' } });
    const said = 'No tests run: the test command is `true`, so every change counts as tested. Set the real command with `zforge settings set stack.testCommand <command>`.';
    expect(s.posted().body).toContain(`**${said}**`);
    expect(r.out.slice(r.out.indexOf('Next:'))).toContain(said);
    s.merge();
    const again = await setup(s, ['--yes-github']);
    expect(again.out.slice(again.out.indexOf('zforge is set up'))).toContain(said);
  });

  it('newcomer 2: `zforge settings` before the files are pulled says to run `git pull`, and so does the end of setup', async () => {
    const s = scene();
    expect((await setup(s, [], { say: ENTER })).code).toBe(0);
    s.merge();
    const again = await setup(s, ['--yes-github']);
    expect(again.out).toContain('Run `git pull` in your clone first: zforge.yaml is on GitHub, not in this folder yet.');
    let err = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((x) => ((err += String(x)), true));
    expect(await memberMain(['settings'], { cwd: s.work })).toBe(1);
    expect(err).toBe('zforge.yaml is on main of o/r, not in this folder yet: run `git pull` on main first\n');
  });

  it('newcomer 5: a command with shell characters does not point at a file that is not there yet', async () => {
    const s = scene();
    const r = await setup(s, [], { say: ['n', 'a && b', 'npm test', '', '', '', '', '', 'y'] });
    expect(r.out).toContain('Put the steps in one script of your project and give that\n');
    expect(r.out).not.toContain('by hand');
  });

  it('newcomer 6 and 7: the last lines say when the secret is asked again, and what to read in the pull request', async () => {
    const s = scene();
    const r = await setup(s, [], { say: ENTER, leaveSecret: true });
    expect(r.out).toContain('Next: read zforge.yaml in the pull request (the other files are zforge\'s own, and lines it adds to yours), merge it and press "Delete branch" there, then run `zforge setup` again to finish.');
    expect(r.code).toBe(1);
    expect(r.out).toContain(NOT_SET);
  });

  it('newcomer 13: "spec", "plan", "AI review" and the owner of the files are explained where they first stand', async () => {
    const s = scene();
    const r = await setup(s, [], { say: ENTER });
    expect(r.out).toContain('(you add it to approve the spec: the written description of what will be built)');
    expect(r.out).toContain('(you add it to approve the plan: how it will be built)');
    expect(r.out).toContain('(you add it to accept a change although the AI reviewer, a second agent, still objects)');
    expect(r.out).toContain("I name @octo as the owner of zforge's files: GitHub's CODEOWNERS file then asks for their review when those files change (--owner names someone else).");
  });
});

describe('zforge settings after setup, as a newcomer sees it', () => {
  it('newcomer 4: without --remote it says these points were not checked and names `zforge check`', async () => {
    const s = scene();
    expect((await setup(s, [], { say: ENTER })).code).toBe(0);
    s.merge();
    git(s.work, 'pull', '-q', s.origin, 'main');
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((x) => ((out += String(x)), true));
    await memberMain(['settings'], { cwd: s.work });
    expect(out).toContain('Needs your attention\n  Not checked here, so these may be in place already; `zforge check` looks on GitHub:\n  secret ANTHROPIC_API_KEY  ->  ');
    expect(out).not.toContain('To check these on GitHub');
  });
});

describe('zforge setup, the final review', () => {
  const REFUSED = { refuseReviewers: true, private: true, organisation: true, plan: 'something-new' };
  const AT_LABEL = ['', '', 'node d.mjs', '', 'y', 'y'];

  it('F1: after GitHub refuses the reviewers the new list is printed, and "no" or Ctrl-C writes nothing more', async () => {
    for (const last of ['n', '^C']) {
      const s = scene(NODE, REFUSED);
      let was: string[] = [];
      let out = '';
      vi.spyOn(process.stdout, 'write').mockImplementation((x) => ((out += String(x)), true));
      const say = [...AT_LABEL];
      const code = await memberMain(['setup'], {
        cwd: s.work, host: pathToFileURL(join(s.dir, 'github')).href, cli, registry, tty: true, terminal: async () => 0,
        line: async (q) => {
          if (say.length > 0) return say.shift();
          expect(q).toContain('Make these changes');
          was = writes(s);
          if (last === '^C') throw new Stopped();
          return last;
        },
      });
      vi.restoreAllMocks();
      expect(code, out).toBe(1);
      expect(out.slice(out.indexOf('GitHub does not take required reviewers'))).toContain('+ label zforge:deploy-approved');
      expect(out).toContain('Stopped before the pull request. Nothing was pushed.');
      expect(was).not.toEqual([]);
      expect(writes(s)).toEqual(was);
      expect(s.branches()).toEqual(['main']);
    }
  });

  it('F2: a later run with an environment without reviewers is not finished', async () => {
    const s = scene();
    await setup(s, [], { say: ['', '', 'node d.mjs', 'alice', 'y'] });
    s.merge();
    s.set({ environments: { staging: false } });
    const r = await setup(s, [], { say: ['y'] });
    expect(r.code, r.err).toBe(1);
    expect(r.out).toContain('Not finished: add required reviewers to the environment as above, then run `zforge setup` again.');
    expect(r.out).not.toContain('zforge is set up');
  });

  it('F6: a non-admin\'s pull request says that the secret could not be read', async () => {
    const s = scene(NODE, { admin: false });
    expect((await setup(s, [], { say: ['', '', '', ''] })).code).toBe(0);
    expect(s.posted().body).toContain('**Whether the secret is set could not be read.** An admin runs `zforge setup` after the merge.');
  });

  it('FS4: a refused environment for secrets is named and stops no other change, on every run', async () => {
    const s = scene(NODE, { private: true, organisation: true, refuseEnvironments: true });
    const r = await setup(s, ['--deploy', 'node d.mjs', '--deploy-approval', 'label', '--deploy-secret', 'DEPLOY_TOKEN'], { say: ['', '', '', 'y'] });
    expect(r.code, r.err).toBe(1);
    expect(r.out).toContain('Not allowed: environment staging, for its secrets');
    expect(r.out).toContain('deploy.secrets can only be repository secrets there (https://github.com/iAveshh/zenith-forge/blob/main/docs/guides/deploy.md#approve-a-deploy)');
    expect(r.out).toContain('gh secret set DEPLOY_TOKEN --repo o/r');
    expect(r.secrets).toEqual(['ANTHROPIC_API_KEY --repo o/r']);
    expect(s.state()['labels']).toContain('zforge:deploy-approved');
    expect(s.state()['actions']).toBe(true);
    expect(s.posted().body).toContain('gh secret set DEPLOY_TOKEN --repo o/r');
    s.merge();
    const again = await setup(s, ['--yes-github']);
    expect(again.code, again.err).toBe(1);
    expect(again.secrets).toEqual([]);
    expect(s.state()['rules']).toHaveLength(1);
    expect(again.out).toContain('Not finished: see what is named above, then run `zforge setup` again.');
    // Set as a repository secret, as named: nothing is left.
    s.set({ secrets: [...s.state()['secrets'], 'DEPLOY_TOKEN'] });
    const done = await setup(s);
    expect(done.code, done.out).toBe(0);
    expect(done.out).toContain('zforge is set up');
  });
});

describe('zforge setup, a package.json without a test script that works', () => {
  const NO_SCRIPT = 'package.json has no test script that works: add one, or give the command that runs your tests';
  const INIT = { ...NODE, 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1', build: 'tsc' } }) };
  const stack = (s: Scene): unknown => (parse(s.show(BRANCH, 'zforge.yaml')) as Record<string, unknown>)['stack'];

  it('the test command is asked without a suggestion, the install command with the detected one, the build command is kept', async () => {
    const s = scene(INIT);
    const r = await setup(s, [], { say: ['make test', '', '', '', 'y'] });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out.slice(0, r.out.indexOf('Command that runs all its tests'))).toContain(NO_SCRIPT);
    expect(r.asked[0]).toBe('Command that runs all its tests: ');
    expect(r.asked[1]).toBe('Command that installs its dependencies first [npm ci] (- for none): ');
    expect(stack(s)).toMatchObject({ testCommand: 'make test', installCommand: 'npm ci', buildCommand: 'npm run build' });
  });

  it('`true` still works', async () => {
    const s = scene(INIT);
    expect((await setup(s, [], { say: ['true', '', '', '', 'y'] })).code).toBe(0);
    expect(stack(s)).toMatchObject({ testCommand: 'true', installCommand: 'npm ci' });
  });

  it('a typed test command: the pull request does not say that there is none', async () => {
    const s = scene(INIT);
    expect((await setup(s, [], { say: ['make test', '', '', '', 'y'] })).code).toBe(0);
    expect(s.posted().body).not.toContain('no test script');
  });

  it('--test: neither the terminal nor the pull request says that there is none', async () => {
    const s = scene(INIT);
    const r = await setup(s, [...AGENT.slice(0, 2), '--test', 'make test', '--yes', '--yes-github']);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).not.toContain('no test script');
    expect(s.posted().body).not.toContain('no test script');
  });

  it('a Python project with a package.json only for tooling gets the Python commands', async () => {
    const s = scene({ ...INIT, 'requirements.txt': '' });
    const r = await setup(s, [], { say: ENTER });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toContain('Tests:   python3 -m pytest');
    expect(r.out).toContain('Also found: package.json and package-lock.json.');
  });

  it('two project types with tests: the terminal and the pull request say which do not run', async () => {
    const s = scene({ ...NODE, 'pom.xml': '<project/>' });
    const r = await setup(s, [], { say: ENTER });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toContain('! only "npm test" runs, so the tests of "mvn -B test"');
    expect(s.posted().body.match(/only "npm test" runs/g)).toHaveLength(1);
  });

  it('two project types and a test command of one\'s own: nothing is said in the pull request', async () => {
    const s = scene({ ...NODE, 'pom.xml': '<project/>' });
    const r = await setup(s, [...AGENT.slice(0, 2), '--test', 'sh test.sh', '--yes', '--yes-github']);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).not.toContain('only "npm test" runs');
    expect(s.posted().body).not.toContain('only "npm test" runs');
  });

  it('two project types, only the install command changed: the pull request still says it', async () => {
    const s = scene({ ...NODE, 'pom.xml': '<project/>' });
    const r = await setup(s, [...AGENT.slice(0, 2), '--install', 'npm ci --ignore-scripts', '--yes', '--yes-github']);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(s.posted().body).toContain('only "npm test" runs');
  });

  it('when no other project type has a test command, the other type is still named', async () => {
    const s = scene({ ...INIT, Gemfile: '' });
    const r = await setup(s, [], { say: ['make test', '', '', '', 'y'] });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out.slice(0, r.out.indexOf('Command that runs all its tests'))).toContain('Also found: Gemfile.');
  });

  it('a package.json beside a pyproject.toml only for a tool: --yes stops and names --test', async () => {
    const s = scene({ ...INIT, 'pyproject.toml': '[tool.ruff]\n' });
    refused(s, await setup(s, ['--yes']), 2, /--test/);
  });

  it('--test: the other type is still named', async () => {
    const s = scene({ ...INIT, Gemfile: '' });
    const r = await setup(s, [...AGENT.slice(0, 2), '--test', 'bundle exec rspec', '--yes', '--yes-github']);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toContain('Also found: Gemfile.');
  });

  it('--yes alone is refused and names --test; with --test the detected install and build commands are kept', async () => {
    const s = scene(INIT);
    refused(s, await setup(s, ['--yes']), 2, /--test/);
    const u = scene(INIT);
    const r = await setup(u, [...AGENT.slice(0, 2), '--test', 'true', '--yes', '--yes-github']);
    expect(r, r.err).toMatchObject({ code: 0, asked: [] });
    expect(stack(u)).toMatchObject({ testCommand: 'true', installCommand: 'npm ci', buildCommand: 'npm run build' });
  });
});

describe('zforge setup, the lint and type check commands', () => {
  const LINTED = { ...NODE, 'package.json': JSON.stringify({ scripts: { test: 'node --test', build: 'tsc', lint: 'eslint .', typecheck: 'tsc --noEmit' } }) };
  const stack = (s: Scene): Record<string, unknown> => (parse(s.show(BRANCH, 'zforge.yaml')) as Record<string, Record<string, unknown>>)['stack']!;

  it('asks for each with the found command as the default', async () => {
    const s = scene(LINTED);
    const r = await setup(s, [], { say: ['', '', '', '', '', 'y'] });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.asked.slice(1, 3)).toEqual(['Command that checks lint [npm run lint] (- for none): ', 'Command that checks types [npm run typecheck] (- for none): ']);
    expect(stack(s)).toMatchObject({ lintCommand: 'npm run lint', typeCommand: 'npm run typecheck' });
    expect(s.posted().body).toContain('- Lint: `npm run lint`\n- Types: `npm run typecheck`\n');
  });

  it('accepts none, and another command', async () => {
    const s = scene(LINTED);
    const r = await setup(s, [], { say: ['', 'none', 'make types', '', '', 'y'] });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(stack(s)['lintCommand']).toBeUndefined();
    expect(stack(s)).toMatchObject({ testCommand: 'npm test', installCommand: 'npm ci', buildCommand: 'npm run build', typeCommand: 'make types' });
  });

  it('--yes takes the found commands and says so', async () => {
    const s = scene(LINTED);
    const r = await setup(s, ['--yes', '--yes-github']);
    expect(r, r.err).toMatchObject({ code: 0, asked: [] });
    expect(r.out).toContain('Command that checks lint [npm run lint] (--yes)');
    expect(stack(s)).toMatchObject({ lintCommand: 'npm run lint', typeCommand: 'npm run typecheck' });
  });

  it('--install by hand with --yes: the checks were found with another command, so they are left out and named', async () => {
    const s = scene(LINTED);
    const r = await setup(s, ['--install', 'make deps', '--yes', '--yes-github']);
    expect(r, r.err).toMatchObject({ code: 0, asked: [] });
    expect(r.out).toContain('stack.lintCommand (npm run lint) and stack.typeCommand (npm run typecheck) were not set');
    expect(stack(s)).toMatchObject({ installCommand: 'make deps' });
    expect(stack(s)['lintCommand']).toBeUndefined();
    expect(stack(s)['typeCommand']).toBeUndefined();
  });

  it('says what keeps a check from being set up', async () => {
    const s = scene({ ...NODE, 'package.json': JSON.stringify({ scripts: { test: 'node --test', lint: 'eslint . --fix' } }) });
    const r = await setup(s, [], { say: ENTER });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toContain('changes files (--fix)');
  });
});

describe('zforge setup --dry-run without a terminal on both sides', () => {
  it.each(['none', 'piped'] as const)('%s: takes the suggested answers, says so first and marks each', async (how) => {
    const s = scene(WITH_AUTH);
    const r = await setup(s, ['--dry-run'], { [how]: true });
    expect(r, r.err).toMatchObject({ code: 0, asked: [] });
    expect(r.out.split('\n')[0]).toBe('There is no terminal to ask on, so I take the suggested answers.');
    for (const line of ['Use these commands? [Y/n] y (suggested)', 'Type 1, 2 or 3 [1]: 1 (suggested)', 'Have a person approve every change in them? [Y/n] y (suggested)', 'Their logins [octo]: octo (suggested)']) expect(r.out).toContain(line);
    expect(r.out).not.toContain('(--yes)');
    expect(r.out).toContain('--dry-run: nothing was changed');
    expect(writes(s)).toEqual([]);
  });

  it('a test command that could not be found still stops, and names --test', async () => {
    const s = scene({ 'README.md': 'x' });
    refused(s, await setup(s, ['--dry-run'], { none: true }), 2, /--test/);
  });

  it('the suggestions that are no are taken too: the label approval, and nobody on a member\'s own computer', async () => {
    const s = scene(NODE, { private: true, organisation: true });
    const r = await setup(s, ['--dry-run', '--deploy', 'node d.mjs', '--reviewer', 'alice'], { none: true });
    expect(r.out).toContain('Use the label? [y/N] n (suggested)');
    expect(r.code).toBe(1);
    const t = scene(WITH_AUTH);
    const local = await setup(t, ['--dry-run', '--agents', 'local'], { none: true });
    expect(local, local.err).toMatchObject({ code: 0 });
    expect(local.out).toContain('(press Enter for nobody):  (suggested)');
  });
});

describe('zforge setup: a first run with a secret missing is not finished', () => {
  it('a secret prompt that is left ends with 1 and the command to set it', async () => {
    const s = scene();
    const r = await setup(s, [], { say: ENTER, leaveSecret: true });
    expect(r.code).toBe(1);
    expect(r.out).toContain(NOT_SET);
  });

  it('two secrets', async () => {
    const s = scene();
    const r = await setup(s, [...AGENT, '--deploy', 'node d.mjs', '--deploy-secret', 'DEPLOY_TOKEN', '--reviewer', 'alice', '--yes', '--yes-github'], { leaveSecret: true });
    expect(r.code).toBe(1);
    expect(r.out).toContain('Not finished: the secrets ANTHROPIC_API_KEY and DEPLOY_TOKEN are not set, so no change can run yet. Set them with `gh secret set ANTHROPIC_API_KEY --repo o/r` and `gh secret set DEPLOY_TOKEN --env staging --repo o/r`, or run `zforge setup` again after the merge: it asks for them.');
  });

  it('an environment that was not made: no command for a secret in it, and the rest is tried again', async () => {
    const s = scene(NODE, { fail: ['^PUT repos/o/r/environments/', 500, 'boom'] });
    const r = await setup(s, [...AGENT, '--deploy', 'node d.mjs', '--deploy-secret', 'DEPLOY_TOKEN', '--reviewer', 'alice', '--yes', '--yes-github']);
    expect(r.code, r.err).toBe(1);
    const end = r.out.slice(r.out.indexOf('Next:'));
    expect(end).not.toContain('gh secret set');
    expect(end).toContain('That run also tries again what was not done above.');
    expect(end.trimEnd().split('\n').at(-1)).toBe('Not finished: the secrets ANTHROPIC_API_KEY and DEPLOY_TOKEN are not set, so no change can run yet. Run `zforge setup` again after the merge: it asks for them.');
  });

  it('a step that failed with no environment to make: the command stays, and so does the line on what was not done', async () => {
    const s = scene(NODE, { fail: ['^POST repos/o/r/labels', 500, 'boom'] });
    const r = await setup(s, [], { say: ENTER });
    const end = r.out.slice(r.out.indexOf('Next:')).trimEnd().split('\n');
    expect(end).toContain('That run also tries again what was not done above.');
    expect(end.at(-1)).toBe(NOT_SET);
  });

  it('with a test command that tests nothing, the line on what was not done comes directly after Next', async () => {
    const s = scene(NODE, { fail: ['^POST repos/o/r/labels', 500, 'boom'] });
    const r = await setup(s, [...AGENT.slice(0, 2), '--test', 'true', '--yes', '--yes-github']);
    const end = r.out.slice(r.out.indexOf('Next:')).split('\n');
    expect(end[1], r.out).toBe('That run also tries again what was not done above.');
    expect(r.out.slice(r.out.indexOf(end[1]!))).toContain(UNTESTED);
  });

  it('a login that is not an admin still ends with 0', async () => {
    const s = scene(NODE, { admin: false });
    expect((await setup(s, [], { say: ['', '', '', ''] })).code).toBe(0);
  });
});

describe('zforge setup: what it says to a newcomer', () => {
  const SHARED = 'After the merge the issue forms that o shares with all its projects no longer show here, because this project then has a form of its own. Copy the ones you want to keep into .github/ISSUE_TEMPLATE.';
  const FORM_LINE = "an organisation's default forms no longer show";
  const asked = (s: Scene): string[] => s.calls().split('\n').filter((l) => l.includes('/.github/contents/'));

  it('says that the guessed commands are to be checked, and how to sign in for a subscription', async () => {
    const r = await setup(scene(), ['--agents', 'licence', '--yes', '--yes-github']);
    expect(r.out).toContain('guessed from package.json and package-lock.json. Check them:');
    expect(r.out).toContain("One person's subscription then pays for every run, so use an account kept for this, not a developer's own. Before you go on: run `claude setup-token` in another terminal, signed in with that account. At the end gh asks for the token it prints.");
  });

  it.each([
    ['in .github/ISSUE_TEMPLATE', { '.github/ISSUE_TEMPLATE': [{ type: 'file', name: 'bug.yml' }] }],
    ['in ISSUE_TEMPLATE', { ISSUE_TEMPLATE: [{ type: 'file', name: 'bug.yml' }] }],
    ['behind a refusal such as a rate limit', 'refused'],
  ])('shared issue forms of the owner %s: said before the go-ahead, and the pull request warns', async (_name, ownerForms) => {
    const s = scene(NODE, { ownerForms });
    const r = await setup(s, [], { say: ENTER });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out.slice(0, r.out.indexOf('Make these changes'))).toContain(SHARED);
    expect(s.posted().body).toContain(FORM_LINE);
  });

  it('an owner without shared forms: neither the terminal nor the pull request warns', async () => {
    const s = scene();
    const r = await setup(s, [], { say: ENTER });
    expect(r.out).not.toContain('issue forms');
    expect(s.posted().body).not.toContain(FORM_LINE);
    expect(asked(s)).toHaveLength(2);
  });

  it('a project with a form of its own is not asked about', async () => {
    const s = scene({ ...NODE, '.github/ISSUE_TEMPLATE/bug.yml': 'name: bug\n' }, { ownerForms: 'refused' });
    const r = await setup(s, [], { say: ENTER });
    expect(r.out).not.toContain('issue forms');
    expect(asked(s)).toEqual([]);
  });

  it('the pull request says what to do after the merge: delete the branch first, and the daily run', async () => {
    const s = scene();
    await setup(s, [], { say: ENTER });
    const after = s.posted().body.slice(s.posted().body.indexOf('## After the merge'));
    expect(after.split('\n')[2]).toBe('- Press "Delete branch" below: zforge does not need this branch any more.');
    expect(after).toContain(`- ${DAILY}`);
  });

  it('a later run says the branch is still there only while it is, and not while its pull request is open', async () => {
    const s = scene();
    await setup(s, [], { say: ENTER });
    s.merge();
    const left = 'The branch zforge-setup/install is still on GitHub.';
    s.set({ pulls: [{ number: 12, html_url: 'https://github.com/o/r/pull/12', head: { ref: BRANCH } }] });
    expect((await setup(s, ['--yes-github'])).out).not.toContain(left);
    s.set({ pulls: [] });
    const lines = (await setup(s, [])).out.trimEnd().split('\n');
    expect(lines.at(-1)).toContain('Start your first ticket: ');
    expect(lines.findIndex((l) => l.includes(left))).toBeGreaterThan(-1);
    git(s.origin, 'update-ref', '-d', `refs/heads/${BRANCH}`);
    expect((await setup(s, [])).out).not.toContain(left);
  });

  it('a later run that is not finished says so last, after the line on the branch', async () => {
    const s = scene();
    await setup(s, [], { say: ENTER, leaveSecret: true });
    s.merge();
    const lines = (await setup(s, [], { say: ['y'], leaveSecret: true })).out.trimEnd().split('\n');
    expect(lines.at(-1)).toContain('Not finished: ');
    expect(lines.findIndex((l) => l.startsWith('The branch zforge-setup/install is still on GitHub.'))).toBeGreaterThan(-1);
  });

  it('without the merge line the run is weekly', async () => {
    const s = scene();
    await setup(s, [], { say: ENTER });
    s.merge();
    git(s.work, 'fetch', '-q', s.origin, 'main');
    git(s.work, 'checkout', '-q', '--detach', 'FETCH_HEAD');
    writeFileSync(join(s.work, 'zforge.yaml'), `${readFileSync(join(s.work, 'zforge.yaml'), 'utf8')}mergeLine:\n  enabled: false\n`);
    git(s.work, 'commit', '-qam', 'no merge line');
    git(s.work, 'push', '-q', s.origin, 'HEAD:main');
    git(s.work, 'checkout', '-q', 'main');
    const r = await setup(s, ['--yes-github']);
    expect(r.out).toContain(WEEKLY);
    expect(r.out).not.toContain(DAILY);
  });
});

describe('zforge setup: numbered files', () => {
  const WITH_MIGRATIONS = { ...NODE, 'migrations/001_init.sql': 'create table a (id int);\n' };
  const numbered = (s: Scene): unknown => (parse(s.show(BRANCH, 'zforge.yaml')) as Record<string, unknown>)['numberedFiles'];
  const FLAGS = ['--agents', 'key', '--deploy', 'node d.mjs', '--test', 'npm test', '--high-risk', 'none', '--reviewer', 'alice', '--yes-github'];

  it('asks one question, says what renumber is for, and writes the setting', async () => {
    const s = scene(WITH_MIGRATIONS);
    const r = await setup(s, FLAGS, { say: ['', ''] });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.asked.filter((q) => q.includes('free number'))).toHaveLength(1);
    expect(r.out).toContain('migrations/*.sql');
    expect(r.out).toContain('/zforge update renumber');
    expect(r.out).not.toMatch(JARGON);
    expect(numbered(s)).toEqual([{ files: ['migrations/*.sql'], afterDeploy: 'ask' }]);
    expect(s.posted().body).toContain('- Free numbers for: `migrations/*.sql`');
  });

  it('n writes nothing', async () => {
    const s = scene(WITH_MIGRATIONS);
    const r = await setup(s, [...FLAGS, '--install', 'npm ci'], { say: ['n'] });
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(numbered(s)).toBeUndefined();
  });

  it.each([[['--yes'], [{ files: ['migrations/*.sql'], afterDeploy: 'ask' }]], [['--yes', '--numbered-files', 'none'], undefined], [['--numbered-files', 'yes', '--install', 'npm ci'], [{ files: ['migrations/*.sql'], afterDeploy: 'ask' }]]])('by flag %j it asks nothing', async (flags, want) => {
    const s = scene(WITH_MIGRATIONS);
    const r = await setup(s, [...FLAGS, ...flags]);
    expect(r, r.err).toMatchObject({ code: 0, asked: [] });
    expect(numbered(s)).toEqual(want);
  });

  it('asks nothing where nothing is proposed, and refuses yes there', async () => {
    const s = scene({ ...NODE, 'migrations/20261227101500_x.sql': '' });
    refused(s, await setup(s, [...FLAGS, '--yes', '--numbered-files', 'yes']), 2, /--numbered-files yes: .*no folder/);
    refused(s, await setup(s, [...FLAGS, '--yes', '--numbered-files', 'maybe']), 2, /--numbered-files takes yes or none/);
    const r = await setup(s, [...FLAGS, '--yes']);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).not.toContain('free number');
    expect(numbered(s)).toBeUndefined();
  });
});

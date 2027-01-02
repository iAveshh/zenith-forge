import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parse, stringify } from 'yaml';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { stackCommandPrefixes } from '../src/ci/prefixes.js';
import { commandsFingerprint, signInFingerprint } from '../src/ci/sign-in.js';
import { main } from '../src/cli/main.js';
import { zforgeConfigSchema } from '../src/config/schema.js';
import { AGENT_CLI_SUBCOMMANDS, REVIEWER_CLI_SUBCOMMANDS } from '../src/harness/claude-code.js';
import { installZforge } from '../src/install/install.js';
import { SETTINGS, STACK_EXAMPLES, settingsMarkdown } from '../src/settings/catalog.js';
import { freshRegistry } from './helpers/fresh-fixture.js';

type Obj = Record<string, any>;

// ---------- the catalog against the schema ----------

interface Leaf {
  path: string;
  /** Neither the key nor one of its parents may be left out. */
  required: boolean;
}

/** Every leaf of a zod schema, in the catalog's notation (`a[].b`, `a.<name>.b`). */
function leaves(schema: any, path = '', required = true): Leaf[] {
  const def = schema.def;
  switch (def.type) {
    case 'optional': case 'default': case 'prefault': return leaves(def.innerType, path, false);
    case 'pipe': return leaves(def.in, path, required);
    case 'object': {
      const at = (k: string): string => (path === '' ? k : `${path}.${k}`);
      const out = Object.entries(def.shape).flatMap(([k, v]) => leaves(v, at(k), required));
      const rest = def.catchall?.def.type;
      if (rest !== undefined && rest !== 'never' && rest !== 'unknown') out.push({ path: at('<input>'), required: false });
      return out;
    }
    case 'array': {
      const inner = def.element.def.type;
      return inner === 'object' ? leaves(def.element, `${path}[]`, false) : [{ path, required }];
    }
    case 'record': {
      const inner = def.valueType.def.type;
      return inner === 'object' ? leaves(def.valueType, `${path}.<name>`, false) : [{ path: `${path}.<name>`, required: false }];
    }
    default: return [{ path, required }];
  }
}

const byPath = new Map(SETTINGS.map((s) => [s.path, s]));

describe('the catalog', () => {
  it('lists model first among the agent settings, and the specific lines name it as their default', () => {
    expect(SETTINGS.filter((s) => s.group === 'Agent and sign-in')[0]).toMatchObject({ path: 'model', what: 'The model every agent uses, unless a setting below names another.' });
    for (const p of ['agents[].model', 'localModel', 'aiReview.model']) expect(byPath.get(p)!.default, p).toContain('`model`');
  });

  const all = leaves(zforgeConfigSchema);

  it('has exactly one entry for every setting of the schema', () => {
    expect(SETTINGS.map((s) => s.path).sort()).toEqual(all.map((l) => l.path).sort());
    expect(byPath.size).toBe(SETTINGS.length);
  });

  it('marks as required exactly what cannot be left out', () => {
    expect(SETTINGS.filter((s) => s.required === true).map((s) => s.path).sort()).toEqual(all.filter((l) => l.required).map((l) => l.path).sort());
  });

  it('gives the default that a minimal zforge.yaml gets', () => {
    const cfg = zforgeConfigSchema.parse(minimal()) as unknown as Obj;
    // Derived from other settings; their `default` is words.
    const derived = ['harness', 'harnessVersion', 'agents[].harness', 'agents[].auth', 'aiReview.enabled', 'smallTickets.notCounted', 'smallTickets.never'];
    for (const s of SETTINGS) {
      if (s.required === true || derived.includes(s.path) || /\[\]|</.test(s.path)) continue;
      const value = s.path.split('.').reduce((o: any, k) => o?.[k], cfg);
      if (value === undefined) expect(s.default, s.path).toMatch(/^not set/);
      else expect(s.default, s.path).toBe(typeof value === 'string' ? value : JSON.stringify(value));
    }
  });

  it('writes each `what` as one sentence', () => {
    for (const s of SETTINGS) {
      expect(s.what, s.path).toMatch(/\.$/);
      expect(s.what.replace(/`[^`]*`/g, 'x').replace(/e\.g\./g, 'eg'), s.path).not.toMatch(/[.!?] +[A-Z]/);
    }
  });
});

function minimal(): Obj {
  return {
    client: 'acme',
    agents: [{ harness: 'claude-code', auth: 'anthropic-key' }],
    stack: { language: 'typescript', testCommand: 'npm test' },
    codeHost: { kind: 'github', defaultBranch: 'main' },
    deploy: { adapter: 'command', command: './deploy.sh', environment: 'staging' },
  };
}

// ---------- reinstall: what the installer writes from a setting ----------

describe('reinstall', () => {
  let tmp: string;
  let cli: string;
  let registry: string;

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'zforge-settings-install-'));
    cli = join(tmp, 'zforge.mjs');
    writeFileSync(cli, '// stand-in for the bundle\n');
    registry = freshRegistry(tmp);
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  const files = (dir: string, root = dir): [string, string][] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.name === '.git' || relative(root, p) === 'zforge.yaml') return [];
    return e.isDirectory() ? files(p, root) : [[relative(root, p), readFileSync(p, 'utf8')] as [string, string]];
  });

  /** Everything a fresh install writes for this zforge.yaml, except zforge.yaml itself. */
  function installed(o: Obj): string {
    const d = mkdtempSync(join(tmp, 'repo-'));
    spawnSync('git', ['init', '-q', d]);
    writeFileSync(join(d, 'zforge.yaml'), stringify(o));
    const harness = zforgeConfigSchema.parse(o).harness;
    installZforge({ target: d, harness, client: o['client'], cliPath: cli, registryPath: registry, defaultBranch: 'main' });
    return JSON.stringify(files(d).sort(([a], [b]) => (a < b ? -1 : 1)));
  }

  /** True when re-running the install is needed to take the change: a fingerprint or a written file differs. */
  function differs(before: Obj, after: Obj): boolean {
    const a = zforgeConfigSchema.parse(before);
    const b = zforgeConfigSchema.parse(after);
    if (commandsFingerprint(a) !== commandsFingerprint(b) || signInFingerprint(a) !== signInFingerprint(b)) return true;
    // Local resources are covered by the fingerprint; installing them needs real pack files.
    if (before['environments'] !== undefined) return false;
    return installed(before) !== installed(after);
  }

  const rich = (): Obj => ({
    ...minimal(),
    agents: [{ harness: 'claude-code', auth: 'anthropic-key', model: 'claude-haiku-5-5' }],
    stack: { language: 'typescript', testCommand: 'npm test', installCommand: 'npm ci' },
    tiers: { rules: [{ tier: 'high', paths: ['src/**'], labels: ['risky'] }] },
    aiReview: { enabled: true },
    network: { mode: 'report' },
    thirdParty: [{ name: 'zod', version: '4.6.7', license: 'MIT', reviewedAt: '2026-12-09', source: 'https://www.npmjs.com/package/zod' }],
  });

  const legacy = (harness: string, extra: Obj = {}) => (o: Obj): void => {
    delete o['agents'];
    delete o['aiReview'];
    delete o['network'];
    Object.assign(o, { harness, ...extra });
  };
  const copilot = (extra: Obj = {}) => (o: Obj): void => {
    o['agents'] = [{ harness: 'copilot', auth: 'copilot-licence', version: '1.2.3', ...extra }];
    delete o['aiReview'];
    delete o['network'];
  };
  const endpoint = copilot({ auth: 'openai-compatible', baseUrl: 'https://llm.example.com/v1', secret: 'LLM_API_KEY', model: 'claude-haiku-5-5' });
  const jira = (extra: Obj = {}) => (o: Obj): void => { o['jira'] = { projectKey: 'ABC', ...extra }; };
  const tickets = (extra: Obj = {}) => jira({ tickets: true, site: 'acme.atlassian.net', email: 'bot@acme.test', ...extra });
  const env = (o: Obj): void => { o['environments'] = { resources: { db: { local: { pack: 'container@1', port: 5432 } } } }; };
  const needs = (o: Obj): void => { o['environments'] = { profile: 'local-only', profileSha256: 'a'.repeat(64), needs: { db: { type: 'postgres' } } }; };
  const e2e = (o: Obj): void => { o['aiReview'].e2e = { start: 'npm start', ready: 'http://localhost:3000' }; };

  type Change = (o: Obj) => void;
  const numbered = (o: Obj): void => { o['numberedFiles'] = [{ files: ['migrations/*.sql'] }]; };
  const alerts = (o: Obj): void => { o['alerts'] = { source: 'sentry', url: 'https://sentry.io', organization: 'acme', project: 'shop' }; };
  const command = (o: Obj): void => { o['alerts'] = { source: 'command', command: 'node alerts.mjs' }; };
  const app = (o: Obj): void => { o['github'] = { app: { slug: 'zforge-acme', clientId: 'Iv23liAbCdEf', botId: 1 } }; };

  /** [path, the change to that setting, what the config has before it] */
  const TABLE: [string, Change, Change?][] = [
    ['client', (o) => { o.client = 'other'; }],
    ['github.app.enabled', (o) => { o.github.app.enabled = false; }, app],
    ['github.app.slug', (o) => { o.github.app.slug = 'other'; }, app],
    ['github.app.clientId', (o) => { o.github.app.clientId = 'Iv23liOther'; }, app],
    ['github.app.botId', (o) => { o.github.app.botId = 2; }, app],
    ['pullRequest.titleStyle', (o) => { o.pullRequest = { titleStyle: 'conventional' }; }],
    // Copilot, as for agents[].model below.
    ['model', (o) => { o.model = 'claude-sonnet-5-6'; }, (o) => { copilot()(o); delete o.agents[0].model; }],
    ['harness', (o) => { o.harness = 'claude-code'; delete o.harnessVersion; }, legacy('copilot', { harnessVersion: '1.2.3' })],
    ['harnessVersion', (o) => { o.harnessVersion = '1.2.4'; }, legacy('copilot', { harnessVersion: '1.2.3' })],
    ['agents[].harness', (o) => { o.agents[0] = { harness: 'claude-code', auth: 'anthropic-key' }; }, copilot()],
    ['agents[].auth', (o) => { o.agents[0].auth = 'claude-licence'; }],
    // Copilot: with Claude Code the model is read when a run starts (the case below).
    ['agents[].model', (o) => { o.agents[0].model = 'claude-sonnet-5-5'; }, copilot()],
    ['agents[].version', (o) => { o.agents[0].version = '1.2.4'; }, copilot()],
    ['agents[].baseUrl', (o) => { o.agents[0].baseUrl = 'https://other.example.com/v1'; }, endpoint],
    ['agents[].secret', (o) => { o.agents[0].secret = 'OTHER_KEY'; }, endpoint],
    ['localHarnesses', (o) => { o.localHarnesses = ['copilot']; }, (o) => { o.aiReview = { enabled: false }; delete o.network; }],
    ['localModel', (o) => { o.localModel = 'claude-haiku-5-5'; }],
    ['stack.language', (o) => { o.stack.language = 'python'; }],
    ['stack.testCommand', (o) => { o.stack.testCommand = 'npm run t'; }],
    ['stack.formatCommand', (o) => { o.stack.formatCommand = 'npm run fmt'; }],
    ['stack.buildCommand', (o) => { o.stack.buildCommand = 'npm run build'; }],
    ['stack.installCommand', (o) => { o.stack.installCommand = 'npm install'; }],
    ['stack.lintCommand', (o) => { o.stack.lintCommand = 'npm run lint'; }],
    ['stack.typeCommand', (o) => { o.stack.typeCommand = 'npm run typecheck'; }],
    ['stack.tools.python', (o) => { o.stack.tools = { python: '3.12' }; }],
    ['stack.tools.java', (o) => { o.stack.tools = { java: '21' }; }],
    ['stack.tools.go', (o) => { o.stack.tools = { go: '1.24' }; }],
    ['stack.tools.dotnet', (o) => { o.stack.tools = { dotnet: '8.0.x' }; }],
    ['stack.tools.node', (o) => { o.stack.tools = { node: '24' }; }],
    ['stack.testRetries', (o) => { o.stack.testRetries = 0; }],
    ['stack.baselineTests', (o) => { o.stack.baselineTests = false; }],
    ['codeHost.kind', () => {}],
    ['codeHost.defaultBranch', (o) => { o.codeHost.defaultBranch = 'trunk'; }],
    ['deploy.adapter', () => {}],
    ['deploy.command', (o) => { o.deploy.command = './other.sh'; }],
    ['deploy.timeoutSeconds', (o) => { o.deploy.timeoutSeconds = 60; }],
    ['deploy.environment', (o) => { o.deploy.environment = 'production'; }],
    ['deploy.approval', (o) => { o.deploy.approval = 'label'; }],
    ['deploy.secrets', (o) => { o.deploy.secrets = ['DEPLOY_TOKEN']; }],
    ['tiers.default', (o) => { o.tiers.default = 'low'; }],
    ['tiers.rules[].tier', (o) => { o.tiers.rules[0].tier = 'low'; }],
    ['tiers.rules[].paths', (o) => { o.tiers.rules[0].paths = ['lib/**']; }],
    ['tiers.rules[].labels', (o) => { o.tiers.rules[0].labels = ['other']; }],
    ['gates.low', (o) => { o.gates = { low: [] }; }],
    ['gates.medium', (o) => { o.gates = { medium: ['spec'] }; }],
    ['gates.high', (o) => { o.gates = { high: ['spec'] }; }],
    ['advisor.enabled', (o) => { o.advisor = { enabled: false }; }],
    ['advisor.model', (o) => { o.advisor = { model: 'claude-opus-5-5' }; }],
    ['reviewers', (o) => { o.reviewers = ['octocat']; }],
    ['approvals.reviewersOnly', (o) => { o.reviewers = ['octocat']; o.approvals = { reviewersOnly: true }; }],
    ['telemetry.optIn', (o) => { o.telemetry = { optIn: true }; }],
    ['branchUpdate.auto', (o) => { o.branchUpdate = { auto: false }; }],
    ['mergeLine.enabled', (o) => { o.mergeLine = { enabled: false }; }],
    ['mergeLine.repairLines', (o) => { o.mergeLine = { repairLines: 0 }; }],
    ['thirdParty[].name', (o) => { o.thirdParty[0].name = 'x'; }],
    ['thirdParty[].version', (o) => { o.thirdParty[0].version = '1.0.0'; }],
    ['thirdParty[].license', (o) => { o.thirdParty[0].license = 'ISC'; }],
    ['thirdParty[].reviewedAt', (o) => { o.thirdParty[0].reviewedAt = '2026-12-10'; }],
    ['thirdParty[].source', (o) => { o.thirdParty[0].source = 'https://example.com'; }],
    ['environments.resources.<name>.local.pack', (o) => { o.environments.resources.db.local.pack = 'azurite@1'; }, env],
    ['environments.resources.<name>.local.<input>', (o) => { o.environments.resources.db.local.port = 5433; }, env],
    ['environments.packs.<name>', (o) => { o.environments.packs = { mine: 'b'.repeat(64) }; }, env],
    ['environments.profile', (o) => { o.environments.profile = 'aws-standard'; }, needs],
    ['environments.profileSha256', (o) => { o.environments.profileSha256 = 'c'.repeat(64); }, needs],
    ['environments.needs.<name>.type', (o) => { o.environments.needs.db.type = 'redis'; }, needs],
    ['network.mode', (o) => { o.network.mode = 'enforce'; }],
    ['network.deps', (o) => { o.network.deps = ['pypi.org']; }],
    ['network.tests', (o) => { o.network.tests = ['example.com']; }],
    ['network.deploy', (o) => { o.network.deploy = ['example.com']; }],
    ['jira.projectKey', (o) => { o.jira.projectKey = 'XYZ'; }, jira()],
    ['jira.tickets', (o) => { Object.assign(o.jira, { tickets: true, site: 'acme.atlassian.net' }); }, jira()],
    ['jira.site', (o) => { o.jira.site = 'other.atlassian.net'; }, tickets()],
    ['jira.cloudId', (o) => { o.jira.cloudId = '11111111-1111-1111-1111-111111111111'; }, jira()],
    ['jira.email', (o) => { delete o.jira.email; }, tickets()],
    ['jira.people.<name>', (o) => { o.jira.people = { '123': 'octocat' }; }, tickets()],
    ['jira.blocksLinkType', (o) => { o.jira.blocksLinkType = 'Depends'; }, tickets()],
    // From none: between sentry and glitchtip the file is the same, but setting and unsetting it writes and deletes the file.
    ['alerts.source', alerts],
    ['alerts.url', (o) => { o.alerts.url = 'https://errors.example.com'; }, alerts],
    ['alerts.organization', (o) => { o.alerts.organization = 'other'; }, alerts],
    ['alerts.project', (o) => { o.alerts.project = 'other'; }, alerts],
    ['alerts.environment', (o) => { o.alerts.environment = 'live'; }, alerts],
    ['alerts.everyMinutes', (o) => { o.alerts.everyMinutes = 15; }, alerts],
    ['alerts.minEvents', (o) => { o.alerts.minEvents = 20; }, alerts],
    ['alerts.maxNewPerDay', (o) => { o.alerts.maxNewPerDay = 5; }, alerts],
    ['alerts.maxOpen', (o) => { o.alerts.maxOpen = 20; }, alerts],
    ['alerts.publicTickets', (o) => { o.alerts.publicTickets = true; }, alerts],
    ['alerts.command', (o) => { o.alerts.command = 'node other.mjs'; }, command],
    ['alerts.secrets', (o) => { o.alerts.secrets = ['MY_TOOL_TOKEN']; }, command],
    ['aiReview.enabled', (o) => { o.aiReview.enabled = false; }],
    ['aiReview.depth', (o) => { o.aiReview.depth = 'thorough'; }],
    ['aiReview.model', (o) => { o.aiReview.model = 'claude-opus-5-5'; }],
    ['aiReview.level', (o) => { o.aiReview.level = 'max'; }],
    ['aiReview.levels.low.model', (o) => { o.aiReview.levels = { low: { model: 'claude-haiku-5-5' } }; }],
    ['aiReview.levels.balanced.model', (o) => { o.aiReview.levels = { balanced: { model: 'claude-sonnet-5-5' } }; }],
    ['aiReview.levels.max.model', (o) => { o.aiReview.levels = { max: { model: 'claude-opus-5-5' } }; }],
    ['aiReview.levelByTier.low', (o) => { o.aiReview.levelByTier = { low: 'low' }; }],
    ['aiReview.levelByTier.medium', (o) => { o.aiReview.levelByTier = { medium: 'max' }; }],
    ['aiReview.levelByTier.high', (o) => { o.aiReview.levelByTier = { high: 'max' }; }],
    ['aiReview.secondLook.enabled', (o) => { o.aiReview.secondLook = { enabled: true }; }],
    ['aiReview.secondLook.level', (o) => { o.aiReview.secondLook.level = 'max'; }, (o) => { o.aiReview.secondLook = { enabled: true }; }],
    ['aiReview.e2e.start', (o) => { o.aiReview.e2e = { start: 'npm start' }; }],
    ['aiReview.e2e.ready', (o) => { o.aiReview.e2e.ready = 'http://localhost:4000'; }, e2e],
    ['aiReview.e2e.readyTimeoutSeconds', (o) => { o.aiReview.e2e.readyTimeoutSeconds = 60; }, e2e],
    ['aiReview.e2e.use', (o) => { o.aiReview.e2e.use = ['browser']; }, e2e],
    ['aiReview.e2e.command', (o) => { o.aiReview.e2e.command = 'npm run e2e'; }, e2e],
    ['aiReview.rules[].paths', (o) => { o.aiReview.rules[0].paths = ['b/**']; }, (o) => { o.aiReview.rules = [{ paths: ['a/**'], check: 'x' }]; }],
    ['aiReview.rules[].check', (o) => { o.aiReview.rules[0].check = 'y'; }, (o) => { o.aiReview.rules = [{ paths: ['a/**'], check: 'x' }]; }],
    ['ci.enabled', (o) => { o.ci = { enabled: true }; }],
    ['ci.requiredChecks', (o) => { o.ci = { requiredChecks: ['test'] }; }],
    ['ci.waitMinutes', (o) => { o.ci = { waitMinutes: 5 }; }],
    ['effort', (o) => { o.effort = 'high'; }],
    ['aiReview.effort', (o) => { o.aiReview.effort = 'high'; }],
    ['smallTickets.enabled', (o) => { o.smallTickets = { enabled: false }; }],
    ['smallTickets.maxLines', (o) => { o.smallTickets = { maxLines: 40 }; }],
    ['smallTickets.maxFiles', (o) => { o.smallTickets = { maxFiles: 5 }; }],
    ['smallTickets.notCounted', (o) => { o.smallTickets = { notCounted: [] }; }],
    ['smallTickets.never', (o) => { o.smallTickets = { never: [] }; }],
    ['numberedFiles[].files', (o) => { o.numberedFiles[0].files = ['db/*.sql']; }, numbered],
    ['numberedFiles[].afterDeploy', (o) => { o.numberedFiles[0].afterDeploy = 'renumber'; }, numbered],
    ['securityScan.secrets', (o) => { o.securityScan = { secrets: 'warn' }; }],
    ['securityScan.packages', (o) => { o.securityScan = { packages: 'warn' }; }],
  ];

  it('has a row for every setting', () => {
    expect(TABLE.map(([p]) => p).sort()).toEqual(SETTINGS.map((s) => s.path).sort());
  });

  it.each(TABLE)('%s', (path, change, setUp) => {
    const before = rich();
    setUp?.(before);
    const after = structuredClone(before);
    change(after);
    expect(byPath.get(path)!.reinstall).toBe(differs(before, after));
  });

  it('a Claude Code model needs no install again, and the page says who does', () => {
    const before = rich();
    const after = structuredClone(before);
    after.agents[0].model = 'claude-sonnet-5-5';
    expect(differs(before, after)).toBe(false);
    const one = structuredClone(before);
    delete one.agents[0].model;
    const other = structuredClone(one);
    one.model = 'claude-haiku-5-5';
    other.model = 'claude-sonnet-5-6';
    expect(differs(one, other)).toBe(false);
    for (const p of ['model', 'agents[].model']) expect(byPath.get(p)!.reinstallNote, p).toBe('with Copilot only');
    expect(settingsMarkdown()).toMatch(/\| `agents\[\]\.model` \|.*\| yes, with Copilot only \|/);
  });
});

// ---------- docs/settings.md ----------

describe('docs/settings.md', () => {
  const page = readFileSync('docs/settings.md', 'utf8');

  it('is what the catalog generates', () => {
    expect(page).toBe(settingsMarkdown());
  });

  it('names every setting and where settings live', () => {
    for (const s of SETTINGS) expect(page, s.path).toContain(`| \`${s.path}\` |`);
    for (const place of ['zforge.yaml', 'Repository secrets', 'Environment secrets', 'Labels', 'GitHub repository settings']) expect(page).toContain(place);
    expect(page).toContain('gh secret set');
    expect(page).toContain('gh label create zforge --repo <owner>/<repo>');
    expect(page).toContain('Allow GitHub Actions to create and approve pull requests');
  });

  it('has an example for six languages that zforge accepts', () => {
    expect(STACK_EXAMPLES.map((e) => e.name)).toEqual(['Node', 'Python', 'Go', 'Rust', 'Java', '.NET']);
    for (const e of STACK_EXAMPLES) {
      expect(page).toContain(e.yaml);
      const cfg = zforgeConfigSchema.parse({ ...minimal(), ...(parse(e.yaml) as Obj) });
      expect(() => stackCommandPrefixes(cfg), e.name).not.toThrow();
    }
  });
});

// ---------- zforge settings ----------

describe('zforge settings', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function workDir(): string {
    const d = mkdtempSync(join(tmpdir(), 'zforge-settings-'));
    dirs.push(d);
    return d;
  }

  async function run(config: Obj | string, ...args: string[]): Promise<{ rc: number; out: string }> {
    const d = workDir();
    const file = join(d, 'zforge.yaml');
    writeFileSync(file, typeof config === 'string' ? config : stringify(config));
    let out = '';
    const grab = (s: unknown): boolean => { out += String(s); return true; };
    vi.spyOn(process.stdout, 'write').mockImplementation(grab);
    vi.spyOn(process.stderr, 'write').mockImplementation(grab);
    const rc = await main(['settings', '--config', file, ...args]);
    vi.restoreAllMocks();
    return { rc, out };
  }

  const clean = (): Obj => ({ ...minimal(), reviewers: ['octocat'] });

  it('prints the settings of the file, by group, and no others', async () => {
    const r = await run(clean());
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toMatch(/^Project\n  client: "acme"\n/);
    expect(r.out).toContain('\nAgent and sign-in\n  agents[0].harness: "claude-code"\n  agents[0].auth: "anthropic-key"\n');
    expect(r.out).toContain('  stack.testCommand: "npm test"\n');
    expect(r.out).toContain('\nNeeds your attention\n');
    expect(r.out).not.toContain('stack.testRetries');
    expect(r.out).not.toContain('\nJira\n');
  });

  it.each([
    ['https://user:hunter2x@example.com/repo.git', 'https://user:***@example.com/repo.git'],
    ['pip install -i https://__token__:abc123def@pypi.example.com/simple x', '__token__:***@pypi.example.com'],
    ['curl -u admin:hunter2x https://x', 'curl -u admin:*** https://x'],
    ['curl --user "admin:hunter2x" https://x', 'admin:***'],
    ['deploy --token=abc123def', '--token=***'],
    ['API_KEY=abc123def deploy', 'API_KEY=*** deploy'],
    ['deploy password=\'hunter2x\' now', 'password=*** now'],
    ['curl "https://x/?access_token=abc123def&a=1"', 'access_token=***&a=1'],
    ['deploy --token abc123def --now', '--token *** --now'],
    ['deploy --password "hunter2x" now', '--password *** now'],
    ["deploy --secret 'hunter2x'", '--secret ***'],
    ['deploy --api-key abc123def', '--api-key ***'],
    ['deploy --client-secret abc123def', '--client-secret ***'],
    ['docker login -u admin -p hunter2x registry.example.com', 'docker login -u admin -p *** registry.example.com'],
    ['curl -H "X-Api-Key: abc123def" https://x', '-H X-Api-Key: *** https://x'],
    ["curl --header 'X-Auth-Token:abc123def' https://x", 'X-Auth-Token:***'],
    ['git clone https://abc123def@github.com/o/r.git', 'https://***@github.com/o/r.git'],
    ['git clone https://u:hunter2x@abc123def@h.example.com/r', 'https://u:***@h.example.com/r'],
  ])('masks a password written inside a command: %s', async (command, shownAs) => {
    const r = await run({ ...clean(), deploy: { adapter: 'command', command, environment: 'staging' } });
    const line = r.out.split('\n').find((l) => l.startsWith('  deploy.command: '))!;
    expect(line.replaceAll('\\"', '')).toContain(shownAs.replaceAll('"', ''));
    expect(r.out).not.toMatch(/hunter2x|abc123def/);
  });

  it.each([
    'mkdir -p dist && mvn -pl core -am package',
    'docker login --password-stdin ghcr.io && mkdir -p dist',
    'deploy --token $TOKEN --password "${PASSWORD}" --secret ${SECRET} --api-key \'$KEY\'',
    'docker login -u admin -p $TOKEN && docker login -p "${TOKEN}"',
    'curl -H "X-Api-Key: $KEY" -H "X-Api-Token: ${TOKEN}" -H "Accept: application/json" https://x',
    'git clone https://$TOKEN@github.com/o/r.git https://${TOKEN}@h/r https://u:${PASSWORD}@h/r',
    'deploy --token-file t.txt https://example.com?mail=a@b.example.com',
  ])('leaves what holds no password readable: %s', async (command) => {
    const r = await run({ ...clean(), deploy: { adapter: 'command', command, environment: 'staging' } });
    expect(r.out).toContain(`  deploy.command: ${JSON.stringify(command)}\n`);
  });

  it('does not mask what is no password', async () => {
    const command = 'npm ci && node deploy.js --key-file k.pem token=$TOKEN git@github.com:o/r.git http://localhost:3000';
    const r = await run({ ...clean(), deploy: { adapter: 'command', command, environment: 'staging' } });
    expect(r.out).toContain(`  deploy.command: ${JSON.stringify(command)}\n`);
  });

  it('--all adds the other settings with their defaults', async () => {
    const r = await run(clean(), '--all');
    expect(r.out).toContain('  stack.testRetries: 1 (default)\n');
    expect(r.out).toContain('  stack.buildCommand: not set (default)\n');
    expect(r.out).toContain('  tiers.default: medium (default)\n');
    expect(r.out).toContain('\nJira\n  jira.projectKey: not set (default)\n');
    expect(r.out).toContain('  stack.testCommand: "npm test"\n');
    expect(r.out).not.toContain('stack.testCommand: none');
  });

  it('numbers list entries and names map entries, and shows an empty list', async () => {
    const r = await run({ ...clean(), agents: [], localHarnesses: ['claude-code'], tiers: { rules: [{ tier: 'high', paths: ['a/**'] }, { tier: 'low', labels: ['x'] }] }, environments: { resources: { db: { local: { pack: 'container@1', port: 5432 } } } } });
    expect(r.out).toContain('  agents: []\n');
    expect(r.out).toContain('  tiers.rules[0].paths: ["a/**"]\n');
    expect(r.out).toContain('  tiers.rules[1].labels: ["x"]\n');
    expect(r.out).toContain('  environments.resources.db.local.pack: "container@1"\n');
    expect(r.out).toContain('  environments.resources.db.local.port: 5432\n');
  });

  it('keeps the fields of one list entry together', async () => {
    const r = await run({ ...clean(), tiers: { rules: [{ tier: 'high', paths: ['a/**'] }, { tier: 'low', labels: ['x'] }] } });
    expect(r.out).toContain('  tiers.rules[0].tier: "high"\n  tiers.rules[0].paths: ["a/**"]\n  tiers.rules[1].tier: "low"\n  tiers.rules[1].labels: ["x"]\n');
  });

  it('prints a value as one line, without control characters, cut at 200 characters', async () => {
    const r = await run({ ...clean(), client: `a\u001b[31mb\nc\u009bd${'x'.repeat(400)}` });
    const line = r.out.split('\n').find((l) => l.startsWith('  client: '))!;
    expect(line.startsWith('  client: "a[31mbcdxxx')).toBe(true);
    expect(line.length).toBe('  client: '.length + 200);
    expect(r.out).not.toMatch(/[\u001b\u009b]/);
  });

  it('lists the problems and the scaffold deploy command, and exits 1', async () => {
    const r = await run({ ...minimal(), deploy: { adapter: 'command', command: 'echo "TODO: set the deploy command" && exit 1', environment: 'staging' }, tiers: { default: 'high' } });
    expect(r.rc).toBe(1);
    const attention = r.out.slice(r.out.indexOf('Needs your attention'));
    expect(attention).toContain('reviewers: the high tier is configured');
    expect(attention).toContain('deploy.command: still the scaffold placeholder');
  });

  it('says nothing about the placeholder deploy command when no gate deploys', async () => {
    const r = await run({ ...minimal(), deploy: { adapter: 'command', command: 'echo "TODO: set the deploy command" && exit 1', environment: 'staging' }, gates: { low: [], medium: [], high: [] } });
    expect(r.out).not.toContain('still the scaffold placeholder');
    expect(r.out).toContain('  deploy.command: not used: no deploy\n');
    expect(r.out).not.toContain('TODO');
  });

  it('still prints the file and each error when zforge.yaml is not valid', async () => {
    const r = await run({ ...minimal(), stack: { language: 'go' }, extra: 1 });
    expect(r.rc).toBe(1);
    expect(r.out).toContain('  stack.language: "go"\n');
    expect(r.out).toContain('stack.testCommand:');
    expect(r.out).toContain('extra');
  });

  it('refuses a file that is not YAML', async () => {
    const r = await run('a: [\n');
    expect(r.rc).toBe(1);
    expect(r.out).toContain('Invalid YAML');
  });

  it('names the secrets and labels this config needs, each with its gh command', async () => {
    const cfg = { ...clean(), deploy: { adapter: 'command', command: 'x', environment: 'my staging', approval: 'label', secrets: ['DEPLOY_TOKEN'] }, localHarnesses: ['claude-code'], jira: { projectKey: 'ABC', tickets: true, site: 'acme.atlassian.net' } };
    const r = await run(cfg);
    for (const line of [
      'gh secret set ANTHROPIC_API_KEY --repo <owner>/<repo>',
      "gh secret set DEPLOY_TOKEN --env 'my staging' --repo <owner>/<repo>",
      'gh secret set JIRA_API_TOKEN --repo <owner>/<repo>',
      'gh secret set JIRA_EMAIL --repo <owner>/<repo>',
      'gh label create zforge --repo <owner>/<repo>',
      'gh label create zforge:spec-approved --repo <owner>/<repo>',
      'gh label create zforge:plan-approved --repo <owner>/<repo>',
      'gh label create zforge:deploy-approved --repo <owner>/<repo>',
      'gh label create zforge:local --repo <owner>/<repo>',
      'gh label create zforge:ai-review-override --repo <owner>/<repo>',
    ]) expect(r.out).toContain(line);
    expect((await run(cfg, '--repo', 'o/r')).out).toContain('gh secret set ANTHROPIC_API_KEY --repo o/r');
  });

  it('asks for no secret, label or approval it does not use', async () => {
    const r = await run({ ...clean(), agents: [{ harness: 'copilot', auth: 'copilot-org', version: '1.2.3' }], gates: { low: [], medium: ['spec'], high: ['spec'] } });
    expect(r.out).not.toContain('gh secret set');
    for (const l of ['zforge:plan-approved', 'zforge:deploy-approved', 'zforge:local', 'zforge:ai-review-override']) expect(r.out).not.toContain(l);
  });

  it('refuses a --repo that is not owner/name', async () => {
    expect((await run(clean(), '--repo', 'a b; rm')).rc).toBe(2);
  });

  it('--remote needs a repository', async () => {
    vi.stubEnv('GITHUB_REPOSITORY', '');
    expect((await run(clean(), '--remote')).rc).toBe(2);
  });

  it('--markdown prints the page', async () => {
    const r = await run(clean(), '--markdown');
    expect(r).toEqual({ rc: 0, out: settingsMarkdown() });
  });

  describe('--remote', () => {
    const fail = (status: string) => ({ body: JSON.stringify({ message: 'no', status }), code: 1 });
    const ok = (body: unknown) => ({ body: JSON.stringify(body), code: 0 });
    type Reply = { body: string; code: number };
    const names = (...n: string[]) => ok([{ total_count: n.length, secrets: n.map((name) => ({ name, value: 'NEVER-SHOWN' })) }]);
    const reviewers = { protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User' }] }] };

    /** A gh that answers by the API path (the first matching fragment) and records every call. */
    function stubGh(replies: [string, Reply][]): () => string[] {
      const d = workDir();
      const log = join(d, 'calls');
      const cases = replies.map(([path, r], i) => {
        writeFileSync(join(d, `r${i}`), r.body);
        return `  "${path}") cat "${join(d, `r${i}`)}"; exit ${r.code};;`;
      });
      writeFileSync(join(d, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\ncase "$2" in\n${cases.join('\n')}\nesac\nprintf '%s' '{"message":"Not Found","status":"404"}'\nexit 1\n`);
      chmodSync(join(d, 'gh'), 0o755);
      vi.stubEnv('ZFORGE_GH', join(d, 'gh'));
      return () => readFileSync(log, 'utf8').trim().split('\n');
    }

    const good = (): [string, Reply][] => [
      ['repos/o/r', ok({ full_name: 'o/r' })],
      ['repos/o/r/actions/secrets?per_page=100', names('ANTHROPIC_API_KEY')],
      ['repos/o/r/labels/zforge', ok({ name: 'zforge' })],
      ['repos/o/r/labels/zforge%3Aspec-approved', ok({})],
      ['repos/o/r/labels/zforge%3Aplan-approved', ok({})],
      ['repos/o/r/environments/staging', ok(reviewers)],
      ['repos/o/r/actions/permissions/workflow', ok({ can_approve_pull_request_reviews: true })],
    ];
    const put = (path: string, r: Reply): [string, Reply][] => [[path, r], ...good()];
    const config = (): Obj => ({ ...clean(), aiReview: { enabled: false } });

    it('the App\'s key is named with zforge identity, and a missing one does not fail', async () => {
      stubGh(good());
      const cfg = { ...config(), network: { mode: 'report' }, github: { app: { slug: 'zforge-o', clientId: 'Iv23liAbCdEf', botId: 1 } } };
      const r = await run(cfg, '--remote', '--repo', 'o/r');
      expect(r.out).toContain('missing: secret ZFORGE_GITHUB_APP_KEY  ->  zforge identity --key-file <file.pem> --client-id Iv23liAbCdEf');
      expect(r.rc, r.out).toBe(0);
      expect((await run(cfg)).out).toContain('secret ZFORGE_GITHUB_APP_KEY  ->  zforge identity');
      expect((await run({ ...cfg, github: { app: { ...cfg.github.app, enabled: false } } })).out).not.toContain('ZFORGE_GITHUB_APP_KEY');
    });

    it('marks everything ok, only reads, never shows a value and exits 0', async () => {
      const calls = stubGh(good());
      const r = await run(config(), '--remote', '--repo', 'o/r');
      expect(r.rc, r.out).toBe(0);
      expect(r.out).toContain('ok: secret ANTHROPIC_API_KEY');
      expect(r.out).toContain('ok: label zforge:spec-approved');
      expect(r.out).toContain('ok: environment staging');
      expect(r.out).toContain('ok: "Allow GitHub Actions to create and approve pull requests"');
      expect(r.out).not.toContain('NEVER-SHOWN');
      for (const c of calls()) {
        expect(c.startsWith('api repos/o/r')).toBe(true);
        expect(c).not.toMatch(/ -X| --method| -f | -F | --field| --input/);
      }
    });

    it.each([
      ['a secret', 'repos/o/r/actions/secrets?per_page=100', names(), 'missing: secret ANTHROPIC_API_KEY'],
      ['a label', 'repos/o/r/labels/zforge', fail('404'), 'missing: label zforge '],
      ['a label in another case', 'repos/o/r/labels/zforge', ok({ name: 'Zforge' }), 'missing: label zforge (there is one in another case, which zforge does not accept: rename it at https://github.com/o/r/labels)'],
      ['the environment', 'repos/o/r/environments/staging', fail('404'), 'missing: environment staging'],
      ['the required reviewers', 'repos/o/r/environments/staging', ok({ protection_rules: [] }), 'missing: environment staging (it has no required reviewers'],
      ['the pull request permission', 'repos/o/r/actions/permissions/workflow', ok({ can_approve_pull_request_reviews: false }), 'missing: "Allow GitHub Actions'],
    ])('marks %s as missing and exits 1', async (_n, path, reply, line) => {
      stubGh(put(path, reply));
      const r = await run(config(), '--remote', '--repo', 'o/r');
      expect(r.out).toContain(line);
      expect(r.rc).toBe(1);
    });

    it('tells to rename a label in another case, not to create it', async () => {
      stubGh(put('repos/o/r/labels/zforge', ok({ name: 'Zforge' })));
      const r = await run(config(), '--remote', '--repo', 'o/r');
      expect(r.out).toContain('->  rename it to zforge at https://github.com/o/r/labels');
      expect(r.out).not.toContain('gh label create zforge --repo');
    });

    it.each(['403', '404'])('says "could not check", never "missing", when GitHub answers %s', async (status) => {
      stubGh([
        ['repos/o/r/actions/secrets?per_page=100', fail(status)],
        ['repos/o/r/actions/permissions/workflow', fail(status)],
        ...good(),
      ]);
      const r = await run(config(), '--remote', '--repo', 'o/r');
      expect(r.out).toContain('could not check (needs admin access): secret ANTHROPIC_API_KEY');
      expect(r.out).toContain('could not check (needs admin access): "Allow GitHub Actions');
      expect(r.out).not.toContain('missing:');
      expect(r.rc).toBe(0);
    });

    it('does not call a label or the environment missing on another error', async () => {
      stubGh([['repos/o/r/labels/zforge', fail('500')], ['repos/o/r/environments/staging', fail('403')], ...good()]);
      const r = await run(config(), '--remote', '--repo', 'o/r');
      expect(r.out).not.toContain('missing:');
      expect(r.rc).toBe(0);
    });

    it('checks nothing further when the repository cannot be read', async () => {
      const calls = stubGh([]);
      const r = await run(config(), '--remote', '--repo', 'o/r');
      expect(r.out).toContain('could not read the repository o/r');
      expect(r.out).not.toContain('missing:');
      expect(r.rc).toBe(1);
      expect(calls()).toEqual(['api repos/o/r']);
    });

    it('finds a secret shared by the organisation', async () => {
      stubGh([['repos/o/r/actions/secrets?per_page=100', names()], ['repos/o/r/actions/organization-secrets?per_page=100', names('ANTHROPIC_API_KEY')], ...good()]);
      const r = await run(config(), '--remote', '--repo', 'o/r');
      expect(r.out).toContain('ok: secret ANTHROPIC_API_KEY');
      expect(r.rc).toBe(0);
    });

    it('cannot tell that a secret is missing when the organisation\'s secrets cannot be listed', async () => {
      stubGh([['repos/o/r', ok({ owner: { type: 'Organization' } })], ['repos/o/r/actions/secrets?per_page=100', names()], ['repos/o/r/actions/organization-secrets?per_page=100', fail('403')], ...good()]);
      const r = await run(config(), '--remote', '--repo', 'o/r');
      expect(r.out).toContain('could not check (needs admin access): secret ANTHROPIC_API_KEY (organisation secrets could not be listed)');
      expect(r.out).not.toContain('missing:');
      expect(r.rc).toBe(0);
    });

    it('calls it missing in a repository a user owns, which has no organisation secrets', async () => {
      stubGh([['repos/o/r', ok({ owner: { type: 'User' } })], ['repos/o/r/actions/secrets?per_page=100', names()], ...good()]);
      const r = await run(config(), '--remote', '--repo', 'o/r');
      expect(r.out).toContain('missing: secret ANTHROPIC_API_KEY  ->');
      expect(r.rc).toBe(1);
    });

    it('calls it missing when the organisation\'s list was read and has it not', async () => {
      stubGh([['repos/o/r', ok({ owner: { type: 'Organization' } })], ['repos/o/r/actions/secrets?per_page=100', names()], ['repos/o/r/actions/organization-secrets?per_page=100', names()], ...good()]);
      const r = await run(config(), '--remote', '--repo', 'o/r');
      expect(r.out).toContain('missing: secret ANTHROPIC_API_KEY  ->');
      expect(r.rc).toBe(1);
    });

    it('looks for a deploy secret on the environment', async () => {
      const cfg = { ...config(), deploy: { adapter: 'command', command: 'x', environment: 'staging', secrets: ['DEPLOY_TOKEN'] } };
      stubGh([['repos/o/r/environments/staging/secrets?per_page=100', names('DEPLOY_TOKEN')], ...good()]);
      expect((await run(cfg, '--remote', '--repo', 'o/r')).out).toContain('ok: secret DEPLOY_TOKEN');
      stubGh([['repos/o/r/environments/staging/secrets?per_page=100', names()], ...good()]);
      const r = await run(cfg, '--remote', '--repo', 'o/r');
      expect(r.out).toContain('missing: secret DEPLOY_TOKEN');
      expect(r.rc).toBe(1);
    });

    it('does not require the optional override label', async () => {
      stubGh(good());
      const r = await run(clean(), '--remote', '--repo', 'o/r');
      expect(r.out).toContain('missing (optional): label zforge:ai-review-override');
      expect(r.rc).toBe(0);
    });
  });

  it('is not a command the agent or the reviewer may run', () => {
    expect([...AGENT_CLI_SUBCOMMANDS, ...REVIEWER_CLI_SUBCOMMANDS]).not.toContain('settings');
  });
});

describe('zforge settings: newcomer 14, the third-party entries', () => {
  it('shows one line with the count, and --all shows them', async () => {
    const d = mkdtempSync(join(tmpdir(), 'zforge-settings-'));
    const file = join(d, 'zforge.yaml');
    const entry = (name: string): Obj => ({ name, version: '1.0.0', license: 'MIT', reviewedAt: '2026-12-09', source: 'https://example.com' });
    writeFileSync(file, stringify({ ...minimal(), thirdParty: [entry('a'), entry('b'), entry('c')] }));
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((s: unknown) => ((out += String(s)), true));
    await main(['settings', '--config', file]);
    const short = out;
    out = '';
    await main(['settings', '--config', file, '--all']);
    vi.restoreAllMocks();
    rmSync(d, { recursive: true, force: true });
    expect(short).toContain('  thirdParty: 3 entries (--all shows them)\n');
    expect(short).not.toContain('thirdParty[');
    expect(out).toContain('  thirdParty[2].name: "c"\n');
  });
});

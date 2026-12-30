import { describe, it, expect } from 'vitest';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { loadConfig, ConfigError } from '../src/config/load.js';
import { zforgeConfigSchema, hasCiAgent, LOCAL_HARNESS_IDS, APP_KEY_SECRET, appLogin, EFFORTS, SMALL_NEVER, SMALL_NOT_COUNTED } from '../src/config/schema.js';
import picomatch from 'picomatch';
import { IMPLEMENTED_HARNESSES } from '../src/harness/index.js';
import { validateConfigProblems } from '../src/cli/stage.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/zforge.valid.yaml', import.meta.url));

type Obj = Record<string, unknown>;
const sub = (o: Obj, k: string): Obj => o[k] as Obj;
const first = (o: Obj, k: string): Obj => (o[k] as Obj[])[0]!;

function writeVariant(mutate: (o: Obj) => void): string {
  const obj = parse(readFileSync(FIXTURE, 'utf8')) as Obj;
  mutate(obj);
  const p = join(mkdtempSync(join(tmpdir(), 'cfg-')), 'zforge.yaml');
  writeFileSync(p, stringify(obj));
  return p;
}

describe('loadConfig', () => {
  it('loads the valid fixture and applies defaults', () => {
    const c = loadConfig(FIXTURE);
    expect(c.harness).toBe('claude-code');
    expect(c.tiers.default).toBe('medium');
    expect(c.gates).toEqual({
      low: ['spec'],
      medium: ['spec', 'plan', 'deploy'],
      high: ['spec', 'plan', 'deploy'],
    });
    expect(c.advisor.enabled).toBe(true);
    expect(c.telemetry.optIn).toBe(false);
    expect(c.deploy.timeoutSeconds).toBe(600);
    expect(c.thirdParty[0].version).toBe('4.6.7');
  });

  it('rejects an unknown harness', () => {
    const p = writeVariant((o) => { o.harness = 'vim'; });
    expect(() => loadConfig(p)).toThrow(ConfigError);
    expect(() => loadConfig(p)).toThrow(/harness/);
  });

  it('rejects missing deploy.command', () => {
    const p = writeVariant((o) => { delete sub(o, 'deploy').command; });
    expect(() => loadConfig(p)).toThrow(/deploy\.command/);
  });

  it('rejects thirdParty entry without version', () => {
    const p = writeVariant((o) => { delete first(o, 'thirdParty').version; });
    expect(() => loadConfig(p)).toThrow(/thirdParty\.0\.version/);
  });

  it('defaults telemetry.optIn to false', () => {
    const p = writeVariant((o) => { o.telemetry = {}; });
    expect(loadConfig(p).telemetry.optIn).toBe(false);
  });

  it('the merge line is on unless mergeLine.enabled is false', () => {
    expect(loadConfig(FIXTURE).mergeLine).toEqual({ enabled: true, repairLines: 40 });
    expect(loadConfig(writeVariant((o) => { o.mergeLine = { enabled: false }; })).mergeLine).toEqual({ enabled: false, repairLines: 40 });
    expect(() => loadConfig(writeVariant((o) => { o.mergeLine = { enable: false }; }))).toThrow(/mergeLine/);
  });

  it('mergeLine.repairLines is a whole number from 0 to 200', () => {
    for (const n of [0, 200]) expect(loadConfig(writeVariant((o) => { o.mergeLine = { repairLines: n }; })).mergeLine.repairLines).toBe(n);
    for (const n of [-1, 201, 1.5, '40']) expect(() => loadConfig(writeVariant((o) => { o.mergeLine = { repairLines: n }; })), String(n)).toThrow(/whole number from 0 to 200/);
  });

  it('numberedFiles is empty unless set, and afterDeploy asks by default', () => {
    expect(loadConfig(FIXTURE).numberedFiles).toEqual([]);
    const p = writeVariant((o) => { o.numberedFiles = [{ files: ['migrations/*.sql'] }, { files: ['db/*'], afterDeploy: 'renumber' }]; });
    expect(loadConfig(p).numberedFiles).toEqual([{ files: ['migrations/*.sql'], afterDeploy: 'ask' }, { files: ['db/*'], afterDeploy: 'renumber' }]);
  });

  it.each([
    [{ files: [] }, /numberedFiles\.0\.files/],
    [{ files: [''] }, /numberedFiles\.0\.files/],
    [{}, /numberedFiles\.0\.files/],
    [{ files: ['m/*'], afterDeploy: 'yes' }, /numberedFiles\.0\.afterDeploy/],
    [{ files: ['m/*'], folder: 'm' }, /folder/],
  ])('refuses the numberedFiles entry %j', (entry, error) => {
    expect(() => loadConfig(writeVariant((o) => { o.numberedFiles = [entry]; }))).toThrow(error);
  });

  it('rejects a misspelled top-level key, naming it', () => {
    const p = writeVariant((o) => { o.harnes = 'claude-code'; });
    expect(() => loadConfig(p)).toThrow(ConfigError);
    expect(() => loadConfig(p)).toThrow(/harnes/);
  });

  it('rejects a misspelled nested key with its path', () => {
    const p = writeVariant((o) => { o.telemetry = { optin: true }; });
    expect(() => loadConfig(p)).toThrow(/optin/);
    const q = writeVariant((o) => { sub(o, 'deploy').comand = 'x'; });
    expect(() => loadConfig(q)).toThrow(/deploy.*comand|comand/);
  });

  it.each([
    ['gates.hgih', (o: Obj) => { o.gates = { hgih: ['spec'] }; }],
    ['tiers.defualt', (o: Obj) => { sub(o, 'tiers').defualt = 'low'; }],
    ['advisor.modle', (o: Obj) => { o.advisor = { modle: 'x' }; }],
    ['tiers.rules.0.pths', (o: Obj) => { first(sub(o, 'tiers'), 'rules').pths = ['a']; }],
    ['thirdParty.0.licence', (o: Obj) => { first(o, 'thirdParty').licence = 'MIT'; }],
    ['stack.testComand', (o: Obj) => { sub(o, 'stack').testComand = 'x'; }],
    ['codeHost.kinds', (o: Obj) => { sub(o, 'codeHost').kinds = 'x'; }],
  ])('rejects typo %s naming the key path', (key, mutate) => {
    const p = writeVariant(mutate);
    const leaf = key.split('.').pop()!;
    expect(() => loadConfig(p)).toThrow(ConfigError);
    expect(() => loadConfig(p)).toThrow(new RegExp(leaf));
    expect(() => loadConfig(p)).toThrow(new RegExp(key.replace(/\./g, '\\.').split('\\.').slice(0, -1).join('\\.')));
  });

  it('defaults still apply under strict for empty gates/advisor/tiers', () => {
    const p = writeVariant((o) => { o.gates = {}; o.advisor = {}; o.tiers = {}; });
    const c = loadConfig(p);
    expect(c.gates.low).toEqual(['spec']);
    expect(c.advisor.enabled).toBe(true);
    expect(c.tiers.default).toBe('medium');
  });
});

const base = {
  client: 'c',
  stack: { language: 'ts', testCommand: 'npm test' },
  codeHost: { kind: 'github', defaultBranch: 'main' },
  deploy: { adapter: 'command', command: 'echo', environment: 'staging' },
};
const parseCfg = (o: Obj) => zforgeConfigSchema.safeParse({ ...base, ...o });
const errors = (o: Obj): string => {
  const r = parseCfg(o);
  return r.success ? '' : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
};
const agent = (a: Obj): Obj => ({ agents: [a] });
const compatible = { harness: 'copilot', auth: 'openai-compatible', version: '1.2.3', model: 'm', baseUrl: 'https://llm.example/v1', secret: 'LLM_KEY' };
const without = (o: Obj, k: string): Obj => Object.fromEntries(Object.entries(o).filter(([key]) => key !== k));

describe('agents and sign-in options', () => {
  it.each([
    [{ harness: 'claude-code' }, { harness: 'claude-code', auth: 'anthropic-key' }],
    [{ harness: 'copilot', harnessVersion: '1.2.3' }, { harness: 'copilot', auth: 'copilot-licence', version: '1.2.3' }],
    [{ harness: 'cursor' }, { harness: 'cursor', auth: 'anthropic-key' }],
  ])('normalises the legacy keys %j', (input, entry) => {
    const c = zforgeConfigSchema.parse({ ...base, ...input });
    expect(c.agents).toStrictEqual([entry]);
    expect(c.harness).toBe(entry.harness);
    expect(c.harnessVersion).toBe((input as Obj).harnessVersion);
  });

  it('populates harness and harnessVersion from agents[0]', () => {
    const c = zforgeConfigSchema.parse({ ...base, ...agent({ harness: 'claude-code', auth: 'claude-licence' }) });
    expect(c.harness).toBe('claude-code');
    expect(c.harnessVersion).toBeUndefined();
    const d = zforgeConfigSchema.parse({ ...base, ...agent({ harness: 'copilot', auth: 'copilot-org', version: '1.2.3' }) });
    expect(d.harness).toBe('copilot');
    expect(d.harnessVersion).toBe('1.2.3');
  });

  it.each([
    { harness: 'claude-code', auth: 'anthropic-key' },
    { harness: 'claude-code', auth: 'openrouter-key', model: 'anthropic/claude-x' },
    { harness: 'copilot', auth: 'copilot-licence', version: '1.2.3' },
    { harness: 'copilot', auth: 'openrouter-key', version: '1.2.3', model: 'openai/gpt-x' },
    compatible,
    // Only the listed names and prefixes are reserved, not names that merely contain them.
    ...['MY_GITHUB_TOKEN', 'PATH_KEY', 'ENV_KEY', 'GHOST_KEY', 'LDAP_KEY'].map((secret) => ({ ...compatible, secret })),
    { ...compatible, model: '4o-mini' },
  ])('accepts %j', (a) => {
    expect(errors(agent(a))).toBe('');
  });

  it.each([
    ['both keys', { harness: 'claude-code', ...agent({ harness: 'claude-code', auth: 'anthropic-key' }) }, /harness.*agents/],
    ['harnessVersion beside agents', { harnessVersion: '1.2.3', ...agent({ harness: 'claude-code', auth: 'anthropic-key' }) }, /harness.*agents/],
    ['neither key', {}, /harness.*agents|agents.*harness/],
    ['no entries', { agents: [] }, /agents may be empty only when localHarnesses/],
    ['two entries', { agents: [{ harness: 'claude-code', auth: 'anthropic-key' }, { harness: 'claude-code', auth: 'claude-licence' }] }, /one entry/],
    ['unknown auth', agent({ harness: 'claude-code', auth: 'password' }), /auth/],
    ['unknown entry key', agent({ harness: 'claude-code', auth: 'anthropic-key', modle: 'x' }), /modle/],
    ['claude-code + copilot-org', agent({ harness: 'claude-code', auth: 'copilot-org' }), /not supported/],
    ['copilot + claude-licence', agent({ harness: 'copilot', auth: 'claude-licence', version: '1.2.3' }), /not supported/],
    ['copilot + anthropic-key', agent({ harness: 'copilot', auth: 'anthropic-key', version: '1.2.3' }), /not supported/],
    ['cursor in agents', agent({ harness: 'cursor', auth: 'anthropic-key' }), /not supported/],
    ['claude-code openrouter without model', agent({ harness: 'claude-code', auth: 'openrouter-key' }), /Claude models/],
    ['claude-code openrouter non-Claude model', agent({ harness: 'claude-code', auth: 'openrouter-key', model: 'openai/gpt-x' }), /Claude models/],
    ['copilot without version', agent({ harness: 'copilot', auth: 'copilot-licence' }), /agents\.0\.version/],
    ['inexact version', agent({ harness: 'copilot', auth: 'copilot-licence', version: '^1.2.3' }), /agents\.0\.version/],
    ['copilot openrouter without model', agent({ harness: 'copilot', auth: 'openrouter-key', version: '1.2.3' }), /agents\.0\.model/],
    ['compatible without baseUrl', agent(without(compatible, 'baseUrl')), /agents\.0\.baseUrl/],
    ['compatible without secret', agent(without(compatible, 'secret')), /agents\.0\.secret/],
    ['compatible without model', agent(without(compatible, 'model')), /agents\.0\.model/],
    ['http baseUrl', agent({ ...compatible, baseUrl: 'http://x' }), /https/],
    ['baseUrl with shell characters', agent({ ...compatible, baseUrl: 'https://x/$(id)' }), /agents\.0\.baseUrl/],
    ['lower-case secret', agent({ ...compatible, secret: 'lower' }), /agents\.0\.secret/],
    ['model with a quote', agent({ ...compatible, model: "m'x" }), /agents\.0\.model/],
    ['model too long', agent({ ...compatible, model: 'm'.repeat(129) }), /agents\.0\.model/],
    ...['--allow-all-tools', '-m', '/m', '.m', ':m', '_m'].map((model) => [`model ${model}`, agent({ ...compatible, model }), /agents\.0\.model/] as [string, Obj, RegExp]),
    ...[
      'GITHUB_TOKEN', 'GITHUB_PAT', 'GH_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'RUNNER_TEMP', 'LD_PRELOAD',
      'PATH', 'HOME', 'SHELL', 'BASH_ENV', 'ENV', 'NODE_OPTIONS',
    ].map((secret) => [`reserved secret ${secret}`, agent({ ...compatible, secret }), /agents\.0\.secret: .*reserved/] as [string, Obj, RegExp]),
    ['baseUrl on another auth', agent({ harness: 'claude-code', auth: 'anthropic-key', baseUrl: 'https://x' }), /agents\.0\.baseUrl/],
    ['secret on another auth', agent({ harness: 'claude-code', auth: 'anthropic-key', secret: 'KEY' }), /agents\.0\.secret/],
  ])('rejects %s', (_name, input, message) => {
    expect(parseCfg(input as Obj).success).toBe(false);
    expect(errors(input as Obj)).toMatch(message as RegExp);
  });

  it('the agent secret may not be another sign-in\'s secret; OPENROUTER_API_KEY may (an OpenAI-compatible key is its only use)', () => {
    for (const secret of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'COPILOT_GITHUB_TOKEN']) {
      expect(errors(agent({ ...compatible, secret })), secret).toMatch(/agents\.0\.secret: .*another sign-in/);
    }
    expect(errors(agent({ ...compatible, secret: 'OPENROUTER_API_KEY' }))).toBe('');
  });

  it('deploy.secrets may not hold the agent credential: the deploy command never sees it', () => {
    const deploy = (secrets: string[]) => ({ deploy: { ...base.deploy, secrets } });
    expect(errors({ ...agent(compatible), ...deploy(['LLM_KEY']) })).toMatch(/deploy\.secrets: .*LLM_KEY/);
    const cases: [Obj, string][] = [
      [{ harness: 'claude-code' }, 'ANTHROPIC_API_KEY'],
      [agent({ harness: 'claude-code', auth: 'claude-licence' }), 'CLAUDE_CODE_OAUTH_TOKEN'],
      [agent({ harness: 'claude-code', auth: 'openrouter-key', model: 'anthropic/claude-x' }), 'OPENROUTER_API_KEY'],
      [{ harness: 'copilot', harnessVersion: '1.2.3' }, 'COPILOT_GITHUB_TOKEN'],
      [agent({ harness: 'copilot', auth: 'openrouter-key', version: '1.2.3', model: 'm' }), 'OPENROUTER_API_KEY'],
    ];
    for (const [a, name] of cases) {
      expect(errors({ ...a, ...deploy(['DEPLOY_TOKEN', name]) }), name).toMatch(new RegExp(`deploy\\.secrets: .*${name}`));
      expect(errors({ ...a, ...deploy(['DEPLOY_TOKEN']) }), name).toBe('');
    }
    // copilot-org holds no agent secret of its own
    expect(errors({ ...agent({ harness: 'copilot', auth: 'copilot-org', version: '1.2.3' }), ...deploy(['COPILOT_GITHUB_TOKEN']) })).toBe('');
  });

  it('stack.testRetries is 0 or 1 (default 1) and stack.baselineTests a boolean (default true)', () => {
    const stack = (over: Obj) => parseCfg({ harness: 'claude-code', stack: { language: 'ts', testCommand: 'npm test', ...over } });
    expect(stack({}).data?.stack.testRetries).toBe(1);
    expect(stack({}).data?.stack.baselineTests).toBe(true);
    expect(stack({ testRetries: 0, baselineTests: false }).data?.stack).toMatchObject({ testRetries: 0, baselineTests: false });
    expect(stack({ testRetries: 2 }).success).toBe(false);
    expect(stack({ baselineTests: 'yes' }).success).toBe(false);
  });

  it('defaults deploy.approval to environment, accepts label and rejects none', () => {
    const approval = (a?: string) => parseCfg({ harness: 'claude-code', deploy: { ...base.deploy, ...(a ? { approval: a } : {}) } });
    expect(approval().data?.deploy.approval).toBe('environment');
    expect(approval('label').data?.deploy.approval).toBe('label');
    expect(approval('none').success).toBe(false);
  });
});

describe('OpenCode support was removed (2026-12-16)', () => {
  const removed = 'OpenCode support was removed (2026-12-16); use claude-code or copilot';
  it.each([
    ['harness: opencode', { harness: 'opencode' }, 'harness'],
    ['agents: [{harness: opencode}]', agent({ harness: 'opencode', auth: 'anthropic-key', model: 'anthropic/x', version: '2.0.0' }), 'agents.0.harness'],
    ['localHarnesses: [opencode]', { agents: [], localHarnesses: ['opencode'] }, 'localHarnesses.0'],
  ])('refuses %s with one clear message, not an enum dump', (_name, input, path) => {
    expect(errors(input as Obj)).toBe(`${path}: ${removed}`);
  });
  it('names the removal through loadConfig too', () => {
    expect(() => loadConfig(writeVariant((o) => { o.harness = 'opencode'; }))).toThrow(/harness: OpenCode support was removed \(2026-12-16\); use claude-code or copilot/);
  });
  it('keeps the plain message for other unknown harnesses', () => {
    expect(errors({ harness: 'vim' })).not.toMatch(/OpenCode/);
    expect(errors({ agents: [], localHarnesses: ['vim'] })).toMatch(/localHarnesses\.0: must be an implemented harness: claude-code or copilot/);
  });
});

describe('localHarnesses, and agents may be empty', () => {
  const parse = (o: Obj) => zforgeConfigSchema.parse({ ...base, ...o });
  it('accepts agents: [] with localHarnesses', () => {
    const c = parse({ agents: [], localHarnesses: ['claude-code'] });
    expect(c.harness).toBe('claude-code');
    expect(c.harnessVersion).toBeUndefined();
    expect(c.agents).toEqual([]);
    expect(c.localHarnesses).toEqual(['claude-code']);
    expect(hasCiAgent(c)).toBe(false);
  });
  it('refuses agents: [] without localHarnesses', () => {
    expect(() => parse({ agents: [] })).toThrow(/agents may be empty only when localHarnesses names at least one harness/);
    expect(() => parse({ agents: [], localHarnesses: [] })).toThrow(/agents may be empty only when localHarnesses/);
  });
  it('accepts localModel and refuses a bad one', () => {
    expect(parse({ agents: [], localHarnesses: ['claude-code'], localModel: 'claude-haiku-5-5' }).localModel).toBe('claude-haiku-5-5');
    expect(parse({ agents: [], localHarnesses: ['claude-code'] }).localModel).toBeUndefined();
    expect(errors({ agents: [], localHarnesses: ['claude-code'], localModel: 'a b; rm' })).toMatch(/localModel: must be a model id/);
    expect(errors({ agents: [], localHarnesses: ['claude-code'], localModel: '-x' })).toMatch(/localModel/);
  });
  it('refuses an unknown or duplicate local harness', () => {
    expect(errors({ agents: [], localHarnesses: ['cursor'] })).toMatch(/localHarnesses\.0/);
    expect(errors({ agents: [], localHarnesses: ['claude-code', 'claude-code'] })).toMatch(/localHarnesses\.1: .*twice/);
  });
  it('defaults localHarnesses to [] and still takes harness from agents[0] beside it', () => {
    const c = parse(agent({ harness: 'copilot', auth: 'copilot-org', version: '1.2.3' }));
    expect(c.localHarnesses).toEqual([]);
    expect(hasCiAgent(c)).toBe(true);
    const d = parse({ ...agent({ harness: 'copilot', auth: 'copilot-org', version: '1.2.3' }), localHarnesses: ['copilot', 'claude-code'] });
    expect(d.harness).toBe('copilot');
    expect(d.harnessVersion).toBe('1.2.3');
    expect(parse({ harness: 'claude-code', localHarnesses: ['copilot'] }).harness).toBe('claude-code');
  });
  it('still refuses two agents entries', () => {
    expect(errors({ agents: [{ harness: 'claude-code', auth: 'anthropic-key' }, { harness: 'claude-code', auth: 'claude-licence' }], localHarnesses: ['claude-code'] })).toMatch(/at most one entry/);
  });
  it('the local harness list is the implemented harnesses', () => {
    expect([...LOCAL_HARNESS_IDS].sort()).toEqual([...IMPLEMENTED_HARNESSES].sort());
  });
});

describe('jira config', () => {
  it('accepts jira.projectKey and refuses a bad key', () => {
    expect(loadConfig(writeVariant((o) => { o.jira = { projectKey: 'ABC' }; })).jira).toEqual({ projectKey: 'ABC' });
    expect(loadConfig(FIXTURE).jira).toBeUndefined();
    for (const bad of ['abc', 'A', 'ABCDEFGHIJK', 'AB-C', '1AB']) {
      expect(() => loadConfig(writeVariant((o) => { o.jira = { projectKey: bad }; }))).toThrow(ConfigError);
    }
    expect(() => loadConfig(writeVariant((o) => { o.jira = { projectKey: 'ABC', extra: 1 }; }))).toThrow(ConfigError);
  });

  const jira = (j: Obj) => () => loadConfig(writeVariant((o) => { o.jira = j; }));
  const tickets = { projectKey: 'ABC', tickets: true, email: 'zforge@acme.example', site: 'acme.atlassian.net' };

  it('accepts Jira tickets on a site or a cloud id, with people and a link type', () => {
    expect(jira(tickets)().jira).toEqual(tickets);
    const scoped = { ...tickets, site: undefined, cloudId: '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0', people: { '5b10ac8d82e05b22cc7d4ef5': 'octo-cat', 'qm:abc-1': 'dev' }, blocksLinkType: 'is blocked by' };
    delete (scoped as Obj).site;
    expect(jira(scoped)().jira).toEqual(scoped);
  });

  it('allows Jira tickets without an e-mail (the JIRA_EMAIL secret); refuses neither or both of site and cloud id', () => {
    // jira.email may be left out: the JIRA_EMAIL repository secret holds it (a public repository).
    expect(jira({ ...tickets, email: undefined })).not.toThrow();
    const { site: _s, ...noSite } = tickets;
    expect(jira(noSite)).toThrow(/exactly one of jira.site and jira.cloudId/);
    expect(jira({ ...tickets, cloudId: '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0' })).toThrow(/exactly one/);
  });

  it('refuses the key ISSUE with tickets on, and accepts it without', () => {
    expect(jira({ ...tickets, projectKey: 'ISSUE' })).toThrow(/collide with issue-<n>/);
    expect(jira({ projectKey: 'ISSUE' })().jira).toEqual({ projectKey: 'ISSUE' });
  });

  it('refuses a host that is not Jira Cloud, a bad account id or login, and the Jira token in deploy secrets', () => {
    for (const site of ['https://acme.atlassian.net', 'acme.atlassian.net/', 'acme.atlassian.net.evil.example', 'evil.example', 'jira.acme.com']) {
      expect(jira({ ...tickets, site })).toThrow(ConfigError);
    }
    expect(jira({ ...tickets, cloudId: 'not-a-uuid', site: undefined })).toThrow(ConfigError);
    expect(jira({ ...tickets, people: { 'bad id': 'octo' } })).toThrow(ConfigError);
    expect(jira({ ...tickets, people: { abc: '-bad-' } })).toThrow(ConfigError);
    expect(jira({ ...tickets, blocksLinkType: '' })).toThrow(ConfigError);
    expect(() => loadConfig(writeVariant((o) => { o.jira = tickets; sub(o, 'deploy').secrets = ['JIRA_API_TOKEN']; }))).toThrow(/never sees the Jira token/);
    // Nor an agent's endpoint key: the harness step would get the Jira token.
    expect(() => loadConfig(writeVariant((o) => {
      o.jira = tickets; delete o.harness;
      o.agents = [{ harness: 'copilot', auth: 'openai-compatible', version: '1.2.3', model: 'm', baseUrl: 'https://llm.example/v1', secret: 'JIRA_API_TOKEN' }];
    }))).toThrow(/Jira token of the trusted ticket step/);
    expect(() => loadConfig(writeVariant((o) => { o.jira = tickets; sub(o, 'deploy').secrets = ['JIRA_EMAIL']; }))).toThrow(/only the trusted Jira steps/);
    expect(() => loadConfig(writeVariant((o) => {
      o.jira = tickets; delete o.harness;
      o.agents = [{ harness: 'copilot', auth: 'openai-compatible', version: '1.2.3', model: 'm', baseUrl: 'https://llm.example/v1', secret: 'JIRA_EMAIL' }];
    }))).toThrow(/only the trusted Jira steps/);
  });
});

describe('aiReview config', () => {
  const withAi = (ai: Obj, mutate?: (o: Obj) => void) =>
    loadConfig(writeVariant((o) => { o.aiReview = ai; mutate?.(o); }));

  it('is on by default where the harness can run the reviewer (owner, 2026-12-19)', () => {
    const c = loadConfig(writeVariant((o) => { delete o.aiReview; }));
    expect(c.aiReview).toEqual({ enabled: true, depth: 'balanced', rules: [] });
  });

  describe('the default when aiReview.enabled is absent', () => {
    const cc = { harness: 'claude-code', auth: 'anthropic-key' };
    const cp = { harness: 'copilot', auth: 'copilot-licence', version: '1.2.3' };
    const enabled = (o: Obj): boolean => zforgeConfigSchema.parse({ ...base, ...o }).aiReview.enabled;
    it.each([
      ['a claude-code CI agent', { agents: [cc] }, true],
      ['the legacy harness: claude-code', { harness: 'claude-code' }, true],
      ['a copilot CI agent', { agents: [cp] }, false],
      ['the legacy harness: copilot', { harness: 'copilot', harnessVersion: '1.2.3' }, false],
      ['agents: [] with localHarnesses [claude-code]', { agents: [], localHarnesses: ['claude-code'] }, true],
      ['agents: [] with localHarnesses [copilot]', { agents: [], localHarnesses: ['copilot'] }, false],
      ['a claude-code CI agent and a copilot local harness', { agents: [cc], localHarnesses: ['copilot'] }, false],
      ['a claude-code CI agent and a claude-code local harness', { agents: [cc], localHarnesses: ['claude-code'] }, true],
      ['an empty aiReview block', { agents: [cc], aiReview: {} }, true],
    ] as [string, Obj, boolean][])('%s: %s', (_n, o, want) => {
      expect(enabled(o)).toBe(want);
    });

    it('is off when no harness could run the reviewer (no agents, no local harnesses)', async () => {
      const { aiReviewDefault } = await import('../src/config/schema.js');
      expect(aiReviewDefault({ agents: [], localHarnesses: [] })).toBe(false);
      // The schema itself refuses that config, so the default never reaches a workflow.
      expect(parseCfg({ agents: [] }).success).toBe(false);
    });

    it('an explicit value always wins', async () => {
      const { validateConfigProblems } = await import('../src/cli/stage.js');
      expect(enabled({ agents: [cc], aiReview: { enabled: false } })).toBe(false);
      expect(enabled({ agents: [], localHarnesses: ['claude-code'], aiReview: { enabled: false } })).toBe(false);
      const on = zforgeConfigSchema.parse({ ...base, agents: [cp], aiReview: { enabled: true } });
      expect(on.aiReview.enabled).toBe(true);
      expect(validateConfigProblems(on).join()).toMatch(/aiReview.enabled: .*; copilot cannot/);
    });

    it('a copilot config without the key passes validate-config', async () => {
      const { validateConfigProblems } = await import('../src/cli/stage.js');
      for (const o of [{ agents: [cp] }, { harness: 'copilot', harnessVersion: '1.2.3' }, { agents: [], localHarnesses: ['copilot'] }, { agents: [cc], localHarnesses: ['copilot'] }]) {
        expect(validateConfigProblems(zforgeConfigSchema.parse({ ...base, ...o })), JSON.stringify(o)).toEqual([]);
      }
    });
  });

  it('parses the full example', () => {
    const c = withAi({
      enabled: true, depth: 'thorough', model: 'claude-sonnet-5-5',
      e2e: { start: 'npm run dev', ready: 'http://localhost:8787/health', readyTimeoutSeconds: 60, use: ['api', 'browser'], command: 'dbt build' },
      rules: [{ paths: ['frontend/**'], check: 'accessible markup' }],
    });
    expect(c.aiReview.e2e?.use).toEqual(['api', 'browser']);
    expect(c.aiReview.rules).toHaveLength(1);
    expect(withAi({ enabled: true, e2e: { start: 'x' } }).aiReview.e2e?.readyTimeoutSeconds).toBe(120);
    expect(withAi({ enabled: true, e2e: { start: 'x' } }).aiReview.e2e?.use).toEqual([]);
    expect(() => withAi({ enabled: true, extra: 1 })).toThrow(ConfigError);
  });

  it('reports problems beyond the schema', async () => {
    const { validateConfigProblems } = await import('../src/cli/stage.js');
    const problems = (ai: Obj, mutate?: (o: Obj) => void) => validateConfigProblems(withAi({ enabled: true, ...ai }, mutate));
    expect(problems({ e2e: { start: 'x', ready: 'http://localhost:1/h' } })).toEqual([]);
    expect(problems({ e2e: { ready: 'http://example.com' } }).join()).toMatch(/ready/);
    expect(problems({ e2e: { use: ['browser'] } }).join()).toMatch(/needs aiReview.e2e.start/);
    expect(problems({ rules: [{ paths: ['a/**'], check: '' }] }).join()).toMatch(/check/);
    expect(problems({ e2e: { start: 'x', readyTimeoutSeconds: 0 } }).join()).toMatch(/readyTimeoutSeconds/);
    expect(problems({ e2e: { start: 'x', use: ['api'] } }, (o) => { o.localHarnesses = ['claude-code']; })).toEqual([]);
    const cursor = problems({ e2e: { start: 'x', use: ['api'] } }, (o) => { delete o.agents; o.harness = 'cursor'; });
    expect(cursor.join()).toMatch(/cursor cannot/);
    expect(validateConfigProblems(withAi({ enabled: false, e2e: { ready: 'http://example.com' } }))).toEqual([]);
  });

  it('refuses the reviewer when the CI agent or any local harness cannot hold it to its allowance, whatever e2e allows', async () => {
    const { validateConfigProblems } = await import('../src/cli/stage.js');
    const problems = (mutate: (o: Obj) => void) => validateConfigProblems(withAi({ enabled: true }, mutate));
    expect(problems(() => {})).toEqual([]);
    expect(problems((o) => { o.localHarnesses = ['claude-code']; })).toEqual([]);
    expect(problems((o) => { delete o.agents; o.harness = 'copilot'; o.harnessVersion = '1.2.3'; }).join()).toMatch(/aiReview.enabled: .*claude-code.*; copilot cannot/);
    expect(problems((o) => { o.localHarnesses = ['claude-code', 'copilot']; }).join()).toMatch(/copilot cannot/);
    expect(validateConfigProblems(withAi({ enabled: false }, (o) => { o.localHarnesses = ['copilot']; }))).toEqual([]);
  });

  it('reviewerCanLimitHttp', async () => {
    const { reviewerCanLimitHttp } = await import('../src/harness/index.js');
    expect(['claude-code', 'copilot', 'opencode'].map((h) => reviewerCanLimitHttp(h as never))).toEqual([true, false, false]);
    expect(reviewerCanLimitHttp('cursor')).toBe(false);
  });

  it('a config without environments parses to an object without that key', () => {
    const parsed = zforgeConfigSchema.parse(parse(readFileSync(FIXTURE, 'utf8')));
    expect('environments' in parsed).toBe(false);
  });
});

describe('pullRequest config', () => {
  const load = (pullRequest?: unknown) => loadConfig(writeVariant((o) => { if (pullRequest !== undefined) o.pullRequest = pullRequest; }));
  it('is absent by default', () => {
    expect('pullRequest' in load()).toBe(false);
  });
  it.each(['plain', 'conventional'])('accepts titleStyle %s', (titleStyle) => {
    expect(load({ titleStyle }).pullRequest).toEqual({ titleStyle });
  });
  it.each([
    ['no titleStyle', {}],
    ['another style', { titleStyle: 'gitmoji' }],
    ['an unknown key', { titleStyle: 'plain', template: true }],
  ])('refuses %s', (_n, pr) => expect(() => load(pr)).toThrow(ConfigError));
});

describe('ci config', () => {
  const load = (ci?: unknown) => loadConfig(writeVariant((o) => { if (ci !== undefined) o.ci = ci; }));
  it('defaults: off, ten minutes, no required list', () => {
    const c = load();
    expect(c.ci).toEqual({ enabled: false, waitMinutes: 10 });
  });
  it('accepts names and names with an app', () => {
    const c = load({ enabled: true, requiredChecks: ['build', { name: 'lint', app: 15368 }], waitMinutes: 30 });
    expect(c.ci.requiredChecks).toEqual(['build', { name: 'lint', app: 15368 }]);
  });
  it.each([
    ['an empty list', { requiredChecks: [] }],
    ['an Actions expression', { requiredChecks: ['${{ secrets.X }}'] }],
    ['a newline', { requiredChecks: ['a\nb'] }],
    ['a double name', { requiredChecks: ['a', ' a '] }],
    ['21 names', { requiredChecks: Array.from({ length: 21 }, (_, i) => `c${i}`) }],
    ['waitMinutes 31', { waitMinutes: 31 }],
    ['an unknown key', { enable: true }],
  ])('refuses %s', (_n, ci) => expect(() => load(ci)).toThrow(ConfigError));
});

describe('parseFacts ci', () => {
  const base = { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false };
  it('accepts a ci fact and refuses a weird state', async () => {
    const { parseFacts } = await import('../src/cli/stage.js');
    const ok = { enabled: true, state: 'green', fixRounds: 0, waited: false };
    expect(parseFacts(JSON.stringify({ ...base, ci: ok })).ci).toEqual(ok);
    expect(() => parseFacts(JSON.stringify({ ...base, ci: { ...ok, state: 'weird' } }))).toThrow(/ci\.state/);
    expect(() => parseFacts(JSON.stringify({ ...base, ci: { ...ok, fixRounds: 'x' } }))).toThrow(/ci\.fixRounds/);
  });
});

describe('stack.tools', () => {
  const parseTools = (tools: unknown) => {
    const o = parse(readFileSync(FIXTURE, 'utf8')) as Obj;
    sub(o, 'stack')['tools'] = tools;
    return zforgeConfigSchema.safeParse(o);
  };
  const messages = (tools: unknown): string[] => {
    const r = parseTools(tools);
    return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
  };

  it('accepts versions of the five tools and keeps them; absent stays absent', () => {
    const tools = { node: '22.x', python: '3.12', java: '21', go: '1.24.2', dotnet: '9.0.x' };
    const r = parseTools(tools);
    expect(r.success && r.data.stack.tools).toEqual(tools);
    const plain = zforgeConfigSchema.parse(parse(readFileSync(FIXTURE, 'utf8')));
    expect('tools' in plain.stack).toBe(false);
  });
  it('refuses a version written without quotes (YAML reads 3.10 as the number 3.1)', () => {
    for (const k of ['node', 'python', 'java', 'go', 'dotnet']) {
      expect(messages(parse(`${k}: 3.10`)), k).toEqual([`stack.tools.${k}: must be a version in quotes, such as "3.12"`]);
    }
  });
  it('refuses what is not a version', () => {
    for (const v of ['', 'latest', '>=3', '3.x.1', '1.2.3.4', 'v22', '3.12\n', '3.12; echo']) {
      expect(messages({ python: v }).join(), JSON.stringify(v)).toContain('must be a version such as "3.12"');
    }
  });
  it('refuses a node older than zforge needs', () => {
    expect(messages({ node: '20' })).toEqual(["stack.tools.node: zforge's own tools need Node 22 or later"]);
    expect(messages({ node: '18.x' }).join()).toContain('Node 22 or later');
    expect(messages({ node: '22' })).toEqual([]);
    expect(messages({ node: '24.1.0' })).toEqual([]);
  });
  it('refuses an empty object and an unknown tool', () => {
    expect(messages({}).join()).toContain('stack.tools: needs at least one tool');
    expect(messages({ rust: '1.80' }).join()).toContain('rust');
  });
});

describe('model: one setting for every agent', () => {
  const ok = (o: Obj) => {
    const r = parseCfg(o);
    if (!r.success) throw new Error(JSON.stringify(r.error.issues));
    return r.data;
  };
  const cc = { harness: 'claude-code', auth: 'anthropic-key' };
  const M = 'claude-sonnet-5-6';

  it('fills agents[0].model and localModel in the agents form and in the old harness form', () => {
    for (const o of [{ model: M, agents: [cc] }, { model: M, harness: 'claude-code' }]) {
      const c = ok(o);
      expect(c.agents[0]!.model).toBe(M);
      expect(c.localModel).toBe(M);
      expect(c.model).toBe(M);
    }
  });

  it('lets the specific setting win', () => {
    const c = ok({ model: M, agents: [{ ...cc, model: 'claude-opus-5-5' }], localModel: 'claude-haiku-5-5' });
    expect(c.agents[0]!.model).toBe('claude-opus-5-5');
    expect(c.localModel).toBe('claude-haiku-5-5');
  });

  it('fills localModel for a local-only team (agents: [])', () => {
    const c = ok({ model: M, agents: [], localHarnesses: ['claude-code'] });
    expect(c.agents).toEqual([]);
    expect(c.localModel).toBe(M);
  });

  it('is enough where a sign-in needs a model (OpenRouter, openai-compatible)', () => {
    const router = { model: 'anthropic/claude-sonnet-5.6', agents: [{ harness: 'claude-code', auth: 'openrouter-key' }] };
    expect(ok(router).agents[0]!.model).toBe('anthropic/claude-sonnet-5.6');
    expect(errors({ model: M, agents: router.agents })).toContain('agents.0.model: claude-code on OpenRouter');
    expect(ok({ model: 'x', agents: [{ harness: 'copilot', auth: 'openrouter-key', version: '1.2.3' }] }).agents[0]!.model).toBe('x');
    expect(ok({ model: 'x', agents: [without(compatible, 'model')] }).agents[0]!.model).toBe('x');
  });

  it('refuses a model id with characters a command line would read', () => {
    expect(errors({ model: 'a b', agents: [cc] })).toContain('model: must be a model id');
  });

  it('adds no key to a config without it', () => {
    for (const o of [{ agents: [cc] }, { harness: 'claude-code' }]) {
      const c = ok(o);
      expect('model' in c).toBe(false);
      expect('localModel' in c).toBe(false);
      expect('model' in c.agents[0]!).toBe(false);
    }
  });
});

describe('approvals.reviewersOnly', () => {
  const load = (approvals: unknown, reviewers?: string[]) => loadConfig(writeVariant((o) => {
    if (approvals !== undefined) o.approvals = approvals;
    if (reviewers !== undefined) o.reviewers = reviewers;
  }));
  const problems = (approvals: unknown, reviewers: string[]) => validateConfigProblems(load(approvals, reviewers)).filter((p) => p.startsWith('approvals.'));

  it('is false by default, also when the block is missing or empty', () => {
    expect(load(undefined).approvals).toEqual({ reviewersOnly: false });
    expect(load({}).approvals).toEqual({ reviewersOnly: false });
    expect(problems(undefined, [])).toEqual([]);
  });

  it('true with a reviewer passes', () => {
    expect(load({ reviewersOnly: true }, ['alice']).approvals.reviewersOnly).toBe(true);
    expect(problems({ reviewersOnly: true }, ['alice'])).toEqual([]);
  });

  it('true without a reviewer fails, and names both settings', () => {
    expect(problems({ reviewersOnly: true }, [])).toEqual(['approvals.reviewersOnly: true needs at least one login in reviewers, or nobody can approve a spec or a plan']);
  });

  it('rejects an unknown key in approvals', () => {
    expect(() => load({ reviewersOnly: true, deploy: true }, ['alice'])).toThrow(/approvals/);
  });
});

describe('github.app', () => {
  const APP = { slug: 'zforge-acme', clientId: 'Iv23liAbCdEf', botId: 123456789 };
  const load = (app: unknown, mode: string | null = 'report', more: (o: Obj) => void = () => {}) => loadConfig(writeVariant((o) => {
    if (app !== undefined) o.github = { app };
    if (mode !== null) o.network = { mode };
    more(o);
  }));

  it('takes a full entry, and enabled is true when not set', () => {
    expect(load(APP).github?.app).toEqual({ enabled: true, ...APP });
    expect(load({ ...APP, enabled: false }).github?.app).toEqual({ enabled: false, ...APP });
    expect(appLogin(load(APP))).toBe('zforge-acme[bot]');
  });

  it('a config without github parses to the same object as before', () => {
    const c = load(undefined, null);
    expect('github' in c).toBe(false);
    expect(appLogin(c)).toBeUndefined();
    expect(APP_KEY_SECRET).toBe('ZFORGE_GITHUB_APP_KEY');
  });

  it.each([
    ['slug', 'Zforge'], ['slug', '-zforge'], ['slug', 'a'.repeat(35)], ['slug', 'a b'], ['slug', ''],
    ['clientId', 'Iv1'], ['clientId', 'x'.repeat(65)], ['clientId', 'Iv23li abc'], ['clientId', 'Iv23li-abc'],
    ['botId', 0], ['botId', -1], ['botId', 1.5], ['botId', 2 ** 53], ['botId', '123'],
  ])('refuses %s %j', (key, value) => {
    expect(() => load({ ...APP, [key]: value })).toThrow(new RegExp(`github\\.app\\.${key}`));
  });

  it('refuses a missing field and an unknown key', () => {
    for (const key of ['slug', 'clientId', 'botId']) expect(() => load({ ...APP, [key]: undefined }), key).toThrow(new RegExp(`github\\.app\\.${key}`));
    expect(() => load({ ...APP, pem: 'x' })).toThrow(/pem/);
    expect(() => load(APP, 'report', (o) => { sub(o, 'github').token = 'x'; })).toThrow(/token/);
  });

  it.each([null, 'off'])('enabled with network.mode %s is refused, and both ways out are named', (mode) => {
    expect(() => load(APP, mode)).toThrow(/zforge settings set network\.mode report.*or remove github\.app/);
  });

  it('takes enforce, and enabled: false needs no network mode', () => {
    expect(load(APP, 'enforce').github?.app?.enabled).toBe(true);
    expect(load({ ...APP, enabled: false }, null).github?.app?.enabled).toBe(false);
    expect(load({ ...APP, enabled: false }, 'off').github?.app?.enabled).toBe(false);
  });

  it('deploy.secrets may not hold the App key', () => {
    expect(() => load(undefined, null, (o) => { sub(o, 'deploy').secrets = [APP_KEY_SECRET]; })).toThrow(/deploy\.secrets may not include ZFORGE_GITHUB_APP_KEY/);
  });

  it('the agent may not take the App key as its endpoint secret', () => {
    expect(() => load(undefined, null, (o) => {
      delete o.harness;
      delete o.harnessVersion;
      o.agents = [{ harness: 'copilot', auth: 'openai-compatible', version: '1.2.3', model: 'm', baseUrl: 'https://llm.example.com/v1', secret: APP_KEY_SECRET }];
      o.aiReview = { enabled: false };
    })).toThrow(/ZFORGE_GITHUB_APP_KEY/);
  });
});

describe('smallTickets', () => {
  const parsed = (smallTickets?: unknown) => zforgeConfigSchema.safeParse({ ...(parse(readFileSync(FIXTURE, 'utf8')) as Obj), ...(smallTickets === undefined ? {} : { smallTickets }) });
  const defaults = { enabled: true, maxLines: 25, maxFiles: 3, notCounted: [...SMALL_NOT_COUNTED], never: [...SMALL_NEVER] };
  const counted = (p: string) => !picomatch.isMatch(p, [...SMALL_NOT_COUNTED], { dot: true });
  const never = (p: string) => picomatch.isMatch(p, [...SMALL_NEVER], { dot: true });

  it('has its defaults without the block, and with an empty one', () => {
    for (const v of [undefined, {}]) expect(parsed(v).data?.smallTickets).toEqual(defaults);
  });

  it('takes the bounds, and empty lists', () => {
    expect(parsed({ maxLines: 1, maxFiles: 1, notCounted: [], never: [] }).data?.smallTickets).toEqual({ enabled: true, maxLines: 1, maxFiles: 1, notCounted: [], never: [] });
    expect(parsed({ maxLines: 500, maxFiles: 50, enabled: false }).success).toBe(true);
  });

  it.each([
    ['maxLines', 0, 'from 1 to 500'], ['maxLines', 501, 'from 1 to 500'], ['maxLines', 2.5, 'from 1 to 500'], ['maxLines', '25', 'from 1 to 500'],
    ['maxFiles', 0, 'from 1 to 50'], ['maxFiles', 51, 'from 1 to 50'], ['never', [''], 'file pattern'], ['notCounted', [''], 'file pattern'],
  ])('refuses %s %j with a message', (key, value, message) => {
    const r = parsed({ [key]: value });
    expect(r.success).toBe(false);
    expect(r.error!.issues[0]!.message).toContain(message);
  });

  it('does not count tests and documentation, and counts code', () => {
    for (const p of ['test/a.ts', 'pkg/tests/a.py', 'src/__tests__/a.ts', 'src/a.test.ts', 'a.spec.js', 'test_a.py', 'pkg/a_test.py', 'pkg/a_test.go', 'src/test/java/A.java', 'docs/a.txt', 'README.md', 'pkg/CHANGES.md']) expect(counted(p), p).toBe(false);
    for (const p of ['src/a.ts', 'src/testing.ts', 'src/attest.py', 'contest/a.ts', 'src/docs.ts']) expect(counted(p), p).toBe(true);
  });

  it('never takes migrations, package and lock files, Dockerfiles and .github/', () => {
    for (const p of [
      'db/migrations/1.py', 'migration/a.rb', 'schema.sql', 'a/b.sql', 'package.json', 'web/package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
      'requirements.txt', 'requirements-dev.txt', 'pyproject.toml', 'Pipfile', 'Pipfile.lock', 'poetry.lock', 'uv.lock', 'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'Gemfile', 'Gemfile.lock',
      'composer.json', 'composer.lock', 'pom.xml', 'app/build.gradle', 'settings.gradle.kts', 'gradle.properties', 'gradle.lockfile', 'gradle/libs.versions.toml',
      'src/App/App.csproj', 'packages.config', 'packages.lock.json', 'Directory.Packages.props',
      'Dockerfile', 'svc/Dockerfile.prod', 'docker-compose.yml', '.github/workflows/ci.yml', '.github/CODEOWNERS',
    ]) expect(never(p), p).toBe(true);
    for (const p of ['src/a.ts', 'src/package.ts', 'src/migrate.ts', 'docs/a.md']) expect(never(p), p).toBe(false);
  });
});

describe('effort and aiReview.effort', () => {
  const parsed = (extra: Obj) => zforgeConfigSchema.safeParse({ ...(parse(readFileSync(FIXTURE, 'utf8')) as Obj), ...extra });

  it('are absent unless set', () => {
    const c = parsed({}).data!;
    expect('effort' in c).toBe(false);
    expect('effort' in c.aiReview).toBe(false);
  });

  it('take the five words', () => {
    expect([...EFFORTS]).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    for (const e of EFFORTS) {
      const c = parsed({ effort: e, aiReview: { effort: e } }).data!;
      expect([c.effort, c.aiReview.effort]).toEqual([e, e]);
    }
  });

  it.each(['', 'High', 'none', 'high; echo x', '$(id)', 3])('refuse %j, naming the five words', (e) => {
    for (const extra of [{ effort: e }, { aiReview: { effort: e } }]) {
      const r = parsed(extra);
      expect(r.success).toBe(false);
      expect(r.error!.issues[0]!.message).toBe('must be low, medium, high, xhigh or max');
    }
  });
});

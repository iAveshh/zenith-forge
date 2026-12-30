import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { loadCoreBundle } from '../src/harness/bundle.js';
import { getAdapter } from '../src/harness/index.js';
import { copilotAdapter } from '../src/harness/copilot.js';
import { renderWorkflow } from '../src/ci/workflow.js';
import { PROMPT_PLACEHOLDER } from '../src/ci/script.js';
import { zforgeConfigSchema, type AgentEntry } from '../src/config/schema.js';

const coreMini = new URL('./fixtures/core-mini', import.meta.url).pathname;
const base = {
  client: 'c',
  stack: { language: 'ts', testCommand: 'npm test' },
  codeHost: { kind: 'github', defaultBranch: 'main' },
  deploy: { adapter: 'command', command: 'echo', environment: 'staging' },
};
const config = zforgeConfigSchema.parse({ ...base, harness: 'copilot', harnessVersion: '1.2.3' });
const adapter = getAdapter('copilot');

const ALLOW =
  'read,write,shell(git status:*),shell(git diff:*),shell(git log:*),shell(git show:*),shell(git add:*),shell(git rm:*),shell(git commit:*),shell(git checkout:*),shell(git switch:*),shell(git branch:*),shell(git push origin HEAD),shell(gh pr view:*),shell(gh pr checks:*),shell(node .zforge/zforge.mjs evidence write:*),shell(node .zforge/zforge.mjs evidence verify:*),shell(node .zforge/zforge.mjs checkpoint record:*),shell(node .zforge/zforge.mjs checkpoint check:*)';
const DENY =
  'shell(git push --force:*),shell(git push -f:*),shell(git reset:*),shell(git config:*),shell(gh pr merge:*),shell(gh api:*),shell(gh secret:*),shell(gh pr review:*),shell(git worktree:*),shell(git fetch:*),shell(git pull:*),shell(git merge:*),shell(git rebase:*),shell(git stash:*),shell(git restore:*),shell(git clean:*),shell(git show --output:*),shell(git diff --output:*),shell(git log --output:*),shell(git branch -D:*),shell(git branch -d:*),shell(git branch -m:*),shell(git branch --delete:*),shell(git commit --amend:*),shell(git checkout --:*),shell(git push --delete:*),shell(git switch -c:*),shell(git checkout -b:*),shell(git switch --create:*),shell(git rm -r:*),shell(git rm -f:*),shell(git rm -rf:*),shell(git rm -fr:*),shell(git rm --force:*),shell(git rm --cached:*),shell(git rm --pathspec-from-file:*)';

describe('copilot adapter values', () => {
  it('registered with the expected constants', () => {
    expect(adapter).toBe(copilotAdapter);
    expect(adapter.id).toBe('copilot');
    expect(adapter.advisor).toBe('fallback');
    expect(adapter.minVersion).toBeNull();
    expect('ciSecretName' in adapter).toBe(false);
    expect(adapter.costReporting).toBe(false);
    expect(getAdapter('claude-code').costReporting).toBe(true);
    expect(() => getAdapter('cursor')).toThrow('adapter not implemented: cursor');
  });
});

describe('copilot ciAuth', () => {
  const S = (n: string) => `\${{ secrets.${n} }}`;
  const entry = (auth: AgentEntry['auth'], extra: Partial<AgentEntry> = {}): AgentEntry => ({ harness: 'copilot', auth, version: '1.2.3', ...extra });
  it('copilot-licence', () => {
    expect(adapter.ciAuth(entry('copilot-licence'))).toStrictEqual({
      env: { COPILOT_GITHUB_TOKEN: S('COPILOT_GITHUB_TOKEN') }, secretName: 'COPILOT_GITHUB_TOKEN', permissions: {}, advisor: false,
    });
  });
  it('copilot-org uses the job token: no secret, one permission', () => {
    expect(adapter.ciAuth(entry('copilot-org'))).toStrictEqual({ env: {}, secretName: null, permissions: { 'copilot-requests': 'write' }, advisor: false });
  });
  it('openrouter-key', () => {
    expect(adapter.ciAuth(entry('openrouter-key', { model: 'openai/gpt-x' }))).toStrictEqual({
      env: { COPILOT_PROVIDER_BASE_URL: 'https://openrouter.ai/api/v1', COPILOT_PROVIDER_API_KEY: S('OPENROUTER_API_KEY'), COPILOT_MODEL: 'openai/gpt-x' },
      secretName: 'OPENROUTER_API_KEY', permissions: {}, advisor: false,
    });
  });
  const compatible = { model: 'm', baseUrl: 'https://llm.example/v1', secret: 'LLM_KEY' };
  it('openai-compatible', () => {
    expect(adapter.ciAuth(entry('openai-compatible', compatible))).toStrictEqual({
      env: { COPILOT_PROVIDER_BASE_URL: 'https://llm.example/v1', COPILOT_PROVIDER_API_KEY: S('LLM_KEY'), COPILOT_MODEL: 'm' },
      secretName: 'LLM_KEY', permissions: {}, advisor: false,
    });
  });
  it.each(['anthropic-key', 'claude-licence'] as const)('refuses %s', (auth) => {
    expect(() => adapter.ciAuth(entry(auth))).toThrow(`auth ${auth} is not supported for harness copilot`);
  });
  it.each([
    ['openrouter-key', {}, 'model'],
    ['openai-compatible', { baseUrl: compatible.baseUrl, secret: compatible.secret }, 'model'],
    ['openai-compatible', { model: 'm', secret: compatible.secret }, 'baseUrl'],
    ['openai-compatible', { model: 'm', baseUrl: compatible.baseUrl }, 'secret'],
  ] as const)('fails closed: %s %j without %s', (auth, extra, missing) => {
    expect(() => adapter.ciAuth(entry(auth, extra))).toThrow(`${missing} is required for ${auth}`);
  });
});

describe('copilot headless', () => {
  const prompt = 'do it; rm -rf / "quoted" $(x)';
  it('exact default args', () => {
    const r = adapter.headless(prompt, { cwd: '/x', advisorEnabled: true });
    expect(r.command).toBe('copilot');
    expect(r.args).toEqual([
      '-p', prompt, '--output-format', 'json', '--no-ask-user', '--no-auto-update',
      '--allow-tool', ALLOW, '--deny-tool', DENY,
    ]);
    expect(r.env).toEqual({ COPILOT_AUTO_UPDATE: 'false' });
  });
  it('adds --model, the prompt is one argv element, no trust-folder, no token', () => {
    const r = adapter.headless(prompt, { cwd: '/x', advisorEnabled: false, model: 'claude-haiku-4.5', maxTurns: 3, maxBudgetUsd: 1 });
    expect(r.args.slice(-2)).toEqual(['--model', 'claude-haiku-4.5']);
    expect(r.args.filter((a) => a === prompt)).toHaveLength(1);
    expect(r.args.join(' ')).not.toContain('--trust-folder');
    expect(r.args).not.toContain('--allow-all-tools');
    expect(r.args).not.toContain('--yolo');
    const blob = JSON.stringify(r);
    expect(blob).not.toMatch(/COPILOT_GITHUB_TOKEN|GH_TOKEN|GITHUB_TOKEN|ghp_|github_pat_/);
    expect(r.args).not.toContain('--max-turns');
  });
  it('allow list has no broad rules; deny list covers the dangerous commands', () => {
    const r = adapter.headless('p', { cwd: '/x', advisorEnabled: true });
    const allow = r.args[r.args.indexOf('--allow-tool') + 1]!.split(',');
    for (const bad of ['shell(git:*)', 'shell(gh:*)', 'shell', 'shell(*)']) expect(allow).not.toContain(bad);
    const deny = r.args[r.args.indexOf('--deny-tool') + 1]!.split(',');
    for (const d of ['shell(gh pr merge:*)', 'shell(gh api:*)', 'shell(git reset:*)', 'shell(git config:*)', 'shell(git push --force:*)']) expect(deny).toContain(d);
  });
  it('asks the CLI to redact each credential variable it does not redact by default, in the documented form', () => {
    const r = adapter.headless('p', { cwd: '/x', advisorEnabled: false, secretEnvVars: ['COPILOT_PROVIDER_API_KEY', 'COPILOT_GITHUB_TOKEN', 'GITHUB_TOKEN'] });
    expect(r.args.filter((a) => a.startsWith('--secret-env-vars'))).toEqual(['--secret-env-vars=COPILOT_PROVIDER_API_KEY']);
    expect(() => adapter.headless('p', { cwd: '/x', advisorEnabled: false, secretEnvVars: ['X,Y'] })).toThrow(/secretEnvVars/);
    expect(adapter.headless('p', { cwd: '/x', advisorEnabled: false, secretEnvVars: [] }).args.join(' ')).not.toContain('--secret-env-vars');
  });
});

describe('allowedShellPrefixes', () => {
  it('appends validated prefixes as shell(<p>:*)', () => {
    const r = adapter.headless('p', { cwd: '/x', advisorEnabled: true, allowedShellPrefixes: ['npm test'] });
    expect(r.args[r.args.indexOf('--allow-tool') + 1]!.split(',')).toContain('shell(npm test:*)');
  });
  it.each([[''], ['  '], ['*'], ['npm*'], ['a,b'], ['a(b'], ['a)b']])('rejects %j', (bad) => {
    expect(() => adapter.headless('p', { cwd: '/x', advisorEnabled: true, allowedShellPrefixes: [bad] })).toThrow();
  });
});

describe('copilot parseRun', () => {
  it('empty stdout and non-JSON are errors', () => {
    expect(adapter.parseRun('')).toMatchObject({ costUsd: null, isError: true });
    expect(adapter.parseRun('\n\n')).toMatchObject({ isError: true });
    expect(adapter.parseRun('Segmentation fault')).toMatchObject({ isError: true });
    expect(adapter.parseRun('[1,2]')).toMatchObject({ isError: true });
  });
  it('one JSON line is ok; raw is stdout; cost is always null', () => {
    const out = '{"type":"assistant.message","content":"ok"}\n';
    expect(adapter.parseRun(out)).toEqual({ costUsd: null, tokens: null, billing: null, raw: out, isError: false });
  });
  it('a JSONL stream with non-JSON noise lines still parses', () => {
    const out = 'banner\n{"type":"a"}\n{"type":"b"}\n';
    expect(adapter.parseRun(out).isError).toBe(false);
  });
  it('an error-typed event is an error', () => {
    expect(adapter.parseRun('{"type":"a"}\n{"type":"error","message":"x"}\n').isError).toBe(true);
    expect(adapter.parseRun('{"level":"error"}\n').isError).toBe(true);
  });
  it('a top-level error property (object or string) or status error is an error event', () => {
    expect(adapter.parseRun('{"error":{"message":"x"}}\n').isError).toBe(true);
    expect(adapter.parseRun('{"type":"a"}\n{"error":"boom"}\n').isError).toBe(true);
    expect(adapter.parseRun('{"status":"error"}\n').isError).toBe(true);
    expect(adapter.parseRun('{"status":"ERROR"}\n').isError).toBe(true);
  });
  it('null, empty or unrelated error-ish fields are not errors', () => {
    for (const l of ['{"error":null}', '{"error":""}', '{"status":"ok"}', '{"type":"a","message":"an error occurred"}']) expect(adapter.parseRun(l + '\n').isError, l).toBe(false);
  });
  it('never reports a cost, even if one is present', () => {
    expect(adapter.parseRun('{"total_cost_usd":3,"costUsd":4}\n').costUsd).toBeNull();
  });
});

describe('copilot installFiles', () => {
  const core = loadCoreBundle(coreMini);
  const files = adapter.installFiles(core, config);
  const get = (p: string) => files.find((f) => f.path === p)?.content;
  it('writes skills, agents, AGENTS.md and the instructions pointer, sorted', () => {
    expect(files.map((f) => f.path)).toEqual([
      '.github/agents/reviewer.agent.md',
      '.github/copilot-instructions.md',
      '.github/skills/alpha/SKILL.md',
      '.github/skills/beta/SKILL.md',
      'AGENTS.md',
    ]);
    expect(get('AGENTS.md')).toContain('Mini AGENTS');
    expect(get('.github/copilot-instructions.md')).toMatch(/AGENTS\.md/);
    expect(get('.github/copilot-instructions.md')!.trim().split('\n')).toHaveLength(1);
  });
  it('agents carry name and description frontmatter', () => {
    const t = get('.github/agents/reviewer.agent.md')!;
    expect(t).toMatch(/^---\nname: reviewer\ndescription: .+\n---\n/);
    expect(t).toContain('# Reviewer agent');
  });
  it('keeps an existing frontmatter and fills only the missing key', () => {
    const c = { ...core, agents: [{ name: 'x', content: '---\nname: x\nmodel: m\n---\nbody line\n' }, { name: 'y', content: '---\nname: y\ndescription: d\n---\nb\n' }] };
    const f = adapter.installFiles(c, config);
    const x = f.find((p) => p.path === '.github/agents/x.agent.md')!.content;
    expect(x).toMatch(/^---\n[\s\S]*name: x\n/);
    expect(x).toMatch(/^description: /m);
    expect(x).toContain('model: m');
    expect(x).toContain('body line');
    expect(f.find((p) => p.path === '.github/agents/y.agent.md')!.content).toBe('---\nname: y\ndescription: d\n---\nb\n');
  });
  it('no hooks, no settings, relative posix paths without ..', () => {
    for (const f of files) {
      expect(f.path).not.toMatch(/hooks|settings|\.claude|mcp/);
      expect(f.path.startsWith('/')).toBe(false);
      expect(f.path).not.toContain('\\');
      expect(f.path.split('/')).not.toContain('..');
    }
  });
  it('is deterministic', () => {
    expect(adapter.installFiles(core, config)).toEqual(files);
  });
  it('carries all eight real skills byte-identical to the claude install', () => {
    const real = loadCoreBundle(resolve('core'));
    expect(real.skills).toHaveLength(8);
    const cp = adapter.installFiles(real, config);
    const cl = getAdapter('claude-code').installFiles(real, config);
    for (const s of real.skills) {
      const a = cp.find((f) => f.path === `.github/skills/${s.name}/SKILL.md`)!.content;
      const b = cl.find((f) => f.path === `.claude/skills/${s.name}/SKILL.md`)!.content;
      expect(a).toBe(b);
      expect(a).toBe(s.content);
    }
  });
});

describe('copilot ciSetup', () => {
  it('is a function of the config and pins the install from harnessVersion', () => {
    expect(typeof adapter.ciSetup).toBe('function');
    const lines = (adapter.ciSetup as (c: typeof config) => string[])(config);
    expect(lines).toEqual(['npm install -g @github/copilot@1.2.3', 'copilot version']);
  });
  it('refuses a missing or non-semver version (shell interpolation safety)', () => {
    const f = adapter.ciSetup as (c: unknown) => string[];
    expect(() => f({ ...config, harnessVersion: undefined })).toThrow(/harnessVersion/);
    expect(() => f({ ...config, harnessVersion: '1.2.3; rm -rf /' })).toThrow(/harnessVersion/);
  });
});

describe('harnessVersion schema', () => {
  const parseCfg = (o: Record<string, unknown>) => zforgeConfigSchema.safeParse({ ...base, ...o });
  it('is required for copilot with a path-bearing message', () => {
    const r = parseCfg({ harness: 'copilot' });
    expect(r.success).toBe(false);
    if (!r.success) {
      const i = r.error.issues.find((x) => x.path.join('.') === 'harnessVersion')!;
      expect(i.message).toMatch(/required when harness is copilot/);
    }
  });
  it.each([['1'], ['1.2'], ['v1.2.3'], ['^1.2.3'], ['latest'], ['1.2.3 '], ['01.2.3'], ['TODO-pin-the-version'], ['']])('rejects %j', (v) => {
    expect(parseCfg({ harness: 'copilot', harnessVersion: v }).success).toBe(false);
  });
  it.each([['0.0.369'], ['1.2.3'], ['1.0.0-beta.1']])('accepts %j', (v) => {
    expect(parseCfg({ harness: 'copilot', harnessVersion: v }).success).toBe(true);
  });
  it('is optional and ignored for claude-code, but must still be an exact semver when present', () => {
    expect(parseCfg({ harness: 'claude-code' }).success).toBe(true);
    expect(parseCfg({ harness: 'claude-code', harnessVersion: '9.9.9' }).success).toBe(true);
    expect(parseCfg({ harness: 'claude-code', harnessVersion: 'x' }).success).toBe(false);
  });
});

describe('renderWorkflow with the copilot adapter', () => {
  const text = renderWorkflow(config, adapter, { inlinePrelude: true });
  const wf = parse(text) as Record<string, any>;
  it('exposes the secret only in the harness steps env, under its own name', () => {
    expect(text.match(/secrets\.COPILOT_GITHUB_TOKEN/g)).toHaveLength(2);
    for (const job of ['run', 'deploy']) {
      const h = (wf['jobs'][job].steps as Record<string, any>[]).find((s) => s['id'] === 'harness')!;
      // The run job's agent step also runs zforge:local changes, which get an empty credential; deploy gates by `if:` instead.
      expect(h['env']['COPILOT_GITHUB_TOKEN']).toBe(job === 'run' ? "${{ env.ZFORGE_LOCAL != '1' && secrets.COPILOT_GITHUB_TOKEN || '' }}" : '${{ secrets.COPILOT_GITHUB_TOKEN }}');
      expect(h['env']['COPILOT_AUTO_UPDATE']).toBe('false');
      const h0 = adapter.headless(PROMPT_PLACEHOLDER, { cwd: '.', advisorEnabled: true });
      expect(h['run']).toContain('copilot');
      expect(h['run']).toContain('--no-ask-user');
      expect(h['run']).toContain(h0.args[h0.args.indexOf('--allow-tool') + 1]!.split(',')[0]!);
      expect(h['run']).not.toContain('--trust-folder');
      // The run names the variable only in the trusted empty-secret check at its top (skipped for zforge:local in the
      // run job) and, in the run job, in the local-mode credential check and the list removed from the trusted test run.
      // The prelude's person_pushed also compares the NAME of the credential variable with it (never its value): the job
      // token of this sign-in can be a person's, so a push then proves nothing.
      expect(h['run'].split('\n').filter((l: string) => l.includes('COPILOT_GITHUB_TOKEN'))).toEqual([
        (job === 'run' ? '[ "${ZFORGE_LOCAL:-0}" = 1 ] || ' : '') + '[ -n "${COPILOT_GITHUB_TOKEN:-}" ] || { echo "::error::secret COPILOT_GITHUB_TOKEN is empty: set it under Settings > Secrets and variables > Actions"; exit 1; }',
        '  [ -n "${RUN_SINCE:-}" ] && [ "${ZFORGE_CREDENTIAL_ENV:-}" != COPILOT_GITHUB_TOKEN ] && [ -z "${ZFORGE_CREDENTIAL_OWN:-}" ] || return 1',
        ...(job === 'run' ? ['if [ -n "$LOCAL_MODE" ] && [ -n "${COPILOT_GITHUB_TOKEN:-}" ]; then', 'UNSET_FOR_TESTS="COPILOT_GITHUB_TOKEN"'] : []),
      ]);
    }
  });
  it('installs the pinned CLI before the harness step with npm isolation', () => {
    for (const job of ['run', 'deploy']) {
      const steps = wf['jobs'][job].steps as Record<string, any>[];
      const i = steps.findIndex((s) => s['id'] === 'harness-setup');
      expect(i).toBeGreaterThan(-1);
      expect(steps[i]!['run']).toContain('npm install -g @github/copilot@1.2.3\ncopilot version\n');
      expect(steps[i]!['env']['NPM_CONFIG_USERCONFIG']).toBe('/dev/null');
      expect(i).toBeLessThan(steps.findIndex((s) => s['id'] === 'harness'));
    }
  });
  it('protects the copilot customisation paths in the guard', () => {
    const run = (wf['jobs']['run'].steps as Record<string, any>[]).find((s) => s['id'] === 'harness')!['run'] as string;
    for (const p of ['.github/skills', '.github/agents', '.github/hooks', '.github/copilot', '.github/copilot-instructions.md', '.github/instructions', '.github/mcp.json', '.mcp.json', '.agents']) expect(run).toContain(p);
  });
  it('the claude workflow gets the same protected paths', () => {
    const c = zforgeConfigSchema.parse({ ...base, harness: 'claude-code' });
    expect(renderWorkflow(c, getAdapter('claude-code'), { inlinePrelude: true })).toContain('.github/skills');
  });
});

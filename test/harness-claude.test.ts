import { copilotAdapter } from '../src/harness/copilot.js';
import { describe, expect, it } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadCoreBundle } from '../src/harness/bundle.js';
import { getAdapter, compareVersions, localVersionOk } from '../src/harness/index.js';
import { ZFORGE_CLI } from '../src/harness/claude-code.js';
import { zforgeConfigSchema } from '../src/config/schema.js';
import { REVIEW_MAX_OUTPUT_TOKENS } from '../src/harness/claude-code.js';
import type { HeadlessOpts } from '../src/harness/types.js';

const coreDir = new URL('./fixtures/core-mini', import.meta.url).pathname;
const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8');
const config = zforgeConfigSchema.parse({
  client: 'c', harness: 'claude-code',
  stack: { language: 'ts', testCommand: 'npm test' },
  codeHost: { kind: 'github', defaultBranch: 'main' },
  deploy: { adapter: 'command', command: 'echo', environment: 'prod' },
  advisor: { enabled: true, model: 'opus' },
});
const adapter = getAdapter('claude-code');

const NO_WAIT = { CLAUDE_CODE_DISABLE_CRON: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' };

describe('loadCoreBundle', () => {
  it('reads sorted skills, agents and AGENTS.md', () => {
    const b = loadCoreBundle(coreDir);
    expect(b.skills.map((s) => s.name)).toEqual(['alpha', 'beta']);
    expect(b.agents.map((s) => s.name)).toEqual(['reviewer']);
    expect(b.agentsMd).toContain('Mini AGENTS');
  });
  it('throws when AGENTS.md is missing', () => {
    const d = mkdtempSync(join(tmpdir(), 'core-'));
    mkdirSync(join(d, 'skills'));
    try { expect(() => loadCoreBundle(d)).toThrow(/AGENTS\.md/); } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

describe('compareVersions', () => {
  it('compares', () => {
    expect(compareVersions('2.1.260', '2.1.259')).toBe(1);
    expect(compareVersions('2.1.259', '2.1.260')).toBe(-1);
    expect(compareVersions('2.1.300', '2.1.300')).toBe(0);
    expect(compareVersions('2.10.0', '2.9.9')).toBe(1);
  });
  it('tolerates trailing text', () => {
    expect(compareVersions('2.1.319 (Claude Code)', '2.1.300')).toBe(1);
  });
  it('throws on garbage', () => {
    expect(() => compareVersions('abc', '1.0.0')).toThrow();
  });
});

describe('getAdapter', () => {
  it('throws for unimplemented', () => {
    expect(() => getAdapter('cursor')).toThrow('adapter not implemented: cursor');
  });
  it('claude values', () => {
    expect(adapter.id).toBe('claude-code');
    expect(adapter.advisor).toBe('native');
    expect(adapter.minVersion).toBe('2.1.300');
    expect('ciSecretName' in adapter).toBe(false);
  });
});

describe('claude ciAuth', () => {
  const S = (n: string) => `\${{ secrets.${n} }}`;
  it.each([
    ['anthropic-key', { env: { ANTHROPIC_API_KEY: S('ANTHROPIC_API_KEY') }, secretName: 'ANTHROPIC_API_KEY', permissions: {}, advisor: true }],
    ['claude-licence', { env: { CLAUDE_CODE_OAUTH_TOKEN: S('CLAUDE_CODE_OAUTH_TOKEN') }, secretName: 'CLAUDE_CODE_OAUTH_TOKEN', permissions: {}, advisor: true }],
    ['openrouter-key', {
      env: { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: S('OPENROUTER_API_KEY'), ANTHROPIC_API_KEY: '' },
      secretName: 'OPENROUTER_API_KEY', permissions: {}, advisor: false,
    }],
  ] as const)('%s', (auth, expected) => {
    expect(adapter.ciAuth({ harness: 'claude-code', auth, model: 'anthropic/claude-x' })).toStrictEqual(expected);
  });
  it.each(['openai-compatible', 'copilot-org', 'copilot-licence'] as const)('refuses %s', (auth) => {
    expect(() => adapter.ciAuth({ harness: 'claude-code', auth })).toThrow(`auth ${auth} is not supported for harness claude-code`);
  });
});

describe('headless', () => {
  const prompt = 'do it; rm -rf / "quoted"';
  it('builds args', () => {
    const r = adapter.headless(prompt, { cwd: '/x', advisorEnabled: true, model: 'sonnet', allowedBashPrefixes: ['npm test'] });
    expect(r.command).toBe('claude');
    expect(r.args.slice(0, 7)).toEqual(['-p', prompt, '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk']);
    expect(r.args).not.toContain('--bare');
    const allowed = r.args[r.args.indexOf('--allowedTools') + 1]!;
    for (const t of ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash(git status *)', 'Bash(git commit *)', 'Bash(git push origin HEAD)', 'Bash(gh pr view *)', 'Bash(node .zforge/zforge.mjs evidence write *)', 'Bash(node .zforge/zforge.mjs checkpoint check *)', 'Bash(npm test *)']) {
      expect(allowed.split(',')).toContain(t);
    }
    for (const bad of ['git push --force', 'Bash(git *)', 'Bash(gh *)', 'gh pr merge', 'gh api', 'gh secret', 'git reset', 'git config']) {
      expect(allowed).not.toContain(bad);
    }
    expect(r.args[r.args.indexOf('--max-turns') + 1]).toBe('120');
    expect(r.args[r.args.indexOf('--max-budget-usd') + 1]).toBe('10');
    expect(r.args[r.args.indexOf('--model') + 1]).toBe('sonnet');
    expect(r.args.filter((a) => a === prompt)).toHaveLength(1);
    expect(r.env).toEqual(NO_WAIT);
  });
  it('default allowedTools is exactly the narrow list', () => {
    const r = adapter.headless('p', { cwd: '/x', advisorEnabled: true });
    expect(r.args[r.args.indexOf('--allowedTools') + 1]).toBe(
      'Read,Edit,Write,Glob,Grep,Bash(git status *),Bash(git diff *),Bash(git log *),Bash(git show *),Bash(git add *),Bash(git rm *),Bash(git commit *),Bash(git checkout *),Bash(git switch *),Bash(git branch *),Bash(git push origin HEAD),Bash(gh pr view *),Bash(gh pr checks *),Bash(node .zforge/zforge.mjs evidence write *),Bash(node .zforge/zforge.mjs evidence verify *),Bash(node .zforge/zforge.mjs checkpoint record *),Bash(node .zforge/zforge.mjs checkpoint check *)',
    );
  });
  it('default disallowedTools is exactly the protected-path deny list (one comma-joined element)', () => {
    const r = adapter.headless('p', { cwd: '/x', advisorEnabled: true });
    const i = r.args.indexOf('--disallowedTools');
    expect(i).toBe(r.args.indexOf('--allowedTools') + 2);
    expect(r.args[i + 1]).toBe(
      'Edit(.git/**),Edit(./.claude/**),Edit(./.zforge/**),Edit(./zforge-packs/**),Edit(./.github/workflows/**),Edit(./zforge.yaml),Edit(./CODEOWNERS),Edit(./.github/CODEOWNERS),Edit(./.npmrc),Edit(./.gitattributes),Edit(./.gitmodules),Edit(~/.gitconfig),Edit(~/.config/git/**),Edit(~/.npmrc),Edit(~/.config/gh/**),Edit(~/.config/npm/**),Edit(~/.bashrc),Edit(~/.profile),Edit(~/.bash_profile),Edit(~/.zshrc),Read(~/.ssh/**),Read(~/.config/gh/**),Read(//proc/**),Bash(git show *--output*),Bash(git diff *--output*),Bash(git log *--output*),Bash(gh pr comment *--edit-last*),Bash(gh pr comment *--delete-last*),Bash(git branch -D *),Bash(git branch -d *),Bash(git branch -m *),Bash(git branch --delete *),Bash(git commit --amend *),Bash(git checkout -- *),Bash(git push --delete *),Bash(git switch -c *),Bash(git checkout -b *),Bash(git switch --create *),Bash(git rm -*),Bash(git rm * -*),Bash(git push --force *),Bash(git reset *),Bash(git config *),Bash(gh pr merge *),Bash(gh api *),Bash(gh secret *),Bash(git worktree *),ScheduleWakeup,CronCreate,CronDelete,CronList,Monitor',
    );
  });
  it('a headless run cannot schedule or wait for later: it ends when its stage ends', () => {
    // Seen on GitHub: the plan agent scheduled a re-check of the PR, -p waited for it, and the run was killed at the limit.
    const r = adapter.headless('p', { cwd: '/x', advisorEnabled: true });
    expect(r.env).toEqual(NO_WAIT);
    const denied = r.args[r.args.indexOf('--disallowedTools') + 1]!.split(',');
    for (const t of ['ScheduleWakeup', 'CronCreate', 'Monitor']) expect(denied, t).toContain(t);
    expect(denied, 'the reviewer is a subagent').not.toContain('Agent');
  });
  it('only the reviewer\'s run has a smaller limit on one answer', () => {
    const env = (extra: Partial<HeadlessOpts>) => adapter.headless('p', { cwd: '/x', advisorEnabled: true, ...extra }).env;
    for (const local of [false, true]) {
      expect(env({ local, reviewer: { browser: false } })).toEqual({ ...NO_WAIT, CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000' });
      expect(env({ local })).toEqual(NO_WAIT);
    }
    expect(REVIEW_MAX_OUTPUT_TOKENS).toBe('32000');
  });
  // Seen on GitHub: verify with Haiku needs 57 to 61+ steps and failed at 60.
  it("the builder's runs get 120 steps, the reviewer's runs keep 60, and both keep the 10 USD cap", () => {
    for (const local of [false, true]) {
      const args = (extra: Partial<HeadlessOpts>) => adapter.headless('p', { cwd: '/x', advisorEnabled: false, local, ...extra }).args;
      const value = (a: string[], flag: string) => a[a.indexOf(flag) + 1];
      expect(value(args({}), '--max-turns')).toBe('120');
      expect(value(args({ reviewer: { browser: false } }), '--max-turns')).toBe('60');
      expect(value(args({}), '--max-budget-usd')).toBe('10');
      expect(value(args({ reviewer: { browser: false }, maxTurns: 7 }), '--max-turns')).toBe('7');
    }
  });
  it('overrides and advisor off', () => {
    const r = adapter.headless('p', { cwd: '/x', advisorEnabled: false, maxTurns: 5, maxBudgetUsd: 2 });
    expect(r.env).toEqual({ ...NO_WAIT, CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' });
    expect(r.args).not.toContain('--model');
    expect(r.args[r.args.indexOf('--max-turns') + 1]).toBe('5');
    expect(r.args[r.args.indexOf('--max-budget-usd') + 1]).toBe('2');
    expect(JSON.stringify(r.env)).not.toMatch(/ANTHROPIC_API_KEY/);
  });
});

describe('allowedBashPrefixes validation', () => {
  it.each([[''], ['  '], ['*'], ['npm*'], ['a,b'], ['a(b'], ['a)b']])('rejects %j', (bad) => {
    expect(() => adapter.headless('p', { cwd: '/x', advisorEnabled: true, allowedBashPrefixes: [bad] })).toThrow();
  });
});

describe('parseRun', () => {
  it('success fixture', () => {
    const r = adapter.parseRun(fx('claude-run.json'));
    expect(r).toMatchObject({ costUsd: 0.0123, isError: false });
    expect(r.raw).toBe(fx('claude-run.json'));
  });
  it('real error fixture', () => {
    expect(adapter.parseRun(fx('claude-run-real-error.json'))).toMatchObject({ costUsd: 0, isError: true });
  });
  it('unparseable', () => {
    expect(adapter.parseRun('not json')).toMatchObject({ costUsd: null, tokens: null, billing: null, isError: true });
  });
  const init = (apiKeySource: unknown): string => JSON.stringify({ type: 'system', subtype: 'init', apiKeySource });
  const result = JSON.stringify({ type: 'result', is_error: false, total_cost_usd: 0.5, modelUsage: { m: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 } } });
  it('reads the tokens and, from the init event, who is billed', () => {
    expect(adapter.parseRun(`${init('ANTHROPIC_API_KEY')}\n${result}\n`)).toMatchObject({ costUsd: 0.5, tokens: { input: 1, cacheWrite: 4, cacheRead: 3, output: 2 }, billing: 'api' });
    expect(adapter.parseRun(`${init('none')}\n${result}\n`)).toMatchObject({ billing: 'licence' });
    expect(adapter.parseRun(result)).toMatchObject({ billing: null });
    expect(adapter.parseRun(`${init(7)}\n${result}`)).toMatchObject({ billing: null });
    // A run that was cut off has no result line: the init event still says who is billed.
    expect(adapter.parseRun(`${init('none')}\n{"type":"assistant"`)).toMatchObject({ costUsd: null, billing: 'licence', isError: true });
  });
  it.each([['CLAUDE_CODE_USE_GATEWAY'], ['CLAUDE_CODE_USE_BEDROCK'], ['CLAUDE_CODE_USE_VERTEX'], ['CLAUDE_CODE_USE_FOUNDRY'], ['ANTHROPIC_AUTH_TOKEN'], ['ANTHROPIC_BASE_URL']])('apiKeySource none with %s set is api', (name) => {
    expect(adapter.parseRun(`${init('none')}\n${result}`, { [name]: '1' })).toMatchObject({ billing: 'api' });
    expect(adapter.parseRun(`${init('none')}\n${result}`, { [name]: '' })).toMatchObject({ billing: 'licence' });
  });
  it('a CLAUDE_CODE_USE_ switch that is no provider changes nothing; one zforge does not know is unknown', () => {
    expect(adapter.parseRun(`${init('none')}\n${result}`, { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' })).toMatchObject({ billing: 'licence' });
    expect(adapter.parseRun(`${init('none')}\n${result}`, { CLAUDE_CODE_USE_SOME_NEW_PROVIDER: '1' })).toMatchObject({ billing: null });
  });
});

describe('installFiles', () => {
  const files = adapter.installFiles(loadCoreBundle(coreDir), config);
  const get = (p: string) => files.find((f) => f.path === p)?.content;
  it('emits skills, agents, memory files', () => {
    expect(get('.claude/skills/alpha/SKILL.md')).toContain('Alpha');
    expect(get('.claude/skills/beta/SKILL.md')).toContain('Beta');
    expect(get('.claude/agents/reviewer.md')).toContain('Reviewer');
    expect(get('CLAUDE.md')).toMatch(/^@AGENTS\.md\s*$/);
    expect(get('AGENTS.md')).toContain('Mini AGENTS');
  });
  it('settings has hooks and advisorModel', () => {
    const s = JSON.parse(get('.claude/settings.json')!);
    expect(s.advisorModel).toBe('opus');
    expect(ZFORGE_CLI).toBe('node .zforge/zforge.mjs');
    expect(s.hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'node .zforge/zforge.mjs hook stop' }] }]);
    expect(s.hooks.PreToolUse).toEqual([
      { matcher: 'Bash', hooks: [{ type: 'command', if: 'Bash(node .zforge/zforge.mjs deploy *)', command: 'node .zforge/zforge.mjs hook pre-deploy' }, { type: 'command', command: 'node "${CLAUDE_PROJECT_DIR}/.zforge/zforge.mjs" hook pre-commit', timeout: 60 }] },
    ]);
  });
  it('omits advisorModel when disabled or unset', () => {
    for (const advisor of [{ enabled: false, model: 'opus' }, { enabled: true }]) {
      const c = { ...config, advisor };
      const f = adapter.installFiles(loadCoreBundle(coreDir), c).find((x) => x.path === '.claude/settings.json')!;
      expect('advisorModel' in JSON.parse(f.content)).toBe(false);
    }
  });
  it('paths relative posix no ..', () => {
    for (const f of files) {
      expect(f.path.startsWith('/')).toBe(false);
      expect(f.path).not.toContain('\\');
      expect(f.path.split('/')).not.toContain('..');
    }
  });
});

describe('localVersionOk', () => {
  const run = (stdout: string, exitCode = 0) => async () => ({ stdout, exitCode });
  it('refuses claude below the minimum', async () => {
    expect(await localVersionOk(getAdapter('claude-code'), run('2.1.299 (Claude Code)'))).toEqual({ ok: false, found: '2.1.299' });
  });
  it('accepts claude at or above the minimum', async () => {
    expect(await localVersionOk(getAdapter('claude-code'), run('2.1.319 (Claude Code)'))).toEqual({ ok: true, found: '2.1.319' });
  });
  it('a harness without a minimum is ok when the command runs', async () => {
    expect((await localVersionOk(getAdapter('copilot'), run('1.2.3'))).ok).toBe(true);
    expect((await localVersionOk(getAdapter('copilot'), run('', 127))).ok).toBe(false);
  });
  it('a command that throws is not ok', async () => {
    expect(await localVersionOk(getAdapter('claude-code'), async () => { throw new Error('ENOENT'); })).toEqual({ ok: false, found: null });
  });
  it('local claude args deny every push form and keep commit', () => {
    const h = getAdapter('claude-code').headless('P', { cwd: '.', advisorEnabled: false, local: true });
    const allowed = h.args[h.args.indexOf('--allowedTools') + 1]!;
    const denied = h.args[h.args.indexOf('--disallowedTools') + 1]!;
    expect(allowed).not.toContain('git push');
    expect(allowed).toContain('Bash(git commit *)');
    expect(denied).toContain('Bash(git push*)');
  });
});

describe('effort', () => {
  it('adds --effort <value> after --model and changes nothing else', () => {
    for (const extra of [{}, { local: true }, { reviewer: { browser: false } }] as Partial<HeadlessOpts>[]) {
      const without = adapter.headless('p', { cwd: '/x', advisorEnabled: true, model: 'm', ...extra });
      const withIt = adapter.headless('p', { cwd: '/x', advisorEnabled: true, model: 'm', effort: 'high', ...extra });
      expect(without.args).not.toContain('--effort');
      const at = withIt.args.indexOf('--effort');
      expect(withIt.args.slice(at - 2, at + 2)).toEqual(['--model', 'm', '--effort', 'high']);
      expect([...withIt.args.slice(0, at), ...withIt.args.slice(at + 2)]).toEqual(without.args);
      expect(withIt.env).toEqual(without.env);
    }
  });
  it('copilot has no such option and ignores it', () => {
    expect(copilotAdapter.headless('p', { cwd: '/x', advisorEnabled: false, effort: 'high' })).toEqual(copilotAdapter.headless('p', { cwd: '/x', advisorEnabled: false }));
  });
});

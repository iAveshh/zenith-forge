import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { spawnRunner } from '../src/cli/runner.js';
import { SUBCOMMANDS } from '../src/cli/subcommands.js';
import { secretValuesFrom } from '../src/evidence/secrets.js';
import { ZFORGE_VERSION } from '../src/version.js';

describe('version', () => {
  it('equals package.json', () => {
    expect(ZFORGE_VERSION).toBe(JSON.parse(readFileSync('package.json', 'utf8')).version);
  });
});

describe('SUBCOMMANDS', () => {
  it('lists all commands', () => {
    expect([...SUBCOMMANDS]).toEqual(['validate-config', 'classify', 'next-stage', 'evidence init', 'evidence write', 'evidence verify', 'evidence raise-tier', 'checkpoint record', 'checkpoint check', 'checkpoint drop', 'checkpoint small-deploy', 'checkpoint confirm', 'checkpoint stops', 'deploy', 'hook stop', 'hook pre-deploy', 'hook pre-commit', 'facts', 'cost record', 'cost show', 'third-party check', 'install', 'profile add', 'run-tests', 'run-format', 'deploy-gate', 'deploy-waiting', 'stale-labels', 'stamp', 'doc-times', 'settle', 'sign-in-check', 'agent-model', 'run', 'pr-body', 'review record', 'review answer-round', 'review replies', 'review decisions', 'review post', 'harness-args', 'review e2e', 'review http', 'review screenshot', 'review burst', 'review paused', 'review waiting', 'review restart', 'review own', 'review answers', 'review fix-noop', 'review facts', 'review second-look', 'review integrity', 'ticket build', 'ticket snapshot', 'ticket changed', 'ticket jira-id', 'ticket guard', 'ticket starter', 'gate', 'command classify', 'command pending', 'command people', 'command done', 'update plan', 'update done', 'update resolve-check', 'update resolve-left', 'update merged-note', 'update road-note', 'numbers note', 'numbers deploy', 'line step', 'line wanted', 'line proof', 'jira report', 'jira check', 'alerts gate', 'alerts command', 'alerts fetch', 'alerts write', 'ci wait', 'ci results', 'net proxy', 'net selfcheck', 'net report', 'net line', 'net own', 'settings', 'usage-limit', 'agent-summary', 'say', 'verify-note', 'deploy-note', 'scan install', 'scan run', 'scan covered', 'scan start-fix', 'checks run', 'checks start-fix']);
  });
});

describe('agent-model', () => {
  const run = async (agents: string, flags: string[] = []): Promise<{ rc: number; out: string }> => {
    const { main } = await import('../src/cli/main.js');
    const file = join(mkdtempSync(join(tmpdir(), 'agent-model-')), 'zforge.yaml');
    writeFileSync(file, `client: acme\n${agents}\nstack:\n  language: ts\n  testCommand: npm test\ncodeHost:\n  kind: github\n  defaultBranch: main\ndeploy:\n  adapter: command\n  command: x\n  environment: staging\n`);
    let out = '';
    const spies = [vi.spyOn(process.stdout, 'write').mockImplementation((x) => { out += String(x); return true; }), vi.spyOn(process.stderr, 'write').mockImplementation(() => true)];
    try {
      return { rc: await main(['agent-model', ...flags, '--config', file]), out };
    } finally {
      for (const s of spies) s.mockRestore();
    }
  };
  it('prints model=<id> of the CI agent, or model= when none is set', async () => {
    expect(await run('agents:\n  - harness: claude-code\n    auth: anthropic-key\n    model: claude-x')).toEqual({ rc: 0, out: 'model=claude-x\n' });
    expect(await run('harness: claude-code')).toEqual({ rc: 0, out: 'model=\n' });
    // The one `model` line for every agent; a model in agents wins over it.
    expect(await run('model: claude-y\nharness: claude-code')).toEqual({ rc: 0, out: 'model=claude-y\n' });
    expect(await run('model: claude-y\nagents:\n  - harness: claude-code\n    auth: anthropic-key\n    model: claude-x')).toEqual({ rc: 0, out: 'model=claude-x\n' });
  });
  it('--effort prints effort=<word>, or effort= when none is set', async () => {
    expect(await run('harness: claude-code', ['--effort'])).toEqual({ rc: 0, out: 'effort=\n' });
    expect(await run('effort: max\nharness: claude-code', ['--effort'])).toEqual({ rc: 0, out: 'effort=max\n' });
    // The reviewer's effort is not the builder's.
    expect(await run('aiReview:\n  effort: max\nharness: claude-code', ['--effort'])).toEqual({ rc: 0, out: 'effort=\n' });
    expect((await run('effort: "max; x"\nharness: claude-code', ['--effort'])).rc).not.toBe(0);
  });
  it('fails with no CI agent, and on a model that modelId refuses', async () => {
    for (const agents of ['agents: []', 'agents:\n  - harness: claude-code\n    auth: anthropic-key\n    model: "claude x; echo hi"']) {
      const r = await run(agents);
      expect(r.rc, agents).toBe(1);
      expect(r.out, agents).not.toContain('model=');
    }
  });
});

describe('parse positionals', () => {
  it('rejects a positional unless the command takes one; run takes exactly one', async () => {
    const { parse, parseWithPositional, UsageError } = await import('../src/cli/context.js');
    expect(() => parse(['x'], {})).toThrow(UsageError);
    expect(parseWithPositional(['issue-1', '--keep'], { keep: { type: 'boolean' } })).toEqual({ values: { keep: true }, positional: 'issue-1' });
    expect(parseWithPositional(['--keep'], { keep: { type: 'boolean' } })).toEqual({ values: { keep: true }, positional: undefined });
    expect(() => parseWithPositional(['a', 'b'], {})).toThrow('unexpected argument: b');
  });
});

describe('zforge run --timeout', () => {
  it('is a positive number of minutes, 30 by default', async () => {
    const { parseTimeout } = await import('../src/cli/run.js');
    expect(parseTimeout(undefined)).toBe(30);
    expect(parseTimeout('5')).toBe(5);
    expect(() => parseTimeout('0')).toThrow('--timeout');
    expect(() => parseTimeout('abc')).toThrow('--timeout');
  });
});

describe('zforge run --repo default', () => {
  it('reads owner/name from a GitHub origin URL only', async () => {
    const { repoFromUrl } = await import('../src/cli/run.js');
    expect(repoFromUrl('https://github.com/o/r.git')).toBe('o/r');
    expect(repoFromUrl('https://github.com/o/r')).toBe('o/r');
    expect(repoFromUrl('git@github.com:o/my.repo.git')).toBe('o/my.repo');
    expect(repoFromUrl('ssh://git@github.com/o/r.git')).toBe('o/r');
    expect(repoFromUrl('/tmp/origin.git')).toBeNull();
    expect(repoFromUrl('https://evil.example/github.com/o/r')).toBeNull();
  });
});

describe('secretValuesFrom', () => {
  it('picks secret-named env values of length >= 4 only', () => {
    const v = secretValuesFrom({ MY_API_SECRET: 'hunter2-value', GH_TOKEN: 'abcd', DB_PASSWORD: 'abc', PATH: '/usr/bin', Some_Key: 'longvalue', X: undefined });
    expect(v.sort()).toEqual(['abcd', 'hunter2-value', 'longvalue'].sort());
  });
});

describe('spawnRunner', () => {
  it('collects stdout and exit code without a shell', async () => {
    const r = await spawnRunner(process.execPath, ['-e', 'console.log("a b;$HOME"); process.exit(3)']);
    expect(r).toEqual({ stdout: 'a b;$HOME\n', exitCode: 3 });
  });
  it('reports spawn failure as exit 1', async () => {
    const r = await spawnRunner('definitely-not-a-command-xyz', []);
    expect(r.exitCode).toBe(1);
  });
});

describe('I-2 pinned git/gh for the trusted CLI', () => {
  it('maps git and gh to the absolute paths the config step resolved; anything else (or a relative value) is unchanged', async () => {
    const { pinnedCommand } = await import('../src/cli/runner.js');
    const env = { ZFORGE_GIT: '/usr/bin/git', ZFORGE_GH: '/opt/gh/bin/gh' };
    expect(pinnedCommand('git', env)).toBe('/usr/bin/git');
    expect(pinnedCommand('gh', env)).toBe('/opt/gh/bin/gh');
    expect(pinnedCommand('node', env)).toBe('node');
    expect(pinnedCommand('git', { ZFORGE_GIT: 'git' })).toBe('git');
    expect(pinnedCommand('gh', {})).toBe('gh');
  });
});

describe('forwardedEnv (the local resources variables for the trusted test run)', () => {
  it("forwards a resource called github, never a variable of zforge's GitHub App", async () => {
    const { forwardedEnv } = await import('../src/cli/run-tests.js');
    const names = ['ZFORGE_GITHUB_URL', 'ZFORGE_GITHUB_APP_KEY', 'ZFORGE_GITHUB_APP_BOT_ID', 'ZFORGE_GITHUB_VOICE_TOKEN'];
    expect(forwardedEnv({ ZFORGE_ENV_NAMES: names.join(' '), ...Object.fromEntries(names.map((n) => [n, 'x'])) })).toEqual({ ZFORGE_GITHUB_URL: 'x' });
  });
  it('forwards only the listed, well-formed, non-reserved names', async () => {
    const { forwardedEnv } = await import('../src/cli/run-tests.js');
    const parent = { ZFORGE_ENV_NAMES: 'ZFORGE_DB_URL ZFORGE_TICKET_SIG GH_TOKEN ZFORGE_MISSING_X bad ZFORGE_STATE_DIR', ZFORGE_DB_URL: 'postgres://x', ZFORGE_TICKET_SIG: 's', GH_TOKEN: 't', ZFORGE_STATE_DIR: '/tmp' };
    expect(forwardedEnv(parent)).toEqual({ ZFORGE_DB_URL: 'postgres://x' });
  });
  it('forwards nothing without the list', async () => {
    const { forwardedEnv } = await import('../src/cli/run-tests.js');
    expect(forwardedEnv({ ZFORGE_DB_URL: 'x' })).toEqual({});
  });
});

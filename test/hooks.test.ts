import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GOOD_PR, GOOD_SPEC } from './helpers/docs.js';

let CLI: string;
let bundleDir: string;
let stateDir: string;
const FIXTURE = resolve('test/fixtures/zforge.valid.yaml');
let dir: string;

function run(args: string[], opts: { env?: Record<string, string | undefined>; input?: string } = {}) {
  const env: Record<string, string | undefined> = { ...process.env, ZFORGE_STATE_DIR: stateDir, ...opts.env };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir,
    encoding: 'utf8',
    input: opts.input ?? '',
    env: env as NodeJS.ProcessEnv,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
beforeAll(() => {
  bundleDir = mkdtempSync(join(tmpdir(), 'zforge-hookbundle-'));
  CLI = join(bundleDir, 'zforge.mjs');
  const r = spawnSync(process.execPath, ['scripts/bundle.mjs', CLI], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`bundle failed: ${r.stderr}`);
}, 120_000);
afterAll(() => rmSync(bundleDir, { recursive: true, force: true }));
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'zforge-state-'));
  dir = mkdtempSync(join(tmpdir(), 'zforge-hook-'));
  copyFileSync(FIXTURE, join(dir, 'zforge.yaml'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

const meta = (id: string) => join(dir, 'zforge-evidence', id, 'meta.json');
const init = (id: string, tier = 'low') => expect(run(['evidence', 'init', '--change', id, '--tier', tier]).code).toBe(0);
const ckpt = (id: string, c: string) =>
  expect(run(['checkpoint', 'record', '--change', id, '--id', c, '--source', 'reviewer-subagent', '--summary', 's']).code).toBe(0);
const hook = (sub: 'stop' | 'pre-deploy', stage: string | undefined, json: unknown, extra: Record<string, string | undefined> = {}) =>
  run(['hook', sub], {
    input: typeof json === 'string' ? json : JSON.stringify(json),
    env: { ZFORGE_CHANGE_ID: 'c1', ZFORGE_STAGE: stage, ...extra },
  });
const DEPLOY = 'node .zforge/zforge.mjs deploy --change c1';
const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } });

describe('hook stop', () => {
  it('allows when ZFORGE_CHANGE_ID is unset, even with garbage stdin', () => {
    const r = run(['hook', 'stop'], { input: 'not json', env: { ZFORGE_CHANGE_ID: undefined, ZFORGE_STAGE: 'verify' } });
    expect(r.code).toBe(0);
  });

  const cases: [string, string, string[]][] = [
    ['draft-spec', 'low', ['checkpoint:pre-design']],
    ['draft-plan', 'medium', ['checkpoint:pre-design', 'checkpoint:post-plan']],
    ['verify', 'low', ['checkpoint:pre-design', 'checkpoint:pre-done']],
    ['deploy', 'low', ['checkpoint:pre-design', 'checkpoint:pre-done', 'checkpoint:pre-deploy']],
  ];
  for (const [stage, tier, ids] of cases) {
    it(`blocks at ${stage} (${tier}) listing missing checkpoints`, () => {
      init('c1', tier);
      const r = hook('stop', stage, {});
      expect(r.code).toBe(2);
      for (const id of ids) expect(r.err).toContain(id);
    });
  }

  it('build stage requires nothing', () => {
    init('c1');
    expect(hook('stop', 'build', {}).code).toBe(0);
  });

  for (const stage of ['ai-review', 'ai-fix']) {
    it(`${stage} stage requires nothing`, () => {
      init('c1');
      expect(hook('stop', stage, {}).code).toBe(0);
    });
  }

  it('unknown stage fails closed', () => {
    init('c1');
    expect(hook('stop', 'bogus', {}).code).toBe(2);
    expect(hook('stop', 'constructor', {}).code).toBe(2);
    expect(hook('stop', 'toString', {}).code).toBe(2);
    expect(hook('stop', undefined, {}).code).toBe(2);
  });

  it('allows once every required checkpoint is recorded', () => {
    init('c1');
    ckpt('c1', 'pre-design');
    expect(hook('stop', 'draft-spec', {}).code).toBe(0);
  });

  it('an advisor error does not satisfy a checkpoint', () => {
    init('c1');
    run(['checkpoint', 'record', '--change', 'c1', '--id', 'pre-design', '--source', 'advisor', '--advisor-error', 'down']);
    expect(hook('stop', 'draft-spec', {}).code).toBe(2);
  });

  const evDir = () => join(dir, 'zforge-evidence', 'c1');
  const counter = (stage: string) => join(stateDir, 'zforge-stop-blocks', 'c1', stage);

  it('allows the third attempt after two blocks; counter lives outside the evidence folder', () => {
    init('c1');
    const before = readdirSync(evDir()).sort();
    expect(hook('stop', 'draft-spec', {}).code).toBe(2);
    expect(hook('stop', 'draft-spec', {}).code).toBe(2);
    expect(existsSync(counter('draft-spec'))).toBe(true);
    expect(hook('stop', 'draft-spec', {}).code).toBe(0);
    expect(readdirSync(evDir()).sort()).toEqual(before);
  });

  it('the counter is per stage: two blocks at draft-spec do not allow draft-plan', () => {
    init('c1', 'medium');
    expect(hook('stop', 'draft-spec', {}).code).toBe(2);
    expect(hook('stop', 'draft-spec', {}).code).toBe(2);
    expect(hook('stop', 'draft-plan', {}).code).toBe(2);
  });

  // Seen on GitHub: the agent's account may not write ZFORGE_STATE_DIR, and the agent was told EACCES, not what is missing.
  it('still blocks with the missing checkpoints when the counter cannot be written', () => {
    init('c1');
    const notADir = join(stateDir, 'file');
    writeFileSync(notADir, '');
    for (let i = 0; i < 3; i++) {
      const r = hook('stop', 'draft-spec', {}, { ZFORGE_STATE_DIR: notADir });
      expect(r.code).toBe(2);
      expect(r.err).toContain('checkpoint:pre-design');
      expect(r.err).not.toContain('failed closed');
    }
    expect(hook('stop', 'draft-spec', { stop_hook_active: true }, { ZFORGE_STATE_DIR: notADir }).code).toBe(0);
  });

  it('a counter that cannot be deleted does not block a stop with nothing missing', () => {
    init('c1');
    ckpt('c1', 'pre-design');
    mkdirSync(counter('draft-spec'), { recursive: true });
    expect(hook('stop', 'draft-spec', {}).code).toBe(0);
  });

  it('satisfied checkpoints reset the counter', () => {
    init('c1');
    expect(hook('stop', 'draft-spec', {}).code).toBe(2);
    expect(existsSync(counter('draft-spec'))).toBe(true);
    ckpt('c1', 'pre-design');
    expect(hook('stop', 'draft-spec', {}).code).toBe(0);
    expect(existsSync(counter('draft-spec'))).toBe(false);
  });

  it('a stale .stop-blocks file inside the evidence folder is ignored', () => {
    init('c1');
    writeFileSync(join(evDir(), '.stop-blocks'), '9');
    expect(hook('stop', 'draft-spec', {}).code).toBe(2);
  });

  it('stop_hook_active true allows immediately without counting', () => {
    init('c1');
    expect(hook('stop', 'draft-spec', { stop_hook_active: true }).code).toBe(0);
    expect(existsSync(counter('draft-spec'))).toBe(false);
  });

  it('malformed stdin fails closed', () => {
    init('c1');
    expect(hook('stop', 'draft-spec', 'nope{').code).toBe(2);
    expect(hook('stop', 'draft-spec', '[1]').code).toBe(2);
    expect(hook('stop', 'draft-spec', '').code).toBe(2);
  });

  it('unreadable meta.json fails closed (exit 2, never 1)', () => {
    init('c1');
    writeFileSync(meta('c1'), '{not json');
    const r = hook('stop', 'draft-spec', {});
    expect(r.code).toBe(2);
    expect(r.err).toContain('meta.json');
  });

  it('missing change folder fails closed', () => {
    expect(hook('stop', 'draft-spec', {}).code).toBe(2);
  });
});

describe('hook pre-deploy', () => {
  it('allows when ZFORGE_CHANGE_ID is unset', () => {
    expect(run(['hook', 'pre-deploy'], { input: JSON.stringify(bash(DEPLOY)), env: { ZFORGE_CHANGE_ID: undefined } }).code).toBe(0);
  });

  it('allows non-deploy Bash commands', () => {
    init('c1');
    for (const c of ['ls -la', 'git status', 'node .zforge/zforge.mjs classify --paths a', 'echo deploy', 'node .zforge/zforge.mjs deployx', 'node .zforge/zforge.mjs evidence verify --change c1']) {
      expect(hook('pre-deploy', 'deploy', bash(c)).code, c).toBe(0);
    }
    expect(hook('pre-deploy', 'deploy', { tool_name: 'Bash', tool_input: {} }).code).toBe(0);
  });

  it('blocks a deploy with the pre-deploy checkpoint missing', () => {
    init('c1');
    const r = hook('pre-deploy', 'deploy', bash(DEPLOY));
    expect(r.code).toBe(2);
    expect(r.err).toContain('checkpoint:pre-deploy');
    expect(r.err).toContain('spec.md');
  });

  for (const [name, cmd] of [
    ['&&', `cd x && ${DEPLOY}`],
    [';', `echo a; ${DEPLOY}`],
    ['newline', `echo a\n${DEPLOY}\necho b`],
    ['pipe', `true | ${DEPLOY}`],
    ['bash -c', `bash -c 'cd x && ${DEPLOY}'`],
    ['sh -c double quotes', `sh -c "${DEPLOY}"`],
    ['env prefix', `FOO=1 ${DEPLOY}`],
    ['subshell', `(${DEPLOY})`],
    ['$()', `echo $(${DEPLOY})`],
    ['backticks', `echo \`${DEPLOY}\``],
    ['xargs', `echo c1 | xargs node .zforge/zforge.mjs deploy --change`],
    ['extra spaces', `node    .zforge/zforge.mjs   deploy  --change c1`],
    ['-- separator', 'node -- .zforge/zforge.mjs deploy --change c1'],
    ['node flags', 'node --no-warnings .zforge/zforge.mjs deploy --change c1'],
    ['quoted $PWD path', 'node "$PWD/.zforge/zforge.mjs" deploy --change c1'],
    ['single-quoted path', "node '.zforge/zforge.mjs' deploy --change c1"],
    ['direct ./ shebang', './.zforge/zforge.mjs deploy --change c1'],
    ['direct no ./', '.zforge/zforge.mjs deploy --change c1'],
    ['absolute path', 'node /work/repo/.zforge/zforge.mjs deploy --change c1'],
    ['dist bundle', 'node dist/zforge.mjs deploy --change c1'],
    ['zforge bin', 'zforge deploy --change c1'],
    ['variable indirection', 'F=.zforge/zforge.mjs; node $F deploy --change c1'],
    ['braced variable', 'F=.zforge/zforge.mjs && node ${F} deploy'],
    ['bash -c with flags', `bash -lc 'node --no-warnings .zforge/zforge.mjs deploy'`],
    ['deploy + zforge words', 'npx run-zforge-thing deploy'],
  ] as const) {
    it(`treats a deploy embedded via ${name} as a deploy`, () => {
      init('c1');
      expect(hook('pre-deploy', 'deploy', bash(cmd)).code).toBe(2);
    });
  }

  it('allows when everything is satisfied', () => {
    init('c1');
    for (const [n, c] of [['spec.md', GOOD_SPEC], ['pr.md', GOOD_PR], ['plan.md', 'p'], ['test-output.txt', 't'], ['review.md', 'r'], ['cost.json', '{"costUsd":1}']]) {
      expect(run(['evidence', 'write', '--change', 'c1', '--name', n], { input: c }).code).toBe(0);
    }
    writeFileSync(join(dir, 'zforge-evidence', 'c1', 'test-result.json'), '{"exitCode":0}');
    for (const c of ['pre-design', 'pre-done', 'pre-deploy']) ckpt('c1', c);
    expect(hook('pre-deploy', 'deploy', bash(DEPLOY)).code).toBe(0);
  });

  it('malformed stdin or unreadable meta fails closed', () => {
    init('c1');
    expect(hook('pre-deploy', 'deploy', 'nope').code).toBe(2);
    writeFileSync(meta('c1'), 'x');
    expect(hook('pre-deploy', 'deploy', bash(DEPLOY)).code).toBe(2);
  });
});

describe('evidence write / checkpoint record require an initialised change', () => {
  it('refuse with exit 1 and a friendly message', () => {
    const w = run(['evidence', 'write', '--change', 'nope', '--name', 'spec.md'], { input: 'x' });
    expect(w.code).toBe(1);
    expect(w.err).toContain('change not initialised: run evidence init');
    expect(w.err).not.toContain('ENOENT');
    const c = run(['checkpoint', 'record', '--change', 'nope', '--id', 'pre-design', '--source', 'reviewer-subagent', '--summary', 's']);
    expect(c.code).toBe(1);
    expect(c.err).toContain('change not initialised: run evidence init');
    expect(existsSync(join(dir, 'zforge-evidence', 'nope'))).toBe(false);
  });
});

describe('hooks on the short road', () => {
  it('stop at verify asks for pre-design only, pre-deploy for no review', () => {
    init('c1', 'medium');
    ckpt('c1', 'pre-design');
    expect(hook('stop', 'verify', {}).code).toBe(2);
    expect(hook('stop', 'verify', {}, { ZFORGE_ROAD: 'short' })).toMatchObject({ code: 0 });
    const deploy = { tool_input: { command: 'node .zforge/zforge.mjs deploy --change c1' } };
    expect(hook('pre-deploy', 'deploy', deploy).err).toContain('review.md');
    const short = hook('pre-deploy', 'deploy', deploy, { ZFORGE_ROAD: 'short' }).err;
    expect(short).not.toContain('review.md');
    expect(short).not.toContain('pre-done');
    expect(short).toContain('checkpoint:pre-deploy');
  });
  it('stop at deploy asks no agent for the record that only zforge writes', () => {
    init('c1', 'medium');
    ckpt('c1', 'pre-design');
    expect(hook('stop', 'deploy', {}, { ZFORGE_ROAD: 'short' })).toMatchObject({ code: 0 });
  });
});

import { AGENT_CLI_SUBCOMMANDS } from '../src/harness/claude-code.js';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ZFORGE_VERSION } from '../src/version.js';
import { GOOD_PR, GOOD_SPEC } from './helpers/docs.js';
import { freshFixture } from './helpers/fresh-fixture.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CLI = resolve('src/cli.ts');
const FIXTURE = resolve('test/fixtures/zforge.valid.yaml');
let dir: string;

function run(args: string[], opts: { env?: Record<string, string>; input?: string } = {}) {
  const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), CLI, ...args], {
    cwd: dir,
    encoding: 'utf8',
    input: opts.input ?? '',
    env: { ...process.env, ...opts.env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zforge-cli-'));
  freshFixture(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ev = (id: string, f: string) => join(dir, 'zforge-evidence', id, f);
const FACTS = '{"specDrafted":true,"planDrafted":false,"built":false,"verified":false,"deployed":false}';

function setDeploy(command: string) {
  const y = readFileSync(join(dir, 'zforge.yaml'), 'utf8').replace('./scripts/deploy.sh', command);
  writeFileSync(join(dir, 'zforge.yaml'), y);
}
function fillEvidence(id: string, tier: string) {
  expect(run(['evidence', 'init', '--change', id, '--tier', tier]).code).toBe(0);
  for (const n of ['spec.md', 'pr.md', 'plan.md', 'test-output.txt', 'review.md', 'security.md']) {
    const input = n === 'spec.md' ? GOOD_SPEC : n === 'pr.md' ? GOOD_PR : 'content\n';
    expect(run(['evidence', 'write', '--change', id, '--name', n], { input }).code).toBe(0);
  }
  expect(run(['evidence', 'write', '--change', id, '--name', 'cost.json'], { input: '{"costUsd":1.5}' }).code).toBe(0);
  writeFileSync(ev(id, 'test-result.json'), '{"exitCode":0}');
}
function ckpt(id: string, c: string) {
  return run(['checkpoint', 'record', '--change', id, '--id', c, '--source', 'reviewer-subagent', '--summary', 'ok']);
}

describe('usage', () => {
  it('exits 2 on unknown subcommand and on bad flags', () => {
    expect(run(['bogus']).code).toBe(2);
    expect(run([]).code).toBe(2);
    expect(run(['classify', '--nope']).code).toBe(2);
    expect(run(['evidence', 'init', '--change', '../x', '--tier', 'low']).code).toBe(2);
    expect(run(['evidence', 'init', '--change', 'a', '--tier', 'huge']).code).toBe(2);
  });
  it('hook commands are registered and allow outside a zforge run (see hooks.test.ts)', () => {
    const env = { ZFORGE_CHANGE_ID: '' };
    expect(run(['hook', 'stop'], { env }).code).toBe(0);
    expect(run(['hook', 'pre-deploy'], { env }).code).toBe(0);
  });
});

describe('validate-config --remote (item 7: stale approvals)', () => {
  it('passes with classic protection or a ruleset that dismisses; warns when off; says when it could not check', async () => {
    const { staleApprovalWarning } = await import('../src/cli/stage.js');
    expect(staleApprovalWarning('main', { classic: 'yes', rules: 'unreadable' })).toBeNull();
    expect(staleApprovalWarning('main', { classic: 'unreadable', rules: 'yes' })).toBeNull();
    expect(staleApprovalWarning('main', { classic: 'no', rules: 'no' })).toMatch(/^main does not dismiss stale pull request approvals/);
    const u = staleApprovalWarning('main', { classic: 'unreadable', rules: 'no' })!;
    expect(u).toMatch(/^could not check whether main dismisses stale pull request approvals \(branch protection needs admin access to read; rulesets: none that dismiss\)/);
    // N4: recommended, with the unconfirmed high-tier caution.
    expect(staleApprovalWarning('main', { classic: 'no', rules: 'no' })).toContain('is recommended');
    expect(u).toContain('On the high tier with a deploy, the deploy adds a commit that dismisses the reviewer\'s approval, so approve once more before you merge');
  });
  it('prints the warning and still exits 0 (warn only); without --remote no call is made', () => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), '#!/bin/bash\necho "gh $*" >> "$(dirname "$0")/log"\ncase "$*" in *protection*) echo \'{"message":"Not Found"}\'; exit 1 ;; *rules*) echo \'[[]]\' ;; esac\n', { mode: 0o755 });
    const PATH = `${bin}:${process.env['PATH']}`;
    const r = run(['validate-config', '--remote', '--repo', 'o/r'], { env: { PATH } });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe('ok\n');
    expect(r.err).toMatch(/^warning: could not check whether main dismisses stale pull request approvals/m);
    expect(readFileSync(join(bin, 'log'), 'utf8')).toContain('gh api repos/o/r/branches/main/protection');
    rmSync(join(bin, 'log'));
    expect(run(['validate-config'], { env: { PATH } }).code).toBe(0);
    expect(existsSync(join(bin, 'log'))).toBe(false);
  });
});

describe('validate-config', () => {
  it('ok on valid', () => expect(run(['validate-config']).code).toBe(0));
  it('exit 1 naming the field path on bad config', () => {
    writeFileSync(join(dir, 'bad.yaml'), readFileSync(FIXTURE, 'utf8').replace('adapter: command', 'adapter: ssh'));
    const r = run(['validate-config', '--config', 'bad.yaml']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('deploy.adapter');
  });
});

describe('validate-config: environments', () => {
  const D = `sha256:${'a'.repeat(64)}`;
  const withEnv = (thirdParty: string): void => {
    const y = readFileSync(join(dir, 'zforge.yaml'), 'utf8') + `environments:\n  resources:\n    db:\n      local: { pack: 'container@1', image: 'postgres:16.4@${D}', port: 5432 }\n` + thirdParty;
    writeFileSync(join(dir, 'zforge.yaml'), y);
  };
  it('names an image with no thirdParty entry', () => {
    withEnv('');
    const r = run(['validate-config']);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`environments: image postgres:16.4@${D} has no thirdParty entry`);
  });
  it('--pack-hash prints the folder hash and needs no config', () => {
    mkdirSync(join(dir, 'p'));
    writeFileSync(join(dir, 'p/pack.yaml'), 'x: 1\n');
    const r = run(['validate-config', '--pack-hash', 'p', '--config', 'missing.yaml']);
    expect(r.code, r.err).toBe(0);
    expect(r.out.trim()).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('classify', () => {
  it('by path, by default and --floor', () => {
    expect(run(['classify', '--paths', 'src/payments/x.ts']).out).toBe('high\n');
    expect(run(['classify', '--paths', 'README.md']).out).toBe('medium\n');
    expect(run(['classify', '--paths', 'README.md', '--floor', 'high']).out).toBe('high\n');
    expect(run(['classify', '--paths', 'src/payments/x.ts', '--floor', 'low']).out).toBe('high\n');
    expect(run(['classify', '--floor', 'x']).code).toBe(2);
  });
  it('by labels (no rule match gives default)', () => {
    expect(run(['classify', '--labels', 'a,b']).out).toBe('medium\n');
  });
});

describe('next-stage', () => {
  const ap = (actor: string, at?: string) => JSON.stringify([{ gate: 'spec', actor, ...(at ? { at } : {}) }]);
  it('human approval advances, bot ignored', () => {
    expect(run(['next-stage', '--tier', 'medium', '--facts', FACTS, '--approvals', ap('alice')]).out).toBe('draft-plan\n');
    expect(run(['next-stage', '--tier', 'medium', '--facts', FACTS, '--approvals', ap('github-actions[bot]')]).out).toBe('await-spec-approval\n');
    expect(run(['next-stage', '--tier', 'medium', '--facts', FACTS, '--approvals', ap('mybot'), '--bots', 'mybot']).out).toBe('await-spec-approval\n');
  });
  it('stale approval is not accepted', () => {
    const facts = JSON.stringify({ ...JSON.parse(FACTS), specUpdatedAt: '2026-01-02T00:00:00Z' });
    expect(run(['next-stage', '--tier', 'medium', '--facts', facts, '--approvals', ap('alice', '2026-01-01T00:00:00Z')]).out).toBe('await-spec-approval\n');
    expect(run(['next-stage', '--tier', 'medium', '--facts', facts, '--approvals', ap('alice', '2026-01-03T00:00:00Z')]).out).toBe('draft-plan\n');
  });
  it('invalid facts/approvals exit 2', () => {
    expect(run(['next-stage', '--tier', 'medium', '--facts', '{"specDrafted":"yes"}', '--approvals', '[]']).code).toBe(2);
    expect(run(['next-stage', '--tier', 'medium', '--facts', 'nope', '--approvals', '[]']).code).toBe(2);
    expect(run(['next-stage', '--tier', 'medium', '--facts', FACTS, '--approvals', '[{"gate":"x"}]']).code).toBe(2);
    expect(run(['next-stage', '--tier', 'medium', '--facts', FACTS]).code).toBe(2);
  });
});

describe('evidence', () => {
  it('init records tier and gates; verify lists missing', () => {
    expect(run(['evidence', 'init', '--change', 'c1', '--tier', 'high']).code).toBe(0);
    const meta = JSON.parse(readFileSync(ev('c1', 'meta.json'), 'utf8'));
    expect(meta).toMatchObject({ zforgeVersion: ZFORGE_VERSION, harness: 'claude-code', auth: 'anthropic-key', tier: 'high', gates: ['spec', 'plan', 'deploy'] });
    expect('model' in meta).toBe(false);
    const r = run(['evidence', 'verify', '--change', 'c1']);
    expect(r.code).toBe(1);
    const lines = r.err.trim().split('\n');
    expect(lines).toContain('spec.md');
    expect(lines).toContain('checkpoint:pre-design');
  });
  it('init and raise-tier record the sign-in and, when set, the model', () => {
    const y = readFileSync(join(dir, 'zforge.yaml'), 'utf8').replace('harness: claude-code', 'agents:\n  - harness: claude-code\n    auth: openrouter-key\n    model: anthropic/claude-sonnet-4.5');
    writeFileSync(join(dir, 'zforge.yaml'), y);
    expect(run(['evidence', 'init', '--change', 'm1', '--tier', 'low']).code).toBe(0);
    const want = { harness: 'claude-code', auth: 'openrouter-key', model: 'anthropic/claude-sonnet-4.5' };
    expect(JSON.parse(readFileSync(ev('m1', 'meta.json'), 'utf8'))).toMatchObject({ ...want, tier: 'low' });
    expect(run(['evidence', 'raise-tier', '--change', 'm1', '--tier', 'high']).code).toBe(0);
    expect(JSON.parse(readFileSync(ev('m1', 'meta.json'), 'utf8'))).toMatchObject({ ...want, tier: 'high' });
  });
  it('verify without meta fails with meta.json (unreadable)', () => {
    const r = run(['evidence', 'verify', '--change', 'nope']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('meta.json (unreadable)');
  });
  it('write scrubs token and env secret value matching no pattern', () => {
    run(['evidence', 'init', '--change', 'c2', '--tier', 'low']);
    const r = run(['evidence', 'write', '--change', 'c2', '--name', 'spec.md'], {
      env: { MY_API_SECRET: 'hunter2-value-xyz' },
      input: GOOD_SPEC.replace('Users cannot do the thing.', 'tok ghp_abcdefghijklmnopqrstuvwx pw hunter2-value-xyz end'),
    });
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(ev('c2', 'spec.md'));
    const disk = readFileSync(ev('c2', 'spec.md'), 'utf8');
    expect(disk).not.toContain('ghp_abc');
    expect(disk).not.toContain('hunter2-value-xyz');
    expect(disk).toContain('[REDACTED]');
    expect(r.out + r.err).not.toContain('hunter2');
  });
  it('write --from and path escape rejection', () => {
    run(['evidence', 'init', '--change', 'c3', '--tier', 'low']);
    writeFileSync(join(dir, 'in.txt'), 'hello');
    expect(run(['evidence', 'write', '--change', 'c3', '--name', 'a.txt', '--from', 'in.txt']).code).toBe(0);
    expect(readFileSync(ev('c3', 'a.txt'), 'utf8')).toBe('hello');
    expect(run(['evidence', 'write', '--change', 'c3', '--name', '../escape.txt'], { input: 'x' }).code).toBe(1);
    expect(existsSync(ev('c3', '../escape.txt'))).toBe(false);
  });
  it('--evidence-dir is honoured', () => {
    run(['evidence', 'init', '--change', 'c4', '--tier', 'low', '--evidence-dir', 'out']);
    expect(existsSync(join(dir, 'out', 'c4', 'meta.json'))).toBe(true);
  });
});

describe('checkpoint', () => {
  it('record/check round trip incl. advisor error then fallback', () => {
    run(['evidence', 'init', '--change', 'k', '--tier', 'medium']);
    let r = run(['checkpoint', 'check', '--change', 'k', '--before', 'plan']);
    expect(r.code).toBe(1);
    expect(r.err.trim()).toBe('checkpoint:pre-design');
    // error-only record leaves it missing
    r = run(['checkpoint', 'record', '--change', 'k', '--id', 'pre-design', '--source', 'advisor', '--advisor-error', 'timeout']);
    expect(r.code).toBe(0);
    expect(run(['checkpoint', 'check', '--change', 'k', '--before', 'plan']).code).toBe(1);
    expect(run(['checkpoint', 'record', '--change', 'k', '--id', 'pre-design', '--source', 'reviewer-subagent', '--summary', 'fine']).code).toBe(0);
    expect(run(['checkpoint', 'check', '--change', 'k', '--before', 'plan']).code).toBe(0);
    r = run(['checkpoint', 'check', '--change', 'k', '--before', 'build']);
    expect(r.code).toBe(1);
    expect(r.err.trim()).toBe('checkpoint:post-plan');
    expect(run(['checkpoint', 'check', '--change', 'k', '--before', 'nope']).code).toBe(2);
  });
  it('summary is scrubbed with env secrets', () => {
    run(['evidence', 'init', '--change', 'k2', '--tier', 'low']);
    run(['checkpoint', 'record', '--change', 'k2', '--id', 'pre-design', '--source', 'advisor', '--summary', 'used hunter2-value-xyz'], { env: { MY_API_SECRET: 'hunter2-value-xyz' } });
    expect(readFileSync(ev('k2', 'checkpoints.json'), 'utf8')).not.toContain('hunter2');
  });
  it('rejects bad id, source, empty or misplaced advisor-error', () => {
    run(['evidence', 'init', '--change', 'k3', '--tier', 'low']);
    const base = ['checkpoint', 'record', '--change', 'k3', '--summary', 's'];
    expect(run([...base, '--id', 'bad', '--source', 'advisor']).code).toBe(2);
    expect(run([...base, '--id', 'stuck', '--source', 'human']).code).toBe(2);
    expect(run([...base, '--id', 'stuck', '--source', 'advisor', '--advisor-error', '']).code).toBe(2);
    expect(run([...base, '--id', 'stuck', '--source', 'reviewer-subagent', '--advisor-error', 'x']).code).toBe(2);
    expect(run(['checkpoint', 'record', '--change', 'k3', '--id', 'stuck', '--source', 'advisor']).code).toBe(2);
  });
});

describe('deploy', () => {
  it('refuses when evidence incomplete and does not run the command', () => {
    setDeploy('touch marker');
    run(['evidence', 'init', '--change', 'd1', '--tier', 'low']);
    const r = run(['deploy', '--change', 'd1'], { env: { ZFORGE_DEPLOY_ALLOWED: '1' } });
    expect(r.code).toBe(1);
    expect(existsSync(join(dir, 'marker'))).toBe(false);
    expect(existsSync(ev('d1', 'deploy.json'))).toBe(false);
  });
  it('refuses when pre-deploy checkpoint missing', () => {
    setDeploy('touch marker');
    fillEvidence('d2', 'low');
    ckpt('d2', 'pre-design');
    ckpt('d2', 'pre-done');
    expect(run(['evidence', 'verify', '--change', 'd2', '--exclude', 'deploy.json']).code).toBe(0);
    const r = run(['deploy', '--change', 'd2'], { env: { ZFORGE_DEPLOY_ALLOWED: '1' } });
    expect(r.code).toBe(1);
    expect(r.err).toContain('checkpoint:pre-deploy');
    expect(existsSync(join(dir, 'marker'))).toBe(false);
  });
  it('runs and writes deploy.json when complete; full verify then passes', () => {
    setDeploy('touch marker');
    fillEvidence('d3', 'low');
    for (const c of ['pre-design', 'pre-done', 'pre-deploy']) ckpt('d3', c);
    // low tier gates default ['spec'], so deploy.json is not required by verify
    const r = run(['deploy', '--change', 'd3', '--environment', 'prod'], { env: { ZFORGE_DEPLOY_ALLOWED: '1' } });
    expect(r.code).toBe(0);
    expect(existsSync(join(dir, 'marker'))).toBe(true);
    expect(JSON.parse(readFileSync(ev('d3', 'deploy.json'), 'utf8')).success).toBe(true);
  });
  it('exit 1 when the command fails and deploy.json records failure', () => {
    setDeploy('exit 3');
    fillEvidence('d4', 'low');
    for (const c of ['pre-design', 'pre-done', 'pre-deploy']) ckpt('d4', c);
    const r = run(['deploy', '--change', 'd4'], { env: { ZFORGE_DEPLOY_ALLOWED: '1' } });
    expect(r.code).toBe(1);
    expect(JSON.parse(readFileSync(ev('d4', 'deploy.json'), 'utf8')).exitCode).toBe(3);
  });  it('W3 I-1: --check-only runs the checks without the command; --checked writes deploy.json into --evidence-dir and reads no evidence', () => {
    setDeploy('touch marker');
    run(['evidence', 'init', '--change', 'd5', '--tier', 'low']);
    const env = { ZFORGE_DEPLOY_ALLOWED: '1' };
    expect(run(['deploy', '--change', 'd5', '--check-only'], { env }).code).toBe(1);
    fillEvidence('d6', 'low');
    for (const c of ['pre-design', 'pre-done', 'pre-deploy']) ckpt('d6', c);
    const ok = run(['deploy', '--change', 'd6', '--check-only'], { env });
    expect(ok.code, ok.err).toBe(0);
    expect(existsSync(join(dir, 'marker'))).toBe(false);
    expect(existsSync(ev('d6', 'deploy.json'))).toBe(false);
    const out = join(dir, 'out');
    mkdirSync(join(out, 'd6'), { recursive: true });
    writeFileSync(join(out, 'd6', 'meta.json'), '{"tier":"low"}');
    const r = run(['deploy', '--change', 'd6', '--checked', '--evidence-dir', out], { env });
    expect(r.code, r.err).toBe(0);
    expect(existsSync(join(dir, 'marker'))).toBe(true);
    expect(JSON.parse(readFileSync(join(out, 'd6', 'deploy.json'), 'utf8')).success).toBe(true);
    expect(run(['deploy', '--change', 'd6', '--checked', '--check-only'], { env }).code).toBe(2);
    expect(run(['deploy', '--change', 'd6', '--check-only'], { env: {} }).code).toBe(1);
  });
});

describe('evidence init without a CI agent', () => {
  it('records harness: null and auth: null', () => {
    const y = readFileSync(join(dir, 'zforge.yaml'), 'utf8').replace('harness: claude-code', 'agents: []\nlocalHarnesses: [claude-code]');
    writeFileSync(join(dir, 'zforge.yaml'), y);
    expect(run(['evidence', 'init', '--change', 'l1', '--tier', 'low']).code).toBe(0);
    expect(JSON.parse(readFileSync(ev('l1', 'meta.json'), 'utf8'))).toMatchObject({ harness: null, auth: null, tier: 'low' });
  });
});

describe('profile add', () => {
  it('prints the two lines for zforge.yaml', () => {
    const target = mkdtempSync(join(tmpdir(), 'zforge-profile-'));
    const r = run(['profile', 'add', 'local-only', '--target', target]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/profile: local-only\n.*profileSha256: [0-9a-f]{64}/s);
    expect(r.out).toContain('then re-run the install');
    expect(existsSync(join(target, 'zforge-packs/profiles/local-only.yaml'))).toBe(true);
    expect(run(['profile', 'add', 'nope', '--target', target]).code).not.toBe(0);
    rmSync(target, { recursive: true, force: true });
  });
});

describe('validate-config: model', () => {
  it('warns, and passes, when model reaches both copilot in CI and claude-code locally', () => {
    const yaml = readFileSync(FIXTURE, 'utf8').replace('harness: claude-code\n', 'harness: copilot\nharnessVersion: "1.2.3"\nlocalHarnesses: [claude-code]\nmodel: claude-sonnet-5-6\n');
    writeFileSync(join(dir, 'zforge.yaml'), yaml);
    const r = run(['validate-config']);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain('warning: model: claude-sonnet-5-6 goes to copilot in CI and to claude-code in local runs');
  });
});

describe('ZFORGE_ROAD in the trusted commands', () => {
  const check = (road: string | undefined) => {
    const env: Record<string, string> = road === undefined ? {} : { ZFORGE_ROAD: road };
    return run(['evidence', 'verify', '--change', 'rd'], { env }).err + run(['checkpoint', 'check', '--change', 'rd', '--before', 'done'], { env }).err;
  };
  it('short and full waive what the road does not ask for; anything else is normal', () => {
    expect(run(['evidence', 'init', '--change', 'rd', '--tier', 'medium']).code).toBe(0);
    const normal = check(undefined);
    for (const x of ['plan.md', 'review.md', 'security.md', 'checkpoint:post-plan', 'checkpoint:pre-done']) expect(normal).toContain(x);
    expect(check('over')).toBe(normal);
    const short = check('short');
    for (const x of ['plan.md', 'review.md', 'security.md', 'post-plan', 'pre-done']) expect(short).not.toContain(x);
    expect(short).toContain('checkpoint:pre-design');
    const full = check('full');
    expect(full).toContain('review.md');
    expect(full).not.toContain('plan.md');
    expect(full).not.toContain('post-plan');
  });
});

describe('/zforge fix at the stop (ZFORGE_ROAD=over)', () => {
  const env = (stage: string | undefined) => ({ env: { ZFORGE_ROAD: 'over', ...(stage === undefined ? {} : { ZFORGE_STAGE: stage }) } });
  const check = (before: string, stage: string | undefined) => run(['checkpoint', 'check', '--change', 'ov', '--before', before], env(stage));
  it('asks the builder for the checkpoints of the short road before it builds, and for nothing less elsewhere', () => {
    expect(run(['evidence', 'init', '--change', 'ov', '--tier', 'medium']).code).toBe(0);
    expect(run(['checkpoint', 'record', '--change', 'ov', '--id', 'pre-design', '--source', 'reviewer-subagent', '--summary', 's']).code).toBe(0);
    const fix = check('build', 'ai-fix');
    expect(fix.code, fix.err).toBe(0);
    for (const stage of [undefined, 'build', 'verify']) expect(check('build', stage).err, stage).toContain('checkpoint:post-plan');
    for (const before of ['done', 'deploy']) {
      const err = check(before, 'ai-fix').err;
      for (const x of ['post-plan', 'pre-done']) expect(err, before).toContain(`checkpoint:${x}`);
    }
    const verify = run(['evidence', 'verify', '--change', 'ov'], env('ai-fix')).err;
    for (const x of ['plan.md', 'review.md', 'security.md', 'checkpoint:post-plan', 'checkpoint:pre-done']) expect(verify).toContain(x);
    expect(run(['checkpoint', 'small-deploy', '--change', 'ov', '--code', 'c'.repeat(64)], env('ai-fix')).err).toContain('short road');
  });
});

describe('checkpoint small-deploy', () => {
  const CODE = 'c'.repeat(64);
  const short = { env: { ZFORGE_ROAD: 'short' } };
  const small = (opts?: { env: Record<string, string> }, code = CODE) => run(['checkpoint', 'small-deploy', '--change', 'sd', '--code', code], opts);
  const stuck = () => run(['checkpoint', 'record', '--change', 'sd', '--id', 'stuck', '--source', 'reviewer-subagent', '--summary', 's', '--verdict', 'stop']);
  const init = () => {
    expect(run(['evidence', 'init', '--change', 'sd', '--tier', 'medium']).code).toBe(0);
    expect(run(['checkpoint', 'record', '--change', 'sd', '--id', 'pre-design', '--source', 'reviewer-subagent', '--summary', 's']).code).toBe(0);
  };
  it('writes the record that the deploy on the short road asks for', () => {
    init();
    expect(run(['checkpoint', 'check', '--change', 'sd', '--before', 'deploy'], short).err).toContain('checkpoint:pre-deploy');
    expect(small(short).code).toBe(0);
    expect(run(['checkpoint', 'check', '--change', 'sd', '--before', 'deploy'], short).code).toBe(0);
  });
  it.each([undefined, 'full', 'over', 'normal'])('is refused when ZFORGE_ROAD is %s', (road) => {
    init();
    const r = small(road === undefined ? undefined : { env: { ZFORGE_ROAD: road } });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('short road');
  });
  it('wants a CODE SIG', () => {
    init();
    expect(small(short, 'abc').code).toBe(2);
  });
  it('checkpoint record refuses the source zforge', () => {
    init();
    expect(run(['checkpoint', 'record', '--change', 'sd', '--id', 'pre-deploy', '--source', 'zforge', '--summary', 's']).code).toBe(2);
  });
  it('is not a command an agent may run', () => {
    expect(AGENT_CLI_SUBCOMMANDS).not.toContain('checkpoint small-deploy');
  });
  it('a STOP about the code holds back finished code on short, in check and in stops', () => {
    init();
    expect(stuck().code).toBe(0);
    for (const before of ['done', 'deploy']) expect(run(['checkpoint', 'check', '--change', 'sd', '--before', before], short).err).toContain('checkpoint:stuck');
    expect(run(['checkpoint', 'stops', '--change', 'sd', '--code', CODE, '--before', 'done'], short).code).toBe(3);
    expect(run(['checkpoint', 'stops', '--change', 'sd', '--code', CODE, '--before', 'build'], short).code).toBe(0);
  });
  it('a STOP at post-plan holds back finished code on short', () => {
    init();
    expect(run(['checkpoint', 'record', '--change', 'sd', '--id', 'post-plan', '--source', 'reviewer-subagent', '--summary', 's', '--verdict', 'stop']).code).toBe(0);
    expect(run(['checkpoint', 'check', '--change', 'sd', '--before', 'done'], short).err).toContain('checkpoint:post-plan');
    expect(run(['checkpoint', 'stops', '--change', 'sd', '--code', CODE, '--before', 'done'], short).code).toBe(3);
  });
});

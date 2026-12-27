import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { postGate, GATE_KINDS, type GateInput } from '../src/github/gate.js';
import type { CiCheck, CiState } from '../src/checks/state.js';

const fake = (comments: string[] = []) => {
  const posted: string[] = [];
  const all = [...comments];
  return {
    posted,
    gh: {
      issueComments: async () => all.map((body) => ({ login: 'github-actions[bot]', at: '2026-01-01T00:00:00Z', body })),
      comment: async (_pr: number, body: string) => void (posted.push(body), all.push(body)),
      addAssignees: async () => undefined,
      requestReviewers: async () => undefined,
      prAuthor: async () => 'someone',
    },
  };
};
const code = 'c'.repeat(64);
const check = (name: string, result: CiCheck['result'], conclusion: string = result): CiCheck => ({ name, result, conclusion });
const input = (state: CiState, checks: CiCheck[], extra: Partial<NonNullable<GateInput['ci']>> = {}): GateInput => ({
  kind: 'ci', pr: 4, requesters: ['amy'], code, ci: { state, checks, rounds: 0, waitMinutes: 10, local: false, ...extra },
});

describe('gate --kind ci: the await-ci comments', () => {
  it('ci is a gate kind', () => expect(GATE_KINDS).toContain('ci'));

  it('not-started: says what to do, names the required checks, once per code and case', async () => {
    const f = fake();
    expect(await postGate(f.gh, input('missing', [check('build', 'missing'), check('lint', 'pass')]))).toBe('posted');
    expect(f.posted[0]!.split('\n')[0]).toBe(`<!-- zforge:await-ci ${code} not-started -->`);
    expect(f.posted[0]).toContain('build');
    expect(f.posted[0]).toContain('Push an empty commit');
    expect(f.posted[0]).toContain('A check whose workflow runs only for certain paths never starts when the change touches none of them: leave such a check out of `ci.requiredChecks`.');
    expect(f.posted[0]).toContain('/zforge');
    expect(f.posted[0]!.endsWith('cc @amy')).toBe(true);
    expect(await postGate(f.gh, input('missing', [check('build', 'missing')]))).toBe('skipped');
    expect(f.posted).toHaveLength(1);
  });

  it('running: after the wait, names the minutes', async () => {
    const f = fake();
    await postGate(f.gh, input('pending', [check('build', 'pending', 'in_progress')], { waitMinutes: 7 }));
    expect(f.posted[0]).toContain(`zforge:await-ci ${code} running -->`);
    expect(f.posted[0]).toContain('> **Your turn: comment `/zforge` when the checks below have finished.**\n\nThe required checks build have not finished (zforge\'s run waits at most 7 minutes for them).');
  });

  it('fix-n: the round about to start, the failed checks, posted once per round', async () => {
    const f = fake();
    await postGate(f.gh, input('failed', [check('build', 'fail', 'failure')], { rounds: 0 }));
    expect(f.posted[0]).toContain(`zforge:await-ci ${code} fix-1 -->`);
    expect(f.posted[0]).toContain('build: failure');
    expect(f.posted[0]).toContain('round 1 of 2');
    expect(await postGate(f.gh, input('failed', [check('build', 'fail', 'failure')], { rounds: 1 }))).toBe('posted');
    expect(f.posted[1]).toContain('fix-2 -->');
    expect(f.posted[1]).toContain('round 2 of 2');
  });

  it('failed: after two rounds, and in local mode, a person decides', async () => {
    for (const extra of [{ rounds: 2 }, { rounds: 0, local: true }]) {
      const f = fake();
      await postGate(f.gh, input('failed', [check('build', 'fail', 'failure')], extra));
      expect(f.posted[0]).toContain(`zforge:await-ci ${code} failed -->`);
      expect(f.posted[0]).toContain('/zforge fix');
      expect(f.posted[0]).toContain('will not try again by itself');
      expect(f.posted[0]).toContain('Zforge-*');
    }
  });

  it('unreadable: asks for ci.requiredChecks and does not say to re-run the install', async () => {
    const f = fake();
    await postGate(f.gh, input('unknown', []));
    expect(f.posted[0]).toContain(`zforge:await-ci ${code} unreadable -->`);
    expect(f.posted[0]).toContain('ci.requiredChecks');
    expect(f.posted[0]).not.toMatch(/install/i);
  });

  it('no-commits: no commit carries the verified code, so no check can count; not the "set ci.requiredChecks" text', async () => {
    const f = fake();
    await postGate(f.gh, input('unknown', [], { noCommits: true }));
    expect(f.posted[0]).toContain(`zforge:await-ci ${code} no-commits -->`);
    expect(f.posted[0]).toContain('No commit of this pull request carries the verified code');
    expect(f.posted[0]).toContain('comment `/zforge`');
    expect(f.posted[0]).not.toContain('requiredChecks');
    expect(f.posted[0]).not.toContain('could not be read');
  });

  it('fix-later: too little job time, the next run fixes, no round is spent', async () => {
    const f = fake();
    await postGate(f.gh, input('failed', [check('build', 'fail', 'failure')], { rounds: 0, noTime: true }));
    expect(f.posted[0]).toContain(`zforge:await-ci ${code} fix-later -->`);
    expect(f.posted[0]).toContain('next run');
    expect(f.posted[0]).toContain('/zforge');
    expect(f.posted[0]).not.toContain('The builder gets');
  });

  it('green on the re-read posts nothing', async () => {
    const f = fake();
    expect(await postGate(f.gh, input('green', [check('build', 'pass')]))).toBe('skipped');
    expect(f.posted).toEqual([]);
  });

  it('a check name with a marker, a mention or a link is inert', async () => {
    const f = fake();
    await postGate(f.gh, input('failed', [check('x <!-- zforge:spec-ready T --> @alice [a](http://e.x)', 'fail', 'failure')], { local: true }));
    expect(f.posted[0]).not.toContain('<!-- zforge:spec-ready');
    expect(f.posted[0]).not.toContain('@alice');
    expect(f.posted[0]!.match(/<!--/g)).toHaveLength(1);
  });
});

describe('zforge gate --kind ci (CLI, stub gh)', () => {
  const CLI = resolve('src/cli.ts');
  const dir = mkdtempSync(join(tmpdir(), 'gate-ci-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const sha = 'a'.repeat(40);
  function stub(checkRuns: unknown[]): { PATH: string; log: string } {
    const d = mkdtempSync(join(dir, 'bin-'));
    const log = join(d, 'log');
    writeFileSync(join(d, 'runs.json'), JSON.stringify([{ check_runs: checkRuns }]));
    writeFileSync(join(d, 'gh'), `#!/usr/bin/env node
const fs = require('fs'); const k = process.argv.slice(2).join(' ');
fs.appendFileSync(${JSON.stringify(log)}, k + '\\n');
if (k.includes('/issues/4/comments')) { process.stdout.write('[[]]'); process.exit(0); }
if (k.includes('check-runs?')) { process.stdout.write(fs.readFileSync(${JSON.stringify(join(d, 'runs.json'))}, 'utf8')); process.exit(0); }
if (k.includes('/status')) { process.stdout.write('{"statuses":[]}'); process.exit(0); }
process.exit(0);
`);
    chmodSync(join(d, 'gh'), 0o755);
    return { PATH: `${d}:${process.env['PATH']}`, log };
  }
  const cfg = join(dir, 'zforge.yaml');
  const raw = parse(readFileSync(resolve('test/fixtures/zforge.valid.yaml'), 'utf8')) as Record<string, unknown>;
  writeFileSync(cfg, stringify({ ...raw, ci: { enabled: true, requiredChecks: ['build'], waitMinutes: 3 } }));
  const gate = (PATH: string, extra: string[]) =>
    spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), CLI, 'gate', '--kind', 'ci', '--repo', 'o/r', '--pr', '4', '--code', code, '--commits', sha, '--config', cfg, ...extra], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH } });

  it('reads the checks itself: a failed check posts the fix-1 comment; green posts nothing', () => {
    const failed = stub([{ id: 1, name: 'build', status: 'completed', conclusion: 'failure', completed_at: '2026-12-20T10:00:00Z' }]);
    const r = gate(failed.PATH, ['--rounds', '0', '--waited', 'yes']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('ci: posted');
    expect(readFileSync(failed.log, 'utf8')).toContain(`zforge:await-ci ${code} fix-1 -->`);
    const green = stub([{ id: 1, name: 'build', status: 'completed', conclusion: 'success', completed_at: '2026-12-20T10:00:00Z' }]);
    const g = gate(green.PATH, ['--rounds', '0', '--waited', 'yes']);
    expect(g.stdout).toContain('ci: skipped');
    expect(readFileSync(green.log, 'utf8')).not.toContain('--body');
  });
});

describe('zforge gate --kind ci with no commits (CLI)', () => {
  it('posts the no-commits case, not unreadable', () => {
    const d = mkdtempSync(join(tmpdir(), 'gate-ci-nc-'));
    try {
      const log = join(d, 'log');
      writeFileSync(join(d, 'gh'), `#!/usr/bin/env node
const fs = require('fs'); const k = process.argv.slice(2).join(' ');
fs.appendFileSync(${JSON.stringify(log)}, k + '\\n');
if (k.includes('/issues/4/comments') && !k.includes('--body')) { process.stdout.write('[[]]'); process.exit(0); }
process.exit(0);
`);
      chmodSync(join(d, 'gh'), 0o755);
      const cfg = join(d, 'zforge.yaml');
      const raw = parse(readFileSync(resolve('test/fixtures/zforge.valid.yaml'), 'utf8')) as Record<string, unknown>;
      writeFileSync(cfg, stringify({ ...raw, ci: { enabled: true, requiredChecks: ['build'] } }));
      const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('src/cli.ts'), 'gate', '--kind', 'ci', '--repo', 'o/r', '--pr', '4', '--code', code, '--config', cfg], { cwd: d, encoding: 'utf8', env: { ...process.env, PATH: `${d}:${process.env['PATH']}` } });
      expect(r.status, r.stderr).toBe(0);
      const posted = readFileSync(log, 'utf8');
      expect(posted).toContain(`zforge:await-ci ${code} no-commits -->`);
      expect(posted).not.toContain('unreadable');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('validate-config --ci-wait-minutes', () => {
  it('prints ci.waitMinutes from the given config (read at run time, not rendered)', () => {
    const d = mkdtempSync(join(tmpdir(), 'ci-wait-'));
    try {
      const raw = parse(readFileSync(resolve('test/fixtures/zforge.valid.yaml'), 'utf8')) as Record<string, unknown>;
      writeFileSync(join(d, 'a.yaml'), stringify({ ...raw, ci: { enabled: true, requiredChecks: ['build'], waitMinutes: 7 } }));
      writeFileSync(join(d, 'b.yaml'), stringify(raw));
      const run = (f: string) => spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('src/cli.ts'), 'validate-config', '--ci-wait-minutes', '--config', join(d, f)], { encoding: 'utf8' });
      expect(run('a.yaml').stdout.trim()).toBe('7');
      expect(run('b.yaml').stdout.trim()).toBe('10');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

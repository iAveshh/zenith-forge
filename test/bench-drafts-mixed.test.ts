// The guard of the draft test: one pull request must not change what the agents are told and what measures it.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { mixed } from './bench/drafts/mixed.mjs';

const MESSAGE = "This change alters the agents' instructions and the draft test that measures them. Put them into two pull requests.";
const SKILL = 'core/skills/zforge-plan/SKILL.md';
const MEASURING = [
  'test/bench/drafts/judge.ts', 'test/bench/drafts/mixed.mjs', 'test/bench/trial.ts', 'test/bench/budget.ts', 'test/bench/claude-wrapper.mjs', 'test/bench-drafts-judge.test.ts',
];

describe('mixed', () => {
  it('refuses instructions together with anything that measures them', () => {
    for (const f of MEASURING) expect(mixed(['README.md', SKILL, f]), f).toBe(MESSAGE);
  });
  it('passes each half alone', () => {
    expect(mixed([SKILL, 'core/skills/zforge-intake/SKILL.md', 'docs/x.md'])).toBeNull();
    expect(mixed([...MEASURING, 'core/agents/reviewer.md'])).toBeNull();
    expect(mixed([])).toBeNull();
  });
  it("passes instructions with the reviewer's own bench, which does not measure drafts", () => {
    expect(mixed([SKILL, 'test/bench/review/run-case.ts', 'test/bench-review-run.test.ts'])).toBeNull();
  });
});

interface Step { run?: string; if?: string; shell?: string }

describe('.github/workflows/ci.yml calls the guard', () => {
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as { jobs: Record<string, { steps: Step[] }> };
  const step = ci.jobs['changes']!.steps.find((s) => s.run?.includes('test/bench/drafts/mixed.mjs'))!;

  /** Runs the step in a repository whose HEAD^1 is the base, as in GitHub's merge checkout. */
  function inRepo(change: (git: (...a: string[]) => void, write: (f: string, text: string) => void) => void): { status: number | null; stderr: string } {
    const d = mkdtempSync(join(tmpdir(), 'drafts-mixed-'));
    const git = (...a: string[]): void => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: d, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
    };
    const write = (f: string, text: string): void => {
      mkdirSync(join(d, dirname(f)), { recursive: true });
      writeFileSync(join(d, f), text);
    };
    git('init', '-q', '-b', 'main');
    write(SKILL, 'a long enough instruction so that a move of it is seen as a rename\n');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    change(git, write);
    git('add', '-A');
    git('commit', '-q', '-m', 'change');
    mkdirSync(join(d, 'test/bench/drafts'), { recursive: true });
    copyFileSync(resolve('test/bench/drafts/mixed.mjs'), join(d, 'test/bench/drafts/mixed.mjs'));
    // As GitHub runs a step with `shell: bash`.
    return spawnSync('bash', ['-eo', 'pipefail', '-c', step.run!], { cwd: d, encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '' } });
  }

  it('for pull requests only, and with a failing git diff seen', () => {
    expect(step.if).toBe("github.event_name == 'pull_request'");
    expect(step.shell).toBe('bash');
  });
  it('fails on a mix, with the message', () => {
    const r = inRepo((_git, write) => { write(SKILL, 'changed'); write('test/bench/drafts/judge.ts', 'changed'); });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(MESSAGE);
  });
  it('sees an instruction that was moved among the measuring files (no rename detection)', () => {
    const r = inRepo((git, write) => { write('test/bench/drafts/x', ''); git('mv', SKILL, 'test/bench/drafts/moved.md'); });
    // With rename detection git would name only the new path, and the removed instruction would not be seen.
    expect(r.status).toBe(1);
  });
  it('sees a file whose name git would quote', () => {
    const r = inRepo((_git, write) => { write('core/skills/zforge-plan/é.md', 'x'); write('test/bench/trial.ts', 'x'); });
    expect(r.status).toBe(1);
  });
  it('passes instructions alone', () => {
    expect(inRepo((_git, write) => { write(SKILL, 'changed'); }).status).toBe(0);
  });
});

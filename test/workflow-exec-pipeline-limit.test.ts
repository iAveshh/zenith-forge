// A run that stops at the licence's usage limit, executed: the rendered workflow, the real CLI and a stub claude that
// prints the result Claude Code gives at the limit (docs/superpowers/specs/2026-12-24-usage-limit-stops-design.md).
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { usePipelineBundle, COMMENT, ISSUE, LABELED, comments, pipeline, sh, toVerified } from './helpers/workflow-exec-pipeline.js';
import type { Obj, Pipe } from './helpers/workflow-exec-pipeline.js';
import { signed, unsigned } from '../src/github/signature.js';

usePipelineBundle();

const git = (p: Pipe, args: string): string => sh(p.dir, `git --git-dir="${p.origin}" ${args}`);
const messages = (p: Pipe): string => git(p, 'log --format=%B main..refs/heads/zforge/issue-1');
const all = (p: Pipe): string[] => [...comments(p), ...((p.gh()['issueComments'] ?? []) as string[])];
const paused = (p: Pipe): string[] => all(p).filter((c) => c.includes('<!-- zforge:usage-limit '));
const failedComments = (p: Pipe): string[] => all(p).filter((c) => c.includes('zforge stopped: the run failed while'));
const stagesRun = (p: Pipe): string[] => readFileSync(p.log, 'utf8').split('\n').filter((l) => l.startsWith('claude stage=')).map((l) => l.slice(13));
const limitAt = (stage: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ AGENT_LIMIT_AT: stage, ...extra });
const newestVerification = (p: Pipe): string => /^Zforge-Verified-Code: (\S+)$/m.exec(git(p, "log -1 --format=%B --grep='^Zforge-Verified-Code: ' refs/heads/zforge/issue-1"))?.[1] ?? '';

describe('a run stopped by the usage limit', { timeout: 600_000 }, () => {
  it('build: one comment that says when to go on, no "run failed", and the next run builds', () => {
    const p = pipeline('limit-build');
    const j = toVerified(p, limitAt('build'));
    expect(j.rc, j.out).not.toBe(0);
    expect(j.out).toContain('::error::the Claude account reached its 5-hour limit, which resets at 3:20am (UTC).');
    expect(paused(p)).toHaveLength(1);
    expect(paused(p)[0]).toContain('**zforge stopped: the Claude account reached its 5-hour limit.**');
    expect(paused(p)[0]).toContain('The limit resets at 3:20am (UTC). After that, comment `/zforge`');
    expect(failedComments(p)).toEqual([]);
    const next = p.job('run', COMMENT);
    expect(next.rc, next.out).toBe(0);
    expect(next.out).toContain('stage build');
    expect(next.out).toContain('stage verify');
    expect(paused(p)).toHaveLength(1);
  });

  it('draft-spec, before the pull request: the comment is on the ticket and names the label', () => {
    const p = pipeline('limit-spec');
    const j = p.job('run', ISSUE, limitAt('draft-spec'));
    expect(j.rc, j.out).not.toBe(0);
    expect(p.gh()['pr']).toBeFalsy();
    expect(p.gh()['issueComments']).toEqual([expect.stringMatching(/^<!-- zforge:stopped -->\n<!-- zforge:usage-limit [0-9]+ -->\n<img [^\n]*\*\*zforge\*\*\n\n\*\*zforge stopped: the Claude/)]);
    expect((p.gh()['issueComments'] as string[])[0]).toContain('remove the label `zforge` from this ticket and add it again');
  });

  it('verify, stopped after its evidence was written and the tests passed: nothing is recorded as verified', () => {
    const p = pipeline('limit-verify');
    const j = toVerified(p, limitAt('verify', { AGENT_LIMIT_LATE: '1' }));
    expect(j.rc, j.out).not.toBe(0);
    expect(p.remoteFile('zforge-evidence/issue-1/review.md')).toContain('reviewed');
    expect(p.remoteFile('zforge-evidence/issue-1/test-result.json')).toMatch(/"exitCode": ?0/);
    expect(newestVerification(p)).toBe('none');
    expect(paused(p)).toHaveLength(1);
    expect(all(p).filter((c) => c.includes('not recorded') || c.includes('discarded'))).toEqual([]);
    const next = p.job('run', COMMENT);
    expect(next.rc, next.out).toBe(0);
    expect(next.out).toContain('stage verify');
    expect(newestVerification(p)).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ['failed trusted tests', 'AGENT_BREAK_TESTS', 'the trusted tests failed'],
    ['a forged Zforge-Verified-Code line', 'AGENT_FORGE_TRAILER', 'a commit pushed during the run carries a `Zforge-Verified-Code` line'],
  ])('verify stopped with %s: that reason is still a comment on the pull request', (_name, knob, why) => {
    const p = pipeline(`limit-reason-${knob}`);
    const j = toVerified(p, limitAt('verify', { AGENT_LIMIT_LATE: '1', [knob]: '1' }));
    expect(j.rc, j.out).not.toBe(0);
    expect(comments(p).filter((c) => unsigned(c).startsWith('**Not marked as verified yet.**'))).toEqual([expect.stringContaining(why)]);
    expect(paused(p)).toHaveLength(1);
    expect(paused(p)[0]).toContain('The limit is what stopped it, not this change.');
  });

  it('a verify run that fails for another reason records no verification either', () => {
    const p = pipeline('limit-verify-fail');
    const j = toVerified(p, { AGENT_EXIT_FAIL_AT: 'verify' });
    expect(j.rc, j.out).not.toBe(0);
    expect(newestVerification(p)).toBe('none');
    expect(paused(p)).toEqual([]);
    expect(comments(p)).toContainEqual(signed('**Not marked as verified yet.**\n\nThe verification was not recorded: the verify agent run did not finish.'));
    expect(failedComments(p)).toHaveLength(1);
    const next = p.job('run', COMMENT);
    expect(next.out).toContain('stage verify');
  });

  it('the deploy job: the same comment', () => {
    const p = pipeline('limit-deploy');
    expect(toVerified(p).stage).toBe('deploy');
    const d = p.job('deploy', LABELED, limitAt('deploy'));
    expect(d.rc, d.out).not.toBe(0);
    expect(paused(p)).toHaveLength(1);
    expect(paused(p)[0]).toContain("It paused at zforge's step `deploy`.");
    expect(failedComments(p)).toEqual([]);
  });

  const run = (name: string, conclusion: string): Obj => ({ kind: 'run', name, status: 'completed', conclusion, at: '2026-12-20T10:00:00Z', id: 7 });
  const fast = (r: string): string => r.replace('CI_POLL=45', 'CI_POLL=1').replace('ci_wait_checks "$CI_LEFT" "$CI_GRACE"', 'ci_wait_checks 2 2');
  const claims = (p: Pipe): number => git(p, "log --format=%H main..refs/heads/zforge/issue-1 --grep='^Zforge-Ci-Fix: '").split('\n').filter(Boolean).length;

  it('a CI fix round that stops is not counted: the next run fixes, and two real rounds are still there', () => {
    const p = pipeline('limit-cifix', { ci: { requiredChecks: ['build'] } });
    p.setGh((s) => { s.checks = { tip: [run('build', 'failure')] }; });
    expect(p.job('run', ISSUE).rc).toBe(0);
    p.approve('spec');
    expect(p.job('run', LABELED).rc).toBe(0);
    p.approve('plan');
    const j = p.job('run', LABELED, limitAt('ai-fix'), fast);
    expect(j.rc, j.out).not.toBe(0);
    expect(claims(p)).toBe(1);
    const claim = git(p, "log -1 --format=%H --grep='^Zforge-Ci-Fix: ' refs/heads/zforge/issue-1");
    expect(messages(p)).toContain(`zforge: usage limit for issue-1\n\nZforge-Usage-Limit: ci-fix ${claim}`);
    expect(paused(p)).toHaveLength(1);
    expect(paused(p)[0]).toContain("It paused at zforge's step `ai-fix`.");
    const next = p.job('run', COMMENT, { AGENT_FIX_CODE: '1' }, fast);
    expect(next.rc, next.out).toBe(0);
    expect(claims(p)).toBe(3);
    expect(readdirSync(p.dir).filter((f) => f.startsWith('log.aifix-'))).toHaveLength(2);
    expect(next.out).toContain('stage await-ci');
    expect(comments(p).filter((c) => c.includes('<!-- zforge:await-ci ')).at(-1)).toContain('/zforge fix');
  });

  it('/zforge revise stopped twice is still pending: a plain /zforge redrafts with the first text', () => {
    const p = pipeline('limit-revise');
    expect(p.job('run', ISSUE).rc).toBe(0);
    const at = new Date().toISOString();
    p.setGh((s) => {
      s.commentLog = s.commentLog || [];
      s.commentLog.push({ id: 1000, body: '/zforge revise make the spec shorter', user: { login: 'alice', type: 'User' }, created_at: at, updated_at: at });
      s.commandBody = '/zforge revise make the spec shorter';
    });
    for (let n = 0; n < 2; n++) {
      const j = p.job('run', COMMENT, limitAt('draft-spec'));
      expect(j.rc, j.out).not.toBe(0);
      expect(j.out).toContain('answering /zforge revise-spec (comment 1000)');
      p.setGh((s) => { s.commandBody = '/zforge'; });
    }
    expect(all(p).filter((c) => c.includes('command-failed'))).toEqual([]);
    const again = p.job('run', COMMENT);
    expect(again.rc, again.out).toBe(0);
    expect(again.out).toContain('answering /zforge revise-spec (comment 1000)');
    expect(readFileSync(`${p.log}.feedback`, 'utf8')).toContain('make the spec shorter');
    expect(stagesRun(p).filter((s) => s === 'draft-spec')).toHaveLength(4);
    expect(comments(p).filter((c) => c.includes('<!-- zforge:command-started 1000 -->'))).toHaveLength(1);
    expect(messages(p).match(/^Zforge-Command-Handled: revise-spec 1000$/gm)).toHaveLength(3);
    expect(messages(p).match(/^Zforge-Usage-Limit: command 1000$/gm)).toHaveLength(2);
    // Answered for good: the next run does not redraft again.
    const after = p.job('run', COMMENT);
    expect(after.out).not.toContain('answering /zforge');
  });

  it('an agent commit with a Zforge-Usage-Limit line is refused', () => {
    const p = pipeline('limit-forged');
    const j = toVerified(p, { AGENT_FORGE_LIMIT_AT: 'build' });
    expect(j.rc, j.out).not.toBe(0);
    expect(comments(p).join('\n')).toContain('Zforge-Usage-Limit');
    expect(messages(p)).not.toContain('Zforge-Usage-Limit: command 5');
  });
});

describe('a failed agent run says why on the change', { timeout: 600_000 }, () => {
  const MAX: NodeJS.ProcessEnv = { ERROR_FIXTURE: resolve('test/fixtures/claude-run-max-turns.json') };
  const STEPS = 'the agent reached its limit of steps before it finished.**';
  const AGAIN = '> **What to do:** comment `/zforge` to try this step again. If it stops again, open the [run log](';
  const FINE = ' As far as zforge knows, nothing is wrong with the change itself.';
  const one = (p: Pipe): string => {
    expect(failedComments(p)).toHaveLength(1);
    return failedComments(p)[0]!;
  };

  it('step limit on a pull request: a fixed sentence and /zforge, none of the agent\'s text', () => {
    const p = pipeline('why-steps');
    const j = toVerified(p, { AGENT_ERROR_AT: 'verify', ...MAX });
    expect(j.rc, j.out).not.toBe(0);
    expect(unsigned(one(p))).toMatch(/^\*\*zforge stopped: the run failed while verifying the change: /);
    expect(one(p)).toContain(STEPS);
    expect(one(p)).toContain(AGAIN);
    expect(one(p)).toMatch(/Step `verify`, round [0-9]+ of this run\. As far as zforge knows, nothing is wrong with the change itself\./);
    expect(all(p).join('\n')).not.toContain('AGENT-TEXT');
  });

  it('another failure: the same comment as before, plus /zforge', () => {
    const p = pipeline('why-other');
    const j = toVerified(p, { AGENT_ERROR_AT: 'verify' });
    expect(j.rc, j.out).not.toBe(0);
    expect(unsigned(one(p))).toMatch(/^\*\*zforge stopped: the run failed while verifying the change\.\*\*\n\n> \[!WARNING\]\n> \*\*What to do:\*\* comment `\/zforge` to try this step again\. If it stops again, open the \[run log\]\(\S+\/actions\/runs\/[0-9]+\)\.\n\nStep `verify`, round [0-9]+ of this run\.$/);
  });

  it('before the pull request a /zforge comment starts nothing, so the comment names the label', () => {
    const p = pipeline('why-nopr');
    const j = p.job('run', ISSUE, { AGENT_ERROR_AT: 'draft-spec', ...MAX });
    expect(j.rc, j.out).not.toBe(0);
    expect(one(p)).toContain(STEPS);
    expect(one(p)).toContain('> **What to do:** to try this step again, remove the label `zforge` from this issue and add it again.');
    expect(one(p)).toContain(FINE);
    expect(one(p)).not.toContain('comment `/zforge`');
  });

  it('a /zforge command that failed: only its own comment says what to comment', () => {
    const p = pipeline('why-command');
    expect(p.job('run', ISSUE).rc).toBe(0);
    const at = new Date().toISOString();
    p.setGh((s) => {
      s.commentLog = s.commentLog || [];
      s.commentLog.push({ id: 1000, body: '/zforge revise make the spec shorter', user: { login: 'alice', type: 'User' }, created_at: at, updated_at: at });
      s.commandBody = '/zforge revise make the spec shorter';
    });
    const j = p.job('run', COMMENT, { AGENT_ERROR_AT: 'draft-spec', ...MAX });
    expect(j.rc, j.out).not.toBe(0);
    expect(one(p)).toContain(STEPS);
    expect(one(p)).toContain(FINE);
    expect(one(p)).toContain('> **What to do:** open the [run log](');
    expect(one(p)).not.toContain('to try this step again');
    expect(comments(p).filter((c) => c.includes('<!-- zforge:command-failed 1000 -->'))).toHaveLength(1);
  });

  it('step limit with failing tests: nothing says that the change is fine', () => {
    const p = pipeline('why-tests');
    const j = toVerified(p, { AGENT_ERROR_AT: 'verify', AGENT_ERROR_BREAKS: '1', ...MAX });
    expect(j.rc, j.out).not.toBe(0);
    expect(one(p)).toContain(STEPS);
    expect(one(p)).toContain(AGAIN);
    expect(one(p)).not.toContain('nothing is wrong');
  });

  it('stopped by the wall clock: a fixed sentence with the minutes', () => {
    const p = pipeline('why-clock');
    // The run is taken to have lasted as long as the deadline (HARNESS_TIMEOUT).
    const j = toVerified(p, { AGENT_EXIT_AT: 'verify' }, (r) => r.replace('ran=$((SECONDS - began))', 'ran=$HARNESS_TIMEOUT'));
    expect(j.rc, j.out).not.toBe(0);
    expect(one(p)).toContain('the run failed while verifying the change: the agent was stopped after 20 minutes, before it finished.**');
    expect(one(p)).toContain(AGAIN);
  });

  it.each(['124', '137'])('exit %s before the deadline is not called a timeout', (code) => {
    const p = pipeline(`why-early-${code}`);
    const j = toVerified(p, { AGENT_EXIT_AT: 'verify', AGENT_EXIT: code });
    expect(j.rc, j.out).not.toBe(0);
    expect(one(p)).toMatch(/while verifying the change\.\*\*\n\n> \[!WARNING\]\n> \*\*What to do:\*\* comment `\/zforge` to try/);
  });
});

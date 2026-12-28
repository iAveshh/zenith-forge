// The short road for small tickets, executed: who may choose it, what closes it, and the deploy job.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ISSUE, LABELED, comments, git, pipeline, usePipelineBundle, type Pipe } from './helpers/workflow-exec-pipeline.js';
import { say } from './helpers/merge-line.js';
import { agents, B, BIG, deployed, ignored, label, messages, ok, prompt, specReady, stops, toBuild, toDeploy } from './helpers/road.js';

usePipelineBundle();

const PR = { EVENT_NAME: 'pull_request', PR_NUMBER: '5', PR_HEAD_REF: 'zforge/issue-1' };
const ANSWERS = JSON.stringify({ h1: { result: 'fixed', text: 'the comment lines are gone' } });
const fix = (p: Pipe, text: string): ReturnType<Pipe['job']> => p.job('run', { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: '5', COMMENT_ID: String(say(p, 1, `/zforge fix ${text}`)) }, { AGENT_FIX_CODE: '1', AGENT_ANSWERS: ANSWERS });
const records = (p: Pipe): { id: string; source: string; verdict?: string }[] => JSON.parse(p.remoteFile('zforge-evidence/issue-1/checkpoints.json')) as never;

describe('the deploy job on the short road', { timeout: 900_000 }, () => {
  it('writes its own record from the green tests and AI review, runs no agent and deploys', () => {
    const p = pipeline('road2-deploy', { aiReview: true });
    toDeploy(p);
    expect(specReady(p)).toContain('Short road: no separate plan and no separate check by the builder, chosen by alice.');
    expect(prompt(p, 'build')).toContain('Road: short.');
    const note = prompt(p, 'ai-review');
    expect(note).toContain('plan.md, review.md and security.md are missing on purpose');
    expect(note).toContain('at most 25 lines in at most 3 files');
    const before = agents(p);
    const skipped = 'Short road: no separate plan and no check by the builder, chosen by alice with the label `zforge:small`. The tests and the AI review ran.';
    expect(comments(p).find((c) => c.includes('<!-- zforge:review-ready '))).toContain(skipped);
    expect(String(p.gh()['prBody'])).toContain(skipped);
    ok(p.job('deploy', LABELED));
    expect(deployed(p)).toBe(true);
    expect(agents(p)).toEqual(before);
    expect(records(p).filter((r) => r.id === 'pre-deploy')).toEqual([expect.objectContaining({ source: 'zforge' })]);
    // "spec ready" named the short road: no comment says it again.
    expect(comments(p).some((c) => c.includes('<!-- zforge:road-taken -->'))).toBe(false);
    expect(ignored(p)).toEqual([]);
    // Revise after the build, with the spec waiting for approval again: old code would go on under a new spec.
    label(p, 'zforge:spec-approved', 'alice', 'unlabeled', 5000);
    const revise = ok(p.job('run', { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: '5', COMMENT_ID: String(say(p, 1, '/zforge revise do it otherwise')) }));
    expect(comments(p).some((c) => c.includes('the change is already built, so a new spec would leave that code built for the old one')), revise.out).toBe(true);
    expect(agents(p)).toEqual(before);
  });

  it('the label taken off after the build: no deploy, a stop with one choice, and the accepted change gets the full check', () => {
    const p = pipeline('road2-removed', { aiReview: true });
    toDeploy(p);
    label(p, 'zforge:small', 'alice', 'unlabeled');
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).not.toBe(0);
    expect(deployed(p)).toBe(false);
    expect(stops(p)).toHaveLength(1);
    expect(stops(p)[0]).toContain('is not on this change any more');
    expect(stops(p)[0]).not.toContain('/zforge fix');
    expect(messages(p)).toContain('Zforge-Road: stopped ');
    const before = agents(p);
    const j = ok(p.job('run', LABELED));
    expect(j.stage, j.out).toBe('');
    expect(agents(p)).toEqual(before);
    expect(stops(p)).toHaveLength(1);
    // The description asks for no plan.
    const body = String(p.gh()['prBody']);
    expect(body).toContain('no longer fits the short road');
    expect(body).not.toContain('approve the plan');
    expect(comments(p).some((c) => c.includes('<!-- zforge:plan-ready '))).toBe(false);
    p.approve('plan');
    const full = ok(p.job('run', LABELED));
    expect(full.stage, full.out).toBe('deploy');
    expect(messages(p)).toContain('Zforge-Road: full');
    expect(prompt(p, 'verify')).toContain('Road: full.');
    ok(p.job('deploy', LABELED, { AGENT_PREDEPLOY: '1' }));
    expect(agents(p).at(-1)).toBe('deploy');
    expect(deployed(p)).toBe(true);
  });

  it('code over the limit pushed after the verification: the deploy job does not deploy it', () => {
    const p = pipeline('road2-pushed', { aiReview: true });
    toDeploy(p);
    p.human(`for i in $(seq 40); do echo "// $i" >> src/feature.js; done`);
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).not.toBe(0);
    expect(deployed(p)).toBe(false);
    ok(p.job('run', LABELED));
    expect(stops(p)).toHaveLength(1);
  });

  it('/zforge fix at the stop makes it small again: it goes on along the short road', () => {
    const p = pipeline('road2-fix', { aiReview: true });
    toBuild(p);
    ok(p.job('run', LABELED, { AGENT_CONTENT: BIG }));
    expect(stops(p)).toHaveLength(1);
    const j = ok(fix(p, 'leave the comment lines out'));
    expect(j.stage, j.out).toBe('deploy');
    expect(agents(p)).toEqual(['draft-spec', 'build', 'ai-fix', 'ai-review']);
    expect(prompt(p, 'ai-fix')).toContain('Road: short.');
    // The check of the skill's step 2 agrees with the prompt: no checkpoint on a plan is asked for.
    expect(readFileSync(`${p.log}.fixcheck-0`, 'utf8').trim()).toBe('0');
    expect(messages(p)).not.toContain('Zforge-Road: full');
    expect(stops(p)).toHaveLength(1);
  });

  it.each([
    ['road2-stranger', 'mallory', 'a person who may approve did not add it'],
  ])('a label from a stranger: the normal road, and the spec comment says why (%s)', (name, login, why) => {
    const p = pipeline(name, { aiReview: true });
    ok(p.job('run', ISSUE));
    expect(specReady(p)).not.toContain('zforge:small');
    const q = pipeline(`${name}-b`, { aiReview: true });
    q.setGh((s) => { s.perms[login] = 'read'; });
    label(q, 'zforge:small', login);
    ok(q.job('run', ISSUE));
    expect(specReady(q)).toContain(`The label \`zforge:small\` does not count: ${why}.`);
    q.approve('spec');
    expect(ok(q.job('run', LABELED)).out).toContain('stage await-plan-approval');
    expect(agents(q)).toEqual(['draft-spec', 'draft-plan']);
    expect(ignored(q)).toEqual([]);
  });

  it('a label added after the approval, or taken off and added again: the normal road, said once', () => {
    const p = pipeline('road2-late', { aiReview: true });
    toBuild(p);
    label(p, 'zforge:small', 'alice', 'unlabeled', 2000);
    label(p, 'zforge:small', 'alice', 'labeled', 4000);
    expect(ok(p.job('run', LABELED)).out).toContain('stage await-plan-approval');
    ok(p.job('run', LABELED));
    expect(agents(p)).toEqual(['draft-spec', 'draft-plan']);
    expect(ignored(p)).toHaveLength(1);
    expect(ignored(p)[0]).toContain('it was added after the spec was approved');
  });

  it('a high-risk change: the normal road, said once', () => {
    const p = pipeline('road2-high', { aiReview: true });
    p.setGh((s) => { s.issueLabels = ['risk:high']; });
    toBuild(p);
    expect(specReady(p)).toContain('does not count: this change is high risk.');
    expect(ok(p.job('run', LABELED)).out).toContain('stage await-plan-approval');
    expect(agents(p)).toEqual(['draft-spec', 'draft-plan']);
    expect(ignored(p)).toHaveLength(1);
    expect(comments(p).filter((c) => c.includes('this change is high risk'))).toHaveLength(1);
  });

  it('with the AI review off there is no short road', () => {
    const p = pipeline('road2-noai');
    toBuild(p);
    expect(specReady(p)).toContain('does not count: the AI review is switched off.');
    expect(ok(p.job('run', LABELED)).out).toContain('stage await-plan-approval');
    expect(agents(p)).toEqual(['draft-spec', 'draft-plan']);
    expect(git(p, `log --format=%B main..${B}`)).not.toContain('Zforge-Road');
  });

  it('the override label does not stand in for the AI review', () => {
    const p = pipeline('road2-override', { aiReview: true });
    toBuild(p);
    const first = p.job('run', LABELED, { AGENT_IDLE_AT: 'ai-review' });
    expect(first.stage, first.out).not.toBe('deploy');
    label(p, 'zforge:ai-review-override', 'alice', 'labeled', 5000);
    const j = p.job('run', LABELED, { AGENT_IDLE_AT: 'ai-review' });
    expect(j.stage, j.out).not.toBe('deploy');
    expect(deployed(p)).toBe(false);
  });
});

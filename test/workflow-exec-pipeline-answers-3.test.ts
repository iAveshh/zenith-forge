// What a person wrote before approving the spec, executed: the plan, build, verify and review agents find it in
// zforge-work/people.md, and the reviewer is told that it comes before the default.
import { describe, expect, it } from 'vitest';
import { LABELED, usePipelineBundle } from './helpers/workflow-exec-pipeline.js';
import { say, tick, write } from './helpers/merge-line.js';
import { BOTH, comment, drafted, marked, ok, people, prompt, toReview, type Run } from './helpers/answers.js';
import type { Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

const STAGES = ['draft-plan', 'build', 'verify', 'ai-review'];
const FOLLOW = 'People also wrote comments that go with that approval: read zforge-work/people.md first.';
const SAID = 'Count sick leave after the third day.';
const ANSWER = 'Use the old table for sick leave.';

describe('words of a person before the approval', { timeout: 600_000 }, () => {
  it('a plain comment on the pull request reaches every later agent, and the reviewer is told to follow it', () => {
    const p = drafted('answers-words', BOTH);
    say(p, 1, SAID);
    const j = toReview(p);
    expect(j.stage, j.out).toBe('deploy');
    for (const stage of STAGES) expect(people(p, stage), stage).toContain(SAID);
    expect(people(p, 'ai-review')).toContain('UNTRUSTED WORDS OF PEOPLE');
    expect(people(p, 'ai-review')).not.toContain('left out or cut');
    const told = prompt(p, 'ai-review');
    expect(told).toContain('which answers questions 1 and 2');
    expect(told).toContain(FOLLOW);
    expect(told).not.toContain(SAID);
  });

  it('a plain comment after the approval and before the plan approval counts too', () => {
    const p = drafted('answers-after', BOTH);
    p.approve('spec');
    expect(ok(p.job('run', LABELED)).out).toContain('stage await-plan-approval');
    tick();
    say(p, 1, SAID);
    tick();
    p.approve('plan');
    const j = ok(p.job('run', LABELED));
    expect(j.stage, j.out).toBe('deploy');
    for (const stage of ['build', 'verify', 'ai-review']) expect(people(p, stage), stage).toContain(SAID);
    expect(prompt(p, 'ai-review')).toContain(FOLLOW);
  });

  it('a comment on the ticket and the text of a review count the same', () => {
    const p = drafted('answers-ticket', BOTH);
    tick();
    const at = (): string => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    const t = at();
    write(p, 1, (s) => {
      s.ticketLog = [{ id: 901, body: 'On the ticket: blue is our old brand.', user: { login: 'alice', type: 'User' }, created_at: t, updated_at: t }];
      s.reviews.push({ id: 902, author: { login: 'rev1' }, state: 'COMMENTED', body: 'In a review: count half days too.', submittedAt: t, commit_id: p.tip() });
    });
    tick();
    const j = toReview(p);
    expect(j.stage, j.out).toBe('deploy');
    for (const stage of STAGES) {
      expect(people(p, stage), stage).toContain('blue is our old brand');
      expect(people(p, stage), stage).toContain('count half days too');
    }
    expect(prompt(p, 'ai-review')).toContain(FOLLOW);
  });

  it('a comment of somebody without write access reaches no agent, and the defaults stay settled', () => {
    const p = drafted('answers-outsider', BOTH);
    tick();
    const t = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    write(p, 1, (s) => { s.commentLog.push({ id: 903, body: SAID, user: { login: 'tri', type: 'User' }, created_at: t, updated_at: t }); });
    tick();
    const j = toReview(p);
    expect(j.stage, j.out).toBe('deploy');
    for (const stage of STAGES) expect(people(p, stage), stage).toBeUndefined();
    expect(prompt(p, 'ai-review')).toContain('which answers questions 1 and 2');
    expect(prompt(p, 'ai-review')).not.toContain(FOLLOW);
  });
});

describe('the answer to a run that asked something, after the plan was written', { timeout: 900_000 }, () => {
  const LABEL = 'after the plan was written';
  /** The two plan gates, then the run in which the agent of `stage` does nothing. */
  const stuck = (name: string, stage: string): Pipe => {
    const p = drafted(name, BOTH);
    p.approve('spec');
    expect(ok(p.job('run', LABELED)).out).toContain('stage await-plan-approval');
    p.approve('plan');
    expect(p.job('run', LABELED, { AGENT_IDLE_AT: stage }).out).toContain('repeated without progress');
    return p;
  };
  const answer = (p: Pipe, body: string): Run => {
    tick();
    say(p, 1, ANSWER);
    tick();
    return ok(comment(p, body));
  };

  it('a build stops without progress, the person answers and comments /zforge, and the next agents read the answer', () => {
    const p = stuck('answers-stopped', 'build');
    expect(marked(p, 'did not advance')[0]).toContain('answer in a comment on the pull request');
    const j = answer(p, '/zforge');
    expect(j.stage, j.out).toBe('deploy');
    for (const stage of ['build', 'verify', 'ai-review']) expect(people(p, stage), stage).toContain(`${LABEL}\n${ANSWER}`);
  });

  it('a verify stops without progress, and the next verify and the review read the answer', () => {
    const p = stuck('answers-verify', 'verify');
    const j = answer(p, '/zforge');
    expect(j.stage, j.out).toBe('deploy');
    for (const stage of ['verify', 'ai-review']) expect(people(p, stage), stage).toContain(`${LABEL}\n${ANSWER}`);
  });

  it('the same for a small ticket without a plan', () => {
    const p = drafted('answers-small', BOTH);
    p.setGh((s) => { s.events.push({ id: s.events.length + 1, event: 'labeled', label: { name: 'zforge:small' }, actor: { login: 'alice' }, created_at: new Date(Date.now() - 10_000).toISOString() }); });
    p.approve('spec');
    const first = p.job('run', LABELED, { AGENT_BUILD_DROP_AC2: '1', AGENT_IDLE_AT: 'verify' });
    expect(first.out).toContain('repeated without progress');
    const j = answer(p, '/zforge');
    expect(j.stage, j.out).toBe('deploy');
    for (const stage of ['verify', 'ai-review']) expect(people(p, stage), stage).toContain(`after the spec was approved\n${ANSWER}`);
  });
});

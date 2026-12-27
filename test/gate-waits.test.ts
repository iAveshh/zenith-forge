import { describe, expect, it } from 'vitest';
import { outComment } from '../src/line/comments.js';
import { GATE_KINDS, postGate, type GateInput } from '../src/github/gate.js';

const code = 'c'.repeat(64);
const run = 'https://github.com/o/r/actions/runs/55';
const fake = () => {
  const posted: string[] = [];
  return {
    posted,
    gh: {
      issueComments: async () => posted.map((body) => ({ login: 'github-actions[bot]', at: '2026-01-01T00:00:00Z', body })),
      comment: async (_pr: number, body: string) => void posted.push(body),
      addAssignees: async () => undefined,
      requestReviewers: async () => undefined,
      prAuthor: async () => 'someone',
    },
  };
};

describe('gate --kind deploy-wait (W17, W7)', () => {
  const g: GateInput = { kind: 'deploy-wait', pr: 4, requesters: [], code, run, environment: 'production', deployApproval: 'environment' };

  it('says who approves, where, and that a newer push waits behind it, once per code', async () => {
    const f = fake();
    expect(GATE_KINDS).toContain('deploy-wait');
    expect(await postGate(f.gh, g)).toBe('posted');
    expect(await postGate(f.gh, { ...g, run: `${run}6` })).toBe('skipped');
    expect(f.posted[0]!.split('\n')[0]).toBe(`<!-- zforge:deploy-wait ${code} -->`);
    expect(f.posted[0]).toContain('**Your turn: a required reviewer of the GitHub environment "production" approves the deploy.**');
    expect(f.posted[0]).toContain(run);
    expect(f.posted[0]).toContain('runs for newer pushes to this change wait behind it');
    expect(f.posted[0]).toContain('rejecting it frees them');
    expect(await postGate(f.gh, { ...g, code: 'd'.repeat(64) })).toBe('posted');
  });

  it('with the label approval it only says what holds if the environment has reviewers', async () => {
    const f = fake();
    await postGate(f.gh, { ...g, deployApproval: 'label' });
    expect(f.posted[0]).toContain('If the GitHub environment "production" has required reviewers');
    expect(f.posted[0]).not.toContain('Your turn: a required reviewer');
  });
});

describe('gate --kind await-review on a plain /zforge (W30)', () => {
  const g: GateInput = { kind: 'await-review', pr: 4, requesters: [], code, reviewers: ['amy', 'bo'] };

  it('a run that would say nothing answers once per code, naming who is awaited', async () => {
    const f = fake();
    await postGate(f.gh, g);
    expect(await postGate(f.gh, g)).toBe('skipped');
    expect(f.posted).toHaveLength(1);
    expect(await postGate(f.gh, { ...g, asked: true })).toBe('posted');
    expect(await postGate(f.gh, { ...g, asked: true })).toBe('skipped');
    expect(f.posted).toHaveLength(2);
    expect(f.posted[1]).toContain('approval of a configured reviewer** (amy, bo)');
    expect(f.posted[1]).toContain('comment `/zforge` again');
  });

  it('the first announcement already answers the command', async () => {
    const f = fake();
    await postGate(f.gh, { ...g, asked: true });
    expect(f.posted).toHaveLength(1);
  });

  it('an open "request changes" already announced is named again', async () => {
    const f = fake();
    await postGate(f.gh, { ...g, changes: ['cy'] });
    await postGate(f.gh, { ...g, changes: ['cy'], asked: true });
    expect(f.posted).toHaveLength(2);
    expect(f.posted[1]).toContain('`cy` requests changes');
  });

  it('each reason is answered once for the same code', async () => {
    const f = fake();
    await postGate(f.gh, g);
    await postGate(f.gh, { ...g, asked: true });
    await postGate(f.gh, { ...g, changes: ['cy'] });
    expect(await postGate(f.gh, { ...g, changes: ['cy'], asked: true })).toBe('posted');
    expect(f.posted[3]).toContain('`cy` requests changes, and that is still open');
    expect(await postGate(f.gh, { ...g, changes: ['cy'], asked: true })).toBe('skipped');
    expect(await postGate(f.gh, { ...g, asked: true })).toBe('skipped');
  });
});

describe('the merge line says what a person must do (W64, W65)', () => {
  it('W65: after a push, a plain /zforge comes first when zforge has not finished that code', () => {
    const text = outComment({ why: 'pushed-after', id: 3, tip: 'a'.repeat(40), changeId: 'issue-1' });
    expect(text).toContain('If zforge has not said since the push that the change is ready, comment `/zforge` before that: a push alone may start no run.');
    expect(text).toContain('comment `/zforge merge` again');
  });

  it('W64: the ready comment says before a merge by hand what it costs the change that has its turn', async () => {
    const f = fake();
    await postGate(f.gh, { kind: 'review-ready', pr: 4, requesters: [], code, stage: 'done', mergeLine: true });
    expect(f.posted[0]).toContain('you can also merge it yourself, but a change that has its turn in the line at that moment is then tested again from the start');
  });
});

describe('W72: a ready change on a branch that requires checks', () => {
  const g: GateInput = { kind: 'review-ready', pr: 4, requesters: [], code, stage: 'done' };

  it('says that they have not run on zforge\'s commit and how to start them', async () => {
    const f = fake();
    await postGate(f.gh, { ...g, checksOn: 'main' });
    expect(f.posted[0]).toContain('`main` requires status checks, and GitHub Actions does not run them on zforge\'s own last commit');
    expect(f.posted[0]).toContain('close and reopen the pull request, or push an empty commit');
  });

  it('not before the deploy, which adds a commit and says it itself, and not without such a rule', async () => {
    const f = fake();
    await postGate(f.gh, { ...g, stage: 'deploy', checksOn: 'main' });
    await postGate(f.gh, { ...g, code: 'd'.repeat(64) });
    expect(f.posted.join('\n')).not.toContain('status checks');
  });
});

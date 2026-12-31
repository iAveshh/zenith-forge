// Review repairs of the GitHub text: what a gate comment draws, what it offers, and how readers class the new stops.
import { describe, expect, it } from 'vitest';
import { postGate, type GateInput } from '../src/github/gate.js';
import { signed, SIGNATURE, unsigned } from '../src/github/signature.js';
import { stopText } from '../src/github/layout.js';
import { PAUSED_MARKER, pausedComment } from '../src/review/post.js';
import { stopOf } from '../src/status-app/change.js';
import { limitComment } from '../src/harness/usage-limit.js';
import { identityOf } from '../src/github/identity.js';
import { autoOffComment, conflictComment, refusedComment, workflowsComment } from '../src/git/branch-update.js';
import { isGuardStop } from './bench/trial.js';

async function ready(over: Partial<GateInput>): Promise<string> {
  const posted: string[] = [];
  await postGate({
    issueComments: async () => [], comment: async (_, b) => void posted.push(b), addAssignees: async () => undefined,
    requestReviewers: async () => undefined, prAuthor: async () => 'x',
  }, { kind: 'spec-ready', pr: 1, requesters: [], ...over });
  return posted.join('\n');
}

describe('the ready comments', () => {
  it('draw no link, picture or heading of the agent, and keep inline code and bold', async () => {
    const doc = '## Goals\n- See [here](http://e.x) and ![p](http://e.x/a.png)\n- # Big\n- Keep `a[0](x)` and **bold** at https://e.x/p or www.e.x\n';
    const text = await ready({ doc });
    expect(text).toContain('- See \\[here](http:\u200b//e.x) and !\\[p](http:\u200b//e.x/a.png)');
    expect(text).toContain('- \\# Big');
    expect(text).toContain('- Keep `a[0](x)` and **bold** at https:\u200b//e.x/p or www\u200b.e.x');
  });
  it('say that a label already there does not count', async () => {
    expect(await ready({})).toContain('If the label is already there, it is too old: remove it and add it again.');
  });
  it('offer no rewrite, and no planning, when the plan or the code exists already', async () => {
    const doc = '## Open questions\n- Which one?\n';
    for (const [kind, over, name] of [['spec-ready', { planned: true }, 'spec'], ['plan-ready', { built: true }, 'plan']] as const) {
      const text = await ready({ kind, doc, ...over });
      expect(text).toContain('zforge goes on by itself.');
      expect(text).toContain(`**Change it:** edit the ${name} on the branch.`);
      expect(text).toContain(`Answer it by editing the ${name} on the branch`);
      expect(text).not.toMatch(/zforge revise|Planning starts|Building starts/);
    }
    expect(await ready({ doc })).toContain('Planning starts by itself.');
  });
  it('do not promise planning to a local change whose plan exists', async () => {
    const text = await ready({ local: true, planned: true, id: 'issue-3' });
    expect(text).toContain('The next step starts when the person who runs this change runs `node .zforge/zforge.mjs run issue-3`.');
    expect(text).not.toContain('Planning starts');
  });
  it('leave room for a later comment that asks to comment again, during a merge turn', async () => {
    expect(await ready({ kind: 'review-ready', stage: 'done', mergeLine: true, inTurn: true })).toContain('It is in the merge line, and zforge goes on by itself. You need not comment again, unless a zforge comment below says it was not merged.');
  });
});

describe('the zforge line and marker lines', () => {
  it('takes only whole hidden comments as marker lines', () => {
    const body = '<!-- a --> text <!-- b -->\nmore';
    expect(signed(body)).toBe(`${SIGNATURE}\n\n${body}`);
    expect(unsigned(signed(body))).toBe(body);
    expect(signed('<!-- a -->\n<!-- b -->\ntext')).toBe(`<!-- a -->\n<!-- b -->\n${SIGNATURE}\n\ntext`);
  });
});

describe('the readers of the new stop texts', () => {
  const who = identityOf({ github: {} } as never);
  const bot = (body: string, min: number) => ({ id: min, body: signed(body), created_at: `2026-12-25T10:${String(min).padStart(2, '0')}:00Z`, user: { login: 'github-actions[bot]' } });
  const pause = bot(limitComment({ limit: { name: 'weekly', resets: null }, licence: true, stage: 'verify', pr: 1, runId: '9', runUrl: 'u' }), 1);
  const after = (body: string) => stopOf([pause, bot(body, 2)], who, [], null, Date.parse('2026-12-25T11:00:00Z'))?.status;
  const facts = { changeId: 'c', defaultBranch: 'main', tip: 'a', base: 'b' };
  const paused = pausedComment({ round: 2, codeSig: 'a', at: 't', depth: 'balanced', restarts: 0, findings: [], bodyOnly: [], e2e: { passed: 0, failed: 0 }, history: [], green: false } as never, {}, 'a'.repeat(64));
  const marked = (marker: string, why: string) => `<!-- zforge:${marker} -->\n${stopText({ why, todo: 't' })}`;

  it('the status app reads a wait as no failed run', () => {
    expect(paused).toContain(PAUSED_MARKER);
    for (const text of [
      paused,
      conflictComment({ ...facts, facts: { behind: 1, conflicts: ['a'] } as never }),
      conflictComment({ ...facts, why: 'w.', facts: { behind: 1, conflicts: ['a'] } as never }),
      marked(`await-ci ${'a'.repeat(64)} failed`, 'your CI failed on the verified code'),
      marked(`await-ci ${'a'.repeat(64)} unreadable`, 'it could not read which checks your branch requires'),
      marked('await-deploy-approval', 'it could not read when this code was verified'),
    ]) expect(after(text), text).not.toBe('failed'); // paused still, or moved on
  });
  it('and a stop that was a failed run in 2.1 still as one, with the old titles and the new', () => {
    for (const text of [
      workflowsComment({ ...facts, pr: 1 }), autoOffComment({ ...facts, pr: 1 }), refusedComment({ ...facts, why: 'w' }),
      ...['the run failed', 'the run failed while verifying the change', 'this run used all its rounds before the change was finished', 'the last step made no progress while building the change'].map((why) => stopText({ why, todo: 't' })),
      'Zforge run failed at stage verify', 'Zforge stopped: x', 'Zforge iteration cap reached',
    ]) expect(after(text), text).toBe('failed');
  });
  it('the bench calls a failed run and a used-up run failed-run, and a guard stop guard-stop', () => {
    for (const why of ['the run failed', 'the run failed while verifying the change: the agent reached its limit of steps before it finished', 'this run used all its rounds before the change was finished', 'the run for `/zforge fix` failed']) {
      expect(isGuardStop(signed(stopText({ why, todo: 't' }))), why).toBe(false);
    }
    for (const why of ["the agent changed protected files or git's own state", 'the run failed before its records were saved, and putting the branch back FAILED', 'it found and removed unexpected git settings']) {
      expect(isGuardStop(signed(stopText({ why, todo: 't' }))), why).toBe(true);
    }
  });
});

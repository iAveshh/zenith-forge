// A question that needs an answer, executed: it holds the change on every road to the build, no label moves it, and an
// answer does.
import { describe, expect, it } from 'vitest';
import { usePipelineBundle, EV, LABELED, agentRan, labelLocal, localPush, pipeline, comments, zforgeYaml } from './helpers/workflow-exec-pipeline.js';
import { BOTH, DEFAULT_1, HARD, agents, asked, comment, drafted, marked, ok, prompt, specReady, toReview } from './helpers/answers.js';

usePipelineBundle();

const HELD = `${DEFAULT_1}\n${HARD}`;
const ANSWER = '/zforge revise the orders go to the ERP in a nightly file';
const NOT_COUNTED = '**That approval does not count.**';

describe('a question that needs an answer', { timeout: 600_000 }, () => {
  it('holds the change, the label changes nothing, and `/zforge revise <answer>` goes on', () => {
    const p = pipeline('answers-hard', { aiReview: true });
    const first = ok(p.job('run', { EVENT_NAME: 'issues', ISSUE_NUMBER: '1', SENDER_LOGIN: 'alice' }, { AGENT_QUESTIONS: HELD }));
    expect(first.out).toContain('stage await-spec-answer');
    expect(specReady(p)).toEqual([]);
    expect(asked(p)).toHaveLength(1);
    expect(asked(p)[0]).toContain('### Spec: 1 question needs your answer');
    expect(asked(p)[0]).toContain('which system gets the orders');
    expect(asked(p)[0]).toContain('/zforge revise');
    expect(asked(p)[0]).not.toContain('Should sick leave count?');
    expect(asked(p)[0]).not.toContain('zforge:spec-approved');

    p.approve('spec');
    const tip = p.tip();
    for (let i = 0; i < 2; i++) expect(ok(p.job('run', LABELED)).out).toContain('stage await-spec-answer');
    expect(agents(p)).toEqual(['draft-spec']);
    expect(p.tip()).toBe(tip);
    expect(comments(p).filter((c) => c.includes(NOT_COUNTED))).toHaveLength(1);
    expect(asked(p)).toHaveLength(1);

    const again = ok(comment(p, ANSWER, { AGENT_QUESTIONS: BOTH }));
    expect(again.out).toContain('stage await-spec-approval');
    expect(agents(p)).toEqual(['draft-spec', 'draft-spec']);
    expect(specReady(p)).toHaveLength(1);
    // The label of before the new text counts for nothing.
    expect(ok(p.job('run', LABELED)).out).toContain('stage await-spec-approval');
    const j = toReview(p);
    expect(j.stage, j.out).toBe('deploy');
    expect(prompt(p, 'ai-review')).toContain('which answers questions 1 and 2');
  });

  it('holds with approvals.reviewersOnly too, and afterwards only a reviewer’s approval counts and settles', () => {
    const p = drafted('answers-reviewers', HELD, { yaml: `${zforgeYaml()}approvals:\n  reviewersOnly: true\n` });
    expect(asked(p)).toHaveLength(1);
    p.approve('spec', 'rev1');
    expect(ok(p.job('run', LABELED)).out).toContain('stage await-spec-answer');
    expect(agents(p)).toEqual(['draft-spec']);
    expect(ok(comment(p, ANSWER, { AGENT_QUESTIONS: BOTH })).out).toContain('stage await-spec-approval');
    p.approve('spec', 'alice');
    expect(ok(p.job('run', LABELED)).out).toContain('stage await-spec-approval');
    expect(agents(p)).toEqual(['draft-spec', 'draft-spec']);
    const j = toReview(p, {}, 'rev1');
    expect(j.stage, j.out).toBe('deploy');
    expect(prompt(p, 'ai-review')).toContain('rev1 approved the spec at');
    expect(prompt(p, 'ai-review')).toContain('which answers questions 1 and 2');
  });

  it('holds without the spec gate, where a default stays a decision', () => {
    const p = drafted('answers-no-gate', HELD, { yaml: `${zforgeYaml()}gates:\n  medium: [plan, deploy]\n` });
    expect(asked(p)).toHaveLength(1);
    p.approve('spec');
    expect(ok(p.job('run', LABELED)).out).toContain('stage await-spec-answer');
    expect(agents(p)).toEqual(['draft-spec']);
    const again = ok(comment(p, ANSWER, { AGENT_QUESTIONS: BOTH }));
    expect(again.out).toContain('stage await-plan-approval');
    p.approve('plan');
    const j = ok(p.job('run', LABELED));
    expect(j.stage, j.out).toBe('deploy');
    expect(prompt(p, 'ai-review')).toContain('The spec lists 2 open questions; each is a decision unless answered in ai-review-decisions.json.');
    expect(prompt(p, 'ai-review')).not.toContain('approved the spec');
  });

  it('after the third redraft: no fourth, then an edit on the branch and `/zforge` go on', () => {
    const p = drafted('answers-cap', HELD);
    for (let i = 0; i < 3; i++) expect(ok(comment(p, ANSWER, { AGENT_QUESTIONS: HELD })).out).toContain('stage await-spec-answer');
    // A redraft that left the spec as it was says how to answer, never to approve.
    const left = marked(p, '**The spec did not change.**');
    expect(left).toHaveLength(3);
    expect(left[0]).toContain('**Your turn: answer the question of the spec.**');
    expect(left[0]).not.toMatch(/approve/i);
    // A `/zforge` of a person is answered once for this text of the spec.
    expect(marked(p, '<!-- zforge:spec-still-open ')).toEqual([]);
    for (let i = 0; i < 2; i++) expect(ok(comment(p, '/zforge')).out).toContain('stage await-spec-answer');
    expect(marked(p, '<!-- zforge:spec-still-open ')).toHaveLength(1);
    expect(agents(p)).toEqual(Array(4).fill('draft-spec'));
    ok(comment(p, ANSWER, { AGENT_QUESTIONS: BOTH }));
    expect(agents(p)).toEqual(Array(4).fill('draft-spec'));
    const refusal = comments(p).at(-1)!;
    expect(refusal).toContain('that is the limit');
    expect(refusal).toContain(`${EV}/spec.md`);
    expect(refusal).not.toContain('approve it as it is');
    expect(p.remoteFile(`${EV}/spec.md`)).toContain('**Needs an answer:**');

    p.human(`sed -i 's/^- \\*\\*Needs an answer:.*/- Which system gets the orders? **If you approve:** the ERP, in a nightly file./' ${EV}/spec.md`);
    const on = ok(comment(p, '/zforge'));
    expect(on.out).toContain('stage await-spec-approval');
    expect(specReady(p)).toHaveLength(1);
    const j = toReview(p);
    expect(j.stage, j.out).toBe('deploy');
    expect(agents(p).filter((s) => s === 'draft-spec')).toHaveLength(4);
    expect(prompt(p, 'ai-review')).toContain('which answers questions 1 and 2');
  });

  it('holds a change run on a computer (zforge:local), and CI runs no agent for it', () => {
    const p = pipeline('answers-local', { aiReview: true });
    labelLocal(p);
    const s = ok(localPush(p, 'draft-spec', {}, { extra: { AGENT_QUESTIONS: HELD } }));
    expect(s.out).toContain('stage await-spec-answer');
    expect(asked(p)).toHaveLength(1);
    expect(asked(p)[0]).toContain('node .zforge/zforge.mjs run issue-1');
    expect(asked(p)[0]).not.toContain('zforge:spec-approved');
    p.approve('spec');
    expect(ok(p.job('run', LABELED)).out).toContain('stage await-spec-answer');
    expect(ok(comment(p, ANSWER)).out).toContain('stage await-spec-answer');
    expect(agentRan(p)).toBe(false);

    const answered = ok(localPush(p, 'draft-spec', {}, { extra: { AGENT_QUESTIONS: BOTH } }));
    expect(answered.out).toContain('stage await-spec-approval');
    expect(marked(p, '<!-- zforge:spec-ready ')).toHaveLength(1);
    p.approve('spec');
    expect(ok(p.job('run', LABELED)).out).toContain('stage draft-plan');
    expect(agentRan(p)).toBe(false);
  });
});

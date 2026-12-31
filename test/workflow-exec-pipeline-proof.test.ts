import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { approve, bodies, branchOf, command, dispatched, finish, git, main, ok, onMain, onMainNow, prOf, read, say, stateOf, tick, turn, verifyRuns, write } from './helpers/merge-line.js';
import { pipeline, usePipelineBundle, type Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

// The stand-in GitHub keeps zforge's comments, so that a `/decide` counts.
const KEPT = { GH_KEEP_POSTS: '1' };
const PROOF = 'this run tests and reviews it before it finishes';
const labeled = { EVENT_NAME: 'pull_request', PR_NUMBER: String(prOf(2)), PR_HEAD_REF: branchOf(2) };
const reviews = (p: Pipe): number => readFileSync(p.log, 'utf8').split('\n').filter((l) => l === 'claude stage=ai-review').length;
const runs = (p: Pipe): { verify: number; review: number } => ({ verify: verifyRuns(p), review: reviews(p) });
const more = (before: ReturnType<typeof runs>, verify: number, review: number): ReturnType<typeof runs> => ({ verify: before.verify + verify, review: before.review + review });

/** Change 1 has landed and change 2 has its turn. */
function turnOfTwo(name: string, o: Parameters<typeof finish>[3] = {}): Pipe {
  const p = pipeline(name, { aiReview: true });
  finish(p, 1, 'one.js');
  finish(p, 2, 'two.js', o);
  ok(command(p, 1, '/zforge merge').run);
  command(p, 2, '/zforge merge');
  expect(dispatched(p).map((d) => d.change)).toEqual(['issue-2']);
  return p;
}

/** The turn's verify step repairs src/two.js (unless `edit` is off), and its reviewer asks question d1. */
function asked(p: Pipe, o: { edit?: string | false; env?: NodeJS.ProcessEnv; stage?: string } = {}): void {
  const edit = o.edit ?? 'src/two.js';
  const t = turn(p, { ...KEPT, AGENT_ASK: 'd1', ...(edit === false ? {} : { AGENT_VERIFY_EDIT: edit }), ...o.env });
  ok(t.run);
  expect(t.run.out).toContain(`stage ${o.stage ?? 'await-decision'}`);
  expect(t.run.out).not.toContain(PROOF);
}

/** A person's `/decide d1` on change 2, the run it starts, and the job `line` when GitHub would run it. */
function decide(p: Pipe, extra: NodeJS.ProcessEnv = {}, then: () => void = () => {}): { out: string; line: string } {
  const event = { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: String(prOf(2)), COMMENT_ID: String(say(p, 2, '/decide d1 yes')), ZFORGE_ANSWER_RUN: 'true' };
  then();
  const run = ok(p.job('run', event, { ...KEPT, AGENT_FILE: 'src/unused.js', AGENT_SETTLE: 'd1', ...extra }));
  return { out: run.out, line: p.runOut['line'] === '' ? '' : ok(p.job('line', event)).out };
}

/** A person adds the label that accepts what the reviewer could not check. */
function accept(p: Pipe): void {
  tick();
  const at = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  write(p, 2, (s) => {
    s.prLabels.push('zforge:ai-review-override');
    s.events.push({ id: s.events.length + 1, event: 'labeled', label: { name: 'zforge:ai-review-override' }, actor: { login: 'alice' }, created_at: at });
  });
  tick();
}

describe('the merge line in the workflow: the run makes the missing proof of a small repair', { timeout: 900_000 }, () => {
  it('after an answered question it verifies and reviews again, and the change lands with one note of the repair', () => {
    const p = turnOfTwo('proof-answer');
    asked(p);
    // The change is held for the answer and lands by itself then: nobody is ever asked to merge it.
    const yourTurn = 'Your turn: review and merge';
    const askedBefore = bodies(p, 2, yourTurn).length;
    expect(bodies(p, 2, 'After your answer zforge tests and reviews them once more before it merges').filter((b) => b.includes('src/two.js (1 line)'))).toHaveLength(1);
    const before = runs(p);
    const r = decide(p);
    expect(r.out).toContain(PROOF);
    expect(r.line, r.out.slice(-4000)).toContain('issue-2: merged');
    // The answer round, then this run's own verification and full review.
    expect(runs(p)).toEqual(more(before, 1, 2));
    expect(onMain(p, 'src/two.js')).toBe(true);
    expect(r.out).not.toContain('the check of the answers gave no usable result');
    expect(bodies(p, 2, 'src/two.js (1 line)').filter((b) => b.includes('zforge is merging')), r.line).toHaveLength(1);
    expect(bodies(p, 2, yourTurn)).toHaveLength(askedBefore);
    expect(bodies(p, 2, 'It is in the merge line, and zforge goes on by itself.'), r.out.slice(-4000)).toHaveLength(1);
    expect(read(p, 2).prBody).toContain('zforge merges it in its turn');
    expect(read(p, 2).prBody).not.toContain('Your turn: merge this change');
  });

  it('a finished change whose merge request cannot be read still asks its person', () => {
    const p = turnOfTwo('proof-unreadable');
    asked(p);
    const event = { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: String(prOf(2)), COMMENT_ID: String(say(p, 2, '/decide d1 yes')), ZFORGE_ANSWER_RUN: 'true' };
    const run = ok(p.job('run', event, { ...KEPT, AGENT_FILE: 'src/unused.js', AGENT_SETTLE: 'd1' }, (script) => {
      const out = script.replace('  tcli line wanted ', '  echo "no unreadable"; return 0\n  tcli line wanted ');
      expect(out).not.toBe(script);
      return out;
    }));
    expect(bodies(p, 2, 'Your turn: review and merge'), run.out.slice(-4000)).toHaveLength(1);
    expect(read(p, 2).prBody).toContain('Your turn: merge this change');
  });

  it('a `/zforge merge` right after the answer skips the proof, and the change lands', () => {
    const p = turnOfTwo('proof-skipped');
    asked(p);
    const before = runs(p);
    const r = decide(p, {}, () => void say(p, 2, '/zforge merge'));
    expect(r.out).not.toContain(PROOF);
    expect(r.line, r.out.slice(-4000)).toContain('issue-2: merged');
    expect(runs(p)).toEqual(more(before, 0, 1));
    expect(onMain(p, 'src/two.js')).toBe(true);
  });

  it('a proof whose tests fail ends the run red, and nothing lands', () => {
    const p = turnOfTwo('proof-red');
    asked(p);
    const was = main(p);
    const event = { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: String(prOf(2)), COMMENT_ID: String(say(p, 2, '/decide d1 yes')), ZFORGE_ANSWER_RUN: 'true' };
    const run = p.job('run', event, { ...KEPT, AGENT_FILE: 'src/unused.js', AGENT_SETTLE: 'd1', AGENT_BREAK_TESTS: '1' });
    expect(run.out).toContain(PROOF);
    expect(run.rc, run.out.slice(-4000)).not.toBe(0);
    expect(main(p)).toBe(was);
  });

  it('a turn that verifies the same code again reviews it again, and it lands', () => {
    const p = turnOfTwo('proof-again');
    // The first run of the turn verifies and reviews the repair, but its job line never looks.
    const d = dispatched(p).at(-1)!;
    ok(p.job('run', { EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: d.change, INPUT_TURN: d.turn }, { AGENT_FILE: 'src/unused.js', AGENT_VERIFY_EDIT: 'src/two.js' }));
    const before = runs(p);
    const t = turn(p, {}, d);
    ok(t.run);
    expect(t.run.out).toContain(PROOF);
    expect(runs(p)).toEqual(more(before, 1, 1));
    expect(t.line, t.run.out.slice(-4000)).toContain('issue-2: merged');
    expect(p.runOut['line_verified']).toMatch(/^[0-9a-f]{64}\+green$/);
    expect(onMain(p, 'src/two.js')).toBe(true);
  });

  it('a slow run leaves the missing review to a restarted run, which lands the change', () => {
    const p = turnOfTwo('proof-slow');
    const d = dispatched(p).at(-1)!;
    const event = { EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: d.change, INPUT_TURN: d.turn };
    ok(p.job('run', event, { AGENT_FILE: 'src/unused.js', AGENT_VERIFY_EDIT: 'src/two.js' }));
    const before = runs(p);
    // The time is used up when the run gets to the proof: it verifies, and the review is all that is missing.
    let slowed = false;
    const slow = ok(p.job('run', event, { AGENT_FILE: 'src/unused.js' }, (run) => {
      const out = run.replace('  PROOF_DONE=1\n', '  PROOF_DONE=1\n  SECONDS=100000\n');
      slowed ||= out !== run;
      return out;
    }));
    expect(slowed).toBe(true);
    expect(p.runOut['ai_stage'], slow.out).toBe('ai-review');
    expect(p.runOut['out_of_time']).toBe('yes');
    expect(p.runOut['line_verified']).toMatch(/^[0-9a-f]{64}$/);
    ok(p.job('restart', event));
    expect(p.restarted).toBe('yes');
    ok(p.job('line', event));
    const next = turn(p);
    ok(next.run);
    expect(next.line, next.run.out.slice(-4000)).toContain('issue-2: merged');
    expect(runs(p)).toEqual(more(before, 1, 1));
    expect(onMain(p, 'src/two.js')).toBe(true);
  });

  /** Change 2 was stopped at a criterion that its reviewer cannot check, a person accepted it, and it has its turn. */
  function acceptedTurn(name: string): Pipe {
    const p = pipeline(name, { aiReview: true });
    finish(p, 1, 'one.js');
    writeFileSync(stateOf(p, 2), JSON.stringify({ ...read(p, 1), pr: null, merged: false, prLabels: [], issueLabels: [], events: [], comments: [], commentLog: [], reviews: [], requested: [], issueComments: [], dispatched: [] }));
    const env = { AGENT_FILE: 'test/two.test.js', AGENT_UNVERIFIED: '1' };
    ok(p.job('run', { EVENT_NAME: 'issues', ISSUE_NUMBER: '2', SENDER_LOGIN: 'alice' }, env));
    approve(p, 2, 'spec');
    ok(p.job('run', labeled, env));
    approve(p, 2, 'plan');
    expect(ok(p.job('run', labeled, env)).out).toContain('stage await-ai-review-help');
    accept(p);
    expect(ok(p.job('run', labeled, env)).stage).toBe('deploy');
    ok(p.job('deploy', labeled, env));
    ok(command(p, 1, '/zforge merge').run);
    command(p, 2, '/zforge merge');
    expect(dispatched(p).map((d) => d.change)).toEqual(['issue-2']);
    return p;
  }

  it('an accepted criterion with a repair of a test lands, also after an answered question', () => {
    const p = acceptedTurn('proof-accepted');
    asked(p, { edit: 'test/two.test.js', env: { AGENT_UNVERIFIED: '1' }, stage: 'await-ai-review-help' });
    const before = runs(p);
    // With a criterion unchecked the answer is read by a full review: only the verification is missing.
    const r = decide(p, { AGENT_UNVERIFIED: '1' });
    expect(r.out).toContain(PROOF);
    expect(runs(p)).toEqual(more(before, 1, 1));
    expect(p.runOut['line_verified']).toMatch(/^[0-9a-f]{64}\+accepted:2$/);
    expect(r.line, r.out.slice(-4000)).toContain('issue-2: merged');
    expect(git(p, 'show main:test/two.test.js')).toContain('// adapted');
    expect(bodies(p, 2, 'Nobody checked again: criterion 2.').filter((b) => b.includes('zforge is merging')), r.line).toHaveLength(1);
  });

  it('no proof for a turn without a repair', () => {
    const p = turnOfTwo('proof-clean');
    asked(p, { edit: false });
    const before = runs(p);
    const r = decide(p);
    expect(r.out).not.toContain(PROOF);
    expect(runs(p)).toEqual(more(before, 0, 1));
  });

  it('no proof when the default branch has moved: a turn follows with new code', () => {
    const p = turnOfTwo('proof-moved');
    asked(p);
    onMainNow(p, 'src/three.js', 'three');
    const r = decide(p);
    expect(r.out).not.toContain(PROOF);
  });

  it('no proof for a high-risk change', () => {
    const p = turnOfTwo('proof-high', { high: true });
    asked(p);
    const before = runs(p);
    expect(decide(p).out).not.toContain(PROOF);
    write(p, 2, (s) => { s.reviews.push({ author: { login: 'rev1' }, state: 'APPROVED', submittedAt: new Date(Date.now() + 1000).toISOString(), commit_id: git(p, `rev-parse refs/heads/${branchOf(2)}`) }); });
    const done = ok(p.job('run', labeled, { AGENT_FILE: 'src/unused.js' }));
    expect(done.out).toContain('stage done');
    expect(done.out).not.toContain(PROOF);
    expect(runs(p)).toEqual(more(before, 0, 1));
  });

  it('no proof when a label newer than the review lets the change go on', () => {
    const p = turnOfTwo('proof-label');
    const t = turn(p, { AGENT_VERIFY_EDIT: 'src/two.js', AGENT_UNVERIFIED: '1' });
    expect(ok(t.run).out).toContain('stage await-ai-review-help');
    accept(p);
    const before = runs(p);
    const done = ok(p.job('run', labeled, { AGENT_FILE: 'src/unused.js' }));
    expect(done.out).toContain('stage done');
    expect(done.out).not.toContain(PROOF);
    expect(runs(p)).toEqual(before);
  });

  it('a new review that asks again leaves the change waiting, without a loop', () => {
    const p = turnOfTwo('proof-asks');
    asked(p);
    const before = { ...runs(p), main: main(p), turns: dispatched(p).length };
    const r = decide(p, { AGENT_ASK: 'd2' });
    expect(r.out).toContain(PROOF);
    expect(r.out).toContain('stage await-decision');
    expect(runs(p)).toEqual(more(before, 1, 2));
    expect(main(p), r.line).toBe(before.main);
    expect(dispatched(p)).toHaveLength(before.turns);
    expect(git(p, `show ${branchOf(2)}:zforge-evidence/issue-2/ai-review.json`)).toContain('Which way is meant by d2?');
  });
});

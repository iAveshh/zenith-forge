import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { approve, bodies, branchOf, command, dispatched, finish, git, main, ok, onMain, prOf, read, stateOf, tick, tipOfBranch, turn, verifyRuns, write } from './helpers/merge-line.js';
import { pipeline, usePipelineBundle, type Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

const NOBODY = 'Nobody checked again: criterion 2. A person had accepted that with the label `zforge:ai-review-override`.';
const UNVERIFIED = { AGENT_UNVERIFIED: '1' };
const labeled = { EVENT_NAME: 'pull_request', PR_NUMBER: String(prOf(2)), PR_HEAD_REF: branchOf(2) };
const record = (p: Pipe): { green: boolean; at: string; criteria: { criterion: number; verdict: string }[] } =>
  JSON.parse(git(p, `show ${branchOf(2)}:zforge-evidence/issue-2/ai-review.json`)) as ReturnType<typeof record>;

/**
 * Change 2 stops because its reviewer cannot check criterion 2; alice accepts that with the label and asks to merge
 * after change 1 has landed, so change 2 has its turn.
 */
function toTurn(p: Pipe): void {
  // Change 2 gets its own state file, as finish() gives a further change.
  writeFileSync(stateOf(p, 2), JSON.stringify({ ...read(p, 1), pr: null, merged: false, prLabels: [], issueLabels: [], events: [], comments: [], commentLog: [], reviews: [], requested: [], issueComments: [], dispatched: [] }));
  const env = { AGENT_FILE: 'src/two.js', ...UNVERIFIED };
  ok(p.job('run', { EVENT_NAME: 'issues', ISSUE_NUMBER: '2', SENDER_LOGIN: 'alice' }, env));
  approve(p, 2, 'spec');
  ok(p.job('run', labeled, env));
  approve(p, 2, 'plan');
  const built = ok(p.job('run', labeled, env));
  expect(built.out).toContain('stage await-ai-review-help');
  expect(record(p).green).toBe(false);

  tick();
  const at = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  write(p, 2, (s) => {
    s.prLabels.push('zforge:ai-review-override');
    s.events.push({ id: s.events.length + 1, event: 'labeled', label: { name: 'zforge:ai-review-override' }, actor: { login: 'alice' }, created_at: at });
  });
  tick();
  const done = ok(p.job('run', labeled, env));
  expect(done.stage, done.out).toBe('deploy');
  ok(p.job('deploy', labeled, env));

  ok(command(p, 1, '/zforge merge').run);
  expect(onMain(p, 'src/one.js')).toBe(true);
  command(p, 2, '/zforge merge');
  expect(dispatched(p).map((d) => d.change)).toEqual(['issue-2']);
}

describe('the merge line in the workflow (6): what a person accepted', { timeout: 900_000 }, () => {
  it('stays accepted for the code of the turn: it lands and says what nobody checked again', () => {
    const p = pipeline('line-accepted', { aiReview: true });
    finish(p, 1, 'one.js');
    toTurn(p);
    const before = { verify: verifyRuns(p), record: record(p).at };
    const t = turn(p, UNVERIFIED);
    ok(t.run);
    expect(t.line, t.run.out.slice(-3000)).toContain('issue-2: merged');
    expect(onMain(p, 'src/two.js')).toBe(true);
    expect(verifyRuns(p)).toBe(before.verify + 1);
    // A new review of the merged code, with the same criterion unverified again.
    const rec = JSON.parse(git(p, `show main:zforge-evidence/issue-2/ai-review.json`)) as ReturnType<typeof record>;
    expect(rec.at).not.toBe(before.record);
    expect(rec.green).toBe(false);
    expect(rec.criteria.find((c) => c.criterion === 2)?.verdict).toBe('unverified');
    expect(p.runOut['line_verified']).toMatch(/^[0-9a-f]{64}\+accepted:2$/);
    // The note that the change is ready says it too.
    const told = bodies(p, 2, 'Nobody checked again: criterion').filter((b) => b.includes('zforge is merging'));
    expect(told, t.line).toHaveLength(1);
    expect(told[0]).toContain(NOBODY);
  });

  it('does not land when the verify step of the turn adapts a file', () => {
    const p = pipeline('line-accepted-edit', { aiReview: true });
    finish(p, 1, 'one.js');
    toTurn(p);
    const before = main(p);
    const t = turn(p, { ...UNVERIFIED, AGENT_VERIFY_EDIT: 'src/two.js' });
    ok(t.run);
    expect(git(p, `show ${tipOfBranch(p, 2)}:src/two.js`)).toContain('// adapted');
    expect(main(p), t.line).toBe(before);
    expect(onMain(p, 'src/two.js')).toBe(false);
    expect(p.runOut['line_verified'], t.run.out.slice(-3000)).toMatch(/^[0-9a-f]{64}\+accepted:2$/);
    expect(bodies(p, 2, 'a person had accepted a criterion, and the repair touches more than tests'), t.line).toHaveLength(1);
  });
});

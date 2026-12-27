import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AFTER_VERDICT, agentRuns, approve, bodies, branchOf, clone, command, conflicting, dispatched, finish, git, leave, limitComments, lineState, main, ok, onMain, onMainNow, patch, say, tick, tipOf, tipOfBranch, turn, turnWith, write } from './helpers/merge-line.js';
import { pipeline, usePipelineBundle } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

describe('the merge line in the workflow (1)', { timeout: 900_000 }, () => {
  it('two finished changes both land, the second tested with the first; an early command runs no agent', () => {
    const p = pipeline('line-two');
    // A merge command at a change that waits for its plan: no agent, no push, one answer.
    ok(p.job('run', { EVENT_NAME: 'issues', ISSUE_NUMBER: '1', SENDER_LOGIN: 'alice' }));
    approve(p, 1, 'spec');
    ok(p.job('run', { EVENT_NAME: 'pull_request', PR_NUMBER: '5', PR_HEAD_REF: branchOf(1) }));
    const before = { agents: agentRuns(p), tip: p.tip() };
    const early = command(p, 1, '/zforge merge');
    ok(early.run);
    expect(early.run.out).toContain('a /zforge merge run at stage await-plan-approval');
    expect(agentRuns(p)).toBe(before.agents);
    expect(p.tip()).toBe(before.tip);
    expect(bodies(p, 1, 'zforge:line-not-finished')).toHaveLength(1);
    expect(dispatched(p)).toEqual([]);
    approve(p, 1, 'plan');
    ok(p.job('run', { EVENT_NAME: 'pull_request', PR_NUMBER: '5', PR_HEAD_REF: branchOf(1) }, { AGENT_FILE: 'src/one.js' }));
    ok(p.job('deploy', { EVENT_NAME: 'pull_request', PR_NUMBER: '5', PR_HEAD_REF: branchOf(1) }));
    finish(p, 2, 'two.js');

    const first = command(p, 1, '/zforge merge');
    ok(first.run);
    expect(first.line).toContain('issue-1: merged');
    expect(onMain(p, 'src/one.js')).toBe(true);
    // The second is behind now: it gets a turn.
    const second = command(p, 2, '/zforge merge');
    ok(second.run);
    expect(second.line).toContain('issue-2: it is its turn');
    expect(dispatched(p)).toEqual([{ change: 'issue-2', turn: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
    const agents = agentRuns(p);
    const asked = bodies(p, 2, '<!-- zforge:review-ready ').length;
    const t = turn(p);
    ok(t.run);
    expect(t.run.out).toContain('stage verify');
    expect(agentRuns(p)).toBe(agents + 1);
    // Not deployed again.
    expect(t.run.stage).toBe('');
    expect(t.line).toContain('issue-2: merged');
    expect(onMain(p, 'src/two.js')).toBe(true);
    // The request already counts: the ready comment of the turn does not ask for it again.
    const ready = bodies(p, 2, '<!-- zforge:review-ready ').slice(asked);
    expect(ready).toHaveLength(1);
    expect(ready[0]).not.toContain('Comment `/zforge merge`');
    expect(ready[0]).toContain('It is in the merge line');
    // The trusted tests of the turn saw the first one's file.
    expect(readFileSync(join(p.dir, 'TESTED_SRC'), 'utf8').trim().split('\n').at(-1)).toBe('["one.js","two.js"]');
    expect(lineState(p)).toEqual({ turn: null, entries: {} });
  });

  it('a high-risk change waits for a new review approval after its turn', () => {
    const p = pipeline('line-high');
    finish(p, 1, 'one.js');
    finish(p, 2, 'two.js', { high: true });
    ok(command(p, 1, '/zforge merge').run);
    const asked = command(p, 2, '/zforge merge');
    ok(asked.run);
    expect(asked.run.out).toContain('stage done');
    const t = turn(p);
    ok(t.run);
    expect(t.run.out).toContain('stage await-review');
    expect(t.line).toContain('issue-2: gave up its turn');
    expect(onMain(p, 'src/two.js')).toBe(false);
    expect(t.run.stage).toBe('');
  });

  it.each([
    ['--marker "$RESOLVE_AT"', `--marker ${'0'.repeat(39)}1`],
    ['--tip "$RESOLVE_OLD"', `--tip ${'0'.repeat(39)}1`],
  ])('a git failure while checking the solution (%s) posts the conflict comment', (from, to) => {
    const p = conflicting(`line-check-fails-${from.slice(2, 5)}`);
    const d = dispatched(p).at(-1)!;
    const event = { EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: d.change, INPUT_TURN: d.turn };
    const run = p.job('run', event, {}, (r) => {
      expect(r).toContain(from);
      return r.replaceAll(from, () => to);
    });
    ok(run);
    const comment = bodies(p, 2, 'zforge:resolve-help');
    expect(comment, run.out).toHaveLength(1);
    expect(comment[0]).toContain('could not be checked');
    expect(onMain(p, 'src/page.js') && git(p, 'show main:src/page.js')).toBe('// one');
    expect(ok(p.job('line', event)).out).toContain('issue-2: gave up its turn');
  });

  it('a resolve run stopped at the limit after a person pushed: they are told the branch was not put back', () => {
    const p = conflicting('line-limit-person');
    const t = turn(p, { AGENT_LIMIT_AT: 'resolve', AGENT_LIMIT_LATE: '1', AGENT_PERSON: 'after' });
    expect(git(p, `show ${branchOf(2)}:person.txt`)).toBe('mine');
    expect(bodies(p, 2, 'was not put back'), t.run.out.slice(-3000)).toHaveLength(1);
    expect(limitComments(p, 2)).toHaveLength(1);
  });

  it('a long log does not hide a merge with conflicts that was left on the branch', () => {
    const p = conflicting('line-left-long');
    tick();
    // More than a pipe holds, behind the merge: a reader that stops at the first match breaks the writer's pipe.
    writeFileSync(join(p.dir, 'long'), 'x'.repeat(400_000));
    leave(p, 2, 'git commit -q --allow-empty -F ../long && git push -q origin HEAD');
    const agents = agentRuns(p);
    const t = turn(p);
    ok(t.run);
    expect(bodies(p, 2, 'zforge:resolve-left'), t.run.out.slice(-3000)).toHaveLength(1);
    expect(agentRuns(p)).toBe(agents);
  });

  it('a person pushes between the check and the put-back: their commit stays and a person is asked', () => {
    const p = conflicting('line-person-late');
    const hook = join(p.dir, 'push.sh');
    writeFileSync(hook, `cd "${p.dir}" && git clone -q -b ${branchOf(2)} "${p.origin}" late && cd late && git config user.email h@h && git config user.name human && echo mine > person.txt && git add person.txt && git commit -qm person && PUSHER=alice git push -q origin HEAD\n`);
    const t = turnWith(p, patch(AFTER_VERDICT, (f) => `bash "${hook}"\n  ${f}`), { AGENT_RESOLVE: 'markers' });
    expect(git(p, `ls-tree --name-only ${branchOf(2)} -- person.txt`), t.run.out).toBe('person.txt');
    expect(bodies(p, 2, 'was not put back'), t.run.out).toHaveLength(1);
    expect(onMain(p, 'person.txt')).toBe(false);
  });

  it('a turn dispatched for a closed pull request ends and opens no new one (AI reviewer off)', () => {
    const p = pipeline('line-closed');
    finish(p, 1, 'one.js');
    finish(p, 2, 'two.js');
    ok(command(p, 1, '/zforge merge').run);
    command(p, 2, '/zforge merge');
    expect(dispatched(p).map((d) => d.change)).toEqual(['issue-2']);
    write(p, 2, (s) => { s.merged = true; });
    const before = { agents: agentRuns(p), tip: tipOfBranch(p, 2) };
    const t = turn(p);
    ok(t.run);
    expect(t.run.out).toContain('has no open pull request; the dispatched run stops');
    expect(readFileSync(p.log, 'utf8').split('\n').filter((l) => l.startsWith('gh pr create'))).toHaveLength(2);
    expect(agentRuns(p)).toBe(before.agents);
    expect(tipOfBranch(p, 2)).toBe(before.tip);
  });

  it('a turn whose client checks never start is held, and the next change starts', () => {
    const p = pipeline('line-ci', { ci: { requiredChecks: ['build'] } });
    const green = { tip: [{ kind: 'run', name: 'build', status: 'completed', conclusion: 'success', at: '2026-12-20T10:00:00Z' }] };
    write(p, 1, (s) => { s.checks = green; });
    finish(p, 1, 'one.js');
    finish(p, 2, 'two.js');
    finish(p, 3, 'three.js');
    ok(command(p, 1, '/zforge merge').run);
    command(p, 2, '/zforge merge');
    command(p, 3, '/zforge merge');
    expect(dispatched(p).map((d) => d.change)).toEqual(['issue-2']);
    // The bot's push of the turn starts no checks. Short polls: the wait ends after two seconds.
    write(p, 2, (s) => { s.checks = {}; });
    const d = dispatched(p).at(-1)!;
    const event = { EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: d.change, INPUT_TURN: d.turn };
    const run = ok(p.job('run', event, {}, (r) => r.replace('CI_POLL=45', 'CI_POLL=1').replace('ci_wait_checks "$CI_LEFT" "$CI_GRACE"', 'ci_wait_checks 2 2')));
    expect(run.out).toContain('stage await-ci');
    const line = ok(p.job('line', event)).out;
    expect(line).toContain('issue-2: gave up its turn');
    expect(line).toContain('issue-3: it is its turn');
    expect(onMain(p, 'src/two.js')).toBe(false);
  });

  it('a protected file pushed during resolve on the branch of before the merge is still a violation', () => {
    const p = conflicting('line-resolve-protected');
    onMainNow(p, '.github/CODEOWNERS', '* @alice');
    const tip = tipOf(p, 2);
    const hook = join(p.dir, 'protected.sh');
    writeFileSync(hook, `cd "${p.dir}" && git clone -q -b ${branchOf(2)} "${p.origin}" sneak && cd sneak && git config user.email b@b && git config user.name bot && mkdir -p .claude && echo x > .claude/settings.json && git add -f .claude && git commit -qm sneak && git push -q origin HEAD\n`);
    const t = turnWith(p, patch('  work_close || viol=1\n  tools_dirty', (f) => `[ "$stage" != resolve ] || bash "${hook}"\n${f}`), { AGENT_RESOLVE: 'nothing' });
    expect(bodies(p, 2, "the agent changed protected files or git's own state"), t.run.out.slice(-3000)).toHaveLength(1);
    expect(tipOf(p, 2)).toBe(tip);
  });

  it('line_verified is the run\'s last word, also when empty: an earlier line in the output file does not count', () => {
    const p = pipeline('line-last-word');
    ok(p.job('run', { EVENT_NAME: 'issues', ISSUE_NUMBER: '1', SENDER_LOGIN: 'alice' }, {}, patch('\nline_out\n', (f) => `\necho "line_verified=${'a'.repeat(64)}" >> "$GITHUB_OUTPUT"${f}`)));
    // A run that causes no job `line`: the restart job reads this output all the same.
    expect(p.runOut['line']).toBe('');
    expect(p.runOut['line_verified']).toBe('');
  });

  it('with the line off, /zforge merge is answered once and nothing else happens', () => {
    const p = pipeline('line-off', { mergeLine: false });
    ok(p.job('run', { EVENT_NAME: 'issues', ISSUE_NUMBER: '1', SENDER_LOGIN: 'alice' }));
    const before = { agents: agentRuns(p), tip: tipOfBranch(p, 1) };
    const event = { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: '5', COMMENT_ID: String(say(p, 1, '/zforge merge')) };
    const run = ok(p.job('run', event));
    expect(bodies(p, 1, 'the merge line is switched off'), run.out.slice(-3000)).toHaveLength(1);
    expect(bodies(p, 1, 'Merge the pull request yourself')).toHaveLength(1);
    ok(p.job('run', event));
    expect(bodies(p, 1, 'the merge line is switched off')).toHaveLength(1);
    expect(agentRuns(p)).toBe(before.agents);
    expect(tipOfBranch(p, 1)).toBe(before.tip);
  });
});

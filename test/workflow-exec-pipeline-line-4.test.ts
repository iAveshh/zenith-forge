import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AFTER_VERDICT, LEFT, agentRuns, approve, bodies, branchOf, clone, command, conflicting, dispatched, finish, git, limitComments, lineState, main, ok, onMain, onMainNow, patch, prOf, read, restarting, say, tick, tipOfBranch, turn, turnWith, verifyRuns, write } from './helpers/merge-line.js';
import { ISSUE, LABELED, localPush, pipeline, sh, toLocalBuild, usePipelineBundle } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

describe('the merge line in the workflow (4)', { timeout: 900_000 }, () => {
  it('a locally run change that is behind at its turn is not merged: it asks for zforge run', () => {
    const p = pipeline('line-local');
    finish(p, 1, 'one.js');
    finish(p, 2, 'two.js');
    // From now on a member runs the second change: no CI agent for it.
    write(p, 2, (s) => { s.issueLabels = ['zforge:local']; });
    // Its first local run stamps the spec and plan, so both are approved again.
    const labeled = { EVENT_NAME: 'pull_request', PR_NUMBER: String(prOf(2)), PR_HEAD_REF: branchOf(2) };
    ok(p.job('run', labeled));
    approve(p, 2, 'spec');
    approve(p, 2, 'plan');
    expect(ok(p.job('run', labeled)).out).toContain('stage done');
    ok(command(p, 1, '/zforge merge').run);
    const asked = command(p, 2, '/zforge merge');
    ok(asked.run);
    expect(asked.line, asked.run.out).toContain('issue-2: it is its turn');
    const agents = agentRuns(p);
    const t = turn(p);
    ok(t.run);
    expect(bodies(p, 2, 'its steps run on your computer')).toHaveLength(1);
    // It gave up its turn: the description must not say that it is in turn and that nothing is needed.
    expect(read(p, 2).prBody).not.toContain('zforge merges it in its turn');
    expect(read(p, 2).prBody).toContain('The newest zforge comment below says where this change stands.');
    expect(t.line).toContain('issue-2: gave up its turn');
    expect(agentRuns(p)).toBe(agents);
    expect(onMain(p, 'src/two.js')).toBe(false);
  });

  it.each([
    ['before', 'both'],
    ['after', 'markers'],
  ])('a person pushes %s the builder pushes: the branch is not put back over their commit', (when, mode) => {
    const p = conflicting(`line-person-${when}`);
    const t = turn(p, { AGENT_PERSON: when, AGENT_RESOLVE: mode });
    expect(git(p, `show ${branchOf(2)}:person.txt`)).toBe('mine');
    const comment = bodies(p, 2, 'zforge:resolve-help');
    expect(comment, t.run.out).toHaveLength(1);
    expect(comment[0]).toContain('The branch was not put back');
    expect(onMain(p, 'person.txt')).toBe(false);
    // Their push ends the request, so the change leaves the line.
    expect(t.line).toContain('issue-2: taken out (pushed-after)');
  });

  it('a resolve run stopped at the usage limit: the branch is put back and only the limit is said', () => {
    const p = conflicting('line-limit-resolve');
    const code = git(p, `rev-parse ${branchOf(2)}:src/page.js`);
    const t = turn(p, { AGENT_LIMIT_AT: 'resolve' });
    expect(t.run.rc).not.toBe(0);
    expect(git(p, `rev-parse ${branchOf(2)}:src/page.js`)).toBe(code);
    expect(git(p, `log --format=%s main..${branchOf(2)}`)).not.toContain('merge with conflicts');
    expect(limitComments(p, 2), t.run.out.slice(-3000)).toHaveLength(1);
    expect(bodies(p, 2, 'zforge:resolve-help')).toEqual([]);
    expect(bodies(p, 2, 'zforge:line-held')).toEqual([]);
    expect(t.run.out).toContain('not posted, the run stopped at a usage limit');
    expect(lineState(p)).toEqual({ turn: null, entries: { 'issue-2': { request: expect.any(Number), state: 'queued', paused: expect.any(String) } } });
  });

  it.each([
    ['nothing since', 'true'],
    ['a person pushed since', 'echo mine > person.txt && git add person.txt && git commit -qm person && PUSHER=alice git push -q origin HEAD'],
  ])('a merge with conflicts that a dead run left on the branch, %s: never moved back, a person is asked, no agent', (_, after) => {
    const p = conflicting(`line-left-${after.length}`);
    tick();
    sh(p.dir, `${clone(p, 2, 'left')} && N=2 && ${LEFT} && ${after}`);
    const tip = tipOfBranch(p, 2);
    const agents = agentRuns(p);
    const t = turn(p);
    ok(t.run);
    const comment = bodies(p, 2, 'zforge:resolve-left');
    expect(comment, t.run.out).toHaveLength(1);
    expect(comment[0]).toContain('src/page.js');
    expect(tipOfBranch(p, 2)).toBe(tip);
    expect(agentRuns(p)).toBe(agents);
    expect(p.runOut['line_stage']).toBe('await-conflict-help');
    expect(onMain(p, 'src/page.js') && git(p, 'show main:src/page.js')).toBe('// one');
  });

  it('markers pushed while the activity list lags: the change is not merged', () => {
    const p = conflicting('line-lag');
    const lag = (run: string): string => patch(AFTER_VERDICT, (f) => `cp "$RUNNER_TEMP/act" "$ORIGIN_PATH.activity"\n  ${f}`)(
      patch('  verdict="$(tcli update resolve-check', (f) => `  cp "$ORIGIN_PATH.activity" "$RUNNER_TEMP/act"; sed -i '$d' "$ORIGIN_PATH.activity"\n${f}`)(run));
    const t = turnWith(p, lag, { AGENT_RESOLVE: 'markers' });
    ok(t.run);
    expect(git(p, 'show main:src/page.js')).toBe('// one');
    expect(p.runOut['line_stage']).toBe('await-conflict-help');
    expect(t.line).toContain('issue-2: gave up its turn');
  });

  it('a person pushes right before the description is updated and asks again: the pushed file does not reach main', () => {
    const p = pipeline('line-late-push');
    finish(p, 1, 'one.js');
    const hook = join(p.dir, 'push.sh');
    writeFileSync(hook, `cd "${p.dir}" && git clone -q -b ${branchOf(1)} "${p.origin}" late && cd late && git config user.email h@h && git config user.name human && echo x > person.txt && git add person.txt && git commit -qm person && PUSHER=alice git push -q origin HEAD\n`);
    const anchor = '[ -z "$PR" ] || [ -n "$PR_QUIET" ] || pr_edit';
    const main0 = main(p);
    const first = command(p, 1, '/zforge merge', {
      mutate: (run) => {
        expect(run).toContain(anchor);
        return run.replace(anchor, () => `bash "${hook}"\n${anchor}`);
      },
      between: () => void say(p, 1, '/zforge merge'),
    });
    ok(first.run);
    expect(tipOfBranch(p, 1)).not.toBe('');
    expect(git(p, `ls-tree --name-only ${branchOf(1)} -- person.txt`)).toBe('person.txt');
    expect(main(p)).toBe(main0);
    expect(onMain(p, 'person.txt')).toBe(false);
    expect(first.line).toContain('issue-1: main or the branch moved');
  });

  it('a restarted run that is handed another code signature verifies again', () => {
    const { p, verified } = restarting('line-restart-forged');
    const next = turn(p, {}, { ...dispatched(p).at(-1)!, verified: 'a'.repeat(64) });
    ok(next.run);
    expect(verifyRuns(p)).toBe(verified + 1);
    expect(next.line, next.run.out.slice(-3000)).toContain('issue-2: merged');
  });

  it('a protected file changed by main is no violation of a builder that solves the conflict', () => {
    const p = conflicting('line-main-protected');
    onMainNow(p, '.github/CODEOWNERS', '* @alice');
    const t = turn(p);
    expect(t.line, t.run.out.slice(-3000)).toContain('issue-2: merged');
    expect(bodies(p, 2, "the agent changed protected files or git's own state")).toEqual([]);
  });

  it('a locally run change: only the run that tests the code reports it verified, and an unchanged one still merges', () => {
    const p = pipeline('line-local-verified');
    toLocalBuild(p);
    ok(localPush(p, 'build', { 'src/feature.js': 'module.exports = 1;\n' }));
    const verified = ok(localPush(p, 'verify'));
    expect(verified.stage, verified.out).toBe('deploy');
    expect(p.runOut['line_verified'], verified.out).toBe(p.codeSig(p.tip()));
    ok(p.job('deploy', LABELED));
    // A later run only finds the record on the branch.
    ok(p.job('run', LABELED));
    expect(p.runOut['line_verified']).toBe('');
    const asked = command(p, 1, '/zforge merge');
    ok(asked.run);
    expect(asked.line, asked.run.out.slice(-3000)).toContain('issue-1: merged');
    expect(onMain(p, 'src/feature.js')).toBe(true);
  });

  it('a change whose turns keep stopping at a usage limit does not starve the next one', () => {
    const p = pipeline('line-starve');
    finish(p, 1, 'one.js');
    finish(p, 2, 'two.js');
    finish(p, 3, 'three.js');
    ok(command(p, 1, '/zforge merge').run);
    command(p, 2, '/zforge merge');
    turn(p, { AGENT_LIMIT_AT: 'verify' });
    command(p, 3, '/zforge merge');
    expect(dispatched(p).map((d) => d.change)).toEqual(['issue-2', 'issue-3']);
    const t = turn(p);
    expect(t.line, t.run.out.slice(-3000)).toContain('issue-3: merged');
    expect(t.line).toContain('issue-2: it is its turn');
  });

  it('a /zforge merge comment on an unfinished change starts no agent and leaves its description; the finished one is redrawn', () => {
    const p = pipeline('line-desc');
    ok(p.job('run', ISSUE));
    approve(p, 1, 'spec');
    ok(p.job('run', LABELED));
    approve(p, 1, 'plan');
    const before = p.gh()['prBody'];
    const agents = agentRuns(p);
    ok(command(p, 1, '/zforge merge').run);
    expect(agentRuns(p)).toBe(agents);
    expect(p.gh()['prBody']).toBe(before);
    ok(p.job('run', LABELED));
    ok(p.job('deploy', LABELED));
    ok(command(p, 1, '/zforge merge').run);
    // The request counts, so the redrawn description asks nobody for anything.
    expect(p.gh()['prBody']).toContain('This change is in the merge line, and zforge merges it in its turn.');
    expect(p.gh()['prBody']).not.toContain('Your turn: merge this change');
  });
});

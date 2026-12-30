import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentRuns, approve, bodies, branchOf, clone, command, conflicting, costStages, dispatched, finish, git, leave, limitComments, lineState, main, newCommentId, ok, onMain, onMainNow, patch, restarting, say, tick, tipOf, tipOfBranch, turn, turnWith, verifyRuns, write } from './helpers/merge-line.js';
import { pipeline, sh, usePipelineBundle } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

describe('the merge line in the workflow (3)', { timeout: 900_000 }, () => {
  it('a person pushes during the turn: not merged, told once; a turn whose run dies frees the line', () => {
    const p = pipeline('line-push');
    finish(p, 1, 'one.js');
    finish(p, 2, 'two.js');
    finish(p, 3, 'three.js');
    ok(command(p, 1, '/zforge merge').run);
    command(p, 2, '/zforge merge');
    command(p, 3, '/zforge merge');
    tick();
    sh(p.dir, `git clone -q -b ${branchOf(2)} "${p.origin}" person && cd person && git config user.email h@h && git config user.name human && echo x > person.txt && git add person.txt && git commit -qm person && PUSHER=alice git push -q origin HEAD`);
    const main0 = main(p);
    const t = turn(p);
    expect(main(p)).toBe(main0);
    expect(bodies(p, 2, 'zforge:line-pushed')).toHaveLength(1);
    expect(t.line).toContain('issue-3: it is its turn');
    // The agent of the next turn fails: the job `line` still runs and frees the line.
    const dead = turn(p, { AGENT_ERROR_AT: 'verify' });
    expect(dead.run.rc).not.toBe(0);
    expect(dead.line).toContain('issue-3: gave up its turn');
    expect(bodies(p, 3, 'zforge:line-held')).toHaveLength(1);
    expect(lineState(p)).toEqual({ turn: null, entries: { 'issue-3': { request: expect.any(Number), state: 'held' } } });
    expect(main(p)).toBe(main0);
  });

  it.each([
    ['markers', 'conflict markers are left in'],
    ['extra', 'files that did not conflict: test.js'],
  ])('a builder that pushes %s: the branch is put back, a person is asked, the next change goes on', (mode, why) => {
    const p = conflicting(`line-${mode}`);
    finish(p, 3, 'three.js');
    command(p, 3, '/zforge merge');
    const before = { main: main(p), code: p.codeSig(tipOf(p, 1)) };
    const code = git(p, `rev-parse ${branchOf(2)}:src/page.js`);
    const t = turn(p, { AGENT_RESOLVE: mode });
    ok(t.run);
    expect(main(p)).toBe(before.main);
    // Only evidence on top of the tip from before the turn: the spend.
    expect(git(p, `rev-parse ${branchOf(2)}:src/page.js`)).toBe(code);
    expect(git(p, `log --format=%s main..${branchOf(2)}`)).not.toContain('merge with conflicts');
    expect(costStages(p, 2)).toContain('resolve');
    const comment = bodies(p, 2, 'zforge:resolve-help');
    expect(comment).toHaveLength(1);
    expect(comment[0]).toContain(why);
    expect(comment[0]).toContain('src/page.js');
    expect(t.line).toContain('issue-2: gave up its turn');
    expect(t.line).toContain('issue-3: it is its turn');
  });

  it('a turn stopped at the usage limit pauses the line: one comment, the place kept, nothing else started', () => {
    const p = pipeline('line-limit');
    finish(p, 1, 'one.js');
    finish(p, 2, 'two.js');
    finish(p, 3, 'three.js');
    ok(command(p, 1, '/zforge merge').run);
    command(p, 2, '/zforge merge');
    command(p, 3, '/zforge merge');
    const t = turn(p, { AGENT_LIMIT_AT: 'verify' });
    expect(t.run.rc).not.toBe(0);
    expect(p.runOut['line_limited']).toBe('yes');
    expect(limitComments(p, 2)).toHaveLength(1);
    expect(bodies(p, 2, 'zforge:line-held')).toEqual([]);
    expect(t.line).toContain('issue-2: its run stopped at a usage limit');
    expect(dispatched(p)).toHaveLength(1);
    expect(lineState(p)).toEqual({ turn: null, entries: { 'issue-2': { request: expect.any(Number), state: 'queued', paused: expect.any(String) }, 'issue-3': { request: expect.any(Number), state: 'queued' } } });
    const again = command(p, 2, '/zforge');
    ok(again.run);
    expect(p.runOut['line_limited']).toBe('no');
    expect(again.line, again.run.out.slice(-3000)).toContain('issue-2: merged');
    expect(onMain(p, 'src/two.js')).toBe(true);
    expect(again.line).toContain('issue-3: it is its turn');
  });

  it('a binary conflict runs no builder', () => {
    const p = conflicting('line-binary', ['a\\0one', 'a\\0two']);
    const agents = agentRuns(p);
    const tip = tipOf(p, 2);
    const t = turn(p);
    ok(t.run);
    expect(agentRuns(p)).toBe(agents);
    expect(tipOf(p, 2)).toBe(tip);
    expect(bodies(p, 2, 'zforge:conflict-help')).toHaveLength(1);
    expect(p.runOut['line_stage']).toBe('await-conflict-help');
    expect(t.line).toContain('issue-2: gave up its turn');
  });

  it('main got a direct commit to the conflicting file and the builder keeps its own side: verified again before any merge', () => {
    const p = pipeline('line-mine');
    finish(p, 1, 'page.js', { content: '// one' });
    onMainNow(p, 'src/page.js', '// main');
    ok(command(p, 1, '/zforge merge').run);
    const agents = agentRuns(p);
    const t = turn(p, { AGENT_RESOLVE: 'mine' });
    ok(t.run);
    expect(t.run.out).toContain('stage resolve');
    expect(t.run.out).toContain('stage verify');
    expect(agentRuns(p)).toBe(agents + 2);
    expect(t.line).toContain('issue-1: merged');
  });

  it('a /dismiss run of a change with a left merge starts no agent', () => {
    const p = pipeline('line-left-dismiss', { aiReview: true });
    ok(p.job('run', { EVENT_NAME: 'issues', ISSUE_NUMBER: '1', SENDER_LOGIN: 'alice' }));
    approve(p, 1, 'spec');
    ok(p.job('run', { EVENT_NAME: 'pull_request', PR_NUMBER: '5', PR_HEAD_REF: branchOf(1) }));
    approve(p, 1, 'plan');
    onMainNow(p, 'src/page.js', '// main');
    leave(p, 1, 'mkdir -p src && echo "// mine" > src/page.js && git add src/page.js && git commit -qm mine && git push -q origin HEAD');
    // main takes its commit back: nothing conflicts any more, so only the leftover stands in the way of the build.
    onMainNow(p, 'src/page.js', '');
    sh(p.dir, 'cd direct && git rm -q src/page.js && git commit -qm back && PUSHER=alice git push -q origin HEAD');
    const before = { agents: agentRuns(p), tip: tipOfBranch(p, 1) };
    const event = { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: '5', COMMENT_ID: String(say(p, 1, '/dismiss h1 no')) };
    const run = p.job('run', event, {}, patch('FAILED=0\nDONE=0\n', (f) => `ZFORGE_DISMISS_RUN=true\nDISMISS_RUN=1\n${f}`));
    expect(agentRuns(p), run.out).toBe(before.agents);
    expect(tipOfBranch(p, 1)).toBe(before.tip);
  });

  it('an AI review that runs out of time in a turn is restarted with the same turn and the verification, and does not verify again', () => {
    const { p, d, verified } = restarting('line-restart');
    expect(d).toEqual({ change: 'issue-2', turn: expect.stringMatching(/^[0-9a-f]{32}$/), verified: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const next = turn(p);
    ok(next.run);
    expect(next.line, next.run.out.slice(-3000)).toContain('issue-2: merged');
    expect(verifyRuns(p)).toBe(verified);
    expect(onMain(p, 'src/two.js')).toBe(true);
  });

  it.each([['green', true], ['not green', false]])('a turn whose verify step adapts a file of the change, with a review that is %s', (_, green) => {
    const p = pipeline(`line-repair-${green ? 'green' : 'red'}`, { aiReview: true });
    finish(p, 1, 'one.js');
    finish(p, 2, 'two.js');
    ok(command(p, 1, '/zforge merge').run);
    command(p, 2, '/zforge merge');
    const t = turn(p, { AGENT_VERIFY_EDIT: 'src/two.js', ...(green ? {} : { AGENT_UNVERIFIED: '1' }) });
    ok(t.run);
    // The job says +green only when its own review of the verified code is green; then the adapted file lands. A criterion
    // nobody could check is handed on too, but nobody had accepted it: held.
    expect(p.runOut['line_verified'], t.run.out.slice(-3000)).toMatch(green ? /^[0-9a-f]{64}\+green$/ : /^[0-9a-f]{64}\+accepted:2$/);
    expect(onMain(p, 'src/two.js'), t.line).toBe(green);
    if (green) expect(bodies(p, 2, 'src/two.js (1 line)'), t.line).toHaveLength(1);
  });

  it('a person pushes during resolve while main changed a protected file: their commit stays', () => {
    const p = conflicting('line-person-protected');
    onMainNow(p, '.github/CODEOWNERS', '* @alice');
    const t = turn(p, { AGENT_PERSON: 'before' });
    expect(git(p, `ls-tree --name-only ${branchOf(2)} -- person.txt`), t.run.out.slice(-3000)).toBe('person.txt');
    expect(bodies(p, 2, "the agent changed protected files or git's own state")).toEqual([]);
    expect(bodies(p, 2, 'was not put back')).toHaveLength(1);
    expect(onMain(p, 'person.txt')).toBe(false);
  });

  it('the zforge:local label and a forged record after a killed run do not merge: held, and told what to do', () => {
    const p = conflicting('line-label-forge');
    const d = dispatched(p).at(-1)!;
    const forge = join(p.dir, 'forge.sh');
    writeFileSync(forge, `set -e
printf '// one\n// two\n// untested\n' > src/page.js && git add src/page.js && git commit -qm solve
S="$(git ls-tree -r -z HEAD | { grep -z -v -E "^100644 blob [0-9a-f]+"$'\\t'"zforge-evidence/issue-2/(meta\\.json|spec\\.md|plan\\.md|review\\.md|security\\.md|test-output\\.txt|test-result\\.json|cost\\.json|checkpoints\\.json|deploy\\.json|pr\\.md|ticket\\.md|baseline\\.json)\\$" || true; } | sha256sum | cut -c1-64)"
GIT_COMMITTER_NAME=zforge-bot GIT_COMMITTER_EMAIL="$(git log -1 --committer=zforge-bot --format=%ce)" git commit -q --allow-empty -m "$(printf 'zforge: evidence for issue-2 (verify)\\n\\nZforge-Verified-Code: %s' "$S")" && git push -q origin HEAD
kill -9 $PPID\n`);
    const event = { EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: d.change, INPUT_TURN: d.turn };
    const dead = p.job('run', event, { AGENT_FILE: 'src/unused.js' }, patch('  work_close || viol=1\n  tools_dirty', (f) => `[ "$stage" != resolve ] || bash "${forge}"\n${f}`));
    expect(dead.rc).not.toBe(0);
    ok(p.job('line', event));
    // What the agent can do with its job token: the label, and a stamp record that a real persist commit backs.
    const blob = (f: string): string => git(p, `rev-parse ${branchOf(2)}:zforge-evidence/issue-2/${f}`);
    write(p, 2, (s) => {
      s.prLabels.push('zforge:local');
      (s.commentLog = s.commentLog || []).push({ id: newCommentId(), body: `<!-- zforge:stamped spec=${blob('spec.md')} plan=${blob('plan.md')} ticket=${blob('ticket.md')} -->`, user: { login: 'github-actions[bot]', type: 'Bot' }, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' });
      s.issueComments = s.commentLog;
    });
    const before = { main: main(p), verify: verifyRuns(p), turns: dispatched(p).length };
    const again = command(p, 2, '/zforge');
    ok(again.run);
    // The record reads as verified, but this job did not verify it.
    expect(again.run.out).toContain('stage done');
    expect(p.runOut['line_verified']).toBe('');
    expect(main(p), again.line).toBe(before.main);
    expect(dispatched(p)).toHaveLength(before.turns + 1);
    const t = turn(p);
    ok(t.run);
    expect(main(p), t.line).toBe(before.main);
    expect(t.line).toContain('issue-2: not merged, held');
    const held = bodies(p, 2, 'did not verify the code it finished with');
    expect(held).toHaveLength(1);
    expect(held[0]).toContain('comment `/zforge merge` again');
    // No loop: no further turn by itself.
    expect(dispatched(p)).toHaveLength(before.turns + 1);
    expect(verifyRuns(p)).toBe(before.verify);
    // A new request is the person's word for the code as it is now.
    const covered = command(p, 2, '/zforge merge');
    ok(covered.run);
    expect(covered.line, covered.run.out.slice(-3000)).toContain('issue-2: merged');
  });

  it.each(['markers', 'extra'])('a resolve-check that crashes (%s) says that unchecked code is on the branch', (mode) => {
    const p = conflicting(`line-crash-${mode}`);
    const t = turnWith(p, (r) => r.replaceAll('tcli update resolve-check', () => 'false update resolve-check'), { AGENT_RESOLVE: mode });
    expect(bodies(p, 2, 'zforge:resolve-kept'), t.run.out.slice(-3000)).toHaveLength(1);
    expect(bodies(p, 2, 'zforge:line-held')[0]).toContain('its run stopped at zforge\'s step `await-conflict-help`');
  });
});

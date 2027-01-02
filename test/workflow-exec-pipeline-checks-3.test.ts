// The lint and type checks on the short road and on the merge line.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentRuns, checked, lintRuns, ok, record, stages, waitComments, BAD, REPAIR } from './helpers/checks.js';
import { command, dispatched, finish, lineState, onMain, turn } from './helpers/merge-line.js';
import { toBuild } from './helpers/road.js';
import { LABELED, usePipelineBundle, sh, type Obj } from './helpers/workflow-exec-pipeline.js';
usePipelineBundle();

describe('the lint and type checks in the workflow (3)', { timeout: 900_000 }, () => {
  it('the short road runs the checks and repairs what they find', () => {
    const p = checked('checks-road', { opts: { aiReview: true } });
    toBuild(p);
    const built = ok(p.job('run', LABELED, { ...BAD, AGENT_DO_AT: 'ai-fix', AGENT_DO: REPAIR }));
    expect(stages(built.out), built.out).toEqual(['build', 'checks-fix', 'verify', 'ai-review', 'deploy']);
    expect(record(p).parts.lint).toMatchObject({ state: 'passed', repaired: 1 });
    // The short road stays short: no plan and no agent for the verify.
    expect(agentRuns(p, 'draft-plan') + agentRuns(p, 'verify')).toBe(0);
  });

  it('a turn of the merge line goes on over a restart, and a merge command only reads the record', () => {
    const p = checked('checks-line');
    finish(p, 1, 'one.js');
    finish(p, 2, 'two.js');
    ok(command(p, 1, '/zforge merge').run);
    command(p, 2, '/zforge merge');
    const d = dispatched(p).at(-1)!;
    const event = { EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: d.change, INPUT_TURN: d.turn };
    const before = lintRuns(p);
    const handed = ok(p.job('run', event, { AGENT_FILE: 'src/unused.js' }, (run) => run.replace('\nfor i in ', () => '\necho 1000000000 > "$RUNNER_TEMP/zforge-job-start"\nfor i in ')));
    expect(p.runOut['checks_more'], handed.out).toBe('yes');
    expect(p.runOut['line']).toBe('turn');
    expect(lintRuns(p)).toBe(before);
    ok(p.job('restart', event));
    expect(p.restarted).toBe('yes');
    expect(dispatched(p).at(-1)).toMatchObject({ change: 'issue-2', turn: d.turn });
    ok(p.job('line', event));
    expect((lineState(p).turn as Obj).token).toBe(d.turn);
    const next = turn(p);
    ok(next.run);
    expect(next.line, next.run.out.slice(-4000)).toContain('issue-2: merged');
    expect(onMain(p, 'src/two.js')).toBe(true);
    expect(lintRuns(p)).toBeGreaterThan(before);
    expect(waitComments(p)).toEqual([]);

    // A change whose newest code was not checked: the merge command says so and runs nothing.
    finish(p, 3, 'three.js');
    const h = join(p.dir, 'person3');
    sh(p.dir, `git clone -q -b zforge/issue-3 "${p.origin}" "${h}" && cd "${h}" && echo 'module.exports = 3;' > src/three.js && git -c user.name=human -c user.email=h@h commit -qam more && PUSHER=alice git push -q origin HEAD`);
    const ran = lintRuns(p);
    const asked = command(p, 3, '/zforge merge');
    expect(asked.run.out).toContain('a /zforge merge run at stage await-checks');
    expect(lintRuns(p)).toBe(ran);
  });
});

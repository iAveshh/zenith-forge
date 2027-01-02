// The lint and type checks and the limits of one run: the cap of passes, an answer run, and a command set late.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { getAdapter } from '../src/harness/index.js';
import { renderWorkflow } from '../src/ci/workflow.js';
import { agentRuns, checked, comment, lintRuns, ok, record, stages, waitComments, BAD, REPAIR, TRY_AGAIN } from './helpers/checks.js';
import { LABELED, sh, toVerified, usePipelineBundle, zforgeYaml, type Obj } from './helpers/workflow-exec-pipeline.js';
import { parse } from 'yaml';

usePipelineBundle();

const RESTARTED = { EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: 'issue-1', INPUT_TURN: '', INPUT_RESTARTED: 'yes' };
/** The same loop with a cap of `n` passes: the cap of 6 takes many agent runs to reach. */
const capped = (n: number) => (run: string): string => run
  .replace(/\nfor i in [0-9 ]+; do\n/, () => `\nfor i in ${Array.from({ length: n + 1 }, (_, k) => k + 1).join(' ')}; do\n`)
  .replaceAll('[ "$i" -gt 6 ]', `[ "$i" -gt ${n} ]`);
/** The job is so old that no time is left for a check. */
const LATE_JOB = (run: string): string => run.replace('\nfor i in ', () => '\necho 1000000000 > "$RUNNER_TEMP/zforge-job-start"\nfor i in ');
/** Each run of the build's fix leaves the line once, then takes it out. */
const SECOND_TRY = `if [ -e "$LOG.tried" ]; then ${REPAIR}; else : > "$LOG.tried"; ${TRY_AGAIN}; fi`;

describe('the lint and type checks in the workflow (4)', { timeout: 900_000 }, () => {
  it('the cap reached at a fix round of the checks leaves it to a new run, with the reviewer', () => {
    const p = checked('checks-cap-ai', { opts: { aiReview: true } });
    const built = ok(toVerified(p, BAD, capped(1)));
    expect(stages(built.out), built.out).toEqual(['build', 'checks-fix']);
    expect(built.out).not.toContain('iteration cap reached');
    expect(p.runOut['checks_more'], built.out).toBe('yes');
    expect(record(p)).toMatchObject({ restarts: 1, fixRounds: 0 });
    expect(waitComments(p)).toEqual([]);
  });

  it('the cap reached after a fix round of the checks does not end the run red, without the reviewer', () => {
    const p = checked('checks-cap');
    const built = ok(toVerified(p, { ...BAD, AGENT_DO_AT: 'ai-fix', AGENT_DO: SECOND_TRY }, capped(3)));
    expect(stages(built.out), built.out).toEqual(['build', 'checks-fix', 'checks-fix', 'verify']);
    expect(p.runOut['checks_more'], built.out).toBe('yes');
    expect(record(p)).toMatchObject({ restarts: 1, fixRounds: 2 });
    ok(p.job('restart', LABELED));
    const next = ok(p.job('run', RESTARTED));
    expect(stages(next.out), next.out).toEqual(['verify', 'deploy']);
  });

  it('an answer run on code that was not checked runs no command', () => {
    const p = checked('checks-answer', { opts: { aiReview: true } });
    ok(toVerified(p));
    p.human(`printf '%s\\n' 'BAD one' > src/feature.js`);
    const ran = lintRuns(p);
    const answer = ok(p.job('run', LABELED, {}, (run) => `export ZFORGE_ANSWER_RUN=true\n${run}`));
    expect(answer.out).toContain('this answer run ends');
    expect(lintRuns(p)).toBe(ran);
  });

  it('a command first set while a change waits for review is run before the review counts', () => {
    const p = checked('checks-first', { none: true });
    const built = ok(toVerified(p, { AGENT_CONTENT: 'BAD one', AGENT_FILE: 'src/auth/login.js' }));
    expect(stages(built.out), built.out).toEqual(['build', 'verify', 'await-review']);
    expect(lintRuns(p)).toBe(0);
    // The command is set on the default branch, and zforge is installed again with it.
    const yaml = zforgeYaml().replace('  testCommand: npm test\n', '  testCommand: npm test\n  lintCommand: sh tools/lint.sh\n');
    const off = 'securityScan:\n  secrets: off\n  packages: off\n';
    const h = join(p.dir, 'set');
    sh(p.dir, `git clone -q -b main "${p.origin}" "${h}"`);
    sh(h, `printf '%s' "$YAML" > zforge.yaml && git -c user.name=h -c user.email=h@h commit -qam "lint command" && git push -q origin HEAD`, { ...process.env, YAML: `${yaml}${off}` });
    Object.assign(p.wf, parse(renderWorkflow(loadConfig(join(h, 'zforge.yaml')), getAdapter('claude-code'), {})) as Obj);
    const again = ok(p.job('run', LABELED, { AGENT_DO_AT: 'ai-fix', AGENT_DO: `echo 'module.exports = 1;' > src/auth/login.js; git commit -qam "fix: lint"; git push -q origin HEAD` }));
    // The first pass brings the default branch in; the next one repairs, in one round.
    expect(stages(again.out), again.out).toEqual(['checks-fix', 'checks-fix', 'verify', 'await-review']);
    expect(agentRuns(p, 'ai-fix')).toBe(1);
    expect(record(p).parts.lint).toMatchObject({ state: 'passed', repaired: 1 });
  });

  it('the limit of restarts reached a second time on the same code is said again', () => {
    const p = checked('checks-limit-twice');
    ok(toVerified(p, BAD, LATE_JOB));
    const toTheLimit = (): void => {
      for (let n = 2; n <= 4; n += 1) ok(p.job('run', RESTARTED, {}, LATE_JOB));
      ok(p.job('run', RESTARTED, {}, LATE_JOB));
      expect(record(p)).toMatchObject({ restarts: 4, unfinished: true });
    };
    toTheLimit();
    expect(waitComments(p)).toHaveLength(1);
    // A person starts again; the count begins at zero, and the code is the same.
    ok(p.job('run', LABELED, {}, LATE_JOB));
    expect(record(p).restarts).toBe(1);
    toTheLimit();
    expect(waitComments(p)).toHaveLength(2);
    expect(lintRuns(p)).toBe(0);
  });

  it("a person's run does not push a commit only to set the count of restarts back", () => {
    const p = checked('checks-reset');
    const high = { AGENT_FILE: 'src/auth/login.js' };
    ok(toVerified(p, high, LATE_JOB));
    const built = ok(p.job('run', RESTARTED, high));
    expect(stages(built.out), built.out).toEqual(['verify', 'await-review']);
    expect(record(p).restarts).toBe(1);
    const tip = p.tip();
    const again = ok(comment(p, '/zforge'));
    expect(stages(again.out), again.out).toEqual(['await-review']);
    expect(p.tip()).toBe(tip);
  });
});

// The lint and type checks inside the rendered workflow: what does not count, a person's push, an update from the
// default branch, new runs for lack of time, a usage limit and the deploy job.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { agentRuns, checked, comment, comments, deployed, lintRuns, ok, record, stages, waitComments, BAD, GOOD, REPAIR } from './helpers/checks.js';
import { dispatched } from './helpers/merge-line.js';
import { pushMain } from './helpers/road.js';
import { LABELED, sh, toVerified, usePipelineBundle, type Pipe } from './helpers/workflow-exec-pipeline.js';
usePipelineBundle();

/** The next run of the change as the restart job starts it. */
const DISPATCH = { EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: 'issue-1', INPUT_TURN: '' };
/** A run that the restart job started. */
const RESTARTED = { ...DISPATCH, INPUT_RESTARTED: 'yes' };
/** The job is so old that no time is left for a check. */
const LATE_JOB = (run: string): string => run.replace('\nfor i in ', () => '\necho 1000000000 > "$RUNNER_TEMP/zforge-job-start"\nfor i in ');
/** The step has run so long that no fix round and no verify is started. */
const LATE_STEP = (run: string): string => run.replace('\nfor i in ', () => '\nSECONDS=2200\nfor i in ');
/** A change of high risk: it waits for a person's review before its deploy. */
const HIGH = { ...GOOD, AGENT_FILE: 'src/auth/login.js' };

describe('the lint and type checks in the workflow (2)', { timeout: 900_000 }, () => {
  it('a changed lint script and a tool in node_modules of the work folder do not make a change clean', () => {
    const p = checked('checks-tool', { lint: (log) => `echo run >> '${log}'\n[ ! -e node_modules/tool-says-fine ] || exit 0\n! grep -rn BAD src 2> /dev/null | sed 's/:BAD /: bad /' | grep .\n` });
    const built = ok(toVerified(p, { ...BAD, AGENT_DO_AT: 'build', AGENT_DO: 'mkdir -p node_modules && : > node_modules/tool-says-fine' }));
    // The builder changed no code in the round, so it was the last.
    expect(stages(built.out), built.out).toEqual(['build', 'checks-fix', 'await-checks']);
    expect(record(p).parts.lint).toMatchObject({ state: 'compared', new: [{ message: 'bad one' }] });
  });

  it('a change of the script behind the command is shown with the record and stops nothing', () => {
    const p = checked('checks-script', { yaml: (t) => t.replace('lintCommand: sh tools/lint.sh', 'lintCommand: npm run lint') });
    sh(p.dir, `git clone -q -b main "${p.origin}" scripts && cd scripts && node -e 'const f="package.json",fs=require("fs"),j=JSON.parse(fs.readFileSync(f));j.scripts.lint="sh tools/lint.sh";fs.writeFileSync(f,JSON.stringify(j,null,2))' && git -c user.name=h -c user.email=h@h commit -qam "lint script" && git push -q origin HEAD`);
    const built = ok(toVerified(p, { ...BAD, AGENT_DO_AT: 'build', AGENT_DO: `sed -i 's#sh tools/lint.sh#true#' package.json; git commit -qam "lint: off"; git push -q origin HEAD` }));
    expect(stages(built.out), built.out).toEqual(['build', 'verify', 'deploy']);
    expect(record(p).switched.rules.join('\n')).toContain('package.json');
    expect(waitComments(p)).toEqual([]);
  });

  it("a person's push while it waits for review is checked and repaired before the review counts", () => {
    const p = checked('checks-review');
    const built = ok(toVerified(p, HIGH));
    expect(stages(built.out), built.out).toEqual(['build', 'verify', 'await-review']);
    p.human(`printf '%s\\n' 'BAD one' > src/feature.js`);
    const again = ok(p.job('run', LABELED, { AGENT_DO_AT: 'ai-fix', AGENT_DO: REPAIR }));
    expect(stages(again.out), again.out).toEqual(['checks-fix', 'verify', 'await-review']);
    expect(record(p).parts.lint).toMatchObject({ state: 'passed', repaired: 1 });
  });

  it('problems that came in from the default branch are not the change\'s', () => {
    const p = checked('checks-update');
    ok(toVerified(p, HIGH));
    pushMain(p, 'src/old.js', 'BAD old');
    const updated = ok(comment(p, '/zforge update'));
    expect(stages(updated.out), updated.out).toContain('verify');
    expect(stages(updated.out), updated.out).not.toContain('checks-fix');
    expect(record(p).parts.lint).toMatchObject({ state: 'compared', new: [], old: 1 });
    expect(waitComments(p)).toEqual([]);
  });

  it('a run without time for the checks starts a new one, without the reviewer', () => {
    const p = checked('checks-restart');
    const built = ok(toVerified(p, BAD, LATE_JOB));
    expect(stages(built.out), built.out).toEqual(['build', 'await-checks']);
    expect(p.runOut['checks_more'], built.out).toBe('yes');
    expect(record(p)).toMatchObject({ unfinished: true, restarts: 1, fixRounds: 0 });
    expect(lintRuns(p)).toBe(0);
    // Nothing is said while a new run follows.
    expect(waitComments(p)).toEqual([]);
    ok(p.job('restart', LABELED));
    expect(p.restarted, built.out).toBe('yes');
    expect(dispatched(p)).toMatchObject([{ change: 'issue-1', restarted: 'yes' }]);
    // Each restart counts; a run that a person started begins at zero again.
    ok(p.job('run', RESTARTED, {}, LATE_JOB));
    expect(record(p).restarts).toBe(2);
    ok(p.job('run', LABELED, {}, LATE_JOB));
    expect(record(p).restarts).toBe(1);
    const next = ok(p.job('run', RESTARTED, { AGENT_DO_AT: 'ai-fix', AGENT_DO: REPAIR }));
    expect(stages(next.out), next.out).toEqual(['checks-fix', 'verify', 'deploy']);
    expect(p.runOut['checks_more']).toBe('');
  });

  it('no time for a fix round, then none for the verify: each is left to a new run, and no round is lost', () => {
    const p = checked('checks-late');
    const built = ok(toVerified(p, BAD, LATE_STEP));
    expect(stages(built.out), built.out).toEqual(['build', 'checks-fix']);
    expect(p.runOut['checks_more']).toBe('yes');
    expect(agentRuns(p, 'ai-fix')).toBe(0);
    expect(record(p)).toMatchObject({ fixRounds: 0, parts: { lint: { new: [{ message: 'bad one' }] } } });
    // The next run repairs, and has no time left for the verify after its checks.
    const late = (run: string): string => run.replace('  round_done\n', () => '  round_done\n  SECONDS=2200\n');
    expect(record(p).restarts).toBe(1);
    const next = ok(p.job('run', RESTARTED, { AGENT_DO_AT: 'ai-fix', AGENT_DO: REPAIR }, late));
    expect(stages(next.out), next.out).toEqual(['checks-fix', 'verify']);
    expect(p.runOut['checks_more'], next.out).toBe('yes');
    expect(agentRuns(p, 'verify')).toBe(0);
    expect(record(p).restarts).toBe(2);
    expect(waitComments(p)).toEqual([]);
    // The code keeps moving under the restarted runs: each checks it and has no time left for the verify, up to the limit.
    for (let n = 3; n <= 5; n += 1) {
      p.human(`echo '// ${n}' >> src/feature.js`);
      ok(p.job('run', RESTARTED, {}, LATE_STEP));
    }
    // Every check is done: the comment says so, and not that the checks did not finish.
    expect(record(p)).toMatchObject({ restarts: 4, unfinished: true, late: true });
    expect(waitComments(p)).toHaveLength(1);
    expect(waitComments(p)[0]).toContain('the checks are done, but each run has too little time left for the verification');
    expect(waitComments(p)[0]).not.toContain('did not finish');
    const last = ok(p.job('run', LABELED));
    expect(stages(last.out), last.out).toEqual(['verify', 'deploy']);
  });

  it('with the reviewer one restart job starts the next run for the checks too', () => {
    const p = checked('checks-restart-ai', { opts: { aiReview: true } });
    const built = ok(toVerified(p, GOOD, LATE_JOB));
    expect(p.runOut['checks_more'], built.out).toBe('yes');
    expect(p.runOut['ai_stage']).toBe('');
    ok(p.job('restart', LABELED));
    expect(dispatched(p).map((d) => d.change)).toEqual(['issue-1']);
    const next = ok(p.job('run', DISPATCH));
    expect(stages(next.out), next.out).toContain('verify');
    expect(stages(next.out), next.out).toContain('ai-review');
    expect(record(p).parts.lint).toMatchObject({ state: 'passed' });
  });

  it('a usage limit in a fix round gives the round back', () => {
    const p = checked('checks-limit');
    const built = toVerified(p, { ...BAD, AGENT_LIMIT_AT: 'ai-fix' });
    expect(built.rc, built.out).not.toBe(0);
    expect(record(p)).toMatchObject({ fixRounds: 0 });
    expect(record(p).fixFrom).toBeUndefined();
    const note = readFileSync(p.log, 'utf8');
    expect(note).toContain('claude stage=ai-fix');
    expect(comments(p).filter((c) => c.startsWith('<!-- zforge:usage-limit '))).toHaveLength(1);
  });

  it('the deploy job runs no check and refuses a record for other code', () => {
    const p: Pipe = checked('checks-deploy');
    const built = ok(toVerified(p));
    expect(built.stage, built.out).toBe('deploy');
    p.human(`printf '%s\\n' 'BAD one' > src/feature.js`);
    const ran = lintRuns(p);
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).not.toBe(0);
    expect(d.out).toContain('next-stage is await-checks');
    expect(deployed(p)).toBe(false);
    expect(lintRuns(p)).toBe(ran);
    expect(comments(p).filter((c) => c.includes('the lint and type checks hold this change'))).toHaveLength(1);
    expect(waitComments(p)).toHaveLength(1);
    expect(waitComments(p)[0]).toContain('have not run on the newest code');
  });
});

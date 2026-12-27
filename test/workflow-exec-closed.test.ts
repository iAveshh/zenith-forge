// A closed or merged pull request gets no paid work. Shared set-up: helpers/workflow-exec.ts.
import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { zforgeConfigSchema } from '../src/config/schema.js';
import { getAdapter } from '../src/harness/index.js';
import { renderWorkflow } from '../src/ci/workflow.js';
import { useWorkflowExecBundle, bundle, logOf, scenario, wfAi, WITH_SPEC, ZFORGE_YAML } from './helpers/workflow-exec.js';
import type { Scn } from './helpers/workflow-exec.js';

useWorkflowExecBundle();

/** gh answers the pull request with the state $PR_STATE, for the runs that use the real CLI to classify. */
function withState(s: Scn): Scn {
  const gh = join(s.dir, 'bin', 'gh');
  writeFileSync(gh, readFileSync(gh, 'utf8').replace('case "$*" in', `case "$*" in
  *headRefName,isCrossRepository*) echo "zforge/issue-1 false" ;;
  "api repos/o/r/pulls/42") echo '{"state":"'"\${PR_STATE:-open}"'"}' ;;`));
  return s;
}
const AGENT = 'echo AGENT >> "$LOG"; cat "$FIXTURE"';
const REVIEW = `${AGENT}; mkdir -p zforge-work/review; echo '{"findings":[]}' > zforge-work/review/findings.json; echo '{"passed":1,"failed":0}' > zforge-work/review/e2e.json`;
const skipped = (s: Scn): boolean => readFileSync(join(s.dir, 'ghenv'), 'utf8').includes('ZFORGE_SKIP=1');
const resolveOut = (s: Scn): string => readFileSync(join(s.dir, 'resolve.out'), 'utf8');
const agents = (s: Scn): number => logOf(s).split('\n').filter((l) => l === 'AGENT').length;
const PUSH = { EVENT_NAME: 'pull_request', ISSUE_NUMBER: '', PR_NUMBER: '42', PR_HEAD_REF: 'zforge/issue-1', STUB_PR: '42' };
const COMMENT = { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: '42', COMMENT_ID: '91', STUB_PR: '42' };

describe('a closed or merged pull request', { timeout: 120_000 }, () => {
  it('a push or label run of a closed one ends in resolve: no harness, no agent', () => {
    const s = withState(scenario('cl-push', 'fake', AGENT, { ...PUSH, PR_STATE: 'closed', CLASSIFY: 'real', REAL_CLI: bundle, STAGES: 'build' }, { setup: WITH_SPEC(), wf: wfAi }));
    expect(s.run('run')).toBe(0);
    expect(skipped(s)).toBe(true);
    expect(resolveOut(s)).toContain('no zforge run (closed)');
    expect(agents(s)).toBe(0);
  });
  it('closed and newer end the run in resolve, for every event that has a pull request', () => {
    for (const k of ['closed', 'newer']) {
      for (const [event, env] of [['pull_request', PUSH], ['issue_comment', COMMENT], ['pull_request_review_comment', { ...PUSH, EVENT_NAME: 'pull_request_review_comment', COMMENT_ID: '91' }]] as const) {
        const s = withState(scenario(`cl-${k}-${event}`, 'fake', AGENT, { ...env, CLASSIFY: k, STAGES: 'build' }, { setup: WITH_SPEC(), wf: wfAi }));
        expect(s.run('run'), k).toBe(0);
        expect(logOf(s)).toContain(`cli command classify --repo o/r --pr 42 --comment ${env === PUSH ? '0' : '91'} --event ${event}`);
        expect(skipped(s), `${k} ${event}`).toBe(true);
        expect(agents(s)).toBe(0);
      }
    }
  });
  it('the deploy job of one merged before its deploy fails and says so (the CLI knows the job by GITHUB_JOB); its run job only ends', () => {
    const closed = withState(scenario('cl-deploy', 'fake', AGENT, { ...PUSH, PR_STATE: 'closed', CLASSIFY: 'real', REAL_CLI: bundle, STAGES: 'deploy' }, { setup: WITH_SPEC(), wf: wfAi }));
    expect(closed.run('deploy', { GITHUB_JOB: 'deploy' })).not.toBe(0);
    expect(resolveOut(closed)).toContain('nothing was deployed');
    expect(logOf(closed)).toContain('**Nothing was deployed: this pull request was merged or closed before its deploy ran.**');
    expect(logOf(closed)).not.toContain('run failed');
    const run = withState(scenario('cl-deploy-run', 'fake', AGENT, { ...PUSH, PR_STATE: 'closed', CLASSIFY: 'real', REAL_CLI: bundle, STAGES: 'deploy' }, { setup: WITH_SPEC(), wf: wfAi }));
    expect(run.run('run', { GITHUB_JOB: 'run' })).toBe(0);
    expect(logOf(run)).not.toContain('nothing was deployed');
  });
  it('merged while the run works: no further agent run, no failure, no comment', () => {
    const s = withState(scenario('cl-mid', 'fake', `${AGENT}; touch "$RUNNER_TEMP/merged"`, { ...PUSH, PR_GONE: '1', STAGES: 'draft-plan,build,await-review' }, { setup: WITH_SPEC(), wf: wfAi }));
    expect(s.run('run'), s.out()).toBe(0);
    expect(agents(s)).toBe(1);
    expect(logOf(s)).toContain('cli command classify --repo o/r --pr 42 --event run');
    expect(logOf(s)).not.toContain('gh pr comment');
    // The description keeps what it says: only the edit before the agent ran.
    expect(logOf(s).split('\n').filter((l) => l.startsWith('cli pr-body')), logOf(s)).toHaveLength(1);
  });
  it('merged during an AI review: the round is not posted and nothing says a person decides', () => {
    const s = withState(scenario('cl-mid-review', 'fake', `${REVIEW}; touch "$RUNNER_TEMP/merged"`, { ...PUSH, PR_GONE: '1', STAGES: 'ai-review,await-decision' }, { setup: WITH_SPEC(), wf: wfAi }));
    expect(s.run('run'), s.out()).toBe(0);
    expect(agents(s)).toBe(1);
    expect(logOf(s)).not.toContain('cli review post');
    expect(logOf(s)).not.toContain('cli review waiting');
  });
  it('merged during an AI review: no second look either', () => {
    const wfSl = parse(renderWorkflow(zforgeConfigSchema.parse({ ...(parse(readFileSync(ZFORGE_YAML, 'utf8')) as object), aiReview: { enabled: true, secondLook: { enabled: true } } }), getAdapter('claude-code'))) as Record<string, any>;
    const s = withState(scenario('cl-mid-sl', 'fake', `${REVIEW}; touch "$RUNNER_TEMP/merged"`, { ...PUSH, PR_GONE: '1', SL_COUNT: '1', STAGES: 'ai-review,await-decision' }, { setup: WITH_SPEC(), wf: wfSl }));
    expect(s.run('run'), s.out()).toBe(0);
    expect(agents(s)).toBe(1);
    expect(logOf(s)).not.toContain('cli review second-look');
  });
  it('merged before a decision wait: no waiting comment', () => {
    const s = withState(scenario('cl-wait', 'fake', AGENT, { ...PUSH, PR_GONE: '1', STAGES: 'await-decision' }, { setup: WITH_SPEC(), wf: wfAi }));
    expect(s.run('run', {}, (x) => x.replace('  compute_facts\n  compute_stage\n  echo "iteration', '  touch "$RUNNER_TEMP/merged"\n  compute_facts\n  compute_stage\n  echo "iteration')), s.out()).toBe(0);
    expect(logOf(s)).not.toContain('cli review post');
    expect(logOf(s)).not.toContain('cli review waiting');
    expect(logOf(s)).not.toContain('cli pr-body');
  });
});

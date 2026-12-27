// W72, W83, W84: the comments that name the reason and the next step, executed against the stand-ins. Set-up: helpers/workflow-exec-pipeline.ts.
import { describe, expect, it } from 'vitest';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { usePipelineBundle, COMMENT, ISSUE, LABELED, comments, localPush, pipeline, toLocalBuild, toVerified, zforgeYaml } from './helpers/workflow-exec-pipeline.js';
import type { Pipe } from './helpers/workflow-exec-pipeline.js';
import { unsigned } from '../src/github/signature.js';

usePipelineBundle();

const failDeploy = (p: Pipe): void => writeFileSync(join(p.dir, 'DEPLOY_FAIL'), '');
const failed = (p: Pipe): string[] => comments(p).filter((c) => unsigned(c).startsWith('**zforge stopped: the deploy failed.**'));
const unrecorded = (p: Pipe): string[] => comments(p).filter((c) => c.includes('was not recorded') || c.includes('did not advance'));

describe('W84: a failed deploy says why and what to do', { timeout: 600_000 }, () => {
  it('quotes the output; /zforge then deploys the same code again', () => {
    const p = pipeline('why-deploy', { deployApproval: 'label' });
    toVerified(p);
    p.approve('deploy');
    expect(p.job('run', LABELED).stage).toBe('deploy');
    failDeploy(p);
    expect(p.job('deploy', LABELED).rc).not.toBe(0);
    expect(failed(p)).toHaveLength(1);
    expect(failed(p)[0]).toContain('The deploy command ended with exit code 3. See `zforge-evidence/issue-1/deploy.json`');
    expect(failed(p)[0]).toMatch(/```text\n[^`]*release refused: quota used up\n[^`]*```/);
    expect(failed(p)[0]).not.toContain('dep-secret-value');
    expect(failed(p)[0]).toContain('comment `/zforge` to deploy the same code again');
    rmSync(join(p.dir, 'DEPLOY_FAIL'));
    const again = p.job('run', COMMENT);
    expect(again.stage, again.out).toBe('deploy');
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).toBe(0);
    expect(comments(p).some((c) => unsigned(c).startsWith('**Deployed.**'))).toBe(true);
  });
  it('the call fails: the sentence of before is posted', () => {
    const p = pipeline('why-deploy-fallback', { deployApproval: 'label' });
    toVerified(p);
    p.approve('deploy');
    p.job('run', LABELED);
    failDeploy(p);
    p.job('deploy', LABELED, { MUTATE_DEPLOY_STEP: '1' }, (r) => r.replace('tcli deploy-note', 'false'));
    expect(failed(p)[0]).toContain('The deploy command ended with exit code 1.');
    expect(failed(p)[0]).toContain('zforge-evidence/issue-1/deploy.json');
  });
  it('W72: a branch that requires checks: the deployed comment says they have not run and how to start them', () => {
    const p = pipeline('why-checks', { deployApproval: 'label' });
    toVerified(p);
    p.approve('deploy');
    p.job('run', LABELED);
    p.setGh((s) => { s.required = ['build']; });
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).toBe(0);
    expect(comments(p).find((c) => unsigned(c).startsWith('**Deployed.**'))).toContain('`main` requires status checks');
  });
});

describe('W83: a verify whose tests fail stops with one comment', { timeout: 600_000 }, () => {
  it('names the output and the next step, and nothing says only "did not advance"', () => {
    const p = pipeline('why-tests');
    const j = toVerified(p, { AGENT_BREAK_TESTS: '1' });
    expect(j.rc).not.toBe(0);
    expect(unrecorded(p), j.out).toHaveLength(1);
    expect(unrecorded(p)[0]).toContain('**zforge stopped: the trusted tests failed, so the change is not marked as verified.**');
    expect(unrecorded(p)[0]).toContain('The verification was not recorded: the trusted tests failed');
    expect(unrecorded(p)[0]).toMatch(/```text\n[^`]*\n1 failing\n[^`]*```/);
    expect(unrecorded(p)[0]).toContain('push a fix to `zforge/issue-1` and comment `/zforge`');
    expect(j.out).toContain('repeated without progress');
  });
  it('the one comment cannot be posted: the stop still gets a comment', () => {
    const p = pipeline('why-tests-unposted');
    const j = toVerified(p, { AGENT_BREAK_TESTS: '1', GH_FAIL_COMMENT: 'was not recorded' });
    expect(unrecorded(p), j.out).toHaveLength(1);
    expect(unsigned(unrecorded(p)[0]!).startsWith('**zforge stopped: ')).toBe(true);
    expect(unrecorded(p)[0]).toContain('Step `verify` did not advance after a run.');
  });
  it('the call fails: both sentences of before are posted', () => {
    const p = pipeline('why-tests-fallback');
    const j = toVerified(p, { AGENT_BREAK_TESTS: '1' }, (r) => r.replace('tcli verify-note', 'false'));
    expect(unrecorded(p), j.out).toHaveLength(2);
    expect(unrecorded(p)[0]).toContain('The verification was not recorded: the trusted tests failed (see zforge-evidence/issue-1/test-output.txt).');
    expect(unrecorded(p)[1]).toContain('Step `verify` did not advance after a run.');
  });
});

describe('W83: a local run whose tests fail names them too', { timeout: 600_000 }, () => {
  it('the local build stop quotes the output', () => {
    const p = pipeline('why-local');
    toLocalBuild(p);
    const j = localPush(p, 'build', { 'src/feature.js': 'module.exports = 1;\n', FAIL_TESTS: '' });
    const said = comments(p).find((c) => unsigned(c).startsWith('**zforge stopped: the trusted tests failed on the code of your local run.**'));
    expect(said, j.out).toMatch(/```text\n[^`]*\n1 failing\n[^`]*```/);
    expect(said).toContain('node .zforge/zforge.mjs run issue-1');
  });
});

describe('W72: the ready comment on a branch that requires checks', { timeout: 600_000 }, () => {
  it('a change with nothing left but the merge says they have not run', () => {
    const p = pipeline('why-ready', { yaml: zforgeYaml().replace('default: medium', 'default: low') });
    p.setGh((s) => { s.required = ['build']; });
    expect(p.job('run', ISSUE).out).toContain('stage await-spec-approval');
    p.approve('spec');
    const j = p.job('run', LABELED);
    const ready = comments(p).find((c) => c.includes('<!-- zforge:review-ready '));
    expect(ready, j.out).toContain('**Your turn: review and merge this change.**');
    expect(ready).toContain('`main` requires status checks');
  });
});

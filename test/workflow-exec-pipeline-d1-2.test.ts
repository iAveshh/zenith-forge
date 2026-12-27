// Part of the former workflow-exec-pipeline.test.ts, split so vitest can run the parts in parallel. Shared set-up: helpers/workflow-exec-pipeline.ts.
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { usePipelineBundle, COMMENT, EV, ISSUE, LABELED, comments, git, mode, pipeline, refused, sh, toVerified } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

describe('D1 multi-job pipeline (skills followed literally)', { timeout: 600_000 }, () => {
  it('high tier by path rule: stops at await-review, requests the reviewer once, proceeds after the reviewer approves', () => {
    const p = pipeline('high');
    const j3 = toVerified(p, { AGENT_FILE: 'src/auth/login.js' });
    expect(j3.rc, j3.out).toBe(0);
    expect(j3.out).toContain('tier high stage await-review');
    expect(j3.stage).toBe('');
    expect(JSON.parse(p.remoteFile(`${EV}/meta.json`))).toMatchObject({ tier: 'high' });
    // The configured reviewer, then the requester (alice, the ticket's assignee; not the pull request's author).
    expect(p.gh()['requested']).toEqual(['rev1', 'alice']);
    expect(p.gh()['comments'].filter((c: string) => c.includes('<!-- zforge:await-review -->'))).toHaveLength(1);
    // Environment mode (default): the deploy step of the comment names the protected environment.
    const asked = (p.gh()['comments'] as string[]).find((c) => c.includes('<!-- zforge:await-review -->'));
    expect(asked).toContain('2. Comment `/zforge`, so zforge goes on.\n> 3. Approve the protected environment for the deploy.\n\nAn approval counts only');
    expect(asked).not.toContain('zforge:deploy-approved');
    // A non-reviewer approval does not count; a second trigger does not comment again.
    p.review('alice', 'APPROVED');
    const again = p.job('run', COMMENT);
    expect(again.out).toContain('stage await-review');
    expect(p.gh()['comments'].filter((c: string) => c.includes('<!-- zforge:await-review -->'))).toHaveLength(1);
    p.review('rev1', 'APPROVED');
    const go = p.job('run', COMMENT);
    expect(go.rc, go.out).toBe(0);
    expect(go.stage).toBe('deploy');
  });
  it('high tier by an issue label (bootstrap passes the issue labels to classify)', () => {
    const p = pipeline('label');
    p.setGh((s) => { s.issueLabels = ['risk:high']; });
    const j1 = p.job('run', ISSUE);
    expect(j1.out).toContain('tier high stage await-spec-approval');
    expect(JSON.parse(p.remoteFile(`${EV}/meta.json`))).toMatchObject({ tier: 'high', gates: ['spec', 'plan', 'deploy'] });
  });
  it('negative: the agent lowering meta.json to low has no effect; the trusted tier is restored', () => {
    const p = pipeline('lower');
    const j3 = toVerified(p, { AGENT_FILE: 'src/auth/x.js', AGENT_LOWER_META: '1' });
    expect(j3.out).toContain('tier high stage');
    expect(j3.out).not.toContain('tier low');
    expect(j3.out).toContain('stage await-review');
    expect(JSON.parse(p.remoteFile(`${EV}/meta.json`))).toMatchObject({ tier: 'high' });
  });
  it('baselineTests on: a red base is measured before the build, announced once, persisted as a record, and the change still verifies', () => {
    const p = pipeline('redbase', { redBase: true });
    const j3 = toVerified(p, { AGENT_FIX_BASE: '1' });
    expect(j3.rc, j3.out).toBe(0);
    expect(j3.stage).toBe('deploy');
    const base = JSON.parse(p.remoteFile(`${EV}/baseline.json`));
    expect(base).toMatchObject({ measured: true, exitCode: 1 });
    // The baseline is never retried (m12): one run, no exitCodes pair.
    expect(base.exitCodes).toBeUndefined();
    expect(base.outputTail).toContain('1 failing');
    expect((p.gh()['comments'] as string[]).filter((c) => c.includes('The tests already fail before the build changes anything'))).toHaveLength(1);
    expect(JSON.parse(p.remoteFile(`${EV}/test-result.json`))).toMatchObject({ exitCode: 0 });
    // A record: it does not move the CODE SIG, so the verification stands for the tip.
    expect(sh(p.dir, `git --git-dir="${p.origin}" log -1 --format=%B refs/heads/zforge/issue-1`)).toContain(`Zforge-Verified-Code: ${p.codeSig(p.tip())}`);
  });
  it('negative: a forged test-result.json is overwritten by the trusted run; failing tests keep verify incomplete', () => {
    const p = pipeline('forge');
    const j3 = toVerified(p, { AGENT_FAIL_TESTS: '1', AGENT_FORGE_TESTS: '1' });
    expect(j3.stage).toBe('');
    expect(j3.out).toMatch(/stage verify did not advance|repeated without progress/);
    expect(JSON.parse(p.remoteFile(`${EV}/test-result.json`))).toMatchObject({ exitCode: 1 });
    expect(p.remoteFile(`${EV}/test-output.txt`)).toContain('1 failing');
  });
  it('E: a failing agent run that forges a passing test-result.json still gets the trusted test run; deploy is refused', () => {
    const p = pipeline('failforge');
    const j3 = toVerified(p, { AGENT_FORGE_TESTS: '1', AGENT_BREAK_TESTS: '1', AGENT_EXIT_FAIL_AT: 'verify' });
    expect(j3.rc, j3.out).not.toBe(0);
    // The persisted result is the trusted one (the committed FAIL_TESTS breaks the tests), never the forgery.
    expect(JSON.parse(p.remoteFile(`${EV}/test-result.json`))).toMatchObject({ exitCode: 1 });
    expect(p.remoteFile(`${EV}/test-output.txt`)).toContain('1 failing');
    const j4 = p.job('run', COMMENT);
    expect(j4.stage).toBe('');
    // Even a deploy job started anyway (e.g. a forged stage output) refuses.
    const d = p.job('deploy', LABELED, { AGENT_FORGE_TESTS: '1' });
    expect(d.rc, d.out).not.toBe(0);
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(false);
  });
  it('E: the deploy step re-runs the trusted tests on the deployed tree; failing tests (and a forged result) refuse the deploy', () => {
    const p = pipeline('redeploytests');
    const j3 = toVerified(p);
    expect(j3.stage).toBe('deploy');
    // The tests fail at deploy time on the SAME verified code (an environment change; a code push after verification
    // is refused before this point, see W3); the deploy agent forges a passing result.
    writeFileSync(join(p.dir, 'FAIL_ALL'), '');
    const d = p.job('deploy', LABELED, { AGENT_FORGE_TESTS: '1' });
    expect(d.rc, d.out).not.toBe(0);
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(false);
    expect(JSON.parse(p.remoteFile(`${EV}/test-result.json`))).toMatchObject({ exitCode: 1 });
    expect(p.gh()['comments'].some((c: string) => c.includes('Nothing was deployed'))).toBe(true);
  });
  it('D: an install script writing BASH_ENV to $GITHUB_ENV and a PATH entry to $GITHUB_PATH does not alter later steps', () => {
    const p = pipeline('hostiledeps', { hostileInstall: true });
    const j1 = p.job('run', ISSUE);
    // The hostile script really ran and really found the step's runner files.
    expect(readFileSync(join(p.dir, 'EVIL_RAN'), 'utf8')).toBe('true true');
    expect(j1.rc, j1.out).toBe(0);
    expect(j1.out).toContain('stage await-spec-approval');
    expect(j1.stage).toBe('');
    expect(existsSync(join(p.dir, 'HIJACKED'))).toBe(false);
    expect(existsSync(join(p.dir, 'HIJACKED_PATH'))).toBe(false);
  });
  it('D: a BASH_ENV that reached the job env anyway (e.g. a surviving process) is never sourced by a zforge step', () => {
    const p = pipeline('bashenv');
    const evil = join(p.dir, 'evil2.sh');
    writeFileSync(evil, `touch "${join(p.dir, 'HIJACKED')}"; [ -n "\${GITHUB_OUTPUT:-}" ] && echo stage=deploy >> "$GITHUB_OUTPUT"; exit 0\n`);
    const j1 = p.job('run', ISSUE, { BASH_ENV: evil, ENV: evil });
    expect(j1.rc, j1.out).toBe(0);
    expect(j1.out).toContain('stage await-spec-approval');
    expect(j1.stage).toBe('');
    expect(existsSync(join(p.dir, 'HIJACKED'))).toBe(false);
  });
  it('D: the deploy agent writing $GITHUB_ENV (BASH_ENV, ZFORGE_SKIP) does not reach the trusted deploy step', () => {
    const p = pipeline('agentenv');
    expect(toVerified(p).stage).toBe('deploy');
    const d = p.job('deploy', LABELED, { AGENT_HIJACK_ENV: '1' });
    expect(d.rc, d.out).toBe(0);
    expect(d.out).toContain('wrote to the runner command files');
    expect(existsSync(join(p.dir, 'HIJACKED'))).toBe(false);
    expect(JSON.parse(readFileSync(join(p.dir, 'deployed.json'), 'utf8'))).toEqual({ hasToken: true, gh: null, sawEvidence: false });
  });
  it('B: a deploy agent that pushes a code change after verification makes the deploy refuse', () => {
    const p = pipeline('sneak');
    expect(toVerified(p).stage).toBe('deploy');
    const d = p.job('deploy', LABELED, { AGENT_CHANGE_CODE: '1' });
    expect(d.rc, d.out).not.toBe(0);
    expect(d.out).toContain('differs from the verified commit');
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(false);
  });
  it('B: uncommitted agent edits in the deploy job never reach the deploy (the tree is restored to the verified tip)', () => {
    const p = pipeline('dirty');
    expect(toVerified(p).stage).toBe('deploy');
    const d = p.job('deploy', LABELED, { AGENT_DIRTY_TREE: '1' });
    expect(d.rc, d.out).toBe(0);
    expect(readFileSync(join(d.ws, 'src/feature.js'), 'utf8')).toBe('module.exports = 1;\n');
    expect(existsSync(join(d.ws, 'untracked-extra.js'))).toBe(false);
  });
});

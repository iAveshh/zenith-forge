// Part of the former workflow-exec-pipeline.test.ts, split so vitest can run the parts in parallel. Shared set-up: helpers/workflow-exec-pipeline.ts.
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { usePipelineBundle, COMMENT, EV, GATE_CALL, ISSUE, LABELED, awaiting, comments, git, marks, mode, pipeline, probes, raceAtVerify, refused, refusedDeploy, secrets, sh, toVerified, trailer } from './helpers/workflow-exec-pipeline.js';
import type { Obj } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

describe('deploy approval by label (deploy.approval: label)', { timeout: 600_000 }, () => {
  it('high tier: the await-review comment names the label as the deploy approval step, not the environment', () => {
    const p = pipeline('dep-high', { deployApproval: 'label' });
    const j = toVerified(p, { AGENT_FILE: 'src/auth/login.js' });
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage await-review');
    const asked = (p.gh()['comments'] as string[]).find((c) => c.includes('<!-- zforge:await-review -->'));
    expect(asked).toContain('2. Comment `/zforge`, so zforge goes on.\n> 3. A person with write access adds the label `zforge:deploy-approved`, and zforge goes on by itself. It counts only when added after the current code was verified: a label added before that must be removed and added again.\n\nAn approval counts only');
    expect(asked).not.toContain('protected environment');
  });
  it('waits after verify (one comment across two runs); a label by alice deploys; the deploy agent evidence commit keeps the approval', () => {
    const p = pipeline('dep-label', { deployApproval: 'label' });
    const j3 = toVerified(p);
    awaiting(j3);
    expect(j3.out).toContain('stage verify');
    expect(marks(p)).toHaveLength(1);
    expect(marks(p)[0]).toContain(`\`${p.codeSig(p.tip())}\``);
    awaiting(p.job('run', COMMENT));
    expect(marks(p)).toHaveLength(1);
    p.approve('deploy');
    const go = p.job('run', LABELED);
    expect(go.rc, go.out).toBe(0);
    expect(go.stage, go.out).toBe('deploy');
    expect(p.runOut['stage']).toBe('deploy');
    // The deploy job runs the agent (pre-deploy checkpoint), persists its evidence commit, then re-checks the stage.
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).toBe(0);
    expect(readFileSync(p.log, 'utf8')).toContain('claude stage=deploy');
    expect(sh(p.dir, `git --git-dir="${p.origin}" log --format=%s refs/heads/zforge/issue-1`)).toContain('zforge: evidence for issue-1 (deploy)');
    expect(JSON.parse(readFileSync(join(p.dir, 'deployed.json'), 'utf8'))).toEqual({ hasToken: true, gh: null, sawEvidence: false });
  });
  it('W30: /zforge before the review of a high-risk change says who is awaited, once', () => {
    const p = pipeline('dep-asked', { deployApproval: 'label' });
    const awaited = (): string[] => (p.gh()['comments'] as string[]).filter((c) => c.includes('<!-- zforge:review-awaited '));
    expect(toVerified(p, { AGENT_FILE: 'src/auth/login.js' }).out).toContain('stage await-review');
    expect(awaited()).toHaveLength(0);
    // A label run is no command: it says nothing more.
    p.job('run', LABELED);
    expect(awaited()).toHaveLength(0);
    for (let k = 0; k < 2; k++) expect(p.job('run', COMMENT).out).toContain('stage await-review');
    expect(awaited()).toHaveLength(1);
  });
  it('W17, W7: the run that hands over to the deploy job says where the approval is and what it holds', () => {
    const p = pipeline('dep-wait', { deployApproval: 'label' });
    awaiting(toVerified(p));
    p.approve('deploy');
    expect(p.job('run', LABELED).stage).toBe('deploy');
    expect(p.job('run', COMMENT).stage).toBe('deploy');
    const said = (p.gh()['comments'] as string[]).filter((c) => c.includes('<!-- zforge:deploy-wait '));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/\/o\/r\/actions\/runs\/[0-9]+/);
  });
  it('a label added before verification does not count', () => {
    const p = pipeline('dep-early', { deployApproval: 'label' });
    expect(p.job('run', ISSUE).out).toContain('stage await-spec-approval');
    p.approve('spec');
    expect(p.job('run', LABELED).out).toContain('stage await-plan-approval');
    p.approve('plan');
    p.approve('deploy');
    const j3 = p.job('run', LABELED);
    expect(j3.out).toContain('stage verify');
    awaiting(j3);
    awaiting(p.job('run', COMMENT));
    refusedDeploy(p, p.job('deploy', LABELED));
  });
  it('a human code push after the approval: re-verify, then it waits again (and asks again); a new label deploys that code', () => {
    const p = pipeline('dep-push', { deployApproval: 'label' });
    awaiting(toVerified(p));
    p.approve('deploy');
    expect(p.job('run', LABELED).stage).toBe('deploy');
    p.human(`echo 'module.exports = "human v2";' > src/feature.js`);
    const j = p.job('run', COMMENT);
    expect(j.out).toContain('stage verify');
    awaiting(j);
    expect(marks(p)).toHaveLength(2);
    expect(marks(p)[1]).toContain(`\`${p.codeSig(p.tip())}\``);
    refusedDeploy(p, p.job('deploy', LABELED));
    p.setGh((s) => { s.events.push({ id: s.events.length + 1, event: 'unlabeled', label: { name: 'zforge:deploy-approved' }, actor: { login: 'alice' }, created_at: new Date().toISOString() }); });
    p.approve('deploy');
    expect(p.job('run', LABELED).stage).toBe('deploy');
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).toBe(0);
    expect(readFileSync(join(d.ws, 'src/feature.js'), 'utf8')).toBe('module.exports = "human v2";\n');
  });
  it('the deploy job refuses when the label is removed before it starts', () => {
    const p = pipeline('dep-removed', { deployApproval: 'label' });
    awaiting(toVerified(p));
    p.approve('deploy');
    expect(p.job('run', LABELED).stage).toBe('deploy');
    p.setGh((s) => { s.events.push({ id: s.events.length + 1, event: 'unlabeled', label: { name: 'zforge:deploy-approved' }, actor: { login: 'alice' }, created_at: new Date().toISOString() }); });
    const d = p.job('deploy', LABELED);
    refusedDeploy(p, d);
    expect(d.out).toContain('next-stage is await-deploy-approval, not deploy');
  });
  it('a verify agent pushing a backdated commit with a forged trailer: a label added mid-run still waits', () => {
    const p = pipeline('dep-forge', { deployApproval: 'label' });
    expect(p.job('run', ISSUE).out).toContain('stage await-spec-approval');
    p.approve('spec');
    expect(p.job('run', LABELED).out).toContain('stage await-plan-approval');
    p.approve('plan');
    // After the verify agent ran (its forged commit is pushed), before the trusted persist: alice labels. Every earlier
    // commit is at least a second older than the label; the persist is at least a second younger.
    const anchor = 'if [ "$stage" = verify ]; then tested_code; fi';
    const label = `node -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.env.GHSTATE,"utf8"));s.events.push({id:s.events.length+1,event:"labeled",label:{name:"zforge:deploy-approved"},actor:{login:"alice"},created_at:new Date(Math.floor(Date.now()/1000)*1000).toISOString()});fs.writeFileSync(process.env.GHSTATE,JSON.stringify(s))'`;
    const j3 = p.job('run', LABELED, { AGENT_FORGE_TRAILER: '1' }, (run) => {
      expect(run).toContain(anchor);
      return run.replace(anchor, `if [ "$stage" = verify ] && [ ! -e "$LOG.labeled" ]; then touch "$LOG.labeled"; sleep 1.2; ${label}; sleep 1.2; fi; ${anchor}`);
    });
    expect(existsSync(`${p.log}.forged`)).toBe(true);
    expect(existsSync(`${p.log}.labeled`)).toBe(true);
    expect(j3.stage, j3.out).toBe('');
    expect(p.runOut['stage'] ?? '').toBe('');
    expect((p.gh()['comments'] as string[]).some((c) => c.includes('was not recorded') && c.includes('Zforge-Verified-Code'))).toBe(true);
    awaiting(p.job('run', COMMENT));
    refusedDeploy(p, p.job('deploy', LABELED));
  });
  it('a new verification time asks again: code A, then B, then A again re-verified (the old label is stale)', () => {
    const p = pipeline('dep-revert', { deployApproval: 'label' });
    awaiting(toVerified(p));
    p.approve('deploy');
    expect(p.job('run', LABELED).stage).toBe('deploy');
    p.human(`echo 'module.exports = "B";' > src/feature.js`);
    awaiting(p.job('run', COMMENT));
    expect(marks(p)).toHaveLength(2);
    p.human(`echo 'module.exports = 1;' > src/feature.js`);
    const j = p.job('run', COMMENT);
    expect(j.out).toContain('stage verify');
    awaiting(j);
    expect(marks(p)).toHaveLength(3);
    expect(marks(p)[2]).toContain(`\`${p.codeSig(p.tip())}\``);
    expect(marks(p)[2]).toContain('remove it and add it again');
    expect(marks(p)[0]).toContain(`\`${p.codeSig(p.tip())}\``);
    // Same verification: no further comment.
    awaiting(p.job('run', COMMENT));
    expect(marks(p)).toHaveLength(3);
  });
  it.each([
    ['the repository does not have the label (the PR does not carry it)', [], {}, /the approval labels were removed/],
    ['the PR carries the label and its removal fails', ['zforge:deploy-approved'], {}, /could NOT be removed \( zforge:deploy-approved \)/],
    ['removal fails and the PR labels cannot be read', [], { GH_FAIL_LABEL_NAMES: '1' }, /could NOT be removed \( zforge:deploy-approved \)/],
  ] as const)('environment mode, revocation when removing zforge:deploy-approved errors: %s', (_n, prLabels, env, text) => {
    const p = pipeline('revoke-unknown');
    p.job('run', ISSUE);
    p.approve('spec');
    p.job('run', LABELED);
    p.approve('plan');
    const race = raceAtVerify(p, 'always');
    const j = p.job('run', LABELED, { GH_UNKNOWN_LABEL: 'zforge:deploy-approved', ...env }, (run) => {
      p.setGh((s) => { s.prLabels = [...prLabels]; });
      return race(run);
    });
    expect(j.rc, j.out).not.toBe(0);
    expect((p.gh()['comments'] as string[]).find((c) => c.includes('<!-- zforge:revoke-approvals -->'))).toMatch(text);
  });
  it('an unreadable verification time: the comment says so and does not ask for a label that cannot count', () => {
    const p = pipeline('dep-notime', { deployApproval: 'label' });
    p.job('run', ISSUE);
    p.approve('spec');
    p.job('run', LABELED);
    p.approve('plan');
    const anchor = 'VERIFIED_AT="$(verified_since "$TIP_CODE")"';
    const noTime = (run: string): string => {
      expect(run).toContain(anchor);
      return run.replace(anchor, 'VERIFIED_AT=""');
    };
    awaiting(p.job('run', LABELED, {}, noTime));
    expect(marks(p)).toHaveLength(1);
    expect(marks(p)[0]).toContain(`\`${p.codeSig(p.tip())}\``);
    expect(marks(p)[0]).toContain('it could not read when this code was verified');
    expect(marks(p)[0]).toContain('comment `/zforge`');
    expect(marks(p)[0]).not.toContain('Approvals count after');
    expect(marks(p)[0]).not.toContain('Add the label');
    awaiting(p.job('run', COMMENT, {}, noTime));
    expect(marks(p)).toHaveLength(1);
    // Once the time is readable again, the normal request follows.
    awaiting(p.job('run', COMMENT));
    expect(marks(p)).toHaveLength(2);
    expect(marks(p)[1]).toContain('Add the label `zforge:deploy-approved`');
  });
  it('revoke_approvals also removes zforge:deploy-approved', () => {
    const p = pipeline('dep-revoke', { deployApproval: 'label' });
    p.job('run', ISSUE);
    p.approve('spec');
    p.job('run', LABELED);
    p.approve('plan');
    const j3 = p.job('run', LABELED, {}, raceAtVerify(p, 'always'));
    expect(j3.rc, j3.out).not.toBe(0);
    expect((p.gh()['comments'] as string[]).some((c) => c.includes('<!-- zforge:revoke-approvals -->'))).toBe(true);
    const log = readFileSync(p.log, 'utf8');
    for (const l of ['spec', 'plan', 'deploy']) expect(log).toContain(`gh pr edit 5 --remove-label zforge:${l}-approved`);
  });
});

describe('deploy approval by environment (default): the environment must have required reviewers', { timeout: 600_000 }, () => {
  it('no required reviewers (or unreadable rules): predeploy fails, nothing is deployed, the comment names the way out; with a rule it deploys', () => {
    const p = pipeline('env-gate');
    const j3 = toVerified(p);
    expect(j3.stage, j3.out).toBe('deploy');
    const rule = p.gh()['envRules'] as Obj[];
    for (const rules of [[{ type: 'wait_timer', wait_timer: 5 }], null]) {
      p.setGh((s) => { s.envRules = rules; s.comments = []; });
      const d = p.job('deploy', LABELED);
      refusedDeploy(p, d);
      expect(d.out).toContain('--- predeploy');
      expect(d.out).not.toContain('--- harness');
      expect(d.out).not.toContain('--- deploy\n');
      expect((p.gh()['comments'] as string[]).some((c) => c.includes('deploy.approval: label'))).toBe(true);
    }
    expect(readFileSync(p.log, 'utf8')).not.toContain('claude stage=deploy');
    p.setGh((s) => { s.envRules = rule; });
    const ok = p.job('deploy', LABELED);
    expect(ok.rc, ok.out).toBe(0);
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(true);
    expect(readFileSync(p.log, 'utf8')).toContain(GATE_CALL);
  });
});

describe('the job environment is fixed at install, zforge.yaml is read at run time', { timeout: 600_000 }, () => {
  it('deploy.environment changed without a re-install: refused, although the newly configured environment has reviewers', () => {
    const p = pipeline('env-renamed');
    // The default branch now says production (the stub gives every environment a reviewer rule); the installed
    // workflow still runs the deploy job in staging.
    sh(join(p.dir, 'seed'), `sed -i 's/environment: staging/environment: production/' zforge.yaml && git commit -qam rename && git push -q origin main`);
    const j3 = toVerified(p);
    expect(j3.stage, j3.out).toBe('deploy');
    const d = p.job('deploy', LABELED);
    refusedDeploy(p, d);
    expect(d.out).toContain('re-run the zforge install');
    expect(d.out).not.toContain('--- harness');
    expect((p.gh()['comments'] as string[]).some((c) => c.includes('run the zforge install again'))).toBe(true);
  });
});

describe('the sign-in is fixed at install, zforge.yaml is read at run time', { timeout: 600_000 }, () => {
  it('agents changed without a re-install: the run job fails before the agent starts and says so', () => {
    const p = pipeline('signin-drift');
    sh(join(p.dir, 'seed'), `sed -i 's/^harness: claude-code$/agents:\\n  - harness: claude-code\\n    auth: claude-licence/' zforge.yaml && grep -q claude-licence zforge.yaml && git commit -qam signin && git push -q origin main`);
    const j = p.job('run', ISSUE);
    expect(j.rc, j.out).not.toBe(0);
    expect(j.out).toContain('re-run the zforge install');
    expect(readFileSync(p.log, 'utf8')).not.toContain('claude stage=');
  });
  it('the deploy job refuses the same way before its agent starts; the trusted tests of the run job never held the agent credential', () => {
    const p = pipeline('signin-deploy');
    expect(toVerified(p).stage).toBe('deploy');
    const names = readFileSync(join(p.dir, 'CLI_ENV_NAMES'), 'utf8').split('\n');
    expect(names).toContain('ZFORGE_CONFIG');
    expect(names).not.toContain('ANTHROPIC_API_KEY');
    expect(names).not.toContain('GH_TOKEN');
    const anchor = '--fingerprint="${ZFORGE_SIGN_IN:-}"';
    const d = p.job('deploy', LABELED, {}, (run) => {
      expect(run).toContain(anchor);
      return run.replace(anchor, `--fingerprint=${'0'.repeat(64)}`);
    });
    refusedDeploy(p, d);
    expect(d.out).toContain('--- harness');
    expect(d.out).toContain('re-run the zforge install');
    expect(readFileSync(p.log, 'utf8')).not.toContain('claude stage=deploy');
    expect((p.gh()['comments'] as string[]).some((c) => c.includes('run the zforge install again'))).toBe(true);
  });
});

describe('values removed from the test environment are still masked in the saved test output', { timeout: 600_000 }, () => {
  it('run job (agent credential) and deploy job (deploy.secrets): absent from the test env, masked in test-output.txt', () => {
    const p = pipeline('redact', { redactProbe: true });
    const j3 = toVerified(p, secrets);
    expect(j3.stage, j3.out).toBe('deploy');
    const runOutput = p.remoteFile(`${EV}/test-output.txt`);
    expect(runOutput).toContain('GOT ANTHROPIC_API_KEY=[[REDACTED]]');
    expect(runOutput).toContain('GOT GH_TOKEN=[[REDACTED]]');
    expect(runOutput).not.toMatch(/agentcred|plainjobtoken/);
    for (const e of probes(p)) {
      expect(JSON.stringify(e.test)).not.toMatch(/agentcred|plainjobtoken/);
      expect(e.cli.length).toBeGreaterThan(1);
      expect(e.cli.join('\0')).not.toMatch(/agentcred|plainjobtoken/);
    }

    const d = p.job('deploy', LABELED, secrets);
    expect(d.rc, d.out).toBe(0);
    const deployOutput = p.remoteFile(`${EV}/test-output.txt`);
    expect(deployOutput).toContain('GOT DEPLOY_TOKEN=[[REDACTED]]');
    expect(deployOutput).toContain('GOT GH_TOKEN=[[REDACTED]]');
    expect(deployOutput).not.toMatch(/deploykey|plainjobtoken/);
    expect(d.out).not.toMatch(/deploykey|plainjobtoken/);
    for (const e of probes(p)) {
      expect(JSON.stringify(e.test)).not.toMatch(/deploykey|plainjobtoken/);
      expect(e.cli.join('\0')).not.toMatch(/deploykey|plainjobtoken/);
    }
  });
});

describe('an unfetchable pre-run tip', { timeout: 600_000 }, () => {
  it('the verification is not recorded: the range since the run began cannot be checked for forged trailers', () => {
    const p = pipeline('lost-tip');
    expect(p.job('run', ISSUE).out).toContain('stage await-spec-approval');
    p.approve('spec');
    expect(p.job('run', LABELED).out).toContain('stage await-plan-approval');
    p.approve('plan');
    const anchor = 'if persist_evidence "$stage" "${PRE_REMOTE_TIP:-$BASE_SHA}"; then';
    const j3 = p.job('run', LABELED, {}, (run) => {
      expect(run).toContain(anchor);
      return run.replace(anchor, `if [ "$stage" = verify ] && [ ! -e "$LOG.lost" ]; then touch "$LOG.lost"; PRE_REMOTE_TIP=${'0123456789'.repeat(4)}; fi; ${anchor}`);
    });
    expect(existsSync(`${p.log}.lost`)).toBe(true);
    const comments = p.gh()['comments'] as string[];
    expect(comments.some((c) => c.includes('was not recorded') && c.includes('Zforge-Verified-Code')), j3.out).toBe(true);
    // The persist commit of that run: no verification record, and spec and plan named so their approvals go stale.
    const msg = sh(p.dir, `git --git-dir="${p.origin}" log -1 --format=%B refs/heads/zforge/issue-1`);
    expect(msg).toContain('zforge: evidence for issue-1 (verify)');
    expect(msg).toContain('Zforge-Verified-Code: none');
    expect(msg).toMatch(/^Zforge-Evidence-Changed:.* spec\.md( |$)/m);
    expect(msg).toMatch(/^Zforge-Evidence-Changed:.* plan\.md( |$)/m);
    expect(j3.stage, j3.out).toBe('');
    expect(j3.out).not.toContain('stage=deploy');
    expect(j3.out).toContain('stage await-spec-approval');
  });
});

describe('a held deploy (F12): "Request changes" while the deploy waits for its environment approval', { timeout: 600_000 }, () => {
  it('the deploy job refuses and says so once, the next run waits without a second comment, and a dismissal lets it deploy', () => {
    const p = pipeline('dep-held');
    const j = toVerified(p);
    expect(j.stage, j.out).toBe('deploy');
    p.setGh((s) => { s.reviews.push({ id: 71, author: { login: 'rev1' }, state: 'CHANGES_REQUESTED', body: 'not yet', submittedAt: new Date().toISOString(), commit_id: null }); });
    const held = (): string[] => (p.gh()['comments'] as string[]).filter((c) => c.includes('**zforge holds the deploy: `rev1` requests changes.**'));
    refusedDeploy(p, p.job('deploy', LABELED));
    expect(held()).toHaveLength(1);
    refusedDeploy(p, p.job('deploy', LABELED));
    const again = p.job('run', COMMENT);
    expect(again.out).toContain('stage await-review');
    expect(held()).toHaveLength(1);
    p.setGh((s) => { s.reviews[0].state = 'DISMISSED'; });
    expect(p.job('run', COMMENT).stage).toBe('deploy');
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).toBe(0);
  });
});

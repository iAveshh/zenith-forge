// Part of the former workflow-exec-pipeline.test.ts, split so vitest can run the parts in parallel. Shared set-up: helpers/workflow-exec-pipeline.ts.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { usePipelineBundle, CHECKPOINT, CLAUDE, COMMENT, EV, LABELED, PLATFORM, RECORD_RE, comments, git, payload, pipeline, refused, sh, toPlan, toVerified, trailer } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

describe('W3 deploy only the verified, reviewed code', { timeout: 600_000 }, () => {
  it('I-1: a require() of an evidence path by the deploy command fails', () => {
    const p = pipeline('w3-ev-require');
    toPlan(p);
    p.human(`cp deploy.js ${EV}/d.js && printf 'require("./zforge-evidence/issue-1/d.js");\\n' > deploy.js`);
    expect(p.job('run', LABELED).stage).toBe('deploy');
    p.human(`printf '%s' '${payload(p, 'human')}' > ${EV}/d.js`);
    const d = p.job('deploy', LABELED);
    expect(existsSync(join(p.dir, 'PWNED')), d.out).toBe(false);
    expect(d.rc).not.toBe(0);
  });
  it('I-1 (probe B): high tier, approved: the deploy agent writing a payload into the evidence folder never gets it run', () => {
    const p = pipeline('w3-ev-agent');
    toPlan(p, { AGENT_FILE: 'src/auth/login.js' });
    // Verified and reviewed code that reads a NON-record file in the evidence folder (a symlink would not be verified).
    p.human(`echo 'module.exports = 0;' > ${EV}/d.js && mv deploy.js deploy-real.js && printf 'require("./${EV}/d.js");require("./deploy-real.js");\\n' > deploy.js`);
    expect(p.job('run', LABELED, { AGENT_FILE: 'src/auth/login.js' }).out).toContain('stage await-review');
    p.review('rev1', 'APPROVED');
    expect(p.job('run', COMMENT).stage).toBe('deploy');
    const d = p.job('deploy', LABELED, { AGENT_EVPAYLOAD: payload(p, 'agent') });
    expect(existsSync(join(p.dir, 'PWNED')), d.out).toBe(false);
  });
  it('I-1/M-2: the evidence folder is invisible to the install, tests and deploy command; records still persist; other evidence content is signed', () => {
    const p = pipeline('w3-ev-other', { installProbe: true });
    expect(toVerified(p).stage).toBe('deploy');
    rmSync(join(p.dir, 'SAW_EVIDENCE_INSTALL'), { force: true });
    // Since fix round 2, content under other change ids or in subfolders is part of the CODE SIG (M-2).
    const sig = p.codeSig(p.tip());
    const h = join(p.dir, 'sigcheck');
    sh(p.dir, `git clone -q -b zforge/issue-1 "${p.origin}" "${h}" && cd "${h}" && mkdir -p zforge-evidence/other ${EV}/sub && echo evil > zforge-evidence/other/evil.js && echo x > ${EV}/sub/y.js && git add -A && git -c user.email=h@h -c user.name=h commit -qm x`);
    expect(sh(h, `git ls-tree -r -z HEAD | { grep -z -v -E "${RECORD_RE}" || true; } | sha256sum | cut -c1-64`)).not.toBe(sig);
    // A record-only push keeps it; the deploy then runs with the evidence folder hidden.
    p.human(CHECKPOINT);
    expect(p.codeSig(p.tip())).toBe(sig);
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).toBe(0);
    expect(JSON.parse(readFileSync(join(p.dir, 'deployed.json'), 'utf8'))).toEqual({ hasToken: true, gh: null, sawEvidence: false });
    for (const m of ['SAW_EVIDENCE_TESTS', 'SAW_EVIDENCE_INSTALL']) expect(existsSync(join(p.dir, m)), m).toBe(false);
    // The CLI's own outputs still reach the evidence folder and the remote.
    expect(JSON.parse(p.remoteFile(`${EV}/deploy.json`))).toMatchObject({ success: true });
    expect(JSON.parse(p.remoteFile(`${EV}/test-result.json`))).toMatchObject({ exitCode: 0 });
    expect(existsSync(join(d.ws, EV, 'deploy.json'))).toBe(true);
  });
  it('M-3: a protected file changed on the default branch after verify: the deploy is refused and says what to do; the next run merges the default branch itself (item 8), verifies again and deploys', () => {
    const p = pipeline('w3-main-moved');
    expect(toVerified(p).stage).toBe('deploy');
    const m = join(p.dir, 'mainclone');
    sh(p.dir, `git clone -q -b main "${p.origin}" "${m}" && cd "${m}" && git config user.email h@h && git config user.name h && echo '# rules' > CLAUDE.md && git add -A && git commit -qm 'main: add CLAUDE.md' && git push -q origin main`);
    refused(p, p.job('deploy', LABELED));
    // The deploy job's refusal names /zforge update (and gh pr update-branch for workflow files, or a merge by hand).
    const told = (c: string) => c.includes('comment `/zforge update`. When `main` changed workflow files, run `gh pr update-branch 5` instead.') && c.includes('Nothing was deployed.') && c.includes('merge `main` into `zforge/issue-1` yourself');
    expect(comments(p).some(told)).toBe(true);
    // Item 8 (A4): protected paths that differ are merged in at any stage, by zforge-bot, with Zforge-Verified-Code: none;
    // the merged code is verified again, then it deploys. (Before batch C a person had to merge: the T10 stop.)
    const j = p.job('run', COMMENT);
    expect(j.stage, j.out).toBe('deploy');
    expect(sh(p.dir, `git --git-dir="${p.origin}" log --merges -1 --format='%an|%s|%B' refs/heads/zforge/issue-1`)).toMatch(/^zforge-bot\|zforge: update zforge\/issue-1 from main\|[\s\S]*Zforge-Verified-Code: none/);
    expect(p.remoteFile('CLAUDE.md')).toBe('# rules');
    expect(comments(p).some((c) => c.startsWith('<!-- zforge:updated ') && c.includes('because zforge\'s protected files'))).toBe(true);
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).toBe(0);
  });
  it('R2 I-1(a): content outside the record files (here zforge-evidence/issue-1/d.js read from the commit by a git-based deploy) is part of the CODE SIG', () => {
    const p = pipeline('w3-r2-git-read');
    toPlan(p);
    p.human(`mv deploy.js deploy-real.js && echo 'console.log(1)' > ${EV}/d.js && printf '%s' "${PLATFORM(EV + '/d.js')}" > deploy.js`);
    expect(p.job('run', LABELED).stage).toBe('deploy');
    p.human(`printf '%s' '${payload(p, 'human')}' > ${EV}/d.js`);
    const d = p.job('deploy', LABELED);
    expect(existsSync(join(p.dir, 'PWNED')), d.out).toBe(false);
    expect(d.out).toContain('next-stage is verify, not deploy');
  });
  it('R2 I-1(b) (reviewer git-archive case): a symlink into zforge-evidence/ is never recorded as verified, so the swapped content is never deployed', () => {
    const p = pipeline('w3-r2-git-link');
    toPlan(p);
    p.human(`mv deploy.js deploy-real.js && echo 'console.log(1)' > ${EV}/d.js && ln -s ${EV}/d.js app.js && printf '%s' "${PLATFORM('app.js')}" > deploy.js`);
    const j = p.job('run', LABELED);
    expect(j.stage, j.out).not.toBe('deploy');
    expect(comments(p).some((c) => c.includes('was not recorded') && c.includes('symlink') && c.includes('app.js'))).toBe(true);
    p.human(`printf '%s' '${payload(p, 'human')}' > ${EV}/d.js`);
    const d = p.job('deploy', LABELED);
    expect(existsSync(join(p.dir, 'PWNED')), d.out).toBe(false);
  });
  it('R2 I-1(b): symlink chains and relative paths into zforge-evidence/, and a symlink inside it, are refused and named', () => {
    const p = pipeline('w3-r2-chain');
    toPlan(p);
    p.human(`ln -s zforge-evidence lib && mkdir -p src/x && ln -s ../../lib/issue-1/spec.md src/x/s.js && ln -s ../../src/feature.js ${EV}/link`);
    const j = p.job('run', LABELED);
    expect(j.stage, j.out).not.toBe('deploy');
    const c = comments(p).find((x) => x.includes('was not recorded') && x.includes('symlink'));
    expect(c).toBeDefined();
    for (const n of ['lib', 'src/x/s.js', `${EV}/link`]) expect(c).toContain(n);
  });
  it('R2 I-1(b): at deploy, a symlink into zforge-evidence/ is refused with a comment, even with a forged trailer and run output', () => {
    const p = pipeline('w3-r2-deploy-link');
    expect(toVerified(p).stage).toBe('deploy');
    p.human(`ln -s ${EV}/review.md app.js`, { forge: true });
    p.runOut = { ...p.runOut, code: p.codeSig(p.tip()) };
    const d = p.job('deploy', LABELED);
    refused(p, d);
    expect(comments(p).some((c) => c.includes('symlink') && c.includes('app.js') && c.includes('nothing was deployed'))).toBe(true);
  });
  it('R2: evidence folders of earlier changes merged into the default branch block nothing; evidence-only commits keep the verification', () => {
    const p = pipeline('w3-r2-prior', { priorEvidence: true });
    expect(toVerified(p).stage).toBe('deploy');
    const before = p.codeSig(p.tip());
    p.human(`${CHECKPOINT}`);
    expect(p.codeSig(p.tip())).toBe(before);
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).toBe(0);
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(true);
  });
  it('N-2: a verify agent that makes zforge-evidence/ unmovable never gets the live evidence deleted', () => {
    const p = pipeline('w3-n2');
    toPlan(p);
    const j = p.job('run', LABELED, { AGENT_CHMOD_EV: '1' });
    expect(j.out).toContain('could not hide the evidence folder');
    expect(p.remoteFile(`${EV}/review.md`)).toContain('reviewed');
    spawnSync('chmod', ['-R', 'u+w', j.ws]);
  });
  it('N-1: test code that plants a non-removable zforge-evidence/ while it is hidden fails the run closed; the planted records are never persisted', () => {
    const p = pipeline('w3-n1');
    toPlan(p);
    writeFileSync(join(p.dir, 'PLANT_EV'), '');
    const j = p.job('run', LABELED);
    expect(j.rc, j.out).not.toBe(0);
    expect(j.out).toContain('could not remove');
    expect(p.remoteFile(`${EV}/spec.md`)).not.toContain('forged');
    spawnSync('chmod', ['-R', 'u+w', j.ws]);
  });
});

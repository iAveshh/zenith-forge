// Part of the former workflow-exec-pipeline.test.ts, split so vitest can run the parts in parallel. Shared set-up: helpers/workflow-exec-pipeline.ts.
import { unsigned } from '../src/github/signature.js';
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { checkAcceptance } from '../src/acceptance/check.js';
import { loadConfig } from '../src/config/load.js';
import { usePipelineBundle, COMMENT, EV, ISSUE, LABELED, LOCAL_CMD, SYNC, agentRan, comments, git, labelLocal, localPush, newest, noSecretInRunSteps, pipeline, readyComments, secrets, sh, stampedRecords, toLocalBuild, trailer } from './helpers/workflow-exec-pipeline.js';
import type { Obj, Pipe } from './helpers/workflow-exec-pipeline.js';

/** The comment that says this step waits for a person's run, with the command to run. */
const READY = (stage: string): RegExp => new RegExp(`<!-- zforge:local-step ${stage} -->[\\s\\S]*\\*\\*Your turn: run the next step on your computer\\.\\*\\* Run \`${LOCAL_CMD.replace(/\./g, '\\.')}\` there\\.`);

usePipelineBundle();

describe('local runs', { timeout: 600_000 }, () => {
  it('local change goes to deploy with no model credential anywhere', () => {
    const p = pipeline('local-happy');
    labelLocal(p);
    // The ticket labelled zforge: CI does not draft the spec, it says how to run it locally (on the issue: no PR yet).
    const j0 = p.job('run', ISSUE);
    expect(j0.rc, j0.out).toBe(0);
    expect(j0.out).toContain('stage draft-spec');
    expect(p.gh()['issueComments']).toEqual([expect.stringMatching(READY('draft-spec'))]);
    noSecretInRunSteps(j0);
    expect(j0.secrets['harness']).toEqual({ ANTHROPIC_API_KEY: '' });
    toLocalBuild(p);
    // The plan approval: CI says build is ready for a local run.
    const ready = p.job('run', LABELED);
    expect(ready.rc, ready.out).toBe(0);
    expect(ready.out).toContain('stage build');
    expect(readyComments(p).some((c) => READY('build').test(c))).toBe(true);
    // Once per tip: the same event again posts nothing new.
    const n = readyComments(p).length;
    expect(p.job('run', LABELED).rc).toBe(0);
    expect(readyComments(p).length).toBe(n);

    const b = localPush(p, 'build', { 'src/feature.js': 'module.exports = 1;\n' });
    expect(b.rc, b.out).toBe(0);
    expect(b.out).toContain('stage build');
    expect(b.out).toContain('stage verify');
    expect(JSON.parse(p.remoteFile(`${EV}/test-result.json`))).toMatchObject({ command: 'npm test', exitCode: 0 });
    expect(readyComments(p).some((c) => READY('verify').test(c))).toBe(true);
    noSecretInRunSteps(b);

    const v = localPush(p, 'verify');
    expect(v.rc, v.out).toBe(0);
    expect(v.stage, v.out).toBe('deploy');
    // The run updated the pull request from the pushed pr.md and the measured size (evidence excluded).
    expect(p.gh()['prTitle']).toBe('Add a thing (issue-1)');
    expect(p.gh()['prBody']).toContain('| **Size** | 1 line added, 0 removed, in 1 file |');
    expect(p.gh()['prBody']).toContain('| **Test command** | `npm test`, exit code 0 |');
    // CI recorded the verified code (its own trailer), exactly as after a CI verify.
    const msg = sh(p.dir, `git --git-dir="${p.origin}" log -1 --format='%an%n%B' refs/heads/zforge/issue-1`);
    expect(msg).toContain('zforge-bot');
    expect(msg).toContain('zforge: evidence for issue-1 (verify)');
    expect(msg).toContain(`Zforge-Verified-Code: ${p.codeSig(p.tip())}`);
    expect(p.runOut['code']).toBe(p.codeSig(p.tip()));

    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).toBe(0);
    expect(JSON.parse(readFileSync(join(p.dir, 'deployed.json'), 'utf8'))).toMatchObject({ hasToken: true });
    expect(JSON.parse(p.remoteFile(`${EV}/deploy.json`)).success).toBe(true);
    noSecretInRunSteps(d);
    expect(d.secrets['harness']).toBeUndefined();
    expect(agentRan(p)).toBe(false);
    // Acceptance on a fresh clone: the member's records plus CI's trusted test results.
    const check = join(p.dir, 'check');
    sh(p.dir, `git clone -q -b zforge/issue-1 "${p.origin}" check`);
    const results = checkAcceptance({ folder: join(check, EV), config: loadConfig(join(check, 'zforge.yaml')) });
    expect(results.filter((r) => !r.ok), JSON.stringify(results, null, 1)).toEqual([]);
  });
  it('with stack.formatCommand, CI formats the local build run before its trusted tests; the local verify records the formatted code', () => {
    const p = pipeline('local-fmt', { format: true });
    toLocalBuild(p);
    const b = localPush(p, 'build', { 'src/feature.js': 'module.exports = 1;\n' });
    expect(b.rc, b.out).toBe(0);
    expect(b.out).toContain('stage verify');
    expect(p.remoteFile('src/feature.js')).toBe('// formatted\nmodule.exports = 1;');
    const fmt = (): string[] => sh(p.dir, `git --git-dir="${p.origin}" log --format='%an|%cn|%s' refs/heads/zforge/issue-1`).split('\n').filter((l) => l.includes('|format: '));
    expect(fmt()).toEqual(['zforge-bot|zforge-bot|format: node fmt.js']);
    expect(readFileSync(join(p.dir, 'TESTED_FEATURE'), 'utf8')).toBe(`${JSON.stringify('// formatted\nmodule.exports = 1;\n')}\n`);
    const v = localPush(p, 'verify');
    expect(v.rc, v.out).toBe(0);
    expect(v.stage, v.out).toBe('deploy');
    expect(fmt()).toHaveLength(1);
    expect(sh(p.dir, `git --git-dir="${p.origin}" log -1 --format=%B refs/heads/zforge/issue-1`)).toContain(`Zforge-Verified-Code: ${p.codeSig(p.tip())}`);
    expect(agentRan(p)).toBe(false);
  });
  it('a local verify after which the format step made a commit records no verification; a new local verify does', () => {
    const p = pipeline('local-fmt-late', { format: true });
    writeFileSync(join(p.dir, 'FMT_MODE'), 'late');
    toLocalBuild(p);
    const b = localPush(p, 'build', { 'src/feature.js': 'module.exports = 1;\n' });
    expect(b.rc, b.out).toBe(0);
    expect(p.remoteFile('src/feature.js')).toBe('module.exports = 1;');
    const v = localPush(p, 'verify');
    expect(v.rc, v.out).toBe(0);
    expect(v.stage).toBe('');
    expect(p.remoteFile('src/feature.js')).toBe('// formatted\nmodule.exports = 1;');
    expect(sh(p.dir, `git --git-dir="${p.origin}" log -1 --format=%B refs/heads/zforge/issue-1`)).toContain('Zforge-Verified-Code: none');
    expect((p.gh()['comments'] as string[]).some((c) => unsigned(c).includes("zforge's format step committed formatting changes to the code your local verify run reviewed"))).toBe(true);
    const v2 = localPush(p, 'verify');
    expect(v2.rc, v2.out).toBe(0);
    expect(v2.stage, v2.out).toBe('deploy');
    expect(sh(p.dir, `git --git-dir="${p.origin}" log -1 --format=%B refs/heads/zforge/issue-1`)).toContain(`Zforge-Verified-Code: ${p.codeSig(p.tip())}`);
  });
  it('stamps a pushed spec with CI time so an older approval is stale', () => {
    const p = pipeline('local-stamp');
    labelLocal(p);
    const first = localPush(p, 'draft-spec', {}, { date: '2000-01-01T00:00:00Z' });
    expect(first.out).toContain('stage await-spec-approval');
    // The first spec CI sees is stamped too (no record yet), and the stamped blob is recorded. In the same job, after the
    // stamp, the loop takes the ticket's first snapshot (batch A m10: a drafted spec with no snapshot gets one while it
    // waits): a CI persist commit on top that changes only ticket.md. Both are made before the spec-ready comment, so no
    // approval can fall between them; the approval below post-dates both.
    const stampCommit = (q: Pipe): string => sh(q.dir, `git --git-dir="${q.origin}" log -1 --grep='^zforge: stamp for issue-1$' --format='%an %ce %ct%n%B' refs/heads/zforge/issue-1`);
    expect(stampCommit(p)).toMatch(/^Zforge-Evidence-Changed: spec\.md$/m);
    expect(newest(p)).toMatch(/^zforge: evidence for issue-1 \(ticket\)\n\nZforge-Evidence-Changed: ticket\.md\nZforge-Verified-Code: none\nZforge-Ticket-Sig: [0-9a-f]{64}$/m);
    expect(sh(p.dir, `git --git-dir="${p.origin}" diff --name-only refs/heads/zforge/issue-1~1 refs/heads/zforge/issue-1`)).toBe(`${EV}/ticket.md`);
    expect(sh(p.dir, `git --git-dir="${p.origin}" log -1 --format=%s refs/heads/zforge/issue-1~1`)).toBe('zforge: stamp for issue-1');
    expect(stampedRecords(p)).toEqual([expect.stringContaining(`spec=${sh(p.dir, `git --git-dir="${p.origin}" rev-parse refs/heads/zforge/issue-1:${EV}/spec.md`)} plan=none`)]);
    p.approve('spec');
    sh(p.dir, 'sleep 2');
    // A spec rewritten after the approval but backdated before it; removing the stale label fails, so only the date
    // CI stamps on it makes the approval stale.
    const j = localPush(p, 'draft-spec', {}, { date: '2001-01-01T00:00:00Z', extra: { GH_FAIL_REMOVE_LABEL: '1' } });
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage await-spec-approval');
    expect(j.out).not.toContain('stage draft-plan');
    const stamp = newest(p);
    expect(stamp).toContain('zforge: stamp for issue-1');
    expect(stamp).toMatch(/^Zforge-Evidence-Changed: spec\.md$/m);
    expect(stamp.startsWith('zforge-bot zforge-bot@zforge.invalid')).toBe(true);
    expect(Number(stamp.split('\n')[0]!.split(' ')[2])).toBeGreaterThan(Date.now() / 1000 - 600);
    // No file changed.
    expect(sh(p.dir, `git --git-dir="${p.origin}" diff --name-only refs/heads/zforge/issue-1~1 refs/heads/zforge/issue-1`)).toBe('');
    expect(stampedRecords(p).length).toBe(2);
    // Nothing new to stamp: the next run pushes nothing.
    const tip = p.tip();
    expect(p.job('run', LABELED).rc).toBe(0);
    expect(p.tip()).toBe(tip);
    expect(agentRan(p)).toBe(false);
  });
  // A CI agent comments with the job token, so it can post as github-actions[bot] too.
  it('a stamp record no zforge commit backs (one a CI agent could post) is ignored, so the spec is stamped', () => {
    const p = pipeline('local-stamp-forged');
    labelLocal(p);
    expect(localPush(p, 'draft-spec').out).toContain('stage await-spec-approval');
    p.approve('spec');
    sh(p.dir, 'sleep 2');
    localPush(p, 'draft-spec', {}, { date: '2001-01-01T00:00:00Z', noJob: true });
    const blob = sh(p.dir, `git --git-dir="${p.origin}" rev-parse refs/heads/zforge/issue-1:${EV}/spec.md`);
    p.setGh((s) => { s.commentLog.push({ id: 99, body: `<!-- zforge:stamped spec=${blob} plan=none -->\nZforge: stamped`, user: { login: 'github-actions[bot]' }, created_at: new Date().toISOString() }); });
    const j = p.job('run', LABELED, { GH_FAIL_REMOVE_LABEL: '1' });
    expect(j.rc, j.out).toBe(0);
    expect(j.out).not.toContain('stage draft-plan');
    expect(j.out).toContain('stage await-spec-approval');
    expect(newest(p)).toMatch(/^Zforge-Evidence-Changed: spec\.md$/m);
    expect(j.out).toContain('a stamp record names blobs no zforge commit on zforge/issue-1 holds');
  });
  it('a spec push whose run GitHub cancelled is stamped by the next run, whatever that push changed', () => {
    const p = pipeline('local-stamp-skip');
    labelLocal(p);
    expect(localPush(p, 'draft-spec').out).toContain('stage await-spec-approval');
    p.approve('spec');
    sh(p.dir, 'sleep 2');
    // Push A: a backdated spec change; its run never starts. Push B: the plan only.
    localPush(p, 'draft-spec', {}, { date: '2001-01-01T00:00:00Z', noJob: true });
    const j = localPush(p, 'draft-plan');
    expect(j.rc, j.out).toBe(0);
    // One stamp commit per record, each dated by its own push: the spec's is not the newest.
    expect(git(p, "log --grep='^zforge: stamp for issue-1$' --format=%B refs/heads/zforge/issue-1~2..refs/heads/zforge/issue-1")).toMatch(/^Zforge-Evidence-Changed: spec\.md$/m);
    expect(j.out).toContain('stage await-spec-approval');
    expect(j.out).not.toContain('stage await-plan-approval');
  });
  it('a forged Zforge-Verified-Code line on a person\'s commit is cleared, so verify is not skipped', () => {
    const p = pipeline('local-forged');
    toLocalBuild(p);
    expect(localPush(p, 'build', { 'src/feature.js': 'module.exports = 1;\n' }).out).toContain('stage verify');
    p.human('echo note > notes.txt', { forge: true });
    const before = p.tip();
    const j = p.job('run', SYNC(before, before));
    expect(j.rc, j.out).toBe(0);
    expect(j.stage, j.out).toBe('');
    expect(j.out).toContain('stage verify');
    const msg = newest(p);
    expect(msg).toContain('zforge: stamp for issue-1');
    expect(msg).toMatch(/^Zforge-Verified-Code: none$/m);
    expect(msg.startsWith('zforge-bot zforge-bot@zforge.invalid')).toBe(true);
  });
  it('code pushed while CI checks a local verify is not recorded as verified; the ready comment is posted', () => {
    const p = pipeline('local-verify-race');
    toLocalBuild(p);
    expect(localPush(p, 'build', { 'src/feature.js': 'module.exports = 1;\n' }).rc).toBe(0);
    const anchor = 'echo "the local $stage run $LOCAL_COMMIT is checked';
    const race = `if [ "$stage" = verify ] && [ ! -e "$LOG.raced" ]; then touch "$LOG.raced"; git clone -q -b zforge/issue-1 "$ORIGIN_PATH" "$LOG.racer" && (cd "$LOG.racer" && git config user.email r@r && git config user.name racer && echo 'module.exports = 2;' > src/feature.js && git commit -qam race && git push -q origin HEAD) > /dev/null 2>&1; fi; `;
    const v = localPush(p, 'verify', {}, { mutate: (run) => { expect(run).toContain(anchor); return run.replace(anchor, race + anchor); } });
    expect(existsSync(`${p.log}.raced`)).toBe(true);
    expect(v.rc, v.out).toBe(0);
    expect(v.stage, v.out).toBe('');
    expect(sh(p.dir, `git --git-dir="${p.origin}" log --format=%B refs/heads/zforge/issue-1`)).not.toMatch(/^Zforge-Verified-Code: [0-9a-f]{64}$/m);
    expect(readyComments(p).some((c) => READY('verify').test(c) && c.includes(p.tip()))).toBe(true);
  });
  it('never rewinds a person\'s push with a protected-path change; comments and fails', () => {
    const p = pipeline('local-protected');
    toLocalBuild(p);
    const j = localPush(p, 'build', { 'src/feature.js': 'module.exports = 1;\n', '.claude/settings.json': '{"permissions":{"allow":["Bash"]}}\n' });
    expect(j.rc, j.out).not.toBe(0);
    const tip = p.tip();
    // The person's push is the tip: nothing was rewound or forced, and no test result was recorded.
    expect(sh(p.dir, `git --git-dir="${p.origin}" log -1 --format=%s ${tip}`)).toBe('zforge: evidence for issue-1 (build)');
    expect(() => p.remoteFile(`${EV}/test-result.json`)).toThrow();
    const c = (p.gh()['comments'] as string[]).find((x) => x.includes('.claude/settings.json'));
    expect(c, j.out).toBeDefined();
    expect(c).toContain('protected files on `zforge/issue-1` differ from `main`');
    expect(j.out).not.toMatch(/put the branch back|rewinding|REWIND/);
    expect(agentRan(p)).toBe(false);
  });
  it('removing zforge:local hands the change to the CI agent on /zforge', () => {
    const p = pipeline('local-handover');
    labelLocal(p);
    expect(localPush(p, 'draft-spec').out).toContain('stage await-spec-approval');
    p.approve('spec');
    const waiting = p.job('run', LABELED);
    expect(waiting.rc, waiting.out).toBe(0);
    expect(readyComments(p).some((c) => READY('draft-plan').test(c))).toBe(true);
    expect(agentRan(p)).toBe(false);
    p.setGh((s) => { s.issueLabels = ['zforge']; s.prLabels = s.prLabels.filter((l: string) => l !== 'zforge:local'); });
    const j = p.job('run', COMMENT);
    expect(j.rc, j.out).toBe(0);
    expect(readFileSync(p.log, 'utf8')).toContain('claude stage=draft-plan');
    expect(j.out).toContain('stage await-plan-approval');
  });
  it('agents: [] and no zforge:local: the stage comment names the local command', () => {
    const p = pipeline('local-noagent', { noAgent: true });
    p.setGh((s) => { s.issueLabels = ['zforge']; });
    // No step of either job holds any agent secret.
    for (const kind of ['run', 'deploy']) for (const st of p.wf['jobs'][kind].steps as Obj[]) expect(JSON.stringify(st['env'] ?? {})).not.toMatch(/ANTHROPIC|secrets\.(?!DEPLOY_TOKEN)/);
    const j = p.job('run', ISSUE);
    expect(j.rc, j.out).toBe(0);
    expect(p.gh()['issueComments']).toEqual([expect.stringMatching(READY('draft-spec'))]);
    expect(p.job('run', ISSUE).rc).toBe(0);
    expect(p.gh()['issueComments'].length).toBe(1);
    expect(agentRan(p)).toBe(false);
    // A local spec push is accepted like any other.
    const s = localPush(p, 'draft-spec');
    expect(s.rc, s.out).toBe(0);
    expect(s.out).toContain('stage await-spec-approval');
  });
  it('a local verify without pre-deploy: deploy job fails with the local command, starts no agent', () => {
    const p = pipeline('local-nopredeploy');
    toLocalBuild(p);
    expect(localPush(p, 'build', { 'src/feature.js': 'module.exports = 1;\n' }).rc).toBe(0);
    const v = localPush(p, 'verify', {}, { preDeploy: false });
    expect(v.rc, v.out).toBe(0);
    expect(v.stage, v.out).toBe('deploy');
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).not.toBe(0);
    expect(d.out).toContain(`pre-deploy is missing: run the verify stage locally again (${LOCAL_CMD})`);
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(false);
    expect(agentRan(p)).toBe(false);
  });
});

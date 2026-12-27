// Part of the former workflow-exec-pipeline.test.ts, split so vitest can run the parts in parallel. Shared set-up: helpers/workflow-exec-pipeline.ts.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { usePipelineBundle, COMMENT, EV, ISSUE, LABELED, comments, git, payload, pipeline, raceAtVerify, sh, toVerified } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

describe('D1 multi-job pipeline (skills followed literally)', { timeout: 600_000 }, () => {
  it.each(['symlink', 'big', 'regular-spec-symlink', 'regular-evdir', 'regular-rmdir'])('C/I-1: a backdated %s plan.md push in a run whose persist fails is rewound; the stale approval never counts', (kind) => {
    const p = pipeline(`sneak-${kind}`);
    const original = '# Plan\n\n1. test first\n2. implement';
    const j3 = toVerified(p, { AGENT_SNEAK_PLAN: kind });
    expect(j3.rc, j3.out).not.toBe(0);
    expect(j3.stage).toBe('');
    expect(j3.out).toMatch(/is a symlink|is not a regular file|is larger than|evidence folder is missing/);
    // The run's pushes were rewound: the remote plan is the APPROVED one, not the backdated swap.
    expect(p.remoteFile(`${EV}/plan.md`)).toBe(original);
    expect(sh(p.dir, `git --git-dir="${p.origin}" log --format=%s refs/heads/zforge/issue-1`)).not.toContain('backdated plan');
    expect(p.gh()['comments'].some((c: string) => c.includes('put the branch back'))).toBe(true);
    // N-1: the dropped commits are named, so a human can restore them.
    expect(p.gh()['comments'].some((c: string) => /Dropped commits: [0-9a-f]{12}/.test(c))).toBe(true);
    // The next job never sees the swapped plan as approved.
    const j4 = p.job('run', COMMENT);
    expect(j4.out).not.toContain('REGULAR swap');
    expect(p.remoteFile(`${EV}/plan.md`)).toBe(original);
  });
  it('I-2: gh/git/node planted by an install script in a user-writable PATH dir are never used by later trusted steps', () => {
    const p = pipeline('shadow', { shadow: true });
    const j1 = p.job('run', ISSUE);
    expect(existsSync(join(p.dir, 'SHADOW_RAN'))).toBe(true);
    expect(j1.rc, j1.out).toBe(0);
    expect(j1.out).toContain('stage await-spec-approval');
    for (const t of ['gh', 'git', 'node']) expect(existsSync(join(p.dir, `SHADOWED_${t}`)), t).toBe(false);
  });
  it('I-2: an install script that overwrites the resolved gh binary makes the next trusted step fail closed', () => {
    const p = pipeline('overwrite', { shadow: true });
    const j1 = p.job('run', ISSUE, { SHADOW_MODE: 'overwrite' });
    expect(existsSync(join(p.dir, 'SHADOW_RAN'))).toBe(true);
    expect(j1.rc, j1.out).not.toBe(0);
    expect(j1.out).toContain('a trusted tool binary (gh, git or node) changed');
    expect(existsSync(join(p.dir, 'SHADOWED_gh'))).toBe(false);
  });
  it('M-1: ignored and force-added files the deploy agent leaves never reach deps or the deploy; the restore step checks for none', () => {
    const p = pipeline('ignored');
    expect(toVerified(p).stage).toBe('deploy');
    const d = p.job('deploy', LABELED, { AGENT_IGNORED: '1' });
    expect(d.rc, d.out).toBe(0);
    expect(d.out).toContain('--- restore');
    expect(existsSync(join(d.ws, 'dist/payload.js'))).toBe(false);
    expect(existsSync(join(d.ws, 'dist/.gitignore'))).toBe(false);
    expect(existsSync(join(d.ws, '.env.deploy'))).toBe(false);
  });
  it('m-1: a race at verify with failing label removal: persist retries on top (never forcing); the swapped plan is stale', () => {
    const p = pipeline('race-once');
    p.job('run', ISSUE);
    p.approve('spec');
    p.job('run', LABELED);
    p.approve('plan');
    const extra = { AGENT_SNEAK_PLAN: 'regular', GH_FAIL_REMOVE_LABEL: '1' };
    const j3 = p.job('run', LABELED, extra, raceAtVerify(p, 'once'));
    expect(j3.stage, j3.out).not.toBe('deploy');
    const log = sh(p.dir, `git --git-dir="${p.origin}" log --format='%an|%s' refs/heads/zforge/issue-1`).split('\n');
    // Nothing forced over the human commit; a trusted persist commit sits on top of it.
    expect(log.some((l) => l === 'human|human race')).toBe(true);
    expect(log[0]).toMatch(/^zforge-bot\|zforge: evidence for issue-1/);
    const j4 = p.job('run', COMMENT, { GH_FAIL_REMOVE_LABEL: '1' });
    expect(j4.stage, j4.out).not.toBe('deploy');
    expect(j4.out).toContain('stage await-plan-approval');
  });
  it('m-1: a race at every persist attempt with failing label removal: fails closed with a durable revocation; the comment says the labels were NOT removed', () => {
    const p = pipeline('race-always');
    p.job('run', ISSUE);
    p.approve('spec');
    p.job('run', LABELED);
    p.approve('plan');
    const j3 = p.job('run', LABELED, { AGENT_SNEAK_PLAN: 'regular', GH_FAIL_REMOVE_LABEL: '1' }, raceAtVerify(p, 'always'));
    expect(j3.rc, j3.out).not.toBe(0);
    expect(sh(p.dir, `git --git-dir="${p.origin}" log -1 --format='%an|%s' refs/heads/zforge/issue-1`)).toBe('human|human race');
    const c = (p.gh()['comments'] as string[]).find((x) => x.includes('<!-- zforge:revoke-approvals -->'));
    expect(c).toBeDefined();
    expect(c).toMatch(/could NOT be removed/);
    expect(c).not.toMatch(/The approval labels were removed/);
    const j4 = p.job('run', COMMENT, { GH_FAIL_REMOVE_LABEL: '1' });
    expect(j4.stage, j4.out).not.toBe('deploy');
    expect(j4.out).toContain('stage await-spec-approval');
  });
  it('I-1: an agent push with nothing to persist never survives uncovered (a trusted persist commit names the range)', () => {
    const p = pipeline('onlypush');
    const j1 = p.job('run', ISSUE);
    expect(j1.out).toContain('stage await-spec-approval');
    p.approve('spec');
    const j2 = p.job('run', LABELED, { AGENT_ONLY_PUSH_AT: 'draft-plan' });
    expect(j2.rc, j2.out).not.toBe(0);
    const log = sh(p.dir, `git --git-dir="${p.origin}" log --format='%an|%s' refs/heads/zforge/issue-1`).split('\n');
    // Either the agent commit is gone (rewound) or a trusted persist commit sits on top of it.
    if (log.some((l) => l.endsWith('|agent only push'))) expect(log[0]).toMatch(/^zforge-bot\|zforge: evidence for issue-1/);
  });
  it('I-2: node replaced in the middle of the harness step (after an untrusted run) is never executed by trusted code', () => {
    const p = pipeline('swapnode', { nodeCopy: true });
    const j1 = p.job('run', ISSUE, { AGENT_SWAP_NODE_AT: 'draft-spec' });
    expect(existsSync(join(p.dir, 'node-real'))).toBe(true);
    expect(j1.rc, j1.out).not.toBe(0);
    expect(j1.out).toContain('a trusted tool binary (gh, git or node) changed');
    expect(existsSync(join(p.dir, 'NODE_SWAPPED'))).toBe(false);
  });
  it('negative: bot and triage-role approvals are ignored', () => {
    const p = pipeline('authz');
    p.job('run', ISSUE);
    p.approve('spec', 'github-actions[bot]');
    p.approve('spec', 'renovate[bot]');
    p.approve('spec', 'tri');
    p.approve('spec', 'unknown-user');
    const j2 = p.job('run', LABELED);
    expect(j2.rc, j2.out).toBe(0);
    expect(j2.out).toContain('stage await-spec-approval');
    expect(j2.out).not.toContain('stage draft-plan');
  });
  it('negative: a plan edited after its approval makes the approval stale; an agent-added label does not approve', () => {
    const p = pipeline('stale');
    const j3 = toVerified(p, { AGENT_EDIT_PLAN: '1', AGENT_ADD_LABEL: '1' });
    expect(j3.rc, j3.out).toBe(0);
    expect(j3.out).toContain('stage await-plan-approval');
    expect(j3.stage).toBe('');
    const j4 = p.job('run', LABELED);
    expect(j4.out).toContain('stage await-plan-approval');
  });
  it('negative: the deploy CLI refuses outside the trusted deploy step', () => {
    const p = pipeline('nodeploy');
    toVerified(p);
    const ws = join(p.dir, 'job3');
    const r = spawnSync(process.execPath, ['.zforge/zforge.mjs', 'deploy', '--change', 'issue-1'], { cwd: ws, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('ZFORGE_DEPLOY_ALLOWED');
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(false);
  });
});

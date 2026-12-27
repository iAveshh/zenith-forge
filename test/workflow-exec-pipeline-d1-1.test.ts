// Part of the former workflow-exec-pipeline.test.ts, split so vitest can run the parts in parallel. Shared set-up: helpers/workflow-exec-pipeline.ts.
import { unsigned } from '../src/github/signature.js';
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { checkAcceptance } from '../src/acceptance/check.js';
import { loadConfig } from '../src/config/load.js';
import { STACK_KEYS, usePipelineBundle, COMMENT, EV, ISSUE, LABELED, comments, git, pipeline, sh, toVerified } from './helpers/workflow-exec-pipeline.js';
import type { Obj } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

/** Fault injection: the cost record of a good run is refused, so the step fails after the spec was saved. */
const costFails = (x: string): string => {
  const at = '! tcli cost record --change "$ID" --from "$result"';
  expect(x).toContain(at);
  return x.replace(at, () => `! false ${at.slice(2)}`);
};

describe('D1 multi-job pipeline (skills followed literally)', { timeout: 600_000 }, () => {
  it('a restart after a run that failed once the spec was saved still opens the pull request', () => {
    const p = pipeline('nopr');
    const failed = p.job('run', ISSUE, {}, costFails);
    expect(failed.rc, failed.out).not.toBe(0);
    expect(p.gh()['pr']).toBeFalsy();
    const again = p.job('run', ISSUE);
    expect(again.rc, again.out).toBe(0);
    expect(again.out).toContain('stage await-spec-approval');
    expect(p.gh()['pr']).toBe(5);
  });
  // Seen in acceptance k2: with no pull request yet, the reason a run stopped reached only the Actions log.
  it('a run that stops before the pull request exists says why on the ticket issue', () => {
    const p = pipeline('noprwhy');
    const stopped = p.job('run', ISSUE, { AGENT_EXIT_FAIL_AT: 'draft-spec' });
    expect(stopped.rc, stopped.out).not.toBe(0);
    expect(p.gh()['pr']).toBeFalsy();
    expect(p.gh()['comments']).toEqual([]);
    expect(p.gh()['issueComments']).toEqual([expect.stringMatching(/^<!-- zforge:stopped -->\n<img [^\n]*\*\*zforge\*\*\n\n\*\*zforge stopped: the run failed while writing the spec/)]);
    // A failure with no reason of its own (the trap's fallback) is posted there too.
    const p2 = pipeline('noprtrap');
    const failed = p2.job('run', ISSUE, {}, costFails);
    expect(failed.rc, failed.out).not.toBe(0);
    expect(p2.gh()['issueComments']).toEqual([expect.stringMatching(/^<!-- zforge:stopped -->\n/)]);
  });
  it('a revocation stop before the pull request exists (rewind FAILED) is posted on the ticket issue', () => {
    const p = pipeline('noprrevoke');
    const r = p.job('run', ISSUE, {}, (x) => {
      const viol = '  if [ "$viol" -eq 0 ]; then\n    return $soft';
      const rw = '  if rewind; then\n    if [ -z "$REWIND_DROPPED" ]; then';
      expect(x).toContain(viol);
      expect(x).toContain(rw);
      return x.replace(viol, `  viol=1\n${viol}`).replace(rw, '  if false; then\n    if [ -z "$REWIND_DROPPED" ]; then');
    });
    expect(r.rc, r.out).not.toBe(0);
    expect(p.gh()['pr']).toBeFalsy();
    const c = p.gh()['issueComments'] as string[];
    expect(c).toHaveLength(1);
    expect(c[0]).toMatch(/^<!-- zforge:stopped -->\n<!-- zforge:revoke-approvals -->\n<img [^\n]*\*\*zforge\*\*\n\n\*\*zforge stopped: the agent changed protected files or git state, and putting the branch back FAILED\.\*\*\n[\s\S]*treat the branch as untrusted/);
  });
  // Seen on a real run: the build agent ran out of credit, the trusted tests passed on the untouched code, and the
  // next run went to verify with nothing built.
  it('a build run that fails, or leaves no code on the branch, is not counted as built', () => {
    for (const [name, extra] of [['builderr', { AGENT_ERROR_AT: 'build' }], ['buildidle', { AGENT_IDLE_AT: 'build' }], ['buildpusherr', { AGENT_ONLY_PUSH_AT: 'build' }]] as const) {
      const p = pipeline(name);
      const j3 = toVerified(p, extra);
      expect(j3.rc, j3.out).not.toBe(0);
      expect(j3.out).not.toContain('stage verify');
      expect(() => p.remoteFile(`${EV}/test-result.json`)).toThrow();
      const again = p.job('run', COMMENT);
      expect(again.out, name).toContain('stage build');
    }
  });
  it('the cost of a failed run is added to cost.json on the branch', () => {
    const p = pipeline('failcost');
    const failed = join(p.dir, 'failed-run.json');
    writeFileSync(failed, JSON.stringify({ type: 'result', is_error: true, total_cost_usd: 0.25, num_turns: 3, result: 'API Error: 402' }));
    const extra = { AGENT_ERROR_AT: 'draft-plan', ERROR_FIXTURE: failed };
    const j1 = p.job('run', ISSUE);
    expect(j1.out).toContain('stage await-spec-approval');
    p.approve('spec');
    const j2 = p.job('run', LABELED, extra);
    expect(j2.rc, j2.out).not.toBe(0);
    expect(j2.out).toContain('its cost was recorded');
    // The successful intake run (the fixture's 0.0123) plus the failed run.
    expect(JSON.parse(p.remoteFile(`${EV}/cost.json`))).toEqual({ costUsd: 0.2623, runs: [{ stage: 'draft-spec', model: null, costUsd: 0.0123, billing: 'api' }, { stage: 'draft-plan', model: null, costUsd: 0.25, billing: 'api', failed: true }] });
  });
  it('a run that ends without output is listed with no figure, and the pull request says so', () => {
    const p = pipeline('nooutput');
    expect(p.job('run', ISSUE).rc).toBe(0);
    p.approve('spec');
    const j2 = p.job('run', LABELED, { AGENT_SILENT_AT: 'draft-plan' });
    expect(j2.rc, j2.out).not.toBe(0);
    const runs = (JSON.parse(p.remoteFile(`${EV}/cost.json`)!) as { runs: Obj[] }).runs;
    expect(runs.at(-1)).toEqual({ stage: 'draft-plan', model: null, costUsd: null, billing: 'api', failed: true });
    expect(p.gh()['prBody']).toContain('| **AI use** | At least $0.01 by API key; tokens not recorded; 2 agent runs; 1 run gave no figure |');
    expect(p.gh()['prBody']).toContain('| Plan | 1 (1 failed) | — | — | — | — |');
  });
  it('an agent that rewrites and pushes cost.json during its run does not change the record', () => {
    const p = pipeline('forgecost');
    const forged = { AGENT_FORGE_COST: '1' };
    const own = (stage: string) => ({ stage, model: null, costUsd: 0.0123, billing: 'api' });
    const j1 = p.job('run', ISSUE, forged);
    expect(j1.rc, j1.out).toBe(0);
    expect(JSON.parse(p.remoteFile(`${EV}/cost.json`))).toEqual({ costUsd: 0.0123, runs: [own('draft-spec')] });
    p.approve('spec');
    const j2 = p.job('run', LABELED, forged);
    expect(j2.rc, j2.out).toBe(0);
    expect(readFileSync(p.log, 'utf8')).toContain('forged cost.json at draft-plan');
    expect(JSON.parse(p.remoteFile(`${EV}/cost.json`))).toEqual({ costUsd: 0.0246, runs: [own('draft-spec'), own('draft-plan')] });
  });
  // The job's own copy of the default branch decides the model, so a change on the default branch reaches the next job.
  it('a model changed on the default branch between two jobs: the next job runs it, and cost.json names both', () => {
    const p = pipeline('modelchange');
    const main = join(p.dir, 'main');
    sh(p.dir, `git clone -q "${p.origin}" "${main}"`);
    const push = (edit: string): string => sh(main, `git config user.email h@h && git config user.name human && sed -i '${edit}' zforge.yaml && git commit -qam model && git push -q origin main`);
    const used = (stage: string): string[] => [...readFileSync(`${p.log}.prompt-${stage}`, 'utf8').matchAll(/--model (\S+)/g)].map((m) => m[1]!);
    push('s/^harness: claude-code$/agents:\\n  - harness: claude-code\\n    auth: anthropic-key\\n    model: claude-first/');
    const j1 = p.job('run', ISSUE);
    expect(j1.rc, j1.out).toBe(0);
    expect(used('draft-spec')).toEqual(['claude-first']);
    push('s/model: claude-first/model: claude-second/');
    p.approve('spec');
    const j2 = p.job('run', LABELED);
    expect(j2.rc, j2.out).toBe(0);
    expect(used('draft-plan')).toEqual(['claude-second']);
    expect(JSON.parse(p.remoteFile(`${EV}/cost.json`))).toEqual({ costUsd: 0.0246, runs: [{ stage: 'draft-spec', model: 'claude-first', costUsd: 0.0123, billing: 'api' }, { stage: 'draft-plan', model: 'claude-second', costUsd: 0.0123, billing: 'api' }] });
  });
  it('the ticket and drafts live in zforge-work/, which is gone after the agent and never committed', () => {
    const p = pipeline('work');
    const r = p.job('run', ISSUE);
    expect(r.rc, r.out).toBe(0);
    expect(existsSync(join(r.ws, 'zforge-work'))).toBe(false);
    expect(p.remoteFile(`${EV}/spec.md`)).toContain('# Spec');
    expect(sh(p.dir, `git --git-dir="${p.origin}" ls-tree -r --name-only refs/heads/zforge/issue-1`)).not.toContain('zforge-work');
  });
  it('every agent run is given the files the change touches, so files already on the default branch are not mistaken for it', () => {
    const p = pipeline('changed');
    expect(p.job('run', ISSUE).rc).toBe(0);
    p.approve('spec');
    expect(p.job('run', LABELED).rc).toBe(0);
    p.approve('plan');
    const built = p.job('run', LABELED);
    expect(built.rc, built.out).toBe(0);
    p.approve('deploy');
    const dep = p.job('deploy', LABELED);
    expect(dep.rc, dep.out).toBe(0);
    const list = (stage: string): string[] => readFileSync(`${p.log}.changed-${stage}`, 'utf8').split('\n').filter(Boolean);
    expect(list('draft-spec')).toEqual([]);
    for (const stage of ['verify', 'deploy']) {
      expect(list(stage), stage).toContain('src/feature.js');
      expect(list(stage), stage).not.toContain('package.json');
      expect(list(stage).filter((f) => f.startsWith('zforge-evidence/')), stage).toEqual([]);
    }
  });
  it('pre-deploy recorded at verify: no agent and no commit before the deploy; a second queued deploy job ends quietly', () => {
    const p = pipeline('predeploy');
    expect(p.job('run', ISSUE).rc).toBe(0);
    p.approve('spec');
    expect(p.job('run', LABELED).rc).toBe(0);
    p.approve('plan');
    const built = p.job('run', LABELED, { AGENT_PREDEPLOY: '1' });
    expect(built.rc, built.out).toBe(0);
    p.approve('deploy');
    const approved = p.tip();
    const dep = p.job('deploy', LABELED);
    expect(dep.rc, dep.out).toBe(0);
    expect(readFileSync(p.log, 'utf8')).not.toContain('claude stage=deploy');
    // The only commit after the approval is the record of the deploy itself.
    expect(sh(p.dir, `git --git-dir="${p.origin}" log --format=%s ${approved}..${p.tip()}`).trim()).toBe('zforge: evidence for issue-1 (deploy)');
    expect(JSON.parse(p.remoteFile(`${EV}/deploy.json`)!)).toMatchObject({ success: true, commit: approved });
    const [tip, before] = [p.tip(), readFileSync(p.log, 'utf8').split('pr comment').length];
    const again = p.job('deploy', LABELED);
    expect(again.rc, again.out).toBe(0);
    expect(again.out).toContain('was already deployed by an earlier job; nothing to do');
    expect(p.tip()).toBe(tip);
    expect(readFileSync(p.log, 'utf8').split('pr comment').length).toBe(before);
  });
  it('a pre-deploy record of earlier code never covers the code verified after it', () => {
    const p = pipeline('predeploy-old');
    expect(p.job('run', ISSUE).rc).toBe(0);
    p.approve('spec');
    expect(p.job('run', LABELED).rc).toBe(0);
    p.approve('plan');
    expect(p.job('run', LABELED, { AGENT_PREDEPLOY: '1' }).rc).toBe(0);
    const ids = (): string[] => (JSON.parse(p.remoteFile(`${EV}/checkpoints.json`)!) as Obj[]).map((c) => c['id'] as string);
    expect(ids()).toContain('pre-deploy');
    p.human("echo \"module.exports = 'changed';\" > src/feature.js");
    // The second verify records none (its reviewer said STOP): the earlier one is gone, so the deploy job asks again.
    const second = p.job('run', LABELED);
    expect(second.rc, second.out).toBe(0);
    expect(ids()).toContain('pre-done');
    expect(ids()).not.toContain('pre-deploy');
    p.approve('deploy');
    const dep = p.job('deploy', LABELED);
    expect(dep.rc, dep.out).toBe(0);
    expect(readFileSync(p.log, 'utf8')).toContain('claude stage=deploy');
  });
  it('what the agent does to zforge-work/ cannot reach outside it, or keep it alive', () => {
    for (const knob of ['AGENT_LINK_WORK', 'AGENT_LOCK_WORK']) {
      const p = pipeline(knob.toLowerCase());
      const r = p.job('run', ISSUE, { [knob]: '1' });
      expect(r.rc, r.out).toBe(0);
      expect(existsSync(join(r.ws, 'zforge-work')), knob).toBe(false);
      if (knob === 'AGENT_LINK_WORK') expect(readFileSync(join(p.dir, 'precious/keep'), 'utf8')).toBe('keep\n');
    }
  });
  it('a zforge-work/ that git tracks stops the run before the next agent call', () => {
    const p = pipeline('tracked');
    expect(p.job('run', ISSUE).rc).toBe(0);
    p.approve('spec');
    expect(p.job('run', LABELED).rc).toBe(0);
    p.approve('plan');
    const j = p.job('run', LABELED, { AGENT_COMMIT_WORK: '1' });
    expect(j.rc, j.out).not.toBe(0);
    expect(j.out).toContain('`zforge-work/` is tracked by git');
    expect(readFileSync(p.log, 'utf8')).not.toContain('claude stage=verify');
  });
  it('a verified pr.md without a line for AC2 keeps the change at verify (docStandard 2)', () => {
    const p = pipeline('noac2');
    const j3 = toVerified(p, { AGENT_DROP_AC2: '1' });
    expect(j3.out).toContain('stage verify');
    expect(j3.out).toContain('zforge stopped: the last step made no progress while verifying the change.');
    expect(j3.stage, j3.out).not.toBe('deploy');
    expect(p.remoteFile(`${EV}/pr.md`)).toContain('- AC1: ');
    expect(p.remoteFile(`${EV}/pr.md`)).not.toContain('- AC2: ');
  });
  it('medium tier: intake -> spec approval -> plan -> plan approval -> build/verify -> deploy job -> acceptance PASS', () => {
    const p = pipeline('happy');
    const j1 = p.job('run', ISSUE);
    expect(j1.rc, j1.out).toBe(0);
    expect(j1.out).toContain('tier medium stage await-spec-approval');
    // A3: the evidence reached the remote through the trusted persist commit, and the workflow opened the PR.
    expect(p.remoteFile(`${EV}/spec.md`)).toContain('# Spec');
    expect(JSON.parse(p.remoteFile(`${EV}/cost.json`))).toEqual({ costUsd: 0.0123, runs: [{ stage: 'draft-spec', model: null, costUsd: 0.0123, billing: 'api' }] });
    expect(sh(p.dir, `git --git-dir="${p.origin}" log -1 --format='%an %s' refs/heads/zforge/issue-1`)).toBe('zforge-bot zforge: evidence for issue-1 (draft-spec)');
    expect(p.gh()['pr']).toBe(5);
    // The workflow set the title and body from pr.md and what it measured itself.
    expect(p.gh()['prTitle']).toBe('Add a thing (issue-1)');
    expect(p.gh()['prBody']).toContain('> **Your turn: approve the spec.**');
    expect(p.gh()['prBody']).toContain('**Why:** Users asked for it.');
    expect(p.gh()['prBody']).toContain('Closes #1');
    expect(p.gh()['prBody']).toContain('| **Size** | 0 lines added, 0 removed, in 0 files |');
    // Measured by trusted code from the diff, right after the Tests row.
    expect(p.gh()['prBody']).toContain('| **Tests and build** | Not run yet |\n| **Existing tests** | None removed, renamed or skipped |\n');

    p.approve('spec');
    const j2 = p.job('run', LABELED);
    expect(j2.rc, j2.out).toBe(0);
    expect(j2.out).toContain('stage draft-plan');
    expect(j2.out).toContain('stage await-plan-approval');
    expect(p.remoteFile(`${EV}/plan.md`)).toContain('# Plan');

    p.approve('plan');
    const j3 = p.job('run', LABELED);
    expect(j3.rc, j3.out).toBe(0);
    // The plan approval survived into the next job (no redraft loop), build and verify ran, stage deploy is output.
    expect(j3.out).toContain('stage build');
    expect(j3.out).toContain('stage verify');
    expect(j3.stage).toBe('deploy');
    expect(j3.out).not.toContain('stage draft-plan');
    expect(p.gh()['prBody']).toContain('| **AI use** | About $0.05 by API key; tokens not recorded; 4 agent runs |');
    expect(p.gh()['prBody']).toContain('| Agent | Runs | New input | Cached input | Output | At API prices |\n|---|---:|---:|---:|---:|---:|\n| Spec | 1 | — | — | — | $0.01 |');
    expect(p.gh()['prBody']).toContain('| **Total** | 4 | — | — | — | **$0.05** |');
    // The environment holds the deploy job until a person approves it: the description says so.
    expect(p.gh()['prBody']).toContain('> **Your turn: approve the deploy.**');
    // A2: the authoritative test result comes from the trusted run-tests, with a minimal env.
    expect(JSON.parse(p.remoteFile(`${EV}/test-result.json`))).toMatchObject({ command: 'npm test', exitCode: 0 });
    expect(p.remoteFile(`${EV}/test-output.txt`)).toContain('all tests pass');
    // The trusted runs (HOME is run-tests' fresh dir); the agent's own `npm test` runs with the agent's env.
    const dumps = sh(p.dir, 'ls test-env-*.json 2>/dev/null || true').split('\n').filter(Boolean)
      .map((d) => JSON.parse(readFileSync(join(p.dir, d), 'utf8')) as Record<string, string>)
      .filter((e) => (e['HOME'] ?? '').includes('zforge-tests-'));
    expect(dumps.length).toBe(2); // after build and after verify
    expect(existsSync(join(p.dir, 'SAW_EVIDENCE_TESTS'))).toBe(false);
    for (const env of dumps) {
      expect(Object.keys(env).sort()).toEqual(expect.arrayContaining(['CI', 'HOME', 'PATH']));
      for (const k of Object.keys(env)) expect(['CI', 'HOME', 'LANG', 'PATH', 'TMPDIR'].includes(k) || k.startsWith('npm_') || k === 'NODE' || k === 'INIT_CWD' || k === 'COLOR' || k === 'EDITOR' || k === 'NODE_ENV' || k === 'PWD' || k === 'SHLVL' || k === '_' || STACK_KEYS.includes(k), k).toBe(true);
      expect(JSON.stringify(env)).not.toMatch(/ghs_jobtoken|sk-ant-apikey|dep-secret-value/);
    }

    // Deploy job (protected environment): trusted checks, agent only records pre-deploy, trusted deploy.
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).toBe(0);
    expect(readFileSync(p.log, 'utf8')).toContain('claude stage=deploy');
    const deployed = JSON.parse(readFileSync(join(p.dir, 'deployed.json'), 'utf8'));
    expect(deployed).toEqual({ hasToken: true, gh: null, sawEvidence: false });
    const rec = JSON.parse(p.remoteFile(`${EV}/deploy.json`));
    expect(rec.success).toBe(true);
    // The deploy comment carries the line and the table, with the deploy agent's row.
    const said = (p.gh()['comments'] as string[]).find((c) => unsigned(c).startsWith('**Deployed.**'))!;
    expect(unsigned(said)).toContain('**Your turn: merge this change.** Comment `/zforge merge`, or use GitHub\'s merge button.\n\nThe deploy record is `zforge-evidence/issue-1/deploy.json`.\n\n<details>\n<summary>What it cost</summary>\n\nSpend: about $0.06 by API key; tokens not recorded; 5 agent runs\n\n| Agent | Runs |');
    expect(said).toContain('| Deploy check | 1 | — | — | — | $0.01 |\n| **Total** | 5 | — | — | — | **$0.06** |');
    // B: deploy.json records the commit that was deployed: the remote tip before deploy.json was persisted.
    expect(rec.commit).toBe(sh(p.dir, `git --git-dir="${p.origin}" rev-parse refs/heads/zforge/issue-1~1`));
    expect(rec.output).not.toContain('dep-secret-value');
    // After the deploy the description asks for the merge, and claims the deploy of this commit's code.
    expect(p.gh()['prBody']).toMatch(/> \*\*Your turn: merge this change\.\*\* It is built, tested and deployed, as of commit `[0-9a-f]{7}`\./);

    // Acceptance on a fresh clone of the remote branch.
    const check = join(p.dir, 'check');
    sh(p.dir, `git clone -q -b zforge/issue-1 "${p.origin}" check`);
    const results = checkAcceptance({ folder: join(check, EV), config: loadConfig(join(check, 'zforge.yaml')) });
    expect(results.filter((r) => !r.ok), JSON.stringify(results, null, 1)).toEqual([]);

    // A re-triggered run after the deploy is done.
    const j4 = p.job('run', COMMENT, {});
    expect(j4.rc, j4.out).toBe(0);
    expect(j4.out).toContain('stage done');
  });
});

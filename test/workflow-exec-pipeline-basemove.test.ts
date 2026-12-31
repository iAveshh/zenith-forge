import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { patch } from './helpers/merge-line.js';
import { EV, ISSUE, LABELED, localPush, pipeline, sh, toLocalBuild, usePipelineBundle } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

describe('default branch moved ahead of the zforge branch', { timeout: 600_000 }, () => {
  // Seen on a real trial run: BASE_SHA (the default branch tip) was not an ancestor of the pushed tip (no merge of
  // the default branch had happened), so it was missing from the fresh repo that holds only zforge/<id>;
  // branch_has_code's three-dot diff failed and a build that pushed code was not counted as built.
  it('a build that pushed code is counted when the default branch got a commit after zforge/<id> was created', () => {
    const p = pipeline('basemove');
    toLocalBuild(p);
    sh(p.dir, `git clone -q "${p.origin}" mover && cd mover && git config user.email h@h && git config user.name human && echo moved > moved.txt && git add moved.txt && git commit -qm "main moved" && git push -q origin main`);
    const b = localPush(p, 'build', { 'src/feature.js': 'module.exports = 1;\n' });
    expect(b.out).not.toContain('left no code');
    expect(b.out).not.toContain('did not advance');
    expect(b.rc, b.out).toBe(0);
    expect(b.out).toContain('stage verify');
    expect(p.remoteFile(`${EV}/test-output.txt`)).toContain('all tests pass');
  });

  // The CI path (a regression guard, not a fault reproducer: it also passes without the base_full line in branch_has_code,
  // because the CI job's earlier steps - path_time, local_pushed, verified_trailer - already fetch BASE_SHA into the same
  // fresh repo). The same scenario as above in the workflow job.
  it('a CI build job counts a build that pushed code when the default branch moved after zforge/<id> was created', () => {
    const p = pipeline('basemove-ci');
    expect(p.job('run', ISSUE).out).toContain('stage await-spec-approval');
    p.approve('spec');
    expect(p.job('run', LABELED).out).toContain('stage await-plan-approval');
    p.approve('plan');
    sh(p.dir, `git clone -q "${p.origin}" mover && cd mover && git config user.email h@h && git config user.name human && echo moved > moved.txt && git add moved.txt && git commit -qm "main moved" && git push -q origin main`);
    const b = p.job('run', LABELED);
    expect(b.out).not.toContain('left no code');
    expect(b.rc, b.out).toBe(0);
    expect(b.out).toContain('stage verify');
    expect(p.remoteFile(`${EV}/test-output.txt`)).toContain('all tests pass');
  });

  // Seen on a real trial: the job merged a newer main into zforge/<id> but left origin/main in the agent's clone as at the
  // checkout, so `git diff origin/main...` showed merged changes of others as part of this one.
  it('after main is merged in during a job, origin/main in the agent\'s clone is the merged commit', () => {
    const p = pipeline('basemove-ref');
    expect(p.job('run', ISSUE).out).toContain('stage await-spec-approval');
    p.approve('spec');
    expect(p.job('run', LABELED).out).toContain('stage await-plan-approval');
    p.approve('plan');
    // main moves after the job's checkout, right before the job merges it in.
    const move = `[ -e "${p.dir}/mover" ] || (git clone -q -b main "${p.origin}" "${p.dir}/mover" && cd "${p.dir}/mover" && git config user.email h@h && git config user.name human && echo moved > moved.txt && git add moved.txt && git commit -qm "main moved" && git push -q origin main)`;
    const b = p.job('run', LABELED, { AGENT_DO_AT: 'verify', AGENT_DO: 'git rev-parse origin/main > "$LOG.main"; git diff --name-only origin/main...HEAD > "$LOG.own"' },
      patch('branch_update() {', (f) => `${f}\n  ${move}`));
    expect(b.rc, b.out).toBe(0);
    expect(b.out).toContain('stage verify');
    const own = readFileSync(`${p.log}.own`, 'utf8').split('\n');
    expect(own).toContain('src/feature.js');
    expect(own).not.toContain('moved.txt');
    expect(readFileSync(`${p.log}.main`, 'utf8').trim()).toBe(sh(p.dir, `git --git-dir="${p.origin}" rev-parse main`).trim());
  });
});

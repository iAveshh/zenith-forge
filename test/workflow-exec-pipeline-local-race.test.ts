// A local change: what the laptop pushes while a CI job works must stay. Shared set-up: helpers/workflow-exec-pipeline.ts.
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { PRELUDE_CORE } from '../src/ci/script.js';
import { usePipelineBundle, EV, LABELED, localPush, readyComments, sh, pipeline, toLocalBuild, remoteTip } from './helpers/workflow-exec-pipeline.js';
import type { Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

const COST = JSON.stringify({ costUsd: 4.39, runs: [{ stage: 'verify', model: null, costUsd: 4.39 }] });

/** Shell that, once, pushes `files` to the change's branch as a local run's evidence commit (a laptop during the job). */
const laptop = (files: Record<string, string>, also = 'true', name = 'raced'): string => {
  const writes = Object.entries(files).map(([f, c]) => `printf '%s\\n' '${c}' > ${EV}/${f}`).join(' && ');
  return `if [ ! -e "$LOG.${name}" ]; then touch "$LOG.${name}"; git clone -q -b zforge/issue-1 "$ORIGIN_PATH" "$LOG.${name}.d" && (cd "$LOG.${name}.d" && git config user.email m@m && git config user.name member && ${writes} && ${also} && git add -A -- ${EV} && git commit -qm "zforge: evidence for issue-1 (verify)" -m "Zforge-Local-Run: claude-code 2.1.0" && git push -q origin HEAD) > /dev/null 2>&1; fi; `;
};
const before = (anchor: string, shell: string) => (run: string): string => {
  expect(run).toContain(anchor);
  return run.replace(anchor, () => shell + anchor);
};
const toLocalVerify = (p: Pipe): void => {
  toLocalBuild(p);
  const b = localPush(p, 'build', { 'src/feature.js': 'module.exports = 1;\n' });
  expect(b.rc, b.out).toBe(0);
};
const PERSIST = 'local_persist "$stage" "$RTIP" || return 1';

// Every record only CI writes, also those of the AI review and the network limit, which these runs have off.
describe('the records CI never takes from a push', () => {
  const skip = /case "\$\{f##\*\/\}" in (.*?)\) continue/.exec(PRELUDE_CORE)?.[1] ?? '';
  it.each(['ticket.md', 'baseline.json', 'network.json', 'ai-review.json', 'ai-review-replies.json', 'ai-review-decisions.json', 'ai-review-posted.json', 'test-output.txt', 'test-result.json', 'deploy.json'])('%s', (name) => {
    expect(spawnSync('bash', ['-c', `case "$1" in ${skip}) exit 0 ;; esac; exit 1`, '-', name]).status).toBe(0);
  });
  it('the laptop\'s own records are taken', () => {
    for (const name of ['cost.json', 'review.md', 'review-findings.json', 'review-replies-input.json', 'meta.json', 'checkpoints.json']) {
      expect(spawnSync('bash', ['-c', `case "$1" in ${skip}) exit 0 ;; esac; exit 1`, '-', name]).status).toBe(1);
    }
  });
});

describe('a laptop pushes while CI works on a local change', { timeout: 600_000 }, () => {
  it('CI does not write its older records over the newer ones', () => {
    const p = pipeline('race-records');
    toLocalVerify(p);
    p.human(`echo old > ${EV}/review-e2e.md`);
    const also = `git rm -q ${EV}/review-e2e.md`;
    const files = { 'cost.json': COST, 'review.md': 'the second review', 'security.md': 'the second scan', 'baseline.json': '{"forged":true}', 'ticket.md': 'forged', 'test-result.json': '{"forged":true}' };
    const v = localPush(p, 'verify', {}, { mutate: before(PERSIST, laptop(files, also)) });
    expect(existsSync(`${p.log}.raced`), v.out).toBe(true);
    expect(v.rc, v.out).toBe(0);
    expect(p.remoteFile(`${EV}/cost.json`)).toBe(COST);
    expect(p.remoteFile(`${EV}/review.md`)).toBe('the second review');
    expect(p.remoteFile(`${EV}/security.md`)).toBe('the second scan');
    // A file the laptop removed stays removed.
    expect(sh(p.dir, `git --git-dir="${p.origin}" ls-tree --name-only refs/heads/zforge/issue-1 -- ${EV}/review-e2e.md`)).toBe('');
    expect(p.remoteFile(`${EV}/ticket.md`)).not.toBe('forged');
    // What only CI writes is never taken from a push: its own test result, and no baseline it did not measure.
    expect(JSON.parse(p.remoteFile(`${EV}/test-result.json`))).toMatchObject({ exitCode: 0 });
    expect(sh(p.dir, `git --git-dir="${p.origin}" ls-tree --name-only refs/heads/zforge/issue-1 -- ${EV}/baseline.json`)).toBe('');
  });
  it('a record the job did not have at its start is kept', () => {
    const p = pipeline('race-new');
    toLocalBuild(p);
    localPush(p, 'build', { 'src/feature.js': 'module.exports = 1;\n' }, { noJob: true });
    p.human(`git rm -q ${EV}/cost.json`);
    const j = p.job('run', LABELED, {}, before(PERSIST, laptop({ 'cost.json': COST })));
    expect(existsSync(`${p.log}.raced`)).toBe(true);
    expect(j.rc, j.out).toBe(0);
    expect(p.remoteFile(`${EV}/cost.json`)).toBe(COST);
  });
  it('a second persist in the same job keeps a push made after the first one', () => {
    const p = pipeline('race-twice');
    toLocalVerify(p);
    // CI changes a file, the laptop pushes it too: CI's is written. The laptop pushes it again: now the laptop's.
    const again = `if [ "$stage" = verify ]; then echo ci-changed > "$EV/review.md"; ${laptop({ 'review.md': 'pushed meanwhile' })}persist_evidence verify "$PERSISTED"; fgit show "$PERSISTED:$EV/review.md" > "$LOG.first"; ${laptop({ 'review.md': 'the laptop review' }, 'true', 'later')}persist_evidence verify "$PERSISTED"; fi`;
    const v = localPush(p, 'verify', {}, { mutate: (run) => { expect(run).toContain(PERSIST); return run.replace(PERSIST, () => `${PERSIST}\n  ${again}`); } });
    expect(v.rc, v.out).toBe(0);
    expect(readFileSync(`${p.log}.first`, 'utf8')).toBe('ci-changed\n');
    expect(p.remoteFile(`${EV}/review.md`)).toBe('the laptop review');
  });
  it('the deploy job does not write its older records over the newer ones', () => {
    const p = pipeline('race-deploy');
    toLocalVerify(p);
    expect(localPush(p, 'verify').stage).toBe('deploy');
    const d = p.job('deploy', LABELED, { MUTATE_DEPLOY_STEP: '1' }, before('if ! persist_evidence deploy ""; then', laptop({ 'cost.json': COST }, `mkdir ${EV}/notes && echo n > ${EV}/notes/a.txt`)));
    expect(existsSync(`${p.log}.raced`), d.out).toBe(true);
    expect(d.rc, d.out).toBe(0);
    expect(p.remoteFile(`${EV}/cost.json`)).toBe(COST);
    // A subfolder pushed meanwhile does not stop the persist.
    expect(p.remoteFile(`${EV}/notes/a.txt`)).toBe('n');
    expect(JSON.parse(p.remoteFile(`${EV}/deploy.json`)).success).toBe(true);
  });
  it('the ready comment names the tip of the branch, also after CI pushed the baseline', () => {
    // redBase: the baseline is on, so CI pushes it before it says build is ready.
    const p = pipeline('race-tip', { redBase: true });
    toLocalBuild(p);
    const j = p.job('run', LABELED);
    expect(j.rc, j.out).toBe(0);
    const tip = remoteTip(p);
    expect(sh(p.dir, `git --git-dir="${p.origin}" log -1 --format=%s ${tip}`)).toBe('zforge: evidence for issue-1 (baseline)');
    const ready = readyComments(p).filter((c) => c.includes('<!-- zforge:local-step build -->'));
    expect(ready.at(-1)).toContain(`It is for commit \`${tip}\` of the branch.`);
  });
});

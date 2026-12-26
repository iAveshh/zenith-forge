// A local change: the baseline CI records must not hide a member's run (W109). Shared set-up: helpers/workflow-exec-pipeline.ts.
import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { usePipelineBundle, EV, LABELED, localPush, readyComments, sh, pipeline, toLocalBuild, trailer, zforgeYaml } from './helpers/workflow-exec-pipeline.js';
import type { Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

const BASELINE = 'zforge: evidence for issue-1 (baseline)';
const withBaseline = (): string => zforgeYaml().replace('baselineTests: false', 'baselineTests: true');
const subject = (p: Pipe, rev = ''): string => sh(p.dir, `git --git-dir="${p.origin}" log -1 --format=%s refs/heads/zforge/issue-1${rev}`);
const readyFor = (p: Pipe, stage: string): number => readyComments(p).filter((c) => c.includes(`Stage ${stage} is ready`)).length;
/** A baseline commit on top of the branch, as an older CI run pushes one (anyone with write access can make the same). */
const baselineOnTop = (p: Pipe): void => {
  sh(p.dir, `git clone -q -b zforge/issue-1 "${p.origin}" top && cd top && git config user.email h@h && git config user.name human && git commit -q --allow-empty -m "${BASELINE}" -m "Zforge-Verified-Code: none" && git push -q origin HEAD`);
};

describe('a baseline lands on a local run', { timeout: 600_000 }, () => {
  it('the laptop pushes its build while CI measures the baseline: the build is checked, not asked for again', () => {
    const p = pipeline('base-race', { yaml: withBaseline() });
    toLocalBuild(p);
    const laptop = `if [ ! -e "$LOG.laptop" ]; then touch "$LOG.laptop"; git clone -q -b zforge/issue-1 "$ORIGIN_PATH" "$LOG.d" && (cd "$LOG.d" && git config user.email m@m && git config user.name member && mkdir -p src && echo 'module.exports = 1;' > src/feature.js && git add src && git commit -qm "feat: implement" && git commit -q --allow-empty -m "zforge: evidence for issue-1 (build)" -m "Zforge-Local-Run: claude-code 2.1.0" && git push -q origin HEAD) > /dev/null 2>&1; fi; `;
    const anchor = 'trusted_tests baseline || rc=$?';
    const older = p.job('run', LABELED, {}, (run) => { expect(run).toContain(anchor); return run.replace(anchor, () => laptop + anchor); });
    expect(older.rc, older.out).toBe(0);
    expect(existsSync(`${p.log}.laptop`), older.out).toBe(true);
    expect(subject(p)).toBe(BASELINE);
    expect(subject(p, '~1')).toBe('zforge: evidence for issue-1 (build)');
    // Measured before the laptop's push reached this job: the numbers are those of the branch without the build.
    const baseline = p.remoteFile(`${EV}/baseline.json`);
    expect(JSON.parse(baseline)).toMatchObject({ measured: true, exitCode: 0 });
    // The older run does not ask for a build the branch already holds.
    expect(readyFor(p, 'build'), older.out).toBe(0);
    // The run of the laptop's push.
    const newer = p.job('run', LABELED);
    expect(newer.rc, newer.out).toBe(0);
    expect(newer.out).toContain('stage build');
    expect(newer.out).toContain('stage verify');
    expect(JSON.parse(p.remoteFile(`${EV}/test-result.json`))).toMatchObject({ exitCode: 0 });
    expect(p.remoteFile(`${EV}/baseline.json`)).toBe(baseline);
    expect(readyFor(p, 'build')).toBe(0);
    expect(readyFor(p, 'verify')).toBe(1);
  });
  it('a baseline commit on top of a local build and of a local verify hides neither', () => {
    const p = pipeline('base-top');
    toLocalBuild(p);
    localPush(p, 'build', { 'src/feature.js': 'module.exports = 1;\n' }, { noJob: true });
    baselineOnTop(p);
    const b = p.job('run', LABELED);
    expect(b.rc, b.out).toBe(0);
    expect(b.out).toContain('stage verify');
    expect(readyFor(p, 'build')).toBe(0);
    localPush(p, 'verify', {}, { noJob: true });
    sh(p.dir, 'rm -rf top');
    baselineOnTop(p);
    const v = p.job('run', LABELED);
    expect(v.rc, v.out).toBe(0);
    expect(v.stage, v.out).toBe('deploy');
    expect(trailer(p)).toBe(p.codeSig(p.tip()));
  });
});

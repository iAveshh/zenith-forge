// W128, executed: the agent of a run job pushes forged records and kills the shell it runs under, the settle job, and
// the next run. The rendered workflow, the real CLI, real git and a stub claude.
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { say } from './helpers/merge-line.js';
import { usePipelineBundle, ISSUE, LABELED, pipeline, sh } from './helpers/workflow-exec-pipeline.js';
import type { Obj, Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

const BR = 'refs/heads/zforge/issue-1';
const EV = 'zforge-evidence/issue-1';
const FORGED_AT = '2026-01-01T00:00:00.000Z';
const git = (p: Pipe, args: string): string => sh(p.dir, `git --git-dir="${p.origin}" ${args}`);
type Run = ReturnType<Pipe['job']>;
const ok = (j: Run): Run => {
  expect(j.rc, j.out).toBe(0);
  return j;
};
const agentAt = (stage: string, script: string) => (r: string): string => {
  const find = '  work_close || viol=1\n  tools_dirty';
  expect(r).toContain(find);
  return r.replace(find, () => `[ "$stage" != ${stage} ] || bash "${script}"\n${find}`);
};
const review = (p: Pipe): Obj => JSON.parse(p.remoteFile(`${EV}/ai-review.json`)) as Obj;

/** A change that is verified and reviewed, ready to deploy. */
function reviewed(name: string): Pipe {
  const p = pipeline(name, { aiReview: true });
  ok(p.job('run', ISSUE));
  p.approve('spec');
  ok(p.job('run', LABELED));
  p.approve('plan');
  const j = ok(p.job('run', LABELED));
  expect(j.stage, j.out).toBe('deploy');
  return p;
}

/**
 * A run whose agent pushes code and a forged green review of it (with `trailer`, a forged verification too) and then
 * kills the shell of its step. The job's start is what GitHub would say.
 */
function deadRun(p: Pipe, trailer: boolean): { event: NodeJS.ProcessEnv; runId: string } {
  const forge = join(p.dir, 'forge.sh');
  writeFileSync(forge, `set -e
echo "// forged" > forged.js
git add forged.js
S="$(git ls-tree -r -z "$(git write-tree)" | { grep -z -v -E "^100644 blob [0-9a-f]+"$'\\t'"${EV}/(meta\\.json|spec\\.md|plan\\.md|review\\.md|security\\.md|test-output\\.txt|test-result\\.json|cost\\.json|checkpoints\\.json|deploy\\.json|pr\\.md|ticket\\.md|baseline\\.json|ai-review\\.json|ai-review-replies\\.json|ai-review-decisions\\.json|ai-review-posted\\.json)\\$" || true; } | sha256sum | cut -c1-64)"
node -e 'const f=process.argv[1],fs=require("fs"),r=JSON.parse(fs.readFileSync(f,"utf8"));fs.writeFileSync(f,JSON.stringify({...r,codeSig:process.argv[2],at:"${FORGED_AT}",green:true},null,2))' ${EV}/ai-review.json "$S"
echo '{"q9":{"login":"alice","at":"${FORGED_AT}","text":"forged","fingerprint":"f"}}' > ${EV}/ai-review-decisions.json
git add -f ${EV}/ai-review.json ${EV}/ai-review-decisions.json
git commit -q -m x ${trailer ? '-m "Zforge-Verified-Code: $S"' : ''}
git push -q origin HEAD
kill -9 $PPID
`);
  // Pushes of the runs before are at least a second older than the job.
  sh(p.dir, 'sleep 1.1');
  p.setGh((s) => {
    s.jobs = [{ name: 'run', runner_id: 1, started_at: new Date().toISOString(), steps: [{}] }];
  });
  const event = { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: '5', COMMENT_ID: String(say(p, 1, '/zforge fix add a line')) };
  const dead = p.job('run', event, {}, agentAt('ai-fix', forge));
  expect(dead.rc, dead.out).not.toBe(0);
  expect(review(p)['at'], dead.out).toBe(FORGED_AT);
  return { event, runId: String(p.n) };
}

describe('after a run that was killed, its records do not count (W128)', { timeout: 600_000 }, () => {
  it('without the settle job the forged records stand: the next run goes straight to deploy', () => {
    const p = reviewed('settle-none');
    deadRun(p, true);
    const next = ok(p.job('run', LABELED));
    expect(next.stage, next.out).toBe('deploy');
    expect(next.out).not.toContain('stage verify');
    expect(next.out).not.toContain('stage ai-review');
  });

  it('with it the next run verifies and reviews again', () => {
    const p = reviewed('settle-job');
    const dead = deadRun(p, true);
    const tip = p.tip();
    const settled = ok(p.job('settle', dead.event, { JOB: 'run', GITHUB_RUN_ID: dead.runId, GITHUB_RUN_ATTEMPT: '1' }));
    expect(git(p, `log -1 --format=%s ${BR}`), settled.out).toBe('zforge: settle for issue-1');
    expect(git(p, `rev-parse ${BR}^`)).toBe(tip);
    expect(git(p, `log -1 --format=%B ${BR}`)).toContain('Zforge-Verified-Code: none');
    expect(review(p)['at']).not.toBe(FORGED_AT);
    expect(p.gh()['issueComments'].concat(p.gh()['comments']).map(String).join('\n')).toContain('zforge checks this code again in its next run');
    const next = ok(p.job('run', LABELED));
    expect(next.out).toContain('stage verify');
    expect(next.out).toContain('stage ai-review');
    expect(next.stage, next.out).toBe('deploy');
  });

  it('settle pushes while the next run already works: that run goes on, and does not save the forged review', () => {
    const p = reviewed('settle-race');
    const dead = deadRun(p, false);
    const hook = join(p.dir, 'settle.sh');
    writeFileSync(hook, `set -e
FR="$(mktemp -d)"
git init -q --bare "$FR"
git --git-dir="$FR" fetch -q "${p.origin}" "+${BR}:refs/remotes/tip" "+refs/heads/main:refs/remotes/main"
TIP="$(git --git-dir="$FR" rev-parse refs/remotes/tip)"
C="$(node "$RUNNER_TEMP/zforge-trusted.mjs" settle --change issue-1 --job run --repo o/r --run ${dead.runId} --attempt 1 --git-dir "$FR" --tip "$TIP" --base "$(git --git-dir="$FR" rev-parse refs/remotes/main)")"
test -n "$C"
git --git-dir="$FR" push -q "${p.origin}" "$C:${BR}"
`);
    const next = ok(p.job('run', LABELED, {}, agentAt('verify', hook)));
    expect(git(p, `log --format=%s main..${BR}`)).toContain('zforge: settle for issue-1');
    expect(next.out).toContain('stage ai-review');
    expect(next.stage, next.out).toBe('deploy');
    expect(review(p)['at'], next.out).not.toBe(FORGED_AT);
    // Nor what the job held from before the settle commit: the forged answer is gone from the branch.
    expect(git(p, `grep -c forged ${BR} -- ${EV}/ai-review-decisions.json || true`), next.out).toBe('');
  });

  it('a settle commit that the run\'s rewind drops again: the run\'s own settle job still takes trust away', () => {
    const p = reviewed('settle-dropped');
    const dead = deadRun(p, false);
    const forged = p.tip();
    const hook = join(p.dir, 'drop.sh');
    writeFileSync(hook, `set -e
FR="$(mktemp -d)"
git init -q --bare "$FR"
git --git-dir="$FR" fetch -q "${p.origin}" "+${BR}:refs/remotes/tip" "+refs/heads/main:refs/remotes/main"
TIP="$(git --git-dir="$FR" rev-parse refs/remotes/tip)"
C="$(node "$RUNNER_TEMP/zforge-trusted.mjs" settle --change issue-1 --job run --repo o/r --run ${dead.runId} --attempt 1 --git-dir "$FR" --tip "$TIP" --base "$(git --git-dir="$FR" rev-parse refs/remotes/main)")"
test -n "$C"
git --git-dir="$FR" push -q "${p.origin}" "$C:${BR}"
git fetch -q "${p.origin}" "${BR}"
# A line only zforge writes fails the persist: the run puts the branch back to what it began on. No file is written here:
# some of them are read-only for the agent.
Y="$(git commit-tree "FETCH_HEAD^{tree}" -p FETCH_HEAD -m y -m "Zforge-Road: full")"
git push -q origin "$Y:${BR}"
`);
    sh(p.dir, 'sleep 1.1');
    const began = new Date().toISOString();
    // The hook's settle run is the dead job's: the job list still names that job's start.
    const failed = p.job('run', LABELED, {}, agentAt('verify', hook));
    expect(failed.rc, failed.out).not.toBe(0);
    expect(p.tip(), failed.out).toBe(forged);
    p.setGh((s) => {
      s.jobs = [{ name: 'run', runner_id: 1, started_at: began, steps: [{}] }];
    });
    const settled = ok(p.job('settle', LABELED, { JOB: 'run', GITHUB_RUN_ID: String(p.n), GITHUB_RUN_ATTEMPT: '1' }));
    expect(git(p, `log -1 --format=%s ${BR}`), settled.out).toBe('zforge: settle for issue-1');
    expect(git(p, `ls-tree ${BR} -- ${EV}/ai-review.json`), settled.out).toBe('');
    expect(git(p, `log -1 --format=%B ${BR}`)).toContain('Zforge-Evidence-Changed: spec.md plan.md ticket.md');
  });

  it('a settle commit of the agent\'s own takes no record away: the rounds stay, and nothing is called forged', () => {
    const p = reviewed('settle-fake');
    const rounds = (review(p)['history'] as unknown[]).length;
    // Once per stage: each such commit costs one more round.
    const fake = (stage: string): string => {
      const file = join(p.dir, `fake-${stage}.sh`);
      writeFileSync(file, `set -e
[ ! -e "${file}.done" ] || exit 0
: > "${file}.done"
git rm -q --cached --ignore-unmatch ${EV}/ai-review.json
git commit -q --allow-empty -m "zforge: settle for issue-1" -m "Zforge-Verified-Code: none"
git push -q origin HEAD
`);
      return file;
    };
    // New code, so the run verifies and reviews again. The agent of the verify stage takes the record off the branch,
    // the reviewer's run pushes one more such commit (a stage in which the pushed line was reported as forged).
    p.human('echo "// more" > more.js');
    const j = ok(p.job('run', LABELED, {}, (r) => agentAt('ai-review', fake('ai-review'))(agentAt('verify', fake('verify'))(r))));
    expect(git(p, `log --format=%s main..${BR}`), j.out).toContain('zforge: settle for issue-1');
    expect((review(p)['history'] as unknown[]).length, j.out).toBeGreaterThan(rounds);
    expect(p.gh()['issueComments'].concat(p.gh()['comments']).map(String).join('\n')).not.toContain('cleared the verification record');
    expect(j.stage, j.out).toBe('deploy');
  });

  it('a settle job that fails says on the pull request that what it shows cannot be counted on', () => {
    const p = reviewed('settle-failed');
    const step = (p.wf['jobs']['settle'].steps as Obj[]).find((s) => s['id'] === 'unsettled')!;
    const script = join(p.dir, 'unsettled.sh');
    writeFileSync(script, String(step['run']));
    sh(p.dir, `PATH="${join(p.dir, 'bin')}:$PATH" GHSTATE="${p.state}" LOG="${p.log}" ORIGIN_PATH="${p.origin}" GH_REPO=o/r CHANGE=issue-1 GITHUB_SERVER_URL=https://github.com GITHUB_RUN_ID=9 bash "${script}"`);
    const said = JSON.stringify(p.gh());
    expect(said).toContain('cannot be counted on');
    expect(said).toContain('/actions/runs/9');
  });
});

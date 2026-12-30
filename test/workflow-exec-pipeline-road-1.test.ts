// The short road for small tickets, executed: the facts, verify without an agent, and the stop of a change that grew.
import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { say } from './helpers/merge-line.js';
import { usePipelineBundle, ISSUE, LABELED, comments, git, pipeline, type Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

type Run = ReturnType<Pipe['job']>;
const B = 'refs/heads/zforge/issue-1';
const ok = (j: Run): Run => {
  expect(j.rc, j.out).toBe(0);
  return j;
};
/** A label a person added, a few seconds ago (older than every later approval). */
const label = (p: Pipe, name: string, login = 'alice'): void => p.setGh((s) => {
  s.events.push({ id: s.events.length + 1, event: 'labeled', label: { name }, actor: { login }, created_at: new Date(Date.now() - 10_000).toISOString() });
});
const agents = (p: Pipe): string[] => readFileSync(p.log, 'utf8').split('\n').filter((l) => l.startsWith('claude stage=')).map((l) => l.slice('claude stage='.length));
const messages = (p: Pipe): string => git(p, `log --format=%B main..${B}`);
/** The newest verification record on the branch. */
const verified = (p: Pipe): string => /^Zforge-Verified-Code: (.+)$/m.exec(messages(p))?.[1] ?? '';
const stops = (p: Pipe): string[] => comments(p).filter((c) => c.includes('<!-- zforge:road-stop '));
const costStages = (p: Pipe): string[] => (JSON.parse(p.remoteFile('zforge-evidence/issue-1/cost.json')) as { runs: { stage: string }[] }).runs.map((r) => r.stage);
/** Lines for src/feature.js: more than the limit of a small change. */
const BIG = `module.exports = 1;${'\\n// more'.repeat(40)}`;

/** The spec, drafted and approved; with `small`, the label is on before the approval. */
const toBuild = (p: Pipe, small = true, extra: NodeJS.ProcessEnv = {}): void => {
  expect(ok(p.job('run', ISSUE, extra)).out).toContain('stage await-spec-approval');
  if (small) label(p, 'zforge:small');
  p.approve('spec');
};

describe('the short road in the workflow', { timeout: 900_000 }, () => {
  it('a small change is built, tested by zforge and reviewed: no plan and no verify agent', () => {
    const p = pipeline('road-green', { aiReview: true });
    toBuild(p);
    const j = ok(p.job('run', LABELED));
    expect(j.stage, j.out).toBe('deploy');
    expect(agents(p)).toEqual(['draft-spec', 'build', 'ai-review']);
    expect(costStages(p)).toEqual(['draft-spec', 'build', 'ai-review']);
    expect(messages(p)).toContain('Zforge-Road: short');
    expect(verified(p)).toMatch(/^[0-9a-f]{64}$/);
    expect(j.out).not.toContain('repeated without progress');
    // The commit of the verify without an agent says the road too.
    expect(git(p, `log --format=%B --grep='(verify)$' main..${B}`)).toContain('Zforge-Road: short');
    // The label came after "spec ready": the short road is said on its own, once.
    expect(comments(p).filter((c) => c.includes('<!-- zforge:road-taken -->'))).toEqual([expect.stringContaining('chosen by alice.')]);
  });

  it('posts no note for what its own steps left, and one for a file a fix run did not push', () => {
    const p = pipeline('road-left', { aiReview: true });
    toBuild(p);
    ok(p.job('run', LABELED));
    const notes = (): string[] => comments(p).filter((c) => c.includes('left out of the tests'));
    expect(notes()).toEqual([]);
    const c = String(say(p, 1, '/zforge fix add a line'));
    const fixed = ok(p.job('run', { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: '5', COMMENT_ID: c }, { AGENT_FIX_CODE: '1', AGENT_JUNIT: '1', AGENT_ANSWERS: JSON.stringify({ h1: { result: 'fixed', text: 'done' } }) }));
    expect(fixed.stage, fixed.out).toBe('deploy');
    expect(agents(p).slice(3)).toEqual(['ai-fix', 'ai-review']);
    expect(notes()).toEqual([expect.stringMatching(/step `verify`[\s\S]*junit\.xml/)]);
  });

  it('red tests after the build: the verify agent runs in the same pass and repairs them', () => {
    const p = pipeline('road-red', { aiReview: true });
    toBuild(p);
    const j = ok(p.job('run', LABELED, { AGENT_FAIL_TESTS: '1', AGENT_REPAIR_TESTS: '1' }));
    expect(j.stage, j.out).toBe('deploy');
    expect(agents(p)).toEqual(['draft-spec', 'build', 'verify', 'ai-review']);
    expect(j.out.match(/stage verify/g)).toHaveLength(1);
    expect(j.out).not.toContain('repeated without progress');
  });

  it('a description without a line for a criterion: the verify agent runs', () => {
    const p = pipeline('road-ac', { aiReview: true });
    toBuild(p);
    const j = ok(p.job('run', LABELED, { AGENT_BUILD_DROP_AC2: '1' }));
    expect(j.stage, j.out).toBe('deploy');
    expect(agents(p)).toEqual(['draft-spec', 'build', 'verify', 'ai-review']);
    expect(j.out).not.toContain('repeated without progress');
  });

  it('a format commit made without the verify agent keeps the verification', () => {
    const p = pipeline('road-format', { aiReview: true, format: true });
    // The formatter does nothing at the build and formats at the next run.
    writeFileSync(join(p.dir, 'FMT_MODE'), 'late');
    toBuild(p);
    const j = ok(p.job('run', LABELED));
    expect(j.stage, j.out).toBe('deploy');
    expect(agents(p)).toEqual(['draft-spec', 'build', 'ai-review']);
    expect(git(p, `log --format=%s main..${B}`)).toContain('format: node fmt.js');
  });

  it('too large after the build: it stops once, an old plan label does not count, a new one gives the full check', () => {
    const p = pipeline('road-large', { aiReview: true });
    toBuild(p);
    label(p, 'zforge:plan-approved');
    const first = ok(p.job('run', LABELED, { AGENT_CONTENT: BIG }));
    expect(first.stage, first.out).toBe('');
    expect(first.out).toContain('stage await-plan-approval');
    expect(agents(p)).toEqual(['draft-spec', 'build']);
    expect(stops(p)).toHaveLength(1);
    expect(stops(p)[0]).toContain('41 lines in 1 file');
    expect(stops(p)[0]).toContain('25 lines in 3 files');
    expect(stops(p)[0]).toContain('zforge:plan-approved');
    expect(stops(p)[0]).toContain('/zforge fix');
    expect(messages(p)).toContain(`Zforge-Road: stopped ${p.codeSig(p.tip())}`);
    const tip = p.tip();
    const again = ok(p.job('run', LABELED));
    expect(again.stage).toBe('');
    expect(p.tip()).toBe(tip);
    expect(stops(p)).toHaveLength(1);
    expect(agents(p)).toEqual(['draft-spec', 'build']);
    p.approve('plan');
    const full = ok(p.job('run', LABELED));
    expect(full.stage, full.out).toBe('deploy');
    expect(agents(p)).toEqual(['draft-spec', 'build', 'verify', 'ai-review']);
    expect(messages(p)).toContain('Zforge-Road: full');
    expect(comments(p).filter((c) => c.includes('<!-- zforge:road-accepted '))).toHaveLength(1);
    expect(verified(p)).toMatch(/^[0-9a-f]{64}$/);
    // A repair after the acceptance: still the full road, with the full check and no second stop.
    const c = String(say(p, 1, '/zforge fix add a line'));
    const fixed = ok(p.job('run', { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: '5', COMMENT_ID: c }, { AGENT_FIX_CODE: '1', AGENT_ANSWERS: JSON.stringify({ h1: { result: 'fixed', text: 'done' } }) }));
    expect(fixed.stage, fixed.out).toBe('deploy');
    expect(agents(p).slice(4)).toEqual(['ai-fix', 'verify', 'ai-review']);
    expect(readFileSync(`${p.log}.prompt-ai-fix`, 'utf8')).toContain('Road: full.');
    expect(stops(p)).toHaveLength(1);
  });

  it('the comment of the acceptance cannot be posted: nothing is recorded, and the next run does it', () => {
    const p = pipeline('road-nopost', { aiReview: true });
    toBuild(p);
    ok(p.job('run', LABELED, { AGENT_CONTENT: BIG }));
    p.approve('plan');
    const tip = p.tip();
    const failed = p.job('run', LABELED, { GH_FAIL_COMMENT: 'zforge:road-accepted' });
    expect(failed.rc, failed.out).not.toBe(0);
    expect(failed.out).toContain('the record of the short road could not be saved');
    expect(p.tip()).toBe(tip);
    expect(messages(p)).not.toContain('Zforge-Road: full');
    const j = ok(p.job('run', LABELED));
    expect(j.stage, j.out).toBe('deploy');
    expect(messages(p).match(/^Zforge-Road: full$/gm)).toHaveLength(1);
  });

  it('records of verify from before the acceptance do not complete the full check', () => {
    const p = pipeline('road-old-records', { aiReview: true });
    toBuild(p);
    // Red tests: the verify agent writes review.md and pre-done while the change is still small.
    ok(p.job('run', LABELED, { AGENT_FAIL_TESTS: '1', AGENT_REPAIR_TESTS: '1' }));
    p.human(`for i in $(seq 40); do echo "// $i" >> src/feature.js; done`);
    ok(p.job('run', LABELED));
    expect(stops(p)).toHaveLength(1);
    p.approve('plan');
    // This verify run writes nothing.
    const j = p.job('run', LABELED, { AGENT_IDLE_AT: 'verify' });
    expect(j.stage, j.out).toBe('');
    const left = git(p, `ls-tree -r --name-only ${B} -- zforge-evidence`);
    expect(left).not.toContain('review.md');
    expect(left).not.toContain('security.md');
    expect(p.remoteFile('zforge-evidence/issue-1/checkpoints.json')).not.toContain('pre-done');
  });

  it('too large after a merge of main: it stops before a deploy', () => {
    const p = pipeline('road-merge', { aiReview: true });
    toBuild(p);
    expect(ok(p.job('run', LABELED)).stage).toBe('deploy');
    const h = `${p.dir}/main-clone`;
    p.human(`git clone -q -b main "${p.origin}" "${h}" && (cd "${h}" && git config user.email h@h && git config user.name human && echo other > other.txt && git add other.txt && git commit -qm other && git push -q origin main) && git fetch -q origin main && git merge -q --no-ff --no-commit origin/main && for i in $(seq 40); do echo "// $i" >> src/feature.js; done`);
    const before = agents(p);
    const j = ok(p.job('run', LABELED));
    expect(j.stage, j.out).toBe('');
    expect(j.out).toContain('stage await-plan-approval');
    expect(stops(p)).toHaveLength(1);
    expect(agents(p)).toEqual(before);
  });

  it('a Zforge-Road line the agent pushes rewinds the run', () => {
    const p = pipeline('road-forged', { aiReview: true });
    toBuild(p);
    const tip = p.tip();
    const j = p.job('run', LABELED, { AGENT_FORGE_FIX_AT: 'build', AGENT_FORGE_FIX_LINE: 'Zforge-Road: full' });
    expect(j.rc, j.out).not.toBe(0);
    expect(j.out).toContain('Zforge-Road');
    expect(p.tip()).toBe(tip);
  });

  it('without the label the runs are those of the normal road, whatever ZFORGE_ROAD says outside', () => {
    const p = pipeline('road-none', { aiReview: true });
    const outside = { ZFORGE_ROAD: 'short' };
    toBuild(p, false, outside);
    expect(ok(p.job('run', LABELED, outside)).out).toContain('stage await-plan-approval');
    p.approve('plan');
    const j = ok(p.job('run', LABELED, outside));
    expect(j.stage, j.out).toBe('deploy');
    expect(agents(p)).toEqual(['draft-spec', 'draft-plan', 'build', 'verify', 'ai-review']);
    expect(messages(p)).not.toContain('Zforge-Road');
  });
});

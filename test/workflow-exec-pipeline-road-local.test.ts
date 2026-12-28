// The short road of a change that runs on a person's computer, executed: CI verifies without an agent, and records what
// it cannot verify so that `zforge run` on that computer knows to run the verify agent.
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { usePipelineBundle, EV, SYNC, agentRan, comments, git, labelLocal, localPush, pipeline, readyComments, remoteTip, sh, type Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

type Run = ReturnType<Pipe['job']>;
const B = 'refs/heads/zforge/issue-1';
const ok = (j: Run): Run => {
  expect(j.rc, j.out).toBe(0);
  return j;
};
const messages = (p: Pipe): string => git(p, `log --format=%B main..${B}`);
const record = (p: Pipe): { exitCode: number; codeSig: string } => JSON.parse(p.remoteFile(`${EV}/test-result.json`)) as { exitCode: number; codeSig: string };
const ready = (p: Pipe, stage: string): string[] => readyComments(p).filter((c) => c.includes(`<!-- zforge:local-step ${stage} -->`));
const FEATURE = { 'src/feature.js': 'module.exports = 1;\n' };
/** The newest record of CI's check, which `zforge run` reads on the member's computer. */
const checkRecord = (p: Pipe): string => git(p, `log -1 --format=%B --grep="(verify)$" main..${B}`);

/** The spec, drafted on the computer; the label, then the approval. */
const toBuild = (p: Pipe): void => {
  labelLocal(p);
  ok(localPush(p, 'draft-spec'));
  p.setGh((s) => {
    s.events.push({ id: s.events.length + 1, event: 'labeled', label: { name: 'zforge:small' }, actor: { login: 'alice' }, created_at: new Date(Date.now() - 10_000).toISOString() });
  });
  p.approve('spec');
};
/** A push of a person with no run of a stage: these files on the branch. */
const push = (p: Pipe, files: Record<string, string>): Run => {
  const dir = join(p.dir, `person${++p.n}`);
  sh(p.dir, `git clone -q -b zforge/issue-1 "${p.origin}" "${dir}"`);
  const before = remoteTip(p);
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  sh(dir, 'git add -A && git -c user.name=member -c user.email=m@m commit -qm change && git push -q origin HEAD');
  return p.job('run', SYNC(before, remoteTip(p)));
};

describe('the short road of a local change', { timeout: 900_000 }, () => {
  it('CI tests and records the build without an agent; a later push is measured again, red or green', () => {
    const p = pipeline('road-local-green', { aiReview: true });
    toBuild(p);
    const b = ok(localPush(p, 'build', FEATURE, { describe: true }));
    expect(b.out).toContain('stage verify');
    expect(b.out).toContain('stage ai-review');
    expect(messages(p)).toContain('Zforge-Road: short');
    expect(messages(p)).toContain(`Zforge-Verified-Code: ${p.codeSig(p.tip())}`);
    expect(ready(p, 'verify')).toEqual([]);
    expect(ready(p, 'ai-review')).toHaveLength(1);
    expect(agentRan(p)).toBe(false);

    const red = ok(push(p, { FAIL_TESTS: '1' }));
    expect(red.out).toContain('stage verify');
    expect(record(p)).toMatchObject({ exitCode: 1, codeSig: p.codeSig(p.tip()) });
    expect(messages(p)).not.toContain(`Zforge-Verified-Code: ${p.codeSig(p.tip())}`);
    expect(ready(p, 'verify')).toHaveLength(1);
    expect(checkRecord(p)).toContain('Zforge-Verified-Code: none');
    expect(agentRan(p)).toBe(false);
  });

  it('code that CI cannot test: it stops and says why, and records nothing for it', () => {
    const p = pipeline('road-local-untestable', { aiReview: true });
    // A link into the records, on main already: the change itself stays small.
    const main = join(p.dir, 'main-link');
    sh(p.dir, `git clone -q "${p.origin}" "${main}"`);
    sh(main, 'mkdir -p docs && ln -s ../zforge-evidence docs/records && git add -A && git -c user.name=member -c user.email=m@m commit -qm link && git push -q origin HEAD:main');
    toBuild(p);
    const j = localPush(p, 'build', FEATURE, { describe: true });
    expect(j.rc, j.out).not.toBe(0);
    expect(comments(p).some((c) => c.includes('zforge could not test the code of this small change') && c.includes('docs/records'))).toBe(true);
    expect(ready(p, 'verify')).toEqual([]);
    expect(messages(p)).not.toContain('(verify)');
    expect(agentRan(p)).toBe(false);
  });

  it('tests pass but the evidence is not complete: CI records the result and asks for the verify step', () => {
    const p = pipeline('road-local-incomplete', { aiReview: true });
    toBuild(p);
    const b = ok(localPush(p, 'build', FEATURE));
    expect(b.out).toContain('stage verify');
    expect(record(p)).toMatchObject({ exitCode: 0, codeSig: p.codeSig(p.tip()) });
    expect(messages(p)).not.toContain(`Zforge-Verified-Code: ${p.codeSig(p.tip())}`);
    expect(ready(p, 'verify')).toHaveLength(1);

    const v = ok(localPush(p, 'verify'));
    expect(messages(p)).toContain(`Zforge-Verified-Code: ${p.codeSig(p.tip())}`);
    expect(v.out).toContain('stage ai-review');
  });
});

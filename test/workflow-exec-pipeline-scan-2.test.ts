// The key scan on the other ways through the workflow: a fix run, the short road, the merge line, local runs.
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { command, finish, onMain, onMainNow, read, say, turn } from './helpers/merge-line.js';
import { fakeToken } from './helpers/scan.js';
import { COMMENT, EV, git, ISSUE, LABELED, localPush, pipeline, toLocalBuild, usePipelineBundle, type Pipe } from './helpers/workflow-exec-pipeline.js';
usePipelineBundle();

const BR = 'refs/heads/zforge/issue-1';
const REAL = process.env['ZFORGE_BETTERLEAKS'] ?? '';
const REQUIRED = process.env['ZFORGE_BETTERLEAKS_REQUIRED'] === '1';
type Run = ReturnType<Pipe['job']>;
const ok = (j: Run): Run => {
  expect(j.rc, j.out).toBe(0);
  return j;
};
const stages = (out: string): string[] => [...out.matchAll(/^iteration [0-9]+: (?:tier [a-z]+ )?stage ([a-z-]+)/gm)].map((m) => m[1]!);
const record = (p: Pipe): { keys: { state: string; inTip: boolean }[]; fixRounds: number; failed: string | null } => JSON.parse(p.remoteFile(`${EV}/security-scan.json`));
const key = (token: string): string => `module.exports = "${token}";\n`;
/** The fix run of a person writes a key; the scan's fix round, which follows in the same job, takes it out. */
const LEAK_THEN_TAKE_OUT = 'if [ -f zforge-work/security-scan.md ]; then printf "module.exports = process.env.API_KEY;\\n" > src/feature.js; else printf "module.exports = \\"%s\\";\\n" "$TOKEN" > src/feature.js; fi; git commit -qam fix; git push -q origin HEAD';

const comment = (p: Pipe, body: string) => p.job('run', { ...COMMENT, COMMENT_ID: String(say(p, 1, body)) });

describe('the key scan on other ways through the workflow', { timeout: 900_000 }, () => {
  it('a key pushed by a fix run is found and taken out in the same run', () => {
    const p = pipeline('scan-fixrun', { scan: true, aiReview: true });
    ok(p.job('run', ISSUE));
    p.approve('spec');
    ok(p.job('run', LABELED));
    p.approve('plan');
    ok(p.job('run', LABELED));
    const token = fakeToken();
    const c = String(say(p, 1, '/zforge fix add a line'));
    const fixed = ok(p.job('run', { ...COMMENT, COMMENT_ID: c }, { AGENT_DO_AT: 'ai-fix', AGENT_DO: LEAK_THEN_TAKE_OUT, TOKEN: token, AGENT_ANSWERS: JSON.stringify({ h1: { result: 'fixed', text: 'done' } }) }));
    expect(stages(fixed.out), fixed.out).toContain('scan-fix');
    expect(stages(fixed.out).at(-1)).toBe('await-scan');
    expect(record(p)).toMatchObject({ fixRounds: 1, keys: [{ state: 'open', inTip: false }] });
    expect(fixed.out).not.toContain(token);
  });

  it('on the short road a key is held before the verify', () => {
    const p = pipeline('scan-short', { scan: true, aiReview: true });
    ok(p.job('run', ISSUE));
    p.setGh((s) => { s.events.push({ id: s.events.length + 1, event: 'labeled', label: { name: 'zforge:small' }, actor: { login: 'alice' }, created_at: new Date(Date.now() - 10_000).toISOString() }); });
    p.approve('spec');
    const built = ok(p.job('run', LABELED, { AGENT_CONTENT: key(fakeToken()) }));
    // The stand-in repairs nothing in its round, so there is no second one.
    expect(stages(built.out), built.out).toEqual(['build', 'scan-fix', 'await-scan']);
    expect(record(p)).toMatchObject({ fixRounds: 2, keys: [{ state: 'open', inTip: true }] });
    expect(record(p)).not.toHaveProperty('fixFrom');
  });

  it('a turn of the merge line lands a change; a key that is already on the default branch is not this change\'s', () => {
    const p = pipeline('scan-line', { scan: true });
    finish(p, 1, 'one.js');
    finish(p, 2, 'two.js');
    ok(command(p, 1, '/zforge merge').run);
    onMainNow(p, 'src/old.txt', fakeToken());
    const asked = command(p, 2, '/zforge merge');
    ok(asked.run);
    const t = turn(p);
    ok(t.run);
    expect(stages(t.run.out), t.run.out).not.toContain('await-scan');
    expect(stages(t.run.out)).not.toContain('scan-fix');
    expect(onMain(p, 'src/two.js')).toBe(true);
    expect((read(p, 2).comments as string[]).filter((c) => c.includes('zforge:await-scan'))).toEqual([]);
  });

  it('a clean local build gets no scan commit, a key in it waits for a local fix and the build stays recognised', () => {
    const p = pipeline('scan-local', { scan: true });
    toLocalBuild(p);
    const built = ok(localPush(p, 'build', { 'src/feature.js': 'module.exports = 1;\n' }));
    expect(built.out).toContain('stage verify');
    expect(built.out).toContain('the local build run ');
    expect(git(p, `log --format=%s main..${BR}`)).not.toContain('(scan)');
    const again = ok(p.job('run', LABELED));
    expect(stages(again.out), again.out).toEqual(['verify']);
    const bad = ok(localPush(p, 'build', { 'src/feature.js': key(fakeToken()) }));
    expect(stages(bad.out).at(-1), bad.out).toBe('scan-fix');
    expect(record(p)).toMatchObject({ fixRounds: 0, keys: [{ state: 'open', inTip: true }] });
    // The record of a finding is committed on top of the member's run, which still counts as the build.
    expect(git(p, `log -1 --format=%s ${BR}`)).toBe('zforge: evidence for issue-1 (scan)');
    expect(stages(ok(p.job('run', LABELED)).out)).toEqual(['scan-fix']);
  });

  it('a local scan-fix leaves the key: the second round is offered, then await-scan with its comment', () => {
    const p = pipeline('scan-local-rounds', { scan: true });
    toLocalBuild(p);
    const token = fakeToken();
    const built = ok(localPush(p, 'build', { 'src/feature.js': key(token) }));
    expect(stages(built.out).at(-1), built.out).toBe('scan-fix');
    const first = ok(localPush(p, 'scan-fix', { 'src/feature.js': `${key(token)}// one\n` }));
    expect(stages(first.out).at(-1), first.out).toBe('scan-fix');
    // The branch's record covers the fix, so the member's zforge run offers the next round and does not wait for CI.
    expect(git(p, `log -1 --format=%s ${BR}`)).toBe('zforge: evidence for issue-1 (scan)');
    expect(record(p)).toMatchObject({ fixRounds: 1, scannedTip: git(p, `rev-parse ${BR}~1`), keys: [{ state: 'open', inTip: true }] });
    const second = ok(localPush(p, 'scan-fix', { 'src/feature.js': `${key(token)}// two\n` }));
    expect(stages(second.out).at(-1), second.out).toBe('await-scan');
    expect(record(p)).toMatchObject({ fixRounds: 2 });
    expect((p.gh()['comments'] as string[]).filter((c) => c.includes('<!-- zforge:await-scan '))).toHaveLength(1);
    // A later push that leaves the findings as they are: the record still follows it.
    const byHand = ok(localPush(p, 'build', { 'src/other.js': 'module.exports = 1;\n' }));
    expect(stages(byHand.out), byHand.out).toEqual(['await-scan']);
    expect(git(p, `log -1 --format=%s ${BR}`)).toBe('zforge: evidence for issue-1 (scan)');
    // A person allows the key, then commits by hand: CI saves no record for it, and the branch's record holds no open
    // finding, so the member's zforge run has nothing to wait for (src/local/run.ts).
    const id = (record(p).keys[0] as unknown as { id: string }).id;
    ok(comment(p, `/zforge allow ${id} test data`));
    p.human('git commit -q --allow-empty -m "by hand"', { empty: true });
    ok(p.job('run', LABELED));
    expect(record(p)).toMatchObject({ failed: null, keys: [{ state: 'allowed' }] });
    const log = git(p, `log --format=%s ${BR}`).split('\n');
    expect(log).toContain('by hand');
    expect(log.slice(0, log.indexOf('by hand'))).not.toContain('zforge: evidence for issue-1 (scan)');
  });

  it.skipIf(!REAL && !REQUIRED)('with the real program a key of a build is found and no value is kept', () => {
    expect(existsSync(REAL), 'ZFORGE_BETTERLEAKS names no program').toBe(true);
    const p = pipeline('scan-real', { scan: true, scanProgram: REAL });
    ok(p.job('run', ISSUE));
    p.approve('spec');
    ok(p.job('run', LABELED));
    p.approve('plan');
    const token = fakeToken();
    const built = ok(p.job('run', LABELED, { AGENT_CONTENT: key(token) }));
    expect(stages(built.out), built.out).toEqual(['build', 'scan-fix', 'await-scan']);
    expect(record(p)).toMatchObject({ failed: null, keys: [{ state: 'open', inTip: true }] });
    expect(built.out).not.toContain(token);
    expect(p.remoteFile(`${EV}/security-scan.json`)).not.toContain(token);
  });
});

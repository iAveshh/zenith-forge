// The key scan inside the rendered workflow: scan, scan-fix, await-scan, /zforge allow, the deploy job.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { read, say } from './helpers/merge-line.js';
import { fakeToken } from './helpers/scan.js';
import { COMMENT, EV, git, ISSUE, LABELED, pipeline, sh, toVerified, usePipelineBundle, type Pipe } from './helpers/workflow-exec-pipeline.js';
usePipelineBundle();

const BR = 'refs/heads/zforge/issue-1';
const stages = (out: string): string[] => [...out.matchAll(/^iteration [0-9]+: (?:tier [a-z]+ )?stage ([a-z-]+)/gm)].map((m) => m[1]!);
const comments = (p: Pipe): string[] => (read(p, 1).comments as string[]).map((c) => c.replace(/\u200b/g, ''));
const waitComments = (p: Pipe): string[] => comments(p).filter((c) => c.startsWith('<!-- zforge:await-scan '));
const record = (p: Pipe): Record<string, never> & { keys: { id: string; state: string; inTip: boolean }[]; fixRounds: number; failed: string | null; scannedTip: string } => JSON.parse(p.remoteFile(`${EV}/security-scan.json`));
const scanCommits = (p: Pipe): string[] => git(p, `log --format=%s main..${BR}`).split('\n').filter((s) => s === 'zforge: evidence for issue-1 (scan)');
const comment = (p: Pipe, body: string, env: NodeJS.ProcessEnv = {}) => p.job('run', { ...COMMENT, COMMENT_ID: String(say(p, 1, body)) }, env);
/** The build writes a key; the fix takes it out again. */
const leak = (token: string): NodeJS.ProcessEnv => ({ AGENT_CONTENT: `module.exports = "${token}";` });
const TAKE_OUT = 'cp zforge-work/security-scan.md "$LOG.scanmd"; printf "module.exports = process.env.API_KEY;\\n" > src/feature.js; git commit -qam "fix: key out of the file"; git push -q origin HEAD';
const fix = { AGENT_DO_AT: 'ai-fix', AGENT_DO: TAKE_OUT };
const toBuild = (p: Pipe, env: NodeJS.ProcessEnv) => {
  { const r = p.job("run", ISSUE, env); expect(r.rc, r.out).toBe(0); }
  p.approve('spec');
  expect(p.job('run', LABELED, env).rc).toBe(0);
  p.approve('plan');
  return p.job('run', LABELED, env);
};

describe('the key scan in the workflow', { timeout: 900_000 }, () => {
  it('a key pushed by the build: one fix round takes it out, a person allows it, then verify goes on', () => {
    const p = pipeline('scan-build', { scan: true });
    const token = fakeToken();
    const built = toBuild(p, { ...leak(token), ...fix });
    expect(built.rc, built.out).toBe(0);
    expect(stages(built.out), built.out).toEqual(['build', 'scan-fix', 'await-scan']);
    expect(record(p)).toMatchObject({ fixRounds: 1, failed: null, keys: [{ state: 'open', inTip: false }] });
    const md = readFileSync(`${p.log}.scanmd`, 'utf8');
    expect(md.startsWith('UNTRUSTED SECURITY SCAN FINDINGS')).toBe(true);
    expect(waitComments(p)).toHaveLength(1);
    expect(waitComments(p)[0]).toContain('still in the history');
    for (const text of [built.out, md, waitComments(p)[0]!, p.remoteFile(`${EV}/security-scan.json`), p.remoteFile(`${EV}/cost.json`)]) expect(text).not.toContain(token);
    expect(git(p, `log --format=%B main..${BR}`)).not.toContain(token);

    // A run that changes nothing: no second comment, no new commit.
    const before = git(p, `rev-parse ${BR}`);
    const again = p.job('run', LABELED);
    expect(stages(again.out)).toEqual(['await-scan']);
    expect(waitComments(p)).toHaveLength(1);
    expect(git(p, `rev-parse ${BR}`)).toBe(before);

    const id = record(p).keys[0]!.id;
    const allowed = comment(p, `/zforge allow ${id} test data`);
    expect(allowed.rc, allowed.out).toBe(0);
    expect(stages(allowed.out)[0], allowed.out).toBe('verify');
    expect(record(p).keys[0]).toMatchObject({ state: 'allowed', allowed: { by: 'alice', reason: 'test data' } });
    expect(p.job('run', LABELED).out).toContain('stage deploy');
  });

  it('two rounds that change nothing end at await-scan; the deploy job refuses; an agent record counts for nothing', () => {
    const p = pipeline('scan-rounds', { scan: true });
    const token = fakeToken();
    // The agent also writes a record of its own that says all is well.
    const forged = 'printf \'{"version":1,"scannedTip":"%s","base":"%s","commits":0,"failed":null,"fixRounds":0,"keys":[],"readTo":0}\' "$(git rev-parse HEAD)" "$(git rev-parse HEAD)" > "zforge-evidence/$ID/security-scan.json"; git add -A zforge-evidence; git commit -qm mine; git push -q origin HEAD';
    const built = toBuild(p, { ...leak(token), AGENT_DO_AT: 'build', AGENT_DO: forged });
    expect(built.rc, built.out).toBe(0);
    expect(stages(built.out), built.out).toEqual(['build', 'scan-fix', 'scan-fix', 'await-scan']);
    expect(record(p)).toMatchObject({ fixRounds: 2, keys: [{ state: 'open', inTip: true }] });
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).not.toBe(0);
    expect(d.out).toContain('next-stage is await-scan');
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(false);
  });

  it('without the program the change waits and says why; /zforge tries again and goes on', () => {
    const p = pipeline('scan-none', { scan: true });
    const gone = { ZFORGE_SCAN_PROGRAM: '', ZFORGE_SCAN_WHY: 'Betterleaks was not installed (download): no network' };
    const built = toBuild(p, gone);
    expect(built.rc, built.out).toBe(0);
    expect(stages(built.out)).toEqual(['build', 'await-scan']);
    expect(record(p).failed).toContain('not installed');
    expect(waitComments(p)).toHaveLength(1);
    expect(waitComments(p)[0]).toContain('could not run');
    const still = comment(p, '/zforge', gone);
    expect(stages(still.out)).toEqual(['await-scan']);
    const on = comment(p, '/zforge');
    expect(on.rc, on.out).toBe(0);
    expect(stages(on.out)[0], on.out).toBe('verify');
    expect(record(p).failed).toBeNull();
  });

  it('a clean change: the record is on the branch once at the end of a run, the deploy job goes on', () => {
    const p = pipeline('scan-clean', { scan: true });
    const done = toVerified(p);
    expect(done.out).toContain('stage deploy');
    expect(record(p).keys).toEqual([]);
    // One commit for each run that pushed something the record did not cover.
    expect(scanCommits(p).length).toBeLessThanOrEqual(3);
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).toBe(0);
  });

  it('a change in flight without a record is scanned from where it left the default branch', () => {
    const p = pipeline('scan-flight', { scan: true });
    expect(toBuild(p, {}).rc).toBe(0);
    sh(p.dir, `git clone -q -b zforge/issue-1 "${p.origin}" by-hand && cd by-hand && git rm -q --ignore-unmatch ${EV}/security-scan.json && git -c user.name=h -c user.email=h@h commit -q --allow-empty -m "no record yet" && git push -q origin HEAD`);
    const next = comment(p, '/zforge');
    expect(next.rc, next.out).toBe(0);
    expect(stages(next.out), next.out).not.toContain('await-scan');
    expect(String(p.gh()['prBody'])).toContain('nothing open');
  });
});

// The scan for vulnerable packages on the other ways through the workflow: the merge line and a pushed local run.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { command, finish, onMain, onMainNow, read, turn } from './helpers/merge-line.js';
import { badLock } from './helpers/scan.js';
import { EV, LABELED, localPush, pipeline, toLocalBuild, usePipelineBundle, type Pipe } from './helpers/workflow-exec-pipeline.js';
usePipelineBundle();

type Run = ReturnType<Pipe['job']>;
const ok = (j: Run): Run => {
  expect(j.rc, j.out).toBe(0);
  return j;
};
const stages = (out: string): string[] => [...out.matchAll(/^iteration [0-9]+: (?:tier [a-z]+ )?stage ([a-z-]+)/gm)].map((m) => m[1]!);
const record = (p: Pipe, n = 1): { packages: { failed: string | null; existing: number; found: { state: string; name: string }[] } } =>
  JSON.parse(p.remoteFile(`${EV}/security-scan.json`.replaceAll('issue-1', `issue-${n}`)));
/** How often the program was started. */
const runs = (p: Pipe): number => {
  const file = join(p.dir, 'osv-control', 'runs');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
};
const comments = (p: Pipe, n: number): string[] => (read(p, n).comments as string[]).map((c) => c.replace(/\u200b/g, ''));

describe('the package scan on other ways through the workflow', { timeout: 900_000 }, () => {
  it('a turn of the merge line lands a change; a problem that came to the default branch is not this change\'s', () => {
    const p = pipeline('pack-line', { scan: true, osv: true });
    finish(p, 1, 'one.js');
    finish(p, 2, 'two.js', { env: { AGENT_ALSO: 'web/Gemfile.lock', AGENT_ALSO_CONTENT: '[["puma","6.0"]]' } });
    ok(command(p, 1, '/zforge merge').run);
    onMainNow(p, 'Gemfile.lock', badLock('1.1'));
    ok(command(p, 2, '/zforge merge').run);
    const looked = runs(p);
    const t = turn(p);
    ok(t.run);
    expect(stages(t.run.out), t.run.out).not.toContain('await-scan');
    expect(stages(t.run.out)).not.toContain('scan-fix');
    // The merge of the default branch brought a package file, so the turn looked again.
    expect(runs(p), t.run.out).toBeGreaterThan(looked);
    expect(onMain(p, 'src/two.js')).toBe(true);
    expect(comments(p, 2).filter((c) => c.includes('zforge:await-scan'))).toEqual([]);
  });

  it('a pushed local run: CI finds the package, holds the change, and a local scan-fix repairs it', () => {
    const p = pipeline('pack-local', { scan: true, osv: true });
    toLocalBuild(p);
    const built = ok(localPush(p, 'build', { 'Gemfile.lock': `${badLock('1.1')}\n` }));
    expect(stages(built.out).at(-1), built.out).toBe('scan-fix');
    expect(record(p).packages).toMatchObject({ failed: null, found: [{ name: 'rack', state: 'open' }] });
    // The label alone does not make CI repair what a member's computer built.
    const waits = ok(p.job('run', LABELED));
    expect(stages(waits.out), waits.out).toEqual(['scan-fix']);
    const fixed = ok(localPush(p, 'scan-fix', { 'Gemfile.lock': '[["rack","1.1"]]\n' }));
    expect(stages(fixed.out).at(-1), fixed.out).toBe('verify');
    expect(record(p).packages.found).toMatchObject([{ state: 'gone' }]);
    expect(String(p.gh()['prBody'])).toContain('| Vulnerable packages | 1 | 1 | 0 | **0** | 0 |');
  });
});

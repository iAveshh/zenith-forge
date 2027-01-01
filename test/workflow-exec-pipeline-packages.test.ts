// The scan for vulnerable packages inside the rendered workflow: scan-fix, await-scan, /zforge allow, a list that
// cannot be had, and the deploy job.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { read, say } from './helpers/merge-line.js';
import { badLock, fakeToken } from './helpers/scan.js';
import { COMMENT, EV, ISSUE, LABELED, pipeline, sh, toVerified, usePipelineBundle, type Pipe } from './helpers/workflow-exec-pipeline.js';
usePipelineBundle();

type Run = ReturnType<Pipe['job']>;
const ok = (j: Run): Run => {
  expect(j.rc, j.out).toBe(0);
  return j;
};
const stages = (out: string): string[] => [...out.matchAll(/^iteration [0-9]+: (?:tier [a-z]+ )?stage ([a-z-]+)/gm)].map((m) => m[1]!);
const comments = (p: Pipe): string[] => (read(p, 1).comments as string[]).map((c) => c.replace(/\u200b/g, ''));
const waitComments = (p: Pipe): string[] => comments(p).filter((c) => c.startsWith('<!-- zforge:await-scan '));
const body = (p: Pipe): string => String(p.gh()['prBody']);
const record = (p: Pipe): { fixRounds: number; failed: string | null; keys: unknown[]; keysOff?: true; packages: { state: string; failed: string | null; found: { id: string; state: string; name: string }[] } } =>
  JSON.parse(p.remoteFile(`${EV}/security-scan.json`));
/** How often the program was started. */
const runs = (p: Pipe): number => {
  const file = join(p.dir, 'osv-control', 'runs');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
};
const comment = (p: Pipe, text: string): Run => p.job('run', { ...COMMENT, COMMENT_ID: String(say(p, 1, text)) });
const deployed = (p: Pipe): boolean => existsSync(join(p.dir, 'deployed.json'));
/** The build writes its code and a lock file. */
const withLock = (text: string): NodeJS.ProcessEnv => ({ AGENT_ALSO: 'Gemfile.lock', AGENT_ALSO_CONTENT: text });

describe('the package scan in the workflow', { timeout: 900_000 }, () => {
  it('a vulnerable package of the build is repaired in one fix round, verify follows and the numbers say so', () => {
    const p = pipeline('pack-repair', { scan: true, osv: true });
    const repair = `cp zforge-work/security-scan.md "$LOG.scanmd"; printf '%s\\n' '[["rack","1.1"]]' > Gemfile.lock; git commit -qam "fix: rack 1.1"; git push -q origin HEAD`;
    const built = ok(toVerified(p, { ...withLock(badLock('1.1')), AGENT_DO_AT: 'ai-fix', AGENT_DO: repair }));
    expect(stages(built.out), built.out).toEqual(['build', 'scan-fix', 'verify', 'deploy']);
    expect(readFileSync(`${p.log}.scanmd`, 'utf8')).toMatch(/pkg-[0-9a-f]+: ecosystem "RubyGems", name "rack".*repaired in "1\.1"/);
    expect(record(p)).toMatchObject({ fixRounds: 1, failed: null, packages: { failed: null, found: [{ name: 'rack', state: 'gone' }] } });
    expect(body(p)).toContain('| Vulnerable packages | 1 | 1 | 0 | **0** | 0 |');
    expect(waitComments(p)).toEqual([]);
    ok(p.job('deploy', LABELED));
    expect(deployed(p)).toBe(true);
  });

  it('with secrets off a package with no repaired version waits for a person; an allow holds also after another commit', () => {
    const p = pipeline('pack-allow', { scan: true, osv: true });
    sh(p.dir, `git clone -q -b main "${p.origin}" modes && cd modes && echo 'securityScan: { secrets: off, packages: stop }' >> zforge.yaml && git -c user.name=h -c user.email=h@h commit -qam "keys: off" && git push -q origin HEAD`);
    // The key in the code is not looked for.
    const env = { ...withLock(badLock()), AGENT_CONTENT: `module.exports = "${fakeToken()}";` };
    const built = ok(toVerified(p, env));
    expect(stages(built.out), built.out).toEqual(['build', 'await-scan']);
    expect(record(p)).toMatchObject({ fixRounds: 0, keys: [], keysOff: true, packages: { found: [{ state: 'open' }] } });
    expect(waitComments(p)).toHaveLength(1);
    expect(waitComments(p)[0]).toContain('brings in a package with a known problem');
    expect(waitComments(p)[0]).toContain('no repaired version yet');
    expect(waitComments(p)[0]).not.toContain('leak');
    expect(body(p)).toContain('| Leaked keys | off |');
    expect(body(p)).toContain('| Vulnerable packages | 1 | 0 | 0 | **1** | 0 |');

    const allowed = ok(comment(p, `/zforge allow ${record(p).packages.found[0]!.id} not used here`));
    expect(stages(allowed.out)[0], allowed.out).toBe('verify');
    expect(record(p).packages.found).toMatchObject([{ state: 'allowed' }]);
    expect(body(p)).toContain('| Vulnerable packages | 1 | 0 | 1 | **0** | 0 |');
    const looked = runs(p);
    expect(looked).toBeGreaterThan(0);
    p.human('echo note > NOTES.md');
    const again = ok(p.job('run', LABELED));
    expect(stages(again.out), again.out).not.toContain('await-scan');
    expect(record(p).packages.found).toMatchObject([{ state: 'allowed' }]);
    ok(p.job('deploy', LABELED));
    expect(deployed(p)).toBe(true);
    // Neither the other commit nor the deploy job started the program again.
    expect(runs(p)).toBe(looked);
  });

  it('a change with no package file never starts the program; the deploy job holds a package pushed after verify', () => {
    const p = pipeline('pack-deploy', { scan: true, osv: true });
    const built = ok(toVerified(p));
    expect(built.stage, built.out).toBe('deploy');
    expect(runs(p)).toBe(0);
    expect(record(p).packages).toMatchObject({ state: 'unchanged', failed: null, found: [] });
    expect(body(p)).toContain('| Vulnerable packages | not changed |');

    p.human(`printf '%s\\n' '${badLock('1.1')}' > Gemfile.lock`);
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).not.toBe(0);
    // A repaired version is there, so the next run of the loop repairs it.
    expect(d.out).toContain('next-stage is scan-fix');
    expect(runs(p)).toBe(1);
    expect(deployed(p)).toBe(false);
    expect(comments(p).filter((c) => c.includes('the security scan holds this change'))).toHaveLength(1);
    expect(waitComments(p)).toHaveLength(1);
    expect(waitComments(p)[0]).toContain('brings in a package with a known problem');
  });

  it('a list that cannot be downloaded makes the change wait, never clean; /zforge goes on once it can', () => {
    const p = pipeline('pack-nolist', { scan: true, osv: true });
    const down = join(p.dir, 'osv-control', 'no-list');
    writeFileSync(down, '');
    const built = ok(toVerified(p, withLock('[]')));
    expect(stages(built.out), built.out).toEqual(['build', 'await-scan']);
    expect(record(p).packages.failed).toBe('the list of known problems could not be downloaded');
    expect(waitComments(p)).toHaveLength(1);
    expect(waitComments(p)[0]).toContain('the scan for vulnerable packages could not run');
    expect(body(p)).toContain('gave no result');
    const looked = runs(p);
    const still = ok(comment(p, '/zforge'));
    expect(stages(still.out), still.out).toEqual(['await-scan']);
    // One try in the job, and the program's own second one.
    expect(runs(p)).toBe(looked + 2);
    // The person asked, so they are told again.
    expect(waitComments(p)).toHaveLength(2);
    rmSync(down);
    const on = ok(comment(p, '/zforge'));
    expect(stages(on.out)[0], on.out).toBe('verify');
    expect(record(p).packages).toMatchObject({ failed: null, found: [] });
    expect(waitComments(p)).toHaveLength(2);
  });
});

// A scan that finds nothing new makes no commit: the deploy job and /zforge merge scan for themselves.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { command, finish, onMain, read } from './helpers/merge-line.js';
import { fakeToken } from './helpers/scan.js';
import { COMMENT, git, LABELED, pipeline, toVerified, usePipelineBundle, type Pipe } from './helpers/workflow-exec-pipeline.js';
usePipelineBundle();

const BR = 'refs/heads/zforge/issue-1';
type Run = ReturnType<Pipe['job']>;
const ok = (j: Run): Run => {
  expect(j.rc, j.out).toBe(0);
  return j;
};
const comments = (p: Pipe): string[] => (read(p, 1).comments as string[]).map((c) => c.replace(/\u200b/g, ''));
const about = (p: Pipe, text: string): string[] => comments(p).filter((c) => c.includes(text));
const subjects = (p: Pipe): string[] => git(p, `log --format=%s main..${BR}`).split('\n');
const scanCommits = (p: Pipe): string[] => subjects(p).filter((s) => s === 'zforge: evidence for issue-1 (scan)');
const body = (p: Pipe): string => String(p.gh()['prBody']);
const deployed = (p: Pipe): boolean => existsSync(join(p.dir, 'deployed.json'));
/** A person's push with the code unchanged; `message` is a commit of its own. */
const push = (p: Pipe, message = 'start CI'): void => p.human(`git commit -q --allow-empty -m "${message}"`, { empty: true });
const NO_PROGRAM = { ZFORGE_SCAN_PROGRAM: '', ZFORGE_SCAN_WHY: 'Betterleaks was not installed (test)' };

describe('a scan that finds nothing new makes no commit', { timeout: 900_000 }, () => {
  it('a clean ticket from spec to deploy has no scan commit, and the pull request says what was scanned', () => {
    const p = pipeline('scan-clean', { scan: true });
    const built = ok(toVerified(p));
    expect(built.stage, built.out).toBe('deploy');
    expect(scanCommits(p)).toEqual([]);
    expect(body(p)).toContain('nothing open');
    expect(body(p)).not.toContain('not run yet');
    ok(p.job('deploy', LABELED));
    expect(deployed(p)).toBe(true);
    expect(scanCommits(p)).toEqual([]);
    expect(body(p)).toContain('nothing open');
  });

  it("a person's empty commit after verify is followed by no commit; the deploy job scans it and goes on", () => {
    const p = pipeline('scan-empty', { scan: true });
    ok(toVerified(p));
    push(p);
    const tip = p.tip();
    const again = ok(p.job('run', COMMENT));
    expect(again.stage, again.out).toBe('deploy');
    expect(p.tip()).toBe(tip);
    ok(p.job('deploy', LABELED));
    expect(deployed(p)).toBe(true);
  });

  it('the deploy job refuses a key on a commit that no run has seen', () => {
    const p = pipeline('scan-deploy-key', { scan: true });
    ok(toVerified(p));
    const token = fakeToken();
    push(p, token);
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).not.toBe(0);
    expect(d.out).toContain('next-stage is await-scan');
    expect(deployed(p)).toBe(false);
    expect(about(p, 'the scan for leaked keys holds this change')).toHaveLength(1);
    expect(about(p, 'zforge:await-scan')).toHaveLength(1);
    expect(d.out + comments(p).join('\n')).not.toContain(token);
  });

  it('the deploy job without the program refuses and says why', () => {
    const p = pipeline('scan-deploy-none', { scan: true });
    ok(toVerified(p));
    const d = p.job('deploy', LABELED, NO_PROGRAM);
    expect(d.rc, d.out).not.toBe(0);
    expect(deployed(p)).toBe(false);
    expect(about(p, 'Betterleaks was not installed')).toHaveLength(1);
  });

  it.each([
    ['clean', 'start CI', {}],
    ['a key', '', {}],
    ['no program', 'start CI', NO_PROGRAM],
  ] as const)('/zforge merge on a commit that no run has seen: %s', (which, message, env) => {
    const p = pipeline(`scan-merge-${which.replace(/ /g, '-')}`, { scan: true });
    finish(p, 1, 'one.js');
    push(p, message === '' ? fakeToken() : message);
    const tip = p.tip();
    const merge = command(p, 1, '/zforge merge', { mutate: (r) => Object.entries(env).map(([k, v]) => `${k}='${v}'\n`).join('') + r });
    ok(merge.run);
    // The merge command's run pushes nothing.
    expect(p.tip()).toBe(tip);
    if (which === 'clean') {
      expect(merge.run.out).toContain('a /zforge merge run at stage done');
      expect(onMain(p, 'src/one.js')).toBe(true);
    } else {
      expect(merge.run.out).toContain('a /zforge merge run at stage await-scan');
      expect(about(p, which === 'a key' ? 'this change contains a leaked key' : 'Betterleaks was not installed')).toHaveLength(1);
      expect(onMain(p, 'src/one.js')).toBe(false);
    }
  });
});

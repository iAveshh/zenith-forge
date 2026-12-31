/** Numbered files right before a deploy, through the workflow's own scripts. Shared set-up: helpers/workflow-exec-pipeline.ts. */
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { usePipelineBundle, ISSUE, LABELED, comments, pipeline, sh, toVerified, zforgeYaml } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

describe('numbered files before the deploy (approval by label)', { timeout: 600_000 }, () => {
  it('a number that main took meanwhile deploys nothing; with a free number the record of the deploy is pushed first', () => {
    const p = pipeline('num-dep', { yaml: `${zforgeYaml('label')}numberedFiles:\n  - files: ['migrations/*.sql']\n` });
    const AGENT = { AGENT_FILE: 'migrations/002_b.sql' };
    expect(toVerified(p, AGENT).rc).toBe(0);
    p.approve('deploy');
    expect(p.job('run', LABELED, AGENT).stage).toBe('deploy');
    const log = (): string => sh(p.dir, `git --git-dir="${p.origin}" log --format=%s refs/heads/zforge/issue-1`);
    const push = (file: string, message: string): void =>
      void sh(p.dir, `rm -rf m && git clone -q "${p.origin}" m && cd m && mkdir -p migrations && ${file} && git add -A && git -c user.name=h -c user.email=h@h commit -q -m ${message} && git push -q origin HEAD:main`);
    push('echo m > migrations/002_main.sql', 'take');
    const stopped = p.job('deploy', LABELED, AGENT);
    expect(stopped.rc, stopped.out).not.toBe(0);
    expect(comments(p).join('\n'), stopped.out).toContain('<!-- zforge:numbers-update ');
    expect(log()).not.toContain('zforge: deploy for issue-1');
    expect(() => sh(p.dir, `test -e "${join(p.dir, 'deployed.json')}"`)).toThrow();

    push('rm migrations/002_main.sql', 'free');
    const d = p.job('deploy', LABELED, AGENT);
    expect(d.rc, d.out).toBe(0);
    expect(log()).toContain('zforge: deploy for issue-1');
    expect(log().indexOf('zforge: evidence for issue-1 (deploy)')).toBeLessThan(log().indexOf('zforge: deploy for issue-1'));
    sh(p.dir, `test -e "${join(p.dir, 'deployed.json')}"`);
  });

  it('the job that merged main and verified still looks before it asks for the label', () => {
    const p = pipeline('num-ask', { yaml: `${zforgeYaml('label')}numberedFiles:\n  - files: ['migrations/*.sql']\n` });
    const push = (dir: string, file: string): string =>
      `(rm -rf "${join(p.dir, dir)}" && "$ZFORGE_GIT" clone -q "${p.origin}" "${join(p.dir, dir)}" && cd "${join(p.dir, dir)}" && mkdir -p migrations && echo m > ${file} && "$ZFORGE_GIT" add -A && "$ZFORGE_GIT" -c user.name=h -c user.email=h@h commit -q -m m && "$ZFORGE_GIT" push -q origin HEAD:main)`;
    const AGENT = { AGENT_FILE: 'migrations/002_b.sql' };
    expect(p.job('run', ISSUE, AGENT).rc).toBe(0);
    p.approve('spec');
    expect(p.job('run', LABELED, AGENT).rc).toBe(0);
    p.approve('plan');
    // main moves before the job (it is merged in) and takes the number while the verify run saves its records.
    sh(p.dir, `ZFORGE_GIT=git; export ZFORGE_GIT; ${push('before', 'other.txt')}`);
    const anchor = 'if ! fgit push -q --force-with-lease="refs/heads/zforge/$ID:$tip"';
    const j = p.job('run', LABELED, AGENT, (run) => {
      expect(run).toContain(anchor);
      return run.replace(anchor, `if [ "$stage" = verify ] && [ ! -e "${join(p.dir, 'taken')}" ] && touch "${join(p.dir, 'taken')}"; then ${push('during', 'migrations/002_main.sql')}; fi; ${anchor}`);
    });
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage verify');
    expect(j.out).toContain('stage await-numbers (no agent)');
    const all = comments(p).join('\n');
    expect(all, j.out).toContain('<!-- zforge:numbers-update ');
    expect(all).not.toContain('<!-- zforge:deploy-approval ');
  });

  // Once the job merged main, a later look only renames: that commit does not hold the newer main, which the agent's
  // clone must get all the same.
  it('a job that already merged main renames for a number taken before its verify run, and says so', () => {
    const p = pipeline('num-again', { yaml: `${zforgeYaml('label')}numberedFiles:\n  - files: ['migrations/*.sql']\n` });
    const push = (dir: string, file: string): string =>
      `(rm -rf "${join(p.dir, dir)}" && "$ZFORGE_GIT" clone -q "${p.origin}" "${join(p.dir, dir)}" && cd "${join(p.dir, dir)}" && mkdir -p migrations && echo m > ${file} && "$ZFORGE_GIT" add -A && "$ZFORGE_GIT" -c user.name=h -c user.email=h@h commit -q -m m && "$ZFORGE_GIT" push -q origin HEAD:main)`;
    const AGENT = { AGENT_FILE: 'migrations/002_b.sql' };
    expect(p.job('run', ISSUE, AGENT).rc).toBe(0);
    p.approve('spec');
    expect(p.job('run', LABELED, AGENT).rc).toBe(0);
    p.approve('plan');
    // main moves before the job (merged in before the build) and takes the number while the build run saves its records.
    sh(p.dir, `ZFORGE_GIT=git; export ZFORGE_GIT; ${push('before', 'other.txt')}`);
    const anchor = 'if ! fgit push -q --force-with-lease="refs/heads/zforge/$ID:$tip"';
    const j = p.job('run', LABELED, AGENT, (run) => {
      expect(run).toContain(anchor);
      return run.replace(anchor, `if [ "$stage" = build ] && [ ! -e "${join(p.dir, 'taken')}" ] && touch "${join(p.dir, 'taken')}"; then ${push('during', 'migrations/002_main.sql')}; fi; ${anchor}`);
    });
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage verify');
    expect(comments(p).join('\n'), j.out).toContain('<!-- zforge:renumbered ');
  });
});

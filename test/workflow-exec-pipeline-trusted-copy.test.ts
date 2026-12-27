// The repository's tests run right before the deploy, as the same user as the trusted copy of the CLI.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ISSUE, LABELED, pipeline, usePipelineBundle } from './helpers/workflow-exec-pipeline.js';

describe('D1: the deploy step after the trusted tests rewrite the CLI copy', { timeout: 600_000 }, () => {
  usePipelineBundle();
  it('no new copy after the trusted tests: a comment says so and nothing is deployed', () => {
    const p = pipeline('deploy-unreadable');
    expect(p.job('run', ISSUE).rc).toBe(0);
    p.approve('spec');
    expect(p.job('run', LABELED).rc).toBe(0);
    p.approve('plan');
    expect(p.job('run', LABELED, { AGENT_PREDEPLOY: '1' }).rc).toBe(0);
    p.approve('deploy');
    writeFileSync(join(p.dir, 'BREAK_ORIGIN'), '');
    const dep = p.job('deploy', LABELED);
    expect(existsSync(join(p.dir, 'origin.gone')), dep.out).toBe(true);
    expect(dep.rc, dep.out).not.toBe(0);
    expect(dep.out).toContain("zforge: **zforge stopped: it could not prepare its own tool after the tests.**");
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(false);
  });
  it('the planted CLI never runs, never sees the deploy secret, and the deploy goes through', () => {
    const p = pipeline('rewrite-cli');
    expect(p.job('run', ISSUE).rc).toBe(0);
    p.approve('spec');
    expect(p.job('run', LABELED).rc).toBe(0);
    p.approve('plan');
    expect(p.job('run', LABELED, { AGENT_PREDEPLOY: '1' }).rc).toBe(0);
    p.approve('deploy');
    writeFileSync(join(p.dir, 'REWRITE_CLI'), '');
    const dep = p.job('deploy', LABELED);
    expect(existsSync(join(p.dir, 'CLI_REWRITTEN')), dep.out).toBe(true);
    const planted = join(p.dir, 'PLANTED_RAN');
    expect(existsSync(planted) ? readFileSync(planted, 'utf8') : '').toBe('');
    expect(dep.rc, dep.out).toBe(0);
    expect(JSON.parse(readFileSync(join(p.dir, 'deployed.json'), 'utf8'))).toMatchObject({ hasToken: true });
  });
});

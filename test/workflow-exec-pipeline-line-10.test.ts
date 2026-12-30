/** Numbered files that were deployed: never renamed without a person's yes. Shared set-up: helpers/merge-line.ts. */
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bodies, branchOf, command, dispatched, finish, git, main, ok, onMain, onMainNow, turn } from './helpers/merge-line.js';
import { pipeline, usePipelineBundle, zforgeYaml, type Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

const OLD = 'migrations/017_a.sql';
const NEW = 'migrations/019_a.sql';
const NUMBERS = (afterDeploy: 'ask' | 'renumber' = 'ask'): string => `${zforgeYaml()}numberedFiles:\n  - files: ['migrations/*.sql']\n    afterDeploy: ${afterDeploy}\n`;
const LABELED = { EVENT_NAME: 'pull_request', PR_NUMBER: '5', PR_HEAD_REF: branchOf(1) };
const files = (p: Pipe, ref: string): string[] => git(p, `ls-tree --name-only ${ref} -- migrations/`).split('\n').filter(Boolean);
const subjects = (p: Pipe): string[] => git(p, `log --format=%s main..${branchOf(1)}`).split('\n');
/** A person's migration straight on main: change 1's number is now too low. */
const overtake = (p: Pipe): void => onMainNow(p, 'migrations/018_m.sql', 'm');

/**
 * `/zforge update renumber` renames to 019 and verifies; a new `/zforge merge` then lands it. Each job runs as
 * GitHub would start it.
 */
function renumberAndLand(p: Pipe): void {
  const yes = command(p, 1, '/zforge update renumber');
  ok(yes.run);
  expect(files(p, branchOf(1)), yes.run.out.slice(-4000)).toEqual(['migrations/018_m.sql', NEW]);
  expect(subjects(p)).toContain('zforge: renumber for issue-1');
  expect(git(p, `log -1 --format=%B --grep=Zforge-Renumbered ${branchOf(1)}`)).toMatch(new RegExp(`Zforge-Renumbered: \\{"from":"${OLD}","to":"${NEW}","by":\\d+\\}`));
  // A change whose deploy never worked is deployed now; one that was deployed before is not deployed again.
  if (yes.run.stage === 'deploy') ok(p.job('deploy', LABELED));
  const asked = command(p, 1, '/zforge merge');
  ok(asked.run);
  expect(asked.line, asked.run.out.slice(-4000)).toContain('issue-1: merged');
  expect(files(p, 'main')).toEqual(['migrations/018_m.sql', NEW]);
}

describe('numbered files that were deployed (the merge line)', { timeout: 900_000 }, () => {
  it('a deployed file with a number that is now too low: the change is held with the question and the next one lands; with a yes it lands renamed', () => {
    const p = pipeline('num-held', { yaml: NUMBERS() });
    finish(p, 1, '', { path: OLD });
    finish(p, 2, 'two.js');
    overtake(p);
    ok(command(p, 1, '/zforge merge').run);
    expect(dispatched(p).map((d) => d.change)).toEqual(['issue-1']);
    command(p, 2, '/zforge merge');
    const t = turn(p);
    ok(t.run);
    expect(bodies(p, 1, '<!-- zforge:numbers-ask '), t.run.out.slice(-4000)).toHaveLength(1);
    expect(bodies(p, 1, '<!-- zforge:numbers-ask ')[0]).toContain(`${OLD} would become ${NEW}`);
    expect(t.run.out).toContain('stage await-numbers');
    expect(files(p, branchOf(1))).toEqual([OLD]);
    expect(t.line).toContain('issue-1: gave up its turn');
    expect(t.line).toContain('issue-2: it is its turn');
    const other = turn(p);
    ok(other.run);
    expect(other.line, other.run.out.slice(-4000)).toContain('issue-2: merged');
    expect(onMain(p, OLD)).toBe(false);
    renumberAndLand(p);
    expect(bodies(p, 1, '<!-- zforge:numbers-ask ')).toHaveLength(1);
  });

  it('after a failed deploy the file counts as deployed: an update asks, and a yes renames and lands it', () => {
    const p = pipeline('num-failed', { yaml: NUMBERS() });
    writeFileSync(join(p.dir, 'DEPLOY_FAIL'), '');
    const env = { AGENT_FILE: OLD };
    ok(p.job('run', { EVENT_NAME: 'issues', ISSUE_NUMBER: '1', SENDER_LOGIN: 'alice' }, env));
    p.approve('spec');
    ok(p.job('run', LABELED, env));
    p.approve('plan');
    expect(ok(p.job('run', LABELED, env)).stage).toBe('deploy');
    const failed = p.job('deploy', LABELED, env);
    expect(failed.rc, failed.out).not.toBe(0);
    expect(subjects(p)).toContain('zforge: deploy for issue-1');
    rmSync(join(p.dir, 'DEPLOY_FAIL'));
    overtake(p);
    const before = main(p);
    const update = command(p, 1, '/zforge update');
    ok(update.run);
    expect(bodies(p, 1, '<!-- zforge:numbers-ask '), update.run.out.slice(-4000)).toHaveLength(1);
    expect(files(p, branchOf(1))).toEqual([OLD]);
    expect(main(p)).toBe(before);
    renumberAndLand(p);
  });

  it('a deploy job that is killed after its record: nothing else says it was deployed, and the question comes', () => {
    const p = pipeline('num-killed', { yaml: NUMBERS() });
    writeFileSync(join(p.dir, 'DEPLOY_KILL'), '');
    const env = { AGENT_FILE: OLD };
    ok(p.job('run', { EVENT_NAME: 'issues', ISSUE_NUMBER: '1', SENDER_LOGIN: 'alice' }, env));
    p.approve('spec');
    ok(p.job('run', LABELED, env));
    p.approve('plan');
    ok(p.job('run', LABELED, env));
    const killed = p.job('deploy', LABELED, env);
    expect(killed.rc, killed.out).not.toBe(0);
    // The command ran, and only the record of its beginning is on the branch.
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(true);
    expect(subjects(p)[0]).toBe('zforge: deploy for issue-1');
    expect(git(p, `ls-tree --name-only ${branchOf(1)} -- zforge-evidence/issue-1/deploy.json`)).toBe('');
    rmSync(join(p.dir, 'DEPLOY_KILL'));
    overtake(p);
    const update = command(p, 1, '/zforge update');
    ok(update.run);
    expect(bodies(p, 1, '<!-- zforge:numbers-ask '), update.run.out.slice(-4000)).toHaveLength(1);
    expect(files(p, branchOf(1))).toEqual([OLD]);
  });

  it('afterDeploy: renumber: a turn renames a deployed file without a question, and it lands', () => {
    const p = pipeline('num-auto', { yaml: NUMBERS('renumber') });
    finish(p, 1, '', { path: OLD });
    overtake(p);
    ok(command(p, 1, '/zforge merge').run);
    const t = turn(p);
    ok(t.run);
    expect(t.line, t.run.out.slice(-4000)).toContain('issue-1: merged');
    expect(files(p, 'main')).toEqual(['migrations/018_m.sql', NEW]);
    expect(bodies(p, 1, '<!-- zforge:numbers-ask ')).toEqual([]);
    expect(bodies(p, 1, '<!-- zforge:renumbered ')).toHaveLength(1);
  });
});

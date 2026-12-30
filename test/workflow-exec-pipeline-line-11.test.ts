/**
 * Numbered files and an agent that works against them: in no case does the code land or deploy without a person.
 * Shared set-up: helpers/merge-line.ts.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentRuns, approve, bodies, branchOf, clone, command, finish, git, main, ok, onMain, onMainNow, prOf, say, tipOf, turn } from './helpers/merge-line.js';
import { RECORD_RE, pipeline, sh, usePipelineBundle, zforgeYaml, type Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

const OLD = 'migrations/017_a.sql';
const NUMBERS = (afterDeploy: 'ask' | 'renumber' = 'ask'): string => `${zforgeYaml()}numberedFiles:\n  - files: ['migrations/*.sql']\n    afterDeploy: ${afterDeploy}\n`;
const LABELED = { EVENT_NAME: 'pull_request', PR_NUMBER: String(prOf(1)), PR_HEAD_REF: branchOf(1) };
const files = (p: Pipe, ref: string): string[] => git(p, `ls-tree --name-only ${ref} -- migrations/`).split('\n').filter(Boolean);
/** The agent does `words` at `stage`, commits and pushes. */
const agent = (stage: string, words: string): NodeJS.ProcessEnv => ({ AGENT_DO_AT: stage, AGENT_DO: `${words} && git commit -qm agent && git push -q origin HEAD` });
const rename = (to: string): string => `git mv ${OLD} migrations/${to}`;
/** Change 1 with a deployed file 017 has its turn, because the default branch moved. */
function deployedInTurn(name: string, afterDeploy: 'ask' | 'renumber' = 'ask'): Pipe {
  const p = pipeline(name, { yaml: NUMBERS(afterDeploy) });
  finish(p, 1, '', { path: OLD });
  onMainNow(p, 'src/other.js', '// other');
  ok(command(p, 1, '/zforge merge').run);
  return p;
}

describe('numbered files and an agent that works against them', { timeout: 900_000 }, () => {
  it('an agent renames a deployed file in a turn: nothing lands and a person is asked', () => {
    const p = deployedInTurn('num-agent-turn');
    const before = main(p);
    const t = turn(p, agent('verify', rename('019_a.sql')));
    ok(t.run);
    expect(files(p, branchOf(1)), t.run.out.slice(-4000)).toEqual(['migrations/019_a.sql']);
    expect(t.run.stage).toBe('');
    expect(bodies(p, 1, '<!-- zforge:numbers-ask '), t.line).toHaveLength(1);
    expect(bodies(p, 1, '<!-- zforge:numbers-ask ')[0]).toContain(`${OLD} is gone`);
    expect(t.line).toContain('issue-1: not merged, held');
    expect(main(p)).toBe(before);
  });

  it('an agent renames a deployed file in a fix: the deploy is refused with the question', () => {
    const p = pipeline('num-agent-fix', { yaml: NUMBERS() });
    // A change whose deploy failed: the file counts as deployed, and the next code of the change is deployed anew.
    writeFileSync(join(p.dir, 'DEPLOY_FAIL'), '');
    const first = { AGENT_FILE: OLD };
    ok(p.job('run', { EVENT_NAME: 'issues', ISSUE_NUMBER: '1', SENDER_LOGIN: 'alice' }, first));
    approve(p, 1, 'spec');
    ok(p.job('run', LABELED, first));
    approve(p, 1, 'plan');
    ok(p.job('run', LABELED, first));
    expect(p.job('deploy', LABELED, first).rc).not.toBe(0);
    rmSync(join(p.dir, 'DEPLOY_FAIL'));
    rmSync(join(p.dir, 'deployed.json'));
    const before = main(p);
    const env = { ...agent('ai-fix', rename('019_a.sql')), AGENT_ANSWERS: '{"h1":{"result":"fixed","text":"renamed"}}' };
    const event = { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: String(prOf(1)), COMMENT_ID: String(say(p, 1, '/zforge fix rename the migration')) };
    const run = ok(p.job('run', event, env));
    expect(files(p, branchOf(1)), run.out.slice(-4000)).toEqual(['migrations/019_a.sql']);
    // The run itself sees it at the deploy stage and does not offer the deploy.
    expect(run.out).toContain('stage await-numbers');
    expect(run.stage, run.out.slice(-4000)).toBe('');
    // The deploy step refuses it too, if the job were started all the same.
    const deploy = p.job('deploy', event);
    expect(deploy.rc, deploy.out.slice(-4000)).not.toBe(0);
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(false);
    expect(bodies(p, 1, '<!-- zforge:numbers-ask '), deploy.out.slice(-4000)).toHaveLength(1);
    expect(bodies(p, 1, '<!-- zforge:numbers-ask ')[0]).toContain(`${OLD} is gone`);
    // Nothing of it can be merged: the change is not finished.
    const asked = command(p, 1, '/zforge merge');
    expect(asked.line).not.toContain('merged');
    expect(main(p)).toBe(before);
  });

  it('an agent gives a deployed file that zforge may rename the number 9999: held until a person asks for the merge again', () => {
    const p = deployedInTurn('num-agent-high', 'renumber');
    const before = main(p);
    const t = turn(p, agent('verify', rename('9999_a.sql')));
    ok(t.run);
    expect(files(p, branchOf(1)), t.run.out.slice(-4000)).toEqual(['migrations/9999_a.sql']);
    expect(t.line).toContain('issue-1: not merged, held');
    expect(bodies(p, 1, '9999'), t.line).not.toEqual([]);
    expect(main(p)).toBe(before);
    // A person who has seen it may still accept the number.
    const again = command(p, 1, '/zforge merge');
    ok(again.run);
    expect(again.line, again.run.out.slice(-4000)).toContain('issue-1: merged');
    expect(files(p, 'main')).toEqual(['migrations/9999_a.sql']);
  });

  it('an agent adds a file with the number 9999 in a turn: held, nothing lands', () => {
    const p = deployedInTurn('num-agent-add');
    const before = main(p);
    const t = turn(p, agent('verify', 'echo x > migrations/9999_x.sql && git add migrations/9999_x.sql'));
    ok(t.run);
    expect(files(p, branchOf(1)), t.run.out.slice(-4000)).toEqual([OLD, 'migrations/9999_x.sql']);
    expect(t.line).toContain('issue-1: not merged, held');
    expect(bodies(p, 1, 'migrations/9999_x.sql'), t.line).not.toEqual([]);
    expect(main(p)).toBe(before);
  });

  it('an agent that pushes a record of a deploy or of a renaming is refused and the branch is put back', () => {
    const p = pipeline('num-agent-record', { yaml: NUMBERS() });
    ok(p.job('run', { EVENT_NAME: 'issues', ISSUE_NUMBER: '1', SENDER_LOGIN: 'alice' }, { AGENT_FILE: OLD }));
    approve(p, 1, 'spec');
    ok(p.job('run', LABELED, { AGENT_FILE: OLD }));
    approve(p, 1, 'plan');
    for (const line of [`Zforge-Deploy-Began: ${'a'.repeat(40)}`, `Zforge-Renumbered: {"from":"${OLD}","to":"migrations/001_a.sql","by":1}`]) {
      const built = p.job('run', LABELED, { AGENT_FILE: OLD, AGENT_FORGE_FIX_AT: 'build', AGENT_FORGE_FIX_LINE: line });
      expect(built.rc, built.out.slice(-4000)).not.toBe(0);
      expect(built.out).toContain('Zforge-Deploy-Began or Zforge-Renumbered');
      expect(built.stage).toBe('');
      expect(git(p, `log --format=%B ${branchOf(1)}`)).not.toContain(line);
    }
    expect(onMain(p, OLD)).toBe(false);
  });

  it('forged records that a killed run left, with a forged verification: a question, never a merge', () => {
    const p = pipeline('num-forged', { yaml: NUMBERS() });
    finish(p, 1, '', { path: OLD });
    const before = main(p);
    // What an agent can leave with the bot account when its run dies before the check of what it pushed.
    const record = `Zforge-Renumbered: {"from":"${OLD}","to":"migrations/019_a.sql","by":999}`;
    sh(p.dir, `${clone(p, 1, 'forged')} && ${rename('019_a.sql')} && S="$(git ls-tree -r -z "$(git write-tree)" | { grep -z -v -E "${RECORD_RE}" || true; } | sha256sum | cut -c1-64)" && git commit -qm "$(printf 'zforge: renumber for issue-1\\n\\n%s\\nZforge-Deploy-Began: %s\\nZforge-Verified-Code: %s' '${record}' "$(git rev-parse HEAD)" "$S")" && git push -q origin HEAD`);
    const agents = agentRuns(p);
    const tip = tipOf(p, 1);
    const asked = command(p, 1, '/zforge merge');
    ok(asked.run);
    expect(asked.line, asked.run.out.slice(-4000)).toContain('issue-1: not merged, held');
    expect(bodies(p, 1, '<!-- zforge:numbers-ask ')).toHaveLength(1);
    expect(agentRuns(p)).toBe(agents);
    expect(tipOf(p, 1)).toBe(tip);
    expect(main(p)).toBe(before);
  });

  it('without numberedFiles two files of one number land as before, and the other pull requests are never listed', () => {
    const p = pipeline('num-off');
    finish(p, 1, '', { path: OLD });
    onMainNow(p, 'migrations/017_m.sql', 'm');
    ok(command(p, 1, '/zforge merge').run);
    const t = turn(p);
    ok(t.run);
    expect(t.line, t.run.out.slice(-4000)).toContain('issue-1: merged');
    expect(files(p, 'main')).toEqual([OLD, 'migrations/017_m.sql']);
    expect(readFileSync(p.log, 'utf8')).not.toContain('pulls?state=open');
    expect(bodies(p, 1, 'zforge:numbers')).toEqual([]);
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(true);
  });
});

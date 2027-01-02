// The label `zforge` on the alerts overview starts nothing: the rendered scripts with the real CLI.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { renderWorkflow } from '../src/ci/workflow.js';
import { getAdapter } from '../src/harness/index.js';
import { overviewText } from '../src/alerts/texts.js';
import { EMPTY_STATE } from '../src/alerts/decide.js';
import { useWorkflowExecBundle, config, logOf, remoteRef, scenario, stepRunIn } from './helpers/workflow-exec.js';
import type { Obj } from './helpers/workflow-exec.js';

useWorkflowExecBundle();

const overview = overviewText(
  { actions: [], held: [], noPlace: [], silent: [], needsDetail: [], botClosed: [], state: EMPTY_STATE },
  { full: false, now: new Date('2027-02-01T12:00:00Z') },
);
const ISSUE_JSON = JSON.stringify({
  number: 1, title: 'zforge alerts: overview', body: overview, user: { login: 'github-actions[bot]' }, labels: [{ name: 'zforge' }],
  assignees: [], updated_at: '2027-02-01T12:00:00Z', state: 'open',
});
const AGENT = 'echo AGENT >> "$LOG"';

describe('a zforge label on the alerts overview', { timeout: 120_000 }, () => {
  it('stops in resolve with one comment; no branch, no agent', () => {
    const s = scenario('alerts-overview', 'real', AGENT, { ISSUE_JSON });
    expect(s.run('run')).toBe(0);
    expect(logOf(s).match(/gh issue comment 1 --body-file /g)).toHaveLength(1);
    expect(readFileSync(join(s.dir, 'ghenv'), 'utf8')).toContain('ZFORGE_SKIP=1');
    expect(logOf(s)).not.toContain('AGENT');
    expect(remoteRef(s)).toBe('');
  });

  it('gives a dispatch, which skips that guard, the stop of the ticket step: no agent', () => {
    const rendered = parse(renderWorkflow(config, getAdapter('claude-code'))) as Obj;
    // The same workflow without its harness step: config and resolve alone, to give the ticket step its environment.
    const early = parse(renderWorkflow(config, getAdapter('claude-code'))) as Obj;
    (early['jobs']['run'].steps as Obj[]).find((x) => x['id'] === 'harness')!['run'] = 'true';
    const event = { EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: 'issue-1', ISSUE_NUMBER: '', STUB_PR: '42' };
    const s = scenario('alerts-dispatch', 'real', AGENT, { ISSUE_JSON }, { wf: early, preBranch: true });
    expect(s.run('run', event), s.log).toBe(0);
    const env: NodeJS.ProcessEnv = { ...s.env, ...event };
    for (const l of readFileSync(s.env['GITHUB_ENV']!, 'utf8').split('\n')) {
      const i = l.indexOf('=');
      if (i > 0) env[l.slice(0, i)] = l.slice(i + 1);
    }
    const file = join(s.dir, 'ticket.sh');
    writeFileSync(file, stepRunIn(rendered, 'run', 'ticket'));
    const ticket = spawnSync('bash', [file], { cwd: s.work, env, encoding: 'utf8' });
    expect(ticket.status, ticket.stdout + ticket.stderr).toBe(0);
    expect(readFileSync(s.env['GITHUB_ENV']!, 'utf8')).toContain('ZFORGE_TICKET_STOP=parts\n');
    expect(logOf(s)).toMatch(/gh api -X POST repos\/o\/r\/issues\/1\/comments/);
    (early['jobs']['run'].steps as Obj[]).find((x) => x['id'] === 'harness')!['run'] = stepRunIn(rendered, 'run', 'harness');
    expect(s.run('run', event)).toBe(0);
    expect(s.out()).toContain('ticket #1: parts');
    expect(logOf(s)).not.toContain('AGENT');
  });
});

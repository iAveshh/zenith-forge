// The whole way: reads by the rendered alerts workflow with the real CLI, and then the main workflow's ticket step on a
// ticket that a person labelled. Stand-ins for the monitoring tool and for `gh` (test/helpers/alerts-run.ts).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { renderWorkflow } from '../src/ci/workflow.js';
import { getAdapter } from '../src/harness/index.js';
import { alertsRun } from './helpers/alerts-run.js';
import { bundle, config, scenario, stepRunIn, useWorkflowExecBundle, type Obj } from './helpers/workflow-exec.js';

useWorkflowExecBundle();
let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'zforge-alerts-exec-'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ago = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString();

describe('from an error to a ticket that zforge works on', { timeout: 240_000 }, () => {
  it('opens, counts, stays quiet after a close, brings back a repaired error, tells of failures, and hands on only checked fields', () => {
    const a = alertsRun(root, bundle);
    const seen = (release: string): void => {
      a.tool.issues = [{
        id: '31', type: 'error', status: 'unresolved', count: '214', userCount: 37, firstSeen: ago(72), lastSeen: ago(1),
        shortId: 'SHOP-1', metadata: { type: 'TypeError' },
      }];
      a.tool.events['31'] = {
        message: 'jane@example.com could not pay',
        tags: [{ key: 'environment', value: 'production' }, { key: 'release', value: release }],
        entries: [{ type: 'exception', data: { values: [{ type: 'TypeError', value: 'jane@example.com could not pay', stacktrace: { frames: [
          { filename: '/app/src/cart/total.ts', lineNo: 2, function: 'cartTotal', inApp: true },
        ] } }] } }],
      };
    };
    const issues = (): Obj[] => a.state()['issues'] as Obj[];
    const tickets = (): Obj[] => issues().filter((i) => /zforge:alert sentry/.test(i['body']));
    const overview = (): string => issues().find((i) => i['title'] === 'zforge alerts: overview')!['body'] as string;
    const comments = (n: number): Obj[] => (a.state()['comments'] as Obj[]).filter((c) => c['issue'] === n);

    // The first read opens.
    seen('shop@1.2.3');
    expect(a.run()).toEqual({ fetch: 0, write: 0 });
    expect(tickets()).toHaveLength(1);
    const first = tickets()[0]!;
    expect(first['title']).toBe('Production error: TypeError in `src/cart/total.ts`');
    expect(first['body']).toContain('| Release | `v1.2.3` |');
    expect(first['labels']).toEqual(['zforge-alert']);

    // The ticket holds the numbers: minutes later nothing is written. A day later one read counts, and the next is quiet.
    expect(a.run()).toEqual({ fetch: 0, write: null });
    expect(comments(first['number'])).toHaveLength(0);
    a.change((s) => Object.assign((s['issues'] as Obj[]).find((i) => i['number'] === first['number'])!, { created_at: ago(25) }));
    expect(a.run()).toEqual({ fetch: 0, write: 0 });
    expect(comments(first['number'])).toHaveLength(1);
    expect(a.run()).toEqual({ fetch: 0, write: null });
    expect(tickets()).toHaveLength(1);

    // A close as "not planned" silences it.
    const close = (reason: string, by: string): void => a.change((s) => Object.assign((s['issues'] as Obj[]).find((i) => i['number'] === first['number'])!, {
      state: 'closed', state_reason: reason, closed_at: new Date().toISOString(), closed_by: { type: by },
    }));
    close('not_planned', 'User');
    expect(a.run()).toEqual({ fetch: 0, write: 0 });
    expect(tickets()).toHaveLength(1);
    expect(overview()).toContain(`#${first['number']}`);

    // Repaired by a merged pull request: the old release says nothing, a newer one that holds the merge brings it back.
    close('completed', 'Bot');
    a.change((s) => (s['pulls'] as Obj[]).push({
      head: { ref: `zforge/issue-${first['number']}`, repo: { full_name: 'o/r' } }, merged_at: ago(0), merge_commit_sha: a.commits[1],
    }));
    expect(a.run().fetch).toBe(0);
    expect(tickets()).toHaveLength(1);
    seen('shop@1.2.4');
    expect(a.run()).toEqual({ fetch: 0, write: 0 });
    expect(tickets()).toHaveLength(2);
    const back = tickets()[1]!;
    expect(back['title']).toBe('Came back: TypeError in `src/cart/total.ts`');
    expect(back['body']).toContain(`The ticket before this one is #${first['number']}.`);

    // Three failed reads give one comment.
    const number = issues().find((i) => i['title'] === 'zforge alerts: overview')!['number'] as number;
    a.tool.status = 500;
    for (let i = 1; i <= 4; i++) {
      expect(a.run()).toEqual({ fetch: 1, write: 1 });
      expect(comments(number)).toHaveLength(i < 3 ? 0 : 1);
    }
    expect(comments(number)[0]!['body']).toContain('the monitoring tool could not be reached (HTTP 500).');

    // A person adds the label: the ticket step of the main workflow reads the ticket, and the agent gets its fields.
    const ISSUE_JSON = JSON.stringify({
      number: 1, title: back['title'], body: back['body'], user: { login: 'github-actions[bot]' }, labels: [{ name: 'zforge' }],
      assignees: [], updated_at: ago(0), state: 'open',
    });
    const rendered = parse(renderWorkflow(config, getAdapter('claude-code'))) as Obj;
    const early = parse(renderWorkflow(config, getAdapter('claude-code'))) as Obj;
    (early['jobs']['run'].steps as Obj[]).find((x) => x['id'] === 'harness')!['run'] = 'true';
    const s = scenario('alerts-ticket', 'real', 'true', { ISSUE_JSON }, { wf: early });
    expect(s.run('run'), s.out()).toBe(0);
    const env: NodeJS.ProcessEnv = { ...s.env };
    for (const l of readFileSync(s.env['GITHUB_ENV']!, 'utf8').split('\n')) {
      const i = l.indexOf('=');
      if (i > 0) env[l.slice(0, i)] = l.slice(i + 1);
    }
    const script = join(s.dir, 'ticket.sh');
    writeFileSync(script, stepRunIn(rendered, 'run', 'ticket'));
    const step = spawnSync('bash', [script], { cwd: s.work, env, encoding: 'utf8' });
    expect(step.status, step.stdout + step.stderr).toBe(0);
    const ticket = readFileSync(s.env['ZFORGE_TICKET']!, 'utf8');
    expect(ticket).toContain('The error `TypeError` happened 214 times in production and reached 37 users.');
    expect(ticket).toContain('`src/cart/total.ts` line 2, in `cartTotal`');
    expect(ticket).toContain('[open SHOP-1 in Sentry](https://sentry.io/organizations/acme/issues/31/)');
    expect(ticket).not.toContain('jane@example.com');
    expect(ticket).not.toContain('could not pay');
    expect(a.everything()).not.toContain('jane@example.com');
  });
});

/** The texts and views of `approvals.reviewersOnly`: who is told what, and what stays as it was with it off. */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approverWords, zforgeConfigSchema, type ZforgeConfig } from '../src/config/schema.js';
import { gateInputProblems, notCountedApproval, postGate } from '../src/github/gate.js';
import { changedComment } from '../src/github/ticket.js';
import { approvalsFromEvents, type LabelEvent } from '../src/github/client.js';
import { noticesFor, type ReportState } from '../src/jira/report.js';
import { nextStep, WAITS_ON, waitsOn } from '../src/local/run.js';
import type { ChangeView } from '../src/status-app/change.js';
import { changeText } from '../src/status-app/text.js';
import { isMine } from '../src/status-app/waiting.js';

const fake = () => {
  const posted: string[] = [];
  return {
    posted,
    gh: {
      issueComments: async () => posted.map((body) => ({ login: 'github-actions[bot]', at: '2026-01-01T00:00:00Z', body })),
      comment: async (_pr: number, body: string) => void posted.push(body),
      addAssignees: async () => undefined,
      requestReviewers: async () => undefined,
      prAuthor: async () => 'someone',
    },
  };
};
const AT = '2026-01-02T00:00:00Z';
const add = (actor: string, createdAt = '2026-01-03T00:00:00Z', label = 'zforge:spec-approved'): LabelEvent => ({ label, actor, action: 'labeled', createdAt });
const write = async () => 'write';
const raw = (on: boolean) => ({
  client: 'acme',
  agents: [{ harness: 'claude-code', auth: 'anthropic-key' }],
  stack: { language: 'typescript', testCommand: 'npm test' },
  codeHost: { kind: 'github', defaultBranch: 'main' },
  deploy: { adapter: 'command', command: './deploy.sh', environment: 'staging' },
  reviewers: ['alice', 'bob'],
  approvals: { reviewersOnly: on },
});
const cfg = (on: boolean): ZforgeConfig => zforgeConfigSchema.parse(raw(on));

describe('approverWords', () => {
  it('names a person with write access, or the reviewers without @', () => {
    expect(approverWords(undefined)).toBe('a person with write access');
    expect(approverWords(['alice', 'bob'])).toBe('a reviewer with write access (alice, bob)');
  });
});

describe('notCountedApproval', () => {
  const who = (events: LabelEvent[], since: string | undefined = AT, permission: (l: string) => Promise<string | null> = write) =>
    notCountedApproval(events, 'spec', ['Alice'], permission, since);

  it('is the label of somebody who does not approve here', async () => {
    expect(await who([add('dev')])).toEqual({ actor: 'dev', at: '2026-01-03T00:00:00Z' });
    expect(await who([add('alice')], AT, async () => 'read')).toMatchObject({ actor: 'alice' });
    expect(await who([add('alice'), add('dev', '2026-01-04T00:00:00Z')])).toMatchObject({ actor: 'dev' });
  });

  it('is nothing for a counted label, a removed one, another gate, or a label older than the document', async () => {
    expect(await who([add('alice')])).toBeUndefined();
    expect(await who([add('dev'), { ...add('dev', '2026-01-04T00:00:00Z'), action: 'unlabeled' }])).toBeUndefined();
    expect(await who([add('dev', undefined, 'zforge:plan-approved')])).toBeUndefined();
    expect(await who([add('dev', '2026-01-01T00:00:00Z')])).toBeUndefined();
    expect(await who([add('dev', AT)])).toBeUndefined();
    // Without the document's time every label is about it, as the stage machine takes it.
    expect(await who([add('dev', '2026-01-01T00:00:00Z')], 'unknown')).toMatchObject({ actor: 'dev' });
  });

  it('is nothing after a failed permission lookup of a reviewer: no cause was checked', async () => {
    expect(await who([add('alice')], AT, async () => null)).toBeUndefined();
    expect(await who([add('alice')], AT, async () => { throw new Error('502'); })).toBeUndefined();
  });

  it('needs no lookup for somebody outside the list or a bot', async () => {
    const fail = async () => null;
    expect(await who([add('dev')], AT, fail)).toMatchObject({ actor: 'dev' });
    expect(await who([add('renovate[bot]')], AT, fail)).toMatchObject({ actor: 'renovate[bot]' });
  });

  it('agrees with what the gate counts', () => {
    expect(approvalsFromEvents([add('dev')])).toHaveLength(1);
  });
});

describe('gate comments', () => {
  const OFF_SPEC = [
    '<!-- zforge:spec-ready T1 -->\n### Spec ready',
    '> [!IMPORTANT]\n> **Your turn: approve the spec, or ask for a change.**\n> - **Approve:** add the label `zforge:spec-approved`. Planning starts by itself.\n> - **Change it:** comment `/zforge revise` and say what should be different.',
    '**What you approve:** the spec (risk level low)',
    '<details>\n<summary>I approved, and nothing happens</summary>\n\nOnly the label counts. GitHub\'s own "Approve" review does not start the next step. The label must be added by a person with write access. If the label is already there, it is too old: remove it and add it again.\n\n</details>',
  ].join('\n\n');

  it('off: the text is as before and there is no second comment', async () => {
    const f = fake();
    await postGate(f.gh, { kind: 'spec-ready', pr: 4, at: 'T1', tier: 'low', requesters: [] });
    expect(f.posted).toEqual([OFF_SPEC]);
  });

  it.each(['spec', 'plan'] as const)('on: the %s-ready comment names the reviewers', async (doc) => {
    const f = fake();
    await postGate(f.gh, { kind: `${doc}-ready`, pr: 4, at: 'T1', tier: 'low', requesters: [], approvers: ['alice', 'bob'] });
    expect(f.posted[0]).toContain(`add the label \`zforge:${doc}-approved\`.`);
    expect(f.posted[0]).toContain(`Here only a reviewer with write access (alice, bob) can approve.`);
    expect(f.posted[0]).not.toContain('a person with write access');
    expect(f.posted).toHaveLength(1);
  });

  it('a label that does not count gets one comment per label event, with no @ name, also when the ready comment is there', async () => {
    const f = fake();
    const g = { kind: 'spec-ready' as const, pr: 4, at: 'T1', tier: 'low', requesters: ['amy'], approvers: ['alice', 'bob'] };
    await postGate(f.gh, g);
    const ignored = { ...g, notCounted: { actor: 'dev', at: '2026-01-03T00:00:00Z' } };
    expect(await postGate(f.gh, ignored)).toBe('posted');
    expect(f.posted).toHaveLength(2);
    expect(f.posted[1]).toBe('<!-- zforge:approval-not-counted spec 2026-01-03T00:00:00Z -->\n**That approval does not count.**\n\n> [!IMPORTANT]\n> **Your turn: a reviewer who agrees removes the label `zforge:spec-approved` and adds it again.**\n\nThe label was added by dev. Here only a reviewer with write access (alice, bob) approves the spec (the setting `approvals.reviewersOnly`).');
    expect(await postGate(f.gh, ignored)).toBe('skipped');
    expect(f.posted).toHaveLength(2);
    expect(await postGate(f.gh, { ...g, notCounted: { actor: 'dev', at: '2026-01-04T00:00:00Z' } })).toBe('posted');
    expect(f.posted).toHaveLength(3);
  });

  it('posts both in one call the first time, and a bot is not named with its login', async () => {
    const f = fake();
    await postGate(f.gh, { kind: 'plan-ready', pr: 4, at: 'T1', tier: 'low', requesters: [], approvers: ['alice'], notCounted: { actor: 'renovate[bot]' } });
    expect(f.posted).toHaveLength(2);
    expect(f.posted[1]).toContain('zforge:approval-not-counted plan unknown');
    expect(f.posted[1]).toContain('was added by a bot');
    expect(f.posted[1]).not.toContain('@');
  });

  it('a login zforge does not accept is not called a bot', async () => {
    const f = fake();
    await postGate(f.gh, { kind: 'plan-ready', pr: 4, at: 'T1', tier: 'low', requesters: [], approvers: ['alice'], notCounted: { actor: 'jo_corp' } });
    expect(f.posted[1]).toContain('was added by somebody whose login zforge does not accept.');
    expect(f.posted[1]).not.toContain('a bot');
    expect(f.posted[1]).not.toContain('jo_corp');
  });

  it('gate input stays valid', () => expect(gateInputProblems({ kind: 'spec-ready', pr: 1, requesters: [], approvers: ['a'] })).toEqual([]));
});

describe('zforge gate (the command)', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs the command with a gh that records what it is asked to comment. */
  function gate(on: boolean, args: string[], actor: string, seen: string[] = [], labelled = true): { comments: string; code: number | null; err: string } {
    dir = mkdtempSync(join(tmpdir(), 'zforge-reviewers-only-'));
    const config = join(dir, 'config.yaml');
    writeFileSync(config, JSON.stringify(raw(on)));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const log = join(dir, 'comments');
    writeFileSync(log, '');
    const events = !labelled ? [[]] : [[{ id: 1, event: 'labeled', label: { name: 'zforge:spec-approved' }, actor: { login: actor }, created_at: '2026-01-03T00:00:00Z' }]];
    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
const k = a.join(' ');
if (k.includes('issues/7/events')) process.stdout.write(${JSON.stringify(JSON.stringify(events))});
else if (k.includes('/permission')) process.stdout.write('{"permission":"write","role_name":"write"}');
else if (a[0] === 'pr' && a[1] === 'comment') fs.appendFileSync(${JSON.stringify(log)}, a[a.indexOf('--body') + 1] + '\\n---\\n');
else if (k.includes('issues/7/comments')) process.stdout.write(${JSON.stringify(JSON.stringify([seen.map((body, i) => ({ id: i + 1, body, user: { login: 'github-actions[bot]', type: 'Bot' }, created_at: AT }))]))});
else process.exit(9);
`);
    chmodSync(join(bin, 'gh'), 0o755);
    const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('src/cli.ts'), 'gate', '--repo', 'o/r', '--pr', '7', '--config', config, ...args], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env['PATH']}` },
    });
    return { comments: readFileSync(log, 'utf8'), code: r.status, err: r.stderr };
  }
  const ready = ['--kind', 'spec-ready', '--at', AT, '--tier', 'low'];

  it('on: reads the label events and says whose label does not count', () => {
    const r = gate(true, ready, 'dev');
    expect(r.code, r.err).toBe(0);
    expect(r.comments).toContain('Here only a reviewer with write access (alice, bob) can approve.');
    expect(r.comments).toContain('The label was added by dev.');
  });

  it('on: says nothing about a reviewer label', () => {
    expect(gate(true, ready, 'alice').comments).not.toContain('does not count');
  });

  // The label of the fake is from 3 January.
  it('a label that is older than the document: the ready comment says it does not count and to add it again', () => {
    const r = gate(false, ['--kind', 'spec-ready', '--at', '2026-01-04T00:00:00Z', '--tier', 'low'], 'alice');
    expect(r.code, r.err).toBe(0);
    expect(r.comments).toContain('remove the label `zforge:spec-approved` and add it again. It is on already but does not count: it was added before spec.md last changed (2026-01-04T00:00:00Z).');
  });

  // --at is the commit date, which a pusher writes (the marker); the facts hold when the text reached GitHub.
  const WRITTEN = '2026-01-01T00:00:00Z';
  const SENT = '2026-01-04T00:00:00Z';
  const dated = (doc: 'spec' | 'plan', sent: string): string[] => ['--kind', `${doc}-ready`, '--at', WRITTEN, '--tier', 'low', '--facts', JSON.stringify({ [`${doc}UpdatedAt`]: sent })];

  it('a text that reached GitHub after the label is said to be too old for it, once, also when the ready comment is there', () => {
    const there = `<!-- zforge:spec-ready ${WRITTEN} -->\n### Spec ready`;
    const r = gate(false, dated('spec', SENT), 'alice', [there]);
    expect(r.code, r.err).toBe(0);
    expect(r.comments).toContain(`It is on already but does not count: it was added before spec.md last changed (${SENT}).`);
    const posted = r.comments.split('\n---\n')[0]!;
    rmSync(dir, { recursive: true, force: true });
    expect(gate(false, dated('spec', SENT), 'alice', [there, posted]).comments).toBe('');
  });

  it('the ready comment is posted once over two runs that date the same text differently', () => {
    const first = gate(false, dated('plan', '2026-01-09T00:00:00Z'), 'alice', [], false).comments.split('\n---\n')[0]!;
    expect(first).toContain(`<!-- zforge:plan-ready ${WRITTEN} -->`);
    rmSync(dir, { recursive: true, force: true });
    expect(gate(false, dated('plan', '2026-01-08T00:00:00Z'), 'alice', [first], false).comments).toBe('');
  });

  it('off: only the ready comment, as before', () => {
    const r = gate(false, ready, 'dev');
    expect(r.comments).toContain('must be added by a person with write access');
    expect(r.comments).not.toContain('does not count');
  });
});

describe('the other texts', () => {
  const live = { sig: 'a'.repeat(64), number: 1, updatedAt: AT } as Parameters<typeof changedComment>[0];

  it('(W79) the ticket-changed notice leads with the choice and offers only what works then', () => {
    const live = { number: 1, sig: 'a'.repeat(64), title: 't', body: 'secret words', updatedAt: '2026-12-26T00:00:00Z' } as Parameters<typeof changedComment>[0];
    const url = 'https://github.com/o/r/commit/abc';
    const unplanned = changedComment(live, 'its title changed', false, undefined, url);
    expect(unplanned).toContain(`[What changed](${url})`);
    expect(unplanned).toContain('> **Your turn: read the change, then choose below.**\n\n');
    expect(unplanned).toContain('- The spec still fits: remove the label `zforge:spec-approved` and add it again');
    expect(unplanned).toContain('comment `/zforge revise <what is new>`');
    expect(unplanned).not.toContain('/zforge fix');
    const planned = changedComment(live, 'its title changed', true, undefined, url);
    // With a plan, revise is refused; fix runs once the change is verified.
    expect(planned).not.toContain('/zforge revise');
    expect(planned).toContain('approve again, then comment `/zforge fix <what is new>`');
    expect(planned).toContain('edit spec.md and plan.md');
    expect(planned.split('remove the label')).toHaveLength(2);
    expect(planned).toMatch(/still fit the edited ticket: remove the label/);
    expect(planned).not.toContain('secret words');
    expect(changedComment(live, 'title', false)).not.toContain('What changed');
  });

  it('the changed-ticket comment', () => {
    expect(changedComment(live, 'title', false)).toContain('A person with write access approves the spec again.');
    expect(changedComment(live, 'title', false, ['alice'])).toContain('A reviewer with write access (alice) approves the spec again.');
  });

  it('what zforge run says it waits for', () => {
    for (const stage of ['await-spec-approval', 'await-plan-approval', 'await-deploy-approval', 'done']) expect(waitsOn(stage, cfg(false))).toBe(WAITS_ON[stage]);
    expect(waitsOn('await-spec-approval', cfg(true))).toBe('It waits for a reviewer with write access (alice, bob) to add the label zforge:spec-approved.');
    expect(waitsOn('await-plan-approval', cfg(true))).toBe('It waits for a reviewer with write access (alice, bob) to add the label zforge:plan-approved.');
    expect(waitsOn('await-deploy-approval', cfg(true))).toBe(WAITS_ON['await-deploy-approval']);
    expect(nextStep('draft-spec', cfg(false), 'medium')).toBe('spec approval (a person with write access adds the label zforge:spec-approved)');
    expect(nextStep('draft-spec', cfg(true), 'medium')).toBe('spec approval (a reviewer with write access (alice, bob) adds the label zforge:spec-approved)');
    expect(nextStep('draft-plan', cfg(true), 'medium')).toBe('plan approval (a reviewer with write access (alice, bob) adds the label zforge:plan-approved)');
  });

  it('the Jira notices', () => {
    const state: ReportState = {
      key: 'ABC-1', repo: 'o/r', server: 'https://github.com', runId: '1', pr: { number: 7, open: true, merged: false }, branchExists: true,
      delivered: false, deployedCommit: null, runFailed: false, job: 'run', deployNext: false,
      markers: [`<!-- zforge:spec-ready ${AT} -->`, `<!-- zforge:plan-ready ${AT} -->`, `<!-- zforge:ticket-changed ${'a'.repeat(64)} -->`],
    };
    const off = noticesFor(state).map((n) => n.body).join('\n');
    expect(off).toContain('A person with write access reviews it on GitHub and adds the label zforge:spec-approved.');
    expect(off).toContain('a person approves the spec again on GitHub');
    const on = noticesFor({ ...state, approvers: ['alice'] }).map((n) => n.body).join('\n');
    expect(on).toContain('A reviewer with write access (alice) reviews it on GitHub and adds the label zforge:spec-approved.');
    expect(on).toContain('A reviewer with write access (alice) reviews it on GitHub and adds the label zforge:plan-approved.');
    expect(on).toContain('a reviewer with write access (alice) approves the spec again on GitHub');
  });
});

describe('the status app texts', () => {
  const view = (over: Partial<ChangeView>): ChangeView => ({
    pr: 7, id: 'issue-1', title: 'T', url: 'u', issue: 1, issueAuthor: 'dev', stage: 'await-spec-approval', status: 'waiting', waitingSince: null,
    tests: 'unknown', verdict: 'see review', costUsd: null, deployed: null, tier: 'low', branch: 'zforge/issue-1', updatedAt: AT,
    timeline: [], current: { kind: 'waiting', since: null }, owner: 'dev', lastRunAt: null, ...over,
  });

  it('names the reviewers, and a change that waits for them is theirs', () => {
    expect(changeText(view({}))).toContain('waiting on spec approval\n');
    expect(changeText(view({ approvers: ['alice', 'bob'] }))).toContain('waiting on spec approval by a reviewer (alice, bob)\n');
    expect(isMine('Alice', ['alice'])(view({ approvers: ['alice'] }))).toBe(true);
    expect(isMine('alice', ['alice'])(view({}))).toBe(false);
  });
});

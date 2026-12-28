import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { IssueComment, IssueInfo, LabelEvent, TicketClient } from '../src/github/client.js';
import {
  changedComment, changeSummary, deliveredStop, parseSnapshot, personComments, readTicket, referencedNumbers, requesters, snapshotOf, snapshotRecord, starterCheck,
  DESCRIPTION_LINE, TICKET_CAP, TICKET_HEADER, ticketFile, ticketSig,
} from '../src/github/ticket.js';

const issue = (over: Partial<IssueInfo> = {}): IssueInfo => ({
  number: 7, title: 'Add a thing', body: 'Please add it.\r\nSee #3 and #9.', author: 'amy', labels: ['zforge', 'ui'], assignees: [],
  updatedAt: '2026-01-02T00:00:00Z', state: 'open', isPr: false, ...over,
});
const comment = (login: string, at: string, body: string, over: Partial<IssueComment> = {}): IssueComment => ({ login, at, body, association: 'MEMBER', ...over });

function fakeClient(o: { issues?: Record<number, IssueInfo>; comments?: IssueComment[]; events?: LabelEvent[]; perms?: Record<string, string> } = {}): TicketClient & { lookups: string[] } {
  const lookups: string[] = [];
  return {
    lookups,
    issueInfo: async (n) => {
      const i = o.issues?.[n];
      if (i === undefined) throw new Error('404');
      return i;
    },
    issueComments: async () => o.comments ?? [],
    labelEvents: async () => o.events ?? [],
    permission: async (l) => {
      lookups.push(l);
      return o.perms?.[l] ?? null;
    },
    pullsByHead: async () => [],
  };
}

describe('the ticket signature and snapshot', () => {
  it('is the sha256 of title, newline, body with LF line ends; title and body only', () => {
    expect(ticketSig('T', 'a\r\nb')).toBe(ticketSig('T', 'a\nb'));
    expect(ticketSig('T', 'a')).not.toBe(ticketSig('T ', 'a'));
    expect(ticketSig('T', 'a')).toMatch(/^[0-9a-f]{64}$/);
    const s = snapshotOf(issue());
    expect(s.sig).toBe(ticketSig('Add a thing', 'Please add it.\r\nSee #3 and #9.'));
  });
  it('a snapshot read back must match its own signature', () => {
    const s = snapshotOf(issue());
    expect(parseSnapshot(JSON.stringify(s))).toEqual(s);
    expect(parseSnapshot(JSON.stringify({ ...s, body: 'changed' }))).toBeNull();
    expect(parseSnapshot('not json')).toBeNull();
    expect(parseSnapshot(JSON.stringify({ ...s, number: -1 }))).toBeNull();
  });
  it('the record names the issue and the signature, under the untrusted header; the summary says which part changed', () => {
    const s = snapshotOf(issue());
    const rec = snapshotRecord(s);
    expect(rec.startsWith(`${TICKET_HEADER}\n`)).toBe(true);
    expect(rec).toContain(`Signature (sha256 of title and body): ${s.sig}`);
    expect(rec).toContain('Title: Add a thing');
    expect(changeSummary(rec, snapshotOf(issue({ title: 'New' })))).toBe('its title changed');
    expect(changeSummary(rec, snapshotOf(issue({ body: 'x' })))).toBe('its description changed');
    expect(changeSummary(rec, snapshotOf(issue({ title: 'New', body: 'x' })))).toBe('its title and its description changed');
    expect(changeSummary(null, snapshotOf(issue({ title: 'New' })))).toBe('its title or its description changed');
  });
  it('the changed comment carries the marker, no ticket text, and the plan sentence only past the plan', () => {
    const s = snapshotOf(issue({ title: 'Evil @boss #4', body: 'body @x' }));
    const c = changedComment(s, 'its title changed', false);
    expect(c.startsWith(`<!-- zforge:ticket-changed ${s.sig} -->\n`)).toBe(true);
    expect(c).not.toContain('Evil');
    expect(c).not.toContain('@');
    expect(c).toContain('zforge:spec-approved');
    expect(c).not.toContain('plan');
    expect(changedComment(s, 'x', true)).toContain('The spec, the plan and the code built so far still fit the edited ticket');
  });
});

describe('the ticket file (item 3)', () => {
  it('only comments of people with write access, no bots, no zforge markers or commands, newest 20 oldest first; at most 10 author lookups', async () => {
    const perms: Record<string, string> = { amy: 'admin', bo: 'write', cy: 'read' };
    const cs: IssueComment[] = [
      comment('amy', '2026-01-03T00:00:00Z', 'second'),
      comment('amy', '2026-01-02T00:00:00Z', 'first'),
      comment('bo', '2026-01-04T00:00:00Z', 'from bo'),
      comment('cy', '2026-01-04T00:00:00Z', 'read only'),
      comment('dee', '2026-01-04T00:00:00Z', 'outsider', { association: 'NONE' }),
      comment('github-actions[bot]', '2026-01-05T00:00:00Z', 'bot', { association: 'NONE' }),
      comment('robo', '2026-01-05T00:00:00Z', 'bot type', { bot: true }),
      comment('amy', '2026-01-05T00:00:00Z', '<!-- zforge:stopped -->\nZforge stopped'),
      comment('amy', '2026-01-06T00:00:00Z', '/zforge'),
    ];
    const { kept, left } = await personComments(cs, async (l) => perms[l] ?? null);
    expect(kept.map((c) => c.body)).toEqual(['first', 'second', 'from bo']);
    expect(left).toBe(1);
    const many = Array.from({ length: 12 }, (_, i) => comment(`u${i}`, `2026-01-${String(10 + i).padStart(2, '0')}T00:00:00Z`, `c${i}`));
    const looked: string[] = [];
    const r = await personComments(many, async (l) => (looked.push(l), 'write'));
    expect(looked).toHaveLength(10);
    expect(r.kept).toHaveLength(10);
    const lots = Array.from({ length: 25 }, (_, i) => comment('amy', new Date(Date.UTC(2026, 0, 1, i)).toISOString(), `n${i}`));
    const r2 = await personComments(lots, async () => 'write');
    expect(r2.kept.map((c) => c.body)).toEqual(Array.from({ length: 20 }, (_, i) => `n${i + 5}`));
  });
  it('referenced issues: same repository #n only, not itself, at most 10', () => {
    expect(referencedNumbers('see #3, o/r#4, http://x/#5, &#6; #7 and #3', 7)).toEqual([3]);
    expect(referencedNumbers(Array.from({ length: 15 }, (_, i) => `#${i + 1}`).join(' '), 99)).toHaveLength(10);
  });
  it('reads the issue, its comments and the referenced issues; titles one line, capped and inert', async () => {
    const gh = fakeClient({
      issues: { 7: issue(), 3: issue({ number: 3, title: `Old @team #12 ${'x'.repeat(100)}\nsecond`, state: 'closed' }), 9: issue({ number: 9, title: 'A PR', isPr: true }) },
      comments: [comment('amy', '2026-01-03T00:00:00Z', 'Use the blue one.')],
      perms: { amy: 'write' },
    });
    const t = await readTicket(gh, 7);
    const f = ticketFile(t.parts);
    expect(f.startsWith(`${TICKET_HEADER}\n\nTitle: Add a thing\nAuthor: amy\nLabels: zforge, ui\n\n## Issues the ticket refers to`)).toBe(true);
    // The author's description is last, under the fixed line: nothing it holds can pose as a zforge-built section.
    expect(f.endsWith(`\n${DESCRIPTION_LINE}\n\nPlease add it.\nSee #3 and #9.\n`)).toBe(true);
    expect(f.indexOf('## Comments')).toBeLessThan(f.indexOf(DESCRIPTION_LINE));
    expect(f).toContain('## Comments (live, not part of the approved ticket; only people with write access, oldest first)');
    expect(f).toContain('### amy, 2026-01-03T00:00:00Z\nUse the blue one.');
    expect(f).toContain('- issue 3 (closed): Old @​team #​12 ');
    expect(f).not.toContain('second');
    expect(f).toContain('- pull request 9 (open): A PR');
    expect(t.snapshot.sig).toBe(ticketSig('Add a thing', 'Please add it.\r\nSee #3 and #9.'));
  });
  it('is capped at 40 KB: the body at 20,000 characters, older comments left out first', () => {
    const cs = Array.from({ length: 20 }, (_, i) => comment('amy', new Date(Date.UTC(2026, 0, 1, i)).toISOString(), `c${i} ${'é'.repeat(1990)}`));
    const f = ticketFile({ issue: issue({ body: 'b'.repeat(30_000) }), comments: cs, commentsLeft: 0, refs: [] });
    expect(Buffer.byteLength(f, 'utf8')).toBeLessThanOrEqual(TICKET_CAP);
    expect(f).toContain('[the description was cut at 20000 characters]');
    expect(f).toContain('c19 ');
    expect(f).not.toContain('c0 ');
    expect(f).toMatch(/\(\d+ older or unchecked comments left out\)/);
  });
  it('without an issue: the pull request title and author, or the fallback', () => {
    expect(ticketFile({ issue: null, prTitle: { title: 'PR t', author: 'bo' }, comments: [], commentsLeft: 0, refs: [] })).toBe(`${TICKET_HEADER}\n\nTitle: PR t\nAuthor: bo\n\n`);
    expect(ticketFile({ issue: null, comments: [], commentsLeft: 0, refs: [] })).toBe(`${TICKET_HEADER}\n\n(no ticket text available)\n`);
  });
});

describe('the requester (item 2)', () => {
  const ev = (actor: string, at: string, label = 'zforge', action: 'labeled' | 'unlabeled' = 'labeled'): LabelEvent => ({ label, actor, action, createdAt: at });
  it('the newest zforge label actor, then assignees; write access, no bots, valid logins, at most 5, no duplicates', async () => {
    const gh = fakeClient({
      events: [ev('old', '2026-01-01T00:00:00Z'), ev('amy', '2026-01-03T00:00:00Z'), ev('zed', '2026-01-04T00:00:00Z', 'ui')],
      perms: { amy: 'admin', bo: 'write', cy: 'read', old: 'write', d1: 'write', d2: 'write', d3: 'write', d4: 'maintain' },
    });
    const r = await requesters(gh, issue({ assignees: ['bo', 'cy', 'AMY', 'github-actions[bot]', 'bad login', 'd1', 'd2', 'd3', 'd4'] }));
    expect(r).toEqual(['amy', 'bo', 'd1', 'd2', 'd3']);
    expect(gh.lookups).not.toContain('github-actions[bot]');
  });
  it('a label added by a bot is no requester; a failed permission lookup is none', async () => {
    const gh = fakeClient({ events: [ev('github-actions[bot]', '2026-01-03T00:00:00Z')], perms: {} });
    expect(await requesters(gh, issue({ assignees: ['ghost'] }))).toEqual([]);
  });
});

describe('a re-labelled ticket (item 10)', () => {
  const base = { issue: 7, repo: 'o/r', defaultBranch: 'main', evidenceOnDefault: false };
  it('merged pull request of this repository or evidence on the default branch: delivered', () => {
    const c = deliveredStop({ ...base, prs: [{ number: 12, state: 'closed', merged: true, headRepo: 'o/r' }] })!;
    expect(c).toContain('<!-- zforge:stopped -->');
    expect(c).toContain('its pull request #12 was merged');
    expect(c).toContain('open a follow-up ticket (it can be a sub-issue of the same parent)');
    expect(deliveredStop({ ...base, evidenceOnDefault: true, prs: [] })).toContain('zforge-evidence/issue-7/ is on main');
  });
  it('closed without merging: reopen it and comment /zforge', () => {
    expect(deliveredStop({ ...base, prs: [{ number: 13, state: 'closed', merged: false, headRepo: 'o/r' }] })).toContain('reopen #13 and comment `/zforge` there');
  });
  it('a fork\'s pull request of the same branch name never counts; an open one of this repository lets the run go on', () => {
    expect(deliveredStop({ ...base, prs: [{ number: 14, state: 'closed', merged: true, headRepo: 'evil/r' }, { number: 15, state: 'closed', merged: false, headRepo: '' }] })).toBeNull();
    expect(deliveredStop({ ...base, evidenceOnDefault: true, prs: [{ number: 16, state: 'open', merged: false, headRepo: 'o/r' }] })).toBeNull();
    expect(deliveredStop({ ...base, prs: [] })).toBeNull();
  });
});

describe('who may start a run with the label (Q4)', () => {
  const role = (r: string | null) => async () => r;
  it('write, maintain and admin may start a run', async () => {
    for (const r of ['write', 'maintain', 'admin']) expect((await starterCheck(role(r), 'octo-cat')).ok).toBe(true);
  });
  it('triage, read, no role and a lookup that throws may not; the comment names the login without @', async () => {
    for (const r of ['triage', 'read', null]) expect((await starterCheck(role(r), 'octo-cat')).ok).toBe(false);
    const c = await starterCheck(async () => { throw new Error('network'); }, 'octo-cat');
    expect(c.ok).toBe(false);
    expect(c.comment).toBe('<!-- zforge:stopped -->\n**zforge stopped: it could not confirm that octo-cat, who added the label `zforge`, may start it.**\n\n> [!WARNING]\n> **What to do:** a person with write access removes the label `zforge` and adds it again.\n\nThey do not have write access to this repository, or the check failed. The agent was not run.');
  });
  it('a lookup that throws is a plain no: it is asked once, never again', async () => {
    let calls = 0;
    const c = await starterCheck(async () => { if (calls++ === 0) throw new Error('network'); return 'write'; }, 'octo-cat');
    expect(c.ok).toBe(false);
    expect(calls).toBe(1);
  });
  it('a login that is not a login is written as someone, never with @ or HTML', async () => {
    const c = await starterCheck(role('write'), '@evil <b>');
    expect(c.ok).toBe(false);
    expect(c.comment.startsWith('<!-- zforge:stopped -->\n')).toBe(true);
    expect(c.comment).toContain('it could not confirm that someone, who added the label `zforge`, may start it');
    expect(c.comment).not.toContain('@');
    expect(c.comment).not.toContain('<b>');
  });
});

describe('zforge ticket (CLI, stub gh)', () => {
  const CLI = resolve('src/cli.ts');
  const dir = mkdtempSync(join(tmpdir(), 'ticket-cli-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const stub = (map: Record<string, string>): string => {
    const d = mkdtempSync(join(dir, 'bin-'));
    writeFileSync(join(d, 'map.json'), JSON.stringify(map));
    writeFileSync(join(d, 'gh'), `#!/usr/bin/env node
const m = JSON.parse(require('fs').readFileSync(${JSON.stringify(join(d, 'map.json'))}, 'utf8'));
const k = process.argv.slice(2).join(' ');
if (k in m) { process.stdout.write(m[k]); process.exit(0); }
// "~text": any call whose arguments contain the text (the GraphQL queries are long).
for (const [p, v] of Object.entries(m)) if (p.startsWith('~') && k.includes(p.slice(1))) { process.stdout.write(v); process.exit(0); }
process.stderr.write('unexpected: ' + k + '\\n'); process.exit(9);
`);
    chmodSync(join(d, 'gh'), 0o755);
    return `${d}:${process.env['PATH']}`;
  };
  const run = (args: string[], PATH: string) => {
    const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), CLI, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const rest = (i: IssueInfo) => JSON.stringify({ number: i.number, title: i.title, body: i.body, user: { login: i.author }, labels: i.labels.map((name) => ({ name })), assignees: i.assignees.map((login) => ({ login })), updated_at: i.updatedAt, state: i.state });
  it('build: ticket file, snapshot JSON and the GITHUB_ENV lines; snapshot and changed use them', () => {
    const PATH = stub({
      'api repos/o/r/issues/7': rest(issue({ body: 'Body text' })),
      'api repos/o/r/issues/7/comments --paginate --slurp': JSON.stringify([[{ id: 1, body: 'Note', user: { login: 'amy', type: 'User' }, created_at: '2026-01-03T00:00:00Z', author_association: 'OWNER' }]]),
      'api repos/o/r/issues/7/events --paginate --slurp': JSON.stringify([[{ id: 1, event: 'labeled', label: { name: 'zforge' }, actor: { login: 'amy' }, created_at: '2026-01-02T00:00:00Z' }]]),
      'api repos/o/r/collaborators/amy/permission': '{"permission":"admin"}',
      // Item 5: no parent (the relation reads answer with none).
      '~issue(number: $number) { parent { number title body': '{"data":{"repository":{"issue":{"parent":null}}}}',
    });
    const f = (n: string) => join(dir, n);
    const r = run(['ticket', 'build', '--repo', 'o/r', '--change', 'issue-7', '--out', f('t.md'), '--snapshot-out', f('s.json'), '--env-out', f('env')], PATH);
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(f('t.md'), 'utf8')).toContain('### amy, 2026-01-03T00:00:00Z\nNote');
    const sig = ticketSig('Add a thing', 'Body text');
    expect(readFileSync(f('env'), 'utf8')).toBe(`ZFORGE_TICKET_SIG=${sig}\nZFORGE_TICKET_AT=2026-01-02T00:00:00Z\nZFORGE_REQUESTERS=amy\n`);
    mkdirSync(join(dir, 'zforge-evidence', 'issue-7'), { recursive: true });
    writeFileSync(join(dir, 'zforge-evidence', 'issue-7', 'meta.json'), '{"tier":"low"}');
    expect(run(['ticket', 'snapshot', '--change', 'issue-7', '--from', f('s.json'), '--sig', '0'.repeat(64)], PATH).code).toBe(1);
    expect(existsSync(join(dir, 'zforge-evidence', 'issue-7', 'ticket.md'))).toBe(false);
    expect(run(['ticket', 'snapshot', '--change', 'issue-7', '--from', f('s.json'), '--sig', sig], PATH).code).toBe(0);
    expect(readFileSync(join(dir, 'zforge-evidence', 'issue-7', 'ticket.md'), 'utf8')).toContain(`Signature (sha256 of title and body): ${sig}\n`);
    // The live ticket changes its description.
    writeFileSync(f('s2.json'), JSON.stringify(snapshotOf(issue({ body: 'New text', updatedAt: '2026-01-05T00:00:00Z' }))));
    const live = snapshotOf(issue({ body: 'New text', updatedAt: '2026-01-05T00:00:00Z' }));
    expect(run(['ticket', 'changed', '--change', 'issue-7', '--from', f('s2.json'), '--sig', sig], PATH).code).toBe(1);
    const c = run(['ticket', 'changed', '--change', 'issue-7', '--from', f('s2.json'), '--sig', live.sig, '--planned'], PATH);
    expect(c.code, c.err).toBe(0);
    expect(c.out).toContain('its description changed (issue updated 2026-01-05T00:00:00Z)');
    expect(c.out).toContain('the plan and the code built so far');
  });
  it('build: a parent that cannot be read (C1): the ticket is read and signed alone, ZFORGE_TICKET_PARENT=unread', () => {
    const PATH = stub({
      'api repos/o/r/issues/7': rest(issue({ body: 'Body text' })),
      'api repos/o/r/issues/7/comments --paginate --slurp': '[[]]',
      'api repos/o/r/issues/7/events --paginate --slurp': '[[]]',
      '~issue(number: $number) { parent { number title body': '{"data":{"repository":{"issue":{"parent":null}}},"errors":[{"message":"Could not resolve to an Issue","path":["repository","issue","parent"]}]}',
    });
    const f = (n: string) => join(dir, n);
    const r = run(['ticket', 'build', '--repo', 'o/r', '--change', 'issue-7', '--out', f('p.md'), '--env-out', f('penv'), '--feature-out', f('feature.md')], PATH);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain('the parent of issue #7 could not be read');
    expect(readFileSync(f('penv'), 'utf8')).toContain(`ZFORGE_TICKET_SIG=${ticketSig('Add a thing', 'Body text')}\n`);
    expect(readFileSync(f('penv'), 'utf8')).toContain('ZFORGE_TICKET_PARENT=unread\n');
    expect(existsSync(f('feature.md'))).toBe(false);
  });
  it('build: an unreadable issue leaves the header and the fallback (the PR title when there is one), no GITHUB_ENV lines', () => {
    const f = (n: string) => join(dir, n);
    const PATH = stub({ 'api repos/o/r/issues/12': rest(issue({ number: 12, title: 'PR title', body: 'agent-written PR body' })) });
    const r = run(['ticket', 'build', '--repo', 'o/r', '--change', 'issue-404', '--pr', '12', '--out', f('u.md'), '--env-out', f('uenv')], PATH);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain('::warning::issue #404 could not be read');
    expect(readFileSync(f('u.md'), 'utf8')).toBe(`${TICKET_HEADER}\n\nTitle: PR title\nAuthor: amy\n\n`);
    expect(existsSync(f('uenv'))).toBe(false);
    const n = run(['ticket', 'build', '--repo', 'o/r', '--change', 'guard-test', '--out', f('v.md')], stub({}));
    expect(n.code).toBe(0);
    expect(readFileSync(f('v.md'), 'utf8')).toContain('(no ticket text available)');
  });
  it('guard: stop with the comment, or go; a read error goes on with a warning', () => {
    const f = (n: string) => join(dir, n);
    const PATH = stub({ 'api repos/o/r/pulls?head=o:zforge/issue-7&state=all&per_page=100 --paginate --slurp': JSON.stringify([[{ number: 12, state: 'closed', merged_at: '2026-01-01T00:00:00Z', head: { repo: { full_name: 'o/r' } } }]]) });
    const g = run(['ticket', 'guard', '--repo', 'o/r', '--issue', '7', '--default-branch', 'main', '--evidence-on-default', 'no', '--out', f('g.md')], PATH);
    expect(g.out).toBe('stop\n');
    expect(readFileSync(f('g.md'), 'utf8')).toContain('#12 was merged');
    const e = run(['ticket', 'guard', '--repo', 'o/r', '--issue', '8', '--default-branch', 'main', '--evidence-on-default', 'no', '--out', f('h.md')], PATH);
    expect(e.code).toBe(0);
    expect(e.out).toBe('go\n');
    expect(e.err).toContain('::warning::');
  });
  it('starter: go for write access; stop with the comment for triage or a failed lookup', () => {
    const f = (n: string) => join(dir, n);
    const PATH = stub({ 'api repos/o/r/collaborators/amy/permission': '{"permission":"write"}', 'api repos/o/r/collaborators/tri/permission': '{"permission":"triage"}' });
    const g = run(['ticket', 'starter', '--repo', 'o/r', '--login', 'amy', '--out', f('st1.md')], PATH);
    expect(g.code, g.err).toBe(0);
    expect(g.out).toBe('go\n');
    expect(existsSync(f('st1.md'))).toBe(false);
    for (const login of ['tri', 'ghost']) {
      const s = run(['ticket', 'starter', '--repo', 'o/r', '--login', login, '--out', f(`st-${login}.md`)], PATH);
      expect(s.code, s.err).toBe(0);
      expect(s.out).toBe('stop\n');
      expect(readFileSync(f(`st-${login}.md`), 'utf8')).toContain(`it could not confirm that ${login}, who added the label \`zforge\`, may start it`);
    }
    // No login (an old or odd event): an empty --login and no --login both stop.
    for (const [n, login] of [['empty', ['--login', '']], ['absent', []]] as const) {
      const s = run(['ticket', 'starter', '--repo', 'o/r', ...login, '--out', f(`st-${n}.md`)], PATH);
      expect(s.code, s.err).toBe(0);
      expect(s.out).toBe('stop\n');
      expect(readFileSync(f(`st-${n}.md`), 'utf8')).toContain('it could not confirm that someone, who added the label `zforge`, may start it');
    }
  });
});

describe('gate comments (zforge gate)', async () => {
  const { lostApproval, postGate } = await import('../src/github/gate.js');
  const fake = (o: { comments?: string[]; author?: string } = {}) => {
    const calls: string[] = [];
    const posted: string[] = [];
    const comments = [...(o.comments ?? [])];
    return {
      calls, posted,
      gh: {
        issueComments: async () => comments.map((body) => ({ login: 'github-actions[bot]', at: '2026-01-01T00:00:00Z', body })),
        comment: async (_pr: number, body: string) => void (posted.push(body), comments.push(body)),
        addAssignees: async (_pr: number, l: string[]) => void calls.push(`assign ${l.join(',')}`),
        requestReviewers: async (_pr: number, l: string[]) => void calls.push(`review ${l.join(',')}`),
        prAuthor: async () => o.author ?? 'someone',
      },
    };
  };
  it('spec-ready: once per spec time, assigns the requester, says to approve with the label, mentions last', async () => {
    const f = fake();
    expect(await postGate(f.gh, { kind: 'spec-ready', pr: 4, at: 'T1', tier: 'low', requesters: ['amy', 'bad login', 'bo'] })).toBe('posted');
    expect(f.calls).toEqual(['assign amy,bo']);
    expect(f.posted[0]).toMatch(/^<!-- zforge:spec-ready T1 -->\n### Spec ready\n\n> \[!IMPORTANT\]\n> \*\*Your turn: approve the spec, or ask for a change\.\*\*\n> - \*\*Approve:\*\* add the label `zforge:spec-approved`\. Planning starts by itself\./);
    expect(f.posted[0]!.endsWith('</details>\n\ncc @amy @bo')).toBe(true);
    expect(await postGate(f.gh, { kind: 'spec-ready', pr: 4, at: 'T1', tier: 'low', requesters: ['amy'] })).toBe('skipped');
    expect(await postGate(f.gh, { kind: 'plan-ready', pr: 4, at: 'T1', tier: 'low', requesters: ['amy'] })).toBe('posted');
    expect(f.calls).toEqual(['assign amy,bo']);
  });
  it('review-ready: names /zforge merge when the line is on and the change is done, and not otherwise', async () => {
    const code = 'c'.repeat(64);
    const text = async (over: Record<string, unknown>): Promise<string> => {
      const f = fake();
      await postGate(f.gh, { kind: 'review-ready', pr: 4, code, stage: 'done', requesters: [], ...over });
      return f.posted[0]!;
    };
    expect(await text({ mergeLine: true })).toContain('Comment `/zforge merge`');
    expect(await text({ mergeLine: false })).not.toContain('/zforge merge');
    expect(await text({})).not.toContain('/zforge merge');
    expect(await text({ mergeLine: true, stage: 'deploy' })).not.toContain('/zforge merge');
  });

  it('await-review: says that an approval is gone, why and what to do, once, also for a code announced before', async () => {
    const f = fake();
    const code = 'c'.repeat(64);
    const g = { kind: 'await-review' as const, pr: 4, code, reviewers: ['rev1'], deployApproval: 'environment' as const, requesters: [], mergeLine: true };
    await postGate(f.gh, g);
    const lost = { login: 'rev1', at: '2026-12-24T10:00:00Z', dismissed: true };
    expect(await postGate(f.gh, { ...g, lost })).toBe('posted');
    expect(await postGate(f.gh, { ...g, lost })).toBe('skipped');
    expect(f.posted[1]).toContain('The approval of `rev1` no longer counts: the review was dismissed.');
    expect(f.posted[1]).toContain('approves this pull request again, then comment `/zforge`');
    expect(f.posted[1]).toContain('After a push by a person, comment `/zforge merge` again');
    await postGate(f.gh, { ...g, mergeLine: false, lost: { ...lost, at: '2026-12-24T11:00:00Z', dismissed: false } });
    expect(f.posted[2]).toContain('it was given on other code');
    expect(f.posted[2]).not.toContain('/zforge merge');
    // Also the first time the change waits.
    const h = fake();
    await postGate(h.gh, { ...g, lost });
    expect(h.posted[0]).toContain('### Ready for review: high-risk change');
    expect(h.posted[0]).toContain('no longer counts');
  });

  it('lostApproval: the newest approval or dismissal of a configured reviewer; none while changes are requested', () => {
    const r = (login: string, state: string, n: number) => ({ login, state, submittedAt: `2026-12-24T10:00:0${n}Z` });
    expect(lostApproval([r('rev1', 'APPROVED', 1), r('rev1', 'COMMENTED', 2)], ['Rev1'])).toEqual({ login: 'rev1', at: '2026-12-24T10:00:01Z', dismissed: false });
    expect(lostApproval([r('rev1', 'DISMISSED', 1)], ['rev1'])).toMatchObject({ dismissed: true });
    expect(lostApproval([r('rev1', 'APPROVED', 1), r('rev2', 'DISMISSED', 2)], ['rev1', 'rev2'])).toMatchObject({ login: 'rev2' });
    expect(lostApproval([r('mallory', 'APPROVED', 1), r('x[bot]', 'APPROVED', 2)], ['rev1', 'x[bot]'])).toBeUndefined();
    expect(lostApproval([r('rev1', 'APPROVED', 1), r('rev2', 'CHANGES_REQUESTED', 2)], ['rev1', 'rev2'])).toBeUndefined();
    expect(lostApproval([], ['rev1'])).toBeUndefined();
  });

  it('review-ready: once per code, never asks the pull request author; await-review asks the configured reviewers each run', async () => {
    const f = fake({ author: 'BO' });
    const code = 'c'.repeat(64);
    expect(await postGate(f.gh, { kind: 'review-ready', pr: 4, code, stage: 'done', requesters: ['amy', 'bo'] })).toBe('posted');
    expect(f.calls).toEqual(['review amy']);
    expect(f.posted[0]).toContain(`<!-- zforge:review-ready ${code} -->\n**The change is built and its checks passed.**\n\n> [!IMPORTANT]\n> **Your turn: review and merge this change.**`);
    expect(f.posted[0]).toContain(`<sub>Checked code: \`${code}\`</sub>`);
    expect(await postGate(f.gh, { kind: 'review-ready', pr: 4, code, stage: 'done', requesters: ['amy'] })).toBe('skipped');
    const h = fake();
    expect(await postGate(h.gh, { kind: 'await-review', pr: 4, code, reviewers: ['rev1'], deployApproval: 'environment', requesters: [] })).toBe('posted');
    expect(h.posted[0]).toMatch(/^<!-- zforge:await-review -->\n<!-- zforge:review-ready c{64} -->\n### Ready for review: high-risk change\n\n> \[!IMPORTANT\]\n> \*\*Your turn: three steps, in this order\.\*\*\n> 1\. A configured reviewer \(rev1\) approves this pull request\.\n> 2\. Comment `\/zforge`/);
    expect(await postGate(h.gh, { kind: 'await-review', pr: 4, code, reviewers: ['rev1'], deployApproval: 'environment', requesters: [] })).toBe('skipped');
    expect(h.calls).toEqual(['review rev1', 'review rev1']);
  });
  it('review-ready says when a person overrode the AI review, and only then', async () => {
    const code = 'c'.repeat(64);
    const over = fake();
    expect(await postGate(over.gh, { kind: 'review-ready', pr: 4, code, stage: 'await-deploy-approval', requesters: [], overridden: true })).toBe('posted');
    expect(over.posted[0]).toContain('**The AI review did not approve this code.** A person overrode it with the label `zforge:ai-review-override`');
    const plain = fake();
    expect(await postGate(plain.gh, { kind: 'review-ready', pr: 4, code, stage: 'await-deploy-approval', requesters: [] })).toBe('posted');
    expect(plain.posted[0]).not.toContain('override');
    const accepted = fake();
    expect(await postGate(accepted.gh, { kind: 'review-ready', pr: 4, code, stage: 'done', requesters: [], overridden: true, accepted: [3] })).toBe('posted');
    expect(accepted.posted[0]).toContain('Nobody checked again: criterion 3. A person had accepted that with the label `zforge:ai-review-override`.');
    expect(accepted.posted[0]).not.toContain('did not approve this code');
  });

  it('review-ready at done says when the deployed code is older than the verified code', async () => {
    const code = 'c'.repeat(64);
    const f = fake();
    expect(await postGate(f.gh, { kind: 'review-ready', pr: 4, code, stage: 'done', requesters: [], deployed: 'a'.repeat(40) })).toBe('posted');
    expect(f.posted[0]).toContain('**The deployed code is older.** Commit aaaaaaaaaaaa was deployed, and the code changed after that (a fix, or a merge of the main branch). A change deploys once, so the code checked here is not deployed. If a fix made after the deploy must be deployed, open a follow-up ticket.');
    expect(f.posted[0]).toContain('**Your turn: review and merge this change.**');
    expect(f.posted[0]).not.toContain('Nothing is needed');
    // Before the deploy it has no meaning.
    const g = fake();
    expect(await postGate(g.gh, { kind: 'review-ready', pr: 4, code, stage: 'deploy', requesters: [], deployed: 'a'.repeat(40) })).toBe('posted');
    expect(g.posted[0]).not.toContain('older');
    const { gateInputProblems } = await import('../src/github/gate.js');
    expect(gateInputProblems({ kind: 'review-ready', pr: 4, requesters: [], deployed: 'x' })).toEqual(['--deployed must be a commit']);
  });

  it('n2/p1/n3: the notice once per marker; a request that fails twice still posts review-ready, saying so; bad values refused', async () => {
    const { gateInputProblems } = await import('../src/github/gate.js');
    const f = fake();
    const text = `<!-- zforge:ticket-changed ${'a'.repeat(64)} -->\nThe ticket changed.`;
    expect(await postGate(f.gh, { kind: 'ticket-changed', pr: 4, text, requesters: [] })).toBe('posted');
    expect(await postGate(f.gh, { kind: 'ticket-changed', pr: 4, text, requesters: [] })).toBe('skipped');
    await expect(postGate(f.gh, { kind: 'ticket-changed', pr: 4, text: 'no marker', requesters: [] })).rejects.toThrow();
    const r = fake();
    let reads = 0;
    r.gh.prAuthor = async () => { reads++; throw new Error('502'); };
    expect(await postGate(r.gh, { kind: 'review-ready', pr: 4, code: 'c'.repeat(64), stage: 'done', requesters: ['amy'] })).toBe('posted');
    expect(reads).toBe(2);
    expect(r.posted[0]).toContain('\n\nzforge could not ask amy for a review (the pull request could not be read): ask by hand.\n\n');
    expect(await postGate(r.gh, { kind: 'review-ready', pr: 4, code: 'c'.repeat(64), stage: 'done', requesters: ['amy'] })).toBe('skipped');
    // A request that fails once is tried again at once; failing twice, the comment says so.
    const q = fake();
    let tries = 0;
    q.gh.requestReviewers = async () => { tries++; if (tries < 2) throw new Error('422'); };
    expect(await postGate(q.gh, { kind: 'review-ready', pr: 4, code: 'e'.repeat(64), stage: 'done', requesters: ['amy'] })).toBe('posted');
    expect(q.posted[0]).not.toContain('could not');
    q.gh.requestReviewers = async () => { throw new Error('422'); };
    expect(await postGate(q.gh, { kind: 'review-ready', pr: 4, code: 'f'.repeat(64), stage: 'done', requesters: ['amy'] })).toBe('posted');
    expect(q.posted[1]).toContain('zforge could not request a review from amy: ask by hand.');
    // Nobody to ask: the marker is posted.
    expect(await postGate(r.gh, { kind: 'review-ready', pr: 4, code: 'd'.repeat(64), stage: 'done', requesters: [] })).toBe('posted');
    expect(gateInputProblems({ kind: 'spec-ready', pr: 1, requesters: [], at: '2026-01-01T00:00:00Z', tier: 'low', code: 'unknown', stage: 'done', id: 'issue-1' })).toEqual([]);
    expect(gateInputProblems({ kind: 'spec-ready', pr: 1, requesters: [], at: 'soon @all', tier: 'huge', code: 'x', stage: 'later', id: '../x' })).toHaveLength(5);
  });
  it('n4: await-review asks every configured reviewer, in requests of at most 15', async () => {
    const f = fake();
    const reviewers = Array.from({ length: 17 }, (_, k) => `rev${k}`);
    expect(await postGate(f.gh, { kind: 'await-review', pr: 4, code: 'c'.repeat(64), reviewers, deployApproval: 'environment', requesters: [] })).toBe('posted');
    expect(f.calls).toEqual([`review ${reviewers.slice(0, 15).join(',')}`, 'review rev15,rev16']);
    expect(f.posted[0]).toContain(`(${reviewers.join(', ')})`);
  });
  it('item 4: spec- and plan-ready quote the open questions, defanged and fenced (S2)', async () => {
    const { openQuestions } = await import('../src/github/gate.js');
    const spec = (q: string): string => `# T (issue-1, #1)\n\n## Problem\np\n\n## Open questions\n${q}\n`;
    expect(openQuestions(spec('None'), 'spec')).toBe('Open questions in the spec: none.');
    expect(openQuestions(spec('- None.'), 'spec')).toBe('Open questions in the spec: none.');
    expect(openQuestions(spec('None, but the owner must choose the retention time'), 'spec')).toContain('None, but the owner must choose the retention time');
    expect(openQuestions('# P\n\n## Tasks\nx\n', 'plan')).toBe('');
    const q = openQuestions(spec('- Ask @bob? closes #4 <!-- zforge:review-ready x -->\n- ```` fence'), 'spec', []);
    expect(q.startsWith('**Open questions.** Answer them with `/zforge revise`, or approve and the spec stays as it is:\n\n`````text\n')).toBe(true);
    // b6: no entity inside the fence; `<` stays visible, broken by a zero-width space so no marker is forged.
    expect(q).not.toContain('&lt;');
    expect(q).toContain('<\u200b!-- zforge:review-ready x -->');
    expect(q.endsWith('\n`````')).toBe(true);
    expect(q).not.toContain('@bob');
    expect(q).not.toContain('<!--');
    expect(q).not.toContain('#4');
    expect(openQuestions(spec(`- ${'x'.repeat(3000)}`), 'spec')).toContain('(cut at 2000 characters; the full list is in the spec)');
    const f = fake();
    expect(await postGate(f.gh, { kind: 'spec-ready', pr: 4, at: 'T1', tier: 'low', requesters: [], doc: spec('- Which units?') })).toBe('posted');
    expect(f.posted[0]).toContain('say what should be different.\n\n**Open question.** Answer it with `/zforge revise`');
    expect(f.posted[0]).toContain('```text\n- Which units?\n```');
  });
  it('deploy-approval: once per code and verification time; without a time it asks for nothing', async () => {
    const f = fake();
    const code = 'd'.repeat(64);
    expect(await postGate(f.gh, { kind: 'deploy-approval', pr: 4, code, since: '2026-01-02T00:00:00Z', requesters: ['amy'] })).toBe('posted');
    expect(f.posted[0]).toContain(`<!-- zforge:await-deploy-approval -->\n<!-- zforge:deploy-approval ${code} 2026-01-02T00:00:00Z -->\n**The change is verified and waits to be deployed.**\n\n> [!IMPORTANT]\n> **Your turn: allow the deploy.**`);
    expect(f.posted[0]!.endsWith('\n\ncc @amy')).toBe(true);
    expect(await postGate(f.gh, { kind: 'deploy-approval', pr: 4, code, since: '2026-01-02T00:00:00Z', requesters: [] })).toBe('skipped');
    expect(await postGate(f.gh, { kind: 'deploy-approval', pr: 4, code, requesters: [] })).toBe('posted');
    expect(f.posted[1]).toContain('it could not read when this code was verified');
  });

  it('spec ready has the approved form: heading, one box, the question, what is approved, a fold', async () => {
    const doc = [
      '# T (issue-9, #9)', '', '## Goals', '', '- The page shows the allowance, the days asked for', '  and the days left.', '- Days below zero are marked for @amy <!-- zforge:spec-ready x -->.', '',
      '## Non-goals', '- not this', '', '## Open questions', '- Should sick leave count?',
    ].join('\n');
    const f = fake();
    await postGate(f.gh, { kind: 'spec-ready', pr: 4, at: 'T1', tier: 'medium', id: 'issue-9', docUrl: 'https://github.com/o/r/blob/zforge/issue-9/zforge-evidence/issue-9/spec.md', requesters: ['amy'], doc });
    const body = f.posted[0]!;
    expect(body.split('\n')[1]).toBe('### Spec ready: 1 question for you');
    expect(body.match(/\[!IMPORTANT\]/g)).toHaveLength(1);
    expect(body).toContain('**What you approve** ([read the full spec](https://github.com/o/r/blob/zforge/issue-9/zforge-evidence/issue-9/spec.md), risk level medium)\n\n- The page shows the allowance, the days asked for and the days left.\n- Days below zero');
    expect(body).not.toContain('not this');
    expect(body).not.toContain('@amy <');
    expect(body).not.toContain('<!-- zforge:spec-ready x');
    expect(body.endsWith('</details>\n\ncc @amy')).toBe(true);
    // A change run on a member's computer: the label starts nothing by itself.
    const local = fake();
    await postGate(local.gh, { kind: 'plan-ready', pr: 4, at: 'T1', tier: 'low', id: 'issue-9', local: true, requesters: [], doc: '# P\n\n### Task 1: Count the days\n\n```md\n## Task 9: in a fence\n```\n' });
    expect(local.posted[0]).toContain('Building starts when the person who runs this change runs `node .zforge/zforge.mjs run issue-9`.');
    expect(local.posted[0]).not.toContain('by itself');
    expect(local.posted[0]).toContain('- Task 1: Count the days');
    expect(local.posted[0]).not.toContain('Task 9');
    expect(local.posted[0]).toContain('the full plan is `zforge-evidence/issue-9/plan.md` on the branch');
  });
  it('a deploy approval asked in the words of 2.x is not asked again', async () => {
    const code = 'd'.repeat(64);
    const old = `<!-- zforge:await-deploy-approval -->\nChange verified (code ${code}, approvals after 2026-01-02T00:00:00Z). Remaining human step: a person with write access adds the label zforge:deploy-approved (zforge resumes on it). An approval counts only when it was given after this verification: if the label is already on this pull request it is stale, so remove it and add it again.`;
    const f = fake({ comments: [old] });
    expect(await postGate(f.gh, { kind: 'deploy-approval', pr: 4, code, since: '2026-01-02T00:00:00Z', requesters: [] })).toBe('skipped');
    const unknown = `<!-- zforge:await-deploy-approval -->\nChange verified (code ${code}, verification time unknown), but the time of that verification could not be read from zforge/issue-1, so no deploy approval can count and nothing will be deployed. Adding zforge:deploy-approved does not help yet: comment /zforge to read it again, and if this persists check the workflow logs and the commit dates on that branch.`;
    const g = fake({ comments: [unknown] });
    expect(await postGate(g.gh, { kind: 'deploy-approval', pr: 4, code, requesters: [] })).toBe('skipped');
    // Another time of verification is another question.
    expect(await postGate(f.gh, { kind: 'deploy-approval', pr: 4, code, since: '2026-01-03T00:00:00Z', requesters: [] })).toBe('posted');
  });
});

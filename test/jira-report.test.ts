import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { isNotFound, WORKFLOW_BOT, type HeadPr, type IssueComment } from '../src/github/client.js';
import { JiraError, type JiraClient, type JiraComment } from '../src/jira/client.js';
import { gatherState, linkTitle, markerLines, noticesFor, NOTICES_PER_REPORT, pickPr, reconcile, type ReportGithub, type ReportState } from '../src/jira/report.js';
import { jiraCheck, jiraReport, serverUrl } from '../src/cli/jira.js';
import { jiraEnvProblem } from '../src/jira/ticket.js';
import type { ZforgeConfig } from '../src/config/schema.js';

const adf = (text: string) => ({ type: 'doc', content: text.split('\n').map((l) => ({ type: 'paragraph', content: l === '' ? [] : [{ type: 'text', text: l }] })) });

/** An in-memory Jira: comments, posted texts and remote links. */
function memJira(o: { comments?: JiraComment[]; failPost?: boolean; myself?: () => Promise<{ accountId: string; displayName: string }> } = {}) {
  const comments: JiraComment[] = [...(o.comments ?? [])];
  const posted: string[] = [];
  const links: { url: string; title: string }[] = [];
  const j: JiraClient = {
    issue: async () => { throw new Error('not used'); },
    comments: async () => comments,
    allComments: async () => comments,
    children: async () => [],
    addComment: async (_k, text) => {
      if (o.failPost) throw new JiraError('unreachable', 'Jira could not be reached');
      posted.push(text);
      comments.push({ id: String(comments.length + 1), author: { accountId: 'me', displayName: 'F' }, body: adf(text), created: '' });
    },
    addRemoteLink: async (_k, url, title) => void links.push({ url, title }),
    myself: o.myself ?? (async () => ({ accountId: 'me', displayName: 'F' })),
  };
  return { j, posted, links };
}

const base: ReportState = {
  key: 'ABC-12', repo: 'o/r', server: 'https://github.com', runId: '99',
  pr: { number: 5, open: true, merged: false }, branchExists: true, delivered: false, markers: [], deployedCommit: null, runFailed: false, deployNext: false, job: 'run',
};
const firsts = (s: Partial<ReportState>) => noticesFor({ ...base, ...s }).map((n) => n.first);

describe('jira report: notices from state', () => {
  it('says when a change no longer fits the short road, and when it was accepted as built', () => {
    const code = 'a'.repeat(64);
    const f = firsts({ markers: [`<!-- zforge:road-stop ${code} size -->`, `<!-- zforge:road-accepted ${code} -->`] });
    expect(f).toEqual([
      'Zforge: the change no longer fits the short road on pull request #5 (aaaaaaaaaaaa): it is larger than a small change.',
      'Zforge: the change was accepted as built on pull request #5 (aaaaaaaaaaaa).',
    ]);
    const c = (body: string) => ({ login: WORKFLOW_BOT, at: '2026-12-19T10:00:00Z', body });
    expect(markerLines([c(`<!-- zforge:road-stop ${code} no-label -->\nx`)], {})).toEqual([`<!-- zforge:road-stop ${code} no-label -->`]);
    expect(markerLines([c('<!-- zforge:await-review extra -->')], {})).toEqual([]);
  });

  it('the same code stopped for another reason is news: the reason is in the first line', () => {
    const code = 'a'.repeat(64);
    const f = firsts({ markers: [`<!-- zforge:road-stop ${code} size -->`, `<!-- zforge:road-stop ${code} no-label -->`, `<!-- zforge:road-stop ${code} newer-word -->`] });
    expect(f).toEqual([
      'Zforge: the change no longer fits the short road on pull request #5 (aaaaaaaaaaaa): it is larger than a small change.',
      'Zforge: the change no longer fits the short road on pull request #5 (aaaaaaaaaaaa): the label zforge:small was taken off.',
      'Zforge: the change no longer fits the short road on pull request #5 (aaaaaaaaaaaa).',
    ]);
  });

  it('the proof rule: no PR, no branch and no delivered stop means no notice at all', () => {
    expect(noticesFor({ ...base, pr: null, branchExists: false, runFailed: true, markers: ['<!-- zforge:spec-ready 2026-12-19T10:00:00Z -->'] })).toEqual([]);
    expect(firsts({ pr: null, branchExists: false, delivered: true })).toEqual(['Zforge: ticket ABC-12 was already delivered; the dispatch did not run it again.']);
  });

  it('each gate marker becomes one notice, with its discriminator in the first line; repeats collapse', () => {
    const f = firsts({ markers: ['<!-- zforge:spec-ready 2026-12-19T10:00:00Z -->', '<!-- zforge:spec-ready 2026-12-19T10:00:00Z -->', '<!-- zforge:plan-ready 2026-12-19T11:00:00Z -->', `<!-- zforge:review-ready ${'a'.repeat(64)} -->`, '<!-- zforge:await-review -->', `<!-- zforge:ticket-changed ${'0123456789abcdef'.repeat(4)} -->`] });
    expect(f).toEqual([
      'Zforge: spec ready for approval on pull request #5 (2026-12-19T10:00:00Z).',
      'Zforge: plan ready for approval on pull request #5 (2026-12-19T11:00:00Z).',
      `Zforge: change verified and ready for review on pull request #5 (${'a'.repeat(12)}).`,
      "Zforge: waiting for a reviewer's approval on pull request #5.",
      'Zforge: ticket changed after the spec was drafted on pull request #5 (0123456789ab).',
    ]);
    for (const x of f) expect(x).toMatch(/^Zforge:/);
  });

  it('deploy next, deployed and a failed run; bodies carry the PR and run links only', () => {
    const n = noticesFor({ ...base, deployNext: true, deployedCommit: 'b'.repeat(40), runFailed: true });
    expect(n.map((x) => x.first)).toEqual(['Zforge: deploy job started on pull request #5 (run 99).', `Zforge: deployed on pull request #5 (${'b'.repeat(12)}).`, 'Zforge: a run failed (run 99).']);
    expect(n[0]!.body).toContain('Pull request: https://github.com/o/r/pull/5\nRun: https://github.com/o/r/actions/runs/99');
    expect(firsts({ runFailed: true, job: 'deploy' })).toEqual(['Zforge: the deploy job failed or its approval was refused (run 99).']);
    expect(noticesFor({ ...base, pr: null, runFailed: true })[0]!.body).toContain('a person starts the run again');
  });

  it('a run stopped by the usage limit is not reported as failed', () => {
    const n = noticesFor({ ...base, runFailed: true, limited: true });
    expect(n.map((x) => x.first)).toEqual(['Zforge: the usage limit was reached (run 99).']);
    expect(n[0]!.body).toContain('The limit is what stopped it, not this change. After the limit resets, a person comments /zforge on the pull request.');
    expect(firsts({ runFailed: true, job: 'deploy', limited: true })).toEqual(['Zforge: the usage limit was reached (run 99).']);
    expect(firsts({ runFailed: false, limited: true })).toEqual([]);
  });

  it('markers count only from the workflow bot, exact lines only', () => {
    const c = (login: string, body: string): IssueComment => ({ login, at: '', body });
    expect(markerLines([
      c(WORKFLOW_BOT, 'Spec ready\n<!-- zforge:spec-ready 2026-12-19T10:00:00Z -->'),
      c('mallory', '<!-- zforge:review-ready x -->'),
      c(WORKFLOW_BOT, 'text <!-- zforge:plan-ready 2026-12-19T11:00:00Z -->'),
      c(WORKFLOW_BOT, '<!-- zforge:unknown-thing -->'),
      c(WORKFLOW_BOT, '<!-- zforge:spec-ready has space -->'),
      // forged values: only what the trusted gate could have written counts
      c(WORKFLOW_BOT, '<!-- zforge:spec-ready visit.evil.example -->\n<!-- zforge:review-ready ' + 'a'.repeat(40) + ' -->\n<!-- zforge:await-review x -->\n<!-- zforge:ticket-changed unknown -->'),
      c(WORKFLOW_BOT, '<!-- zforge:review-ready unknown -->\n<!-- zforge:await-deploy-approval -->'),
    ], {})).toEqual(['<!-- zforge:spec-ready 2026-12-19T10:00:00Z -->', '<!-- zforge:review-ready unknown -->', '<!-- zforge:await-deploy-approval -->']);
  });

  it('the PR followed is this repository\'s open one, else its newest', () => {
    const p = (number: number, state: string, headRepo = 'o/r', merged = false): HeadPr => ({ number, state, merged, headRepo });
    expect(pickPr([p(3, 'closed'), p(7, 'open'), p(9, 'open', 'fork/r')], 'o/r')).toEqual({ number: 7, open: true, merged: false });
    expect(pickPr([p(3, 'closed', 'o/r', true), p(4, 'closed')], 'O/R')).toEqual({ number: 4, open: false, merged: false });
    expect(pickPr([p(9, 'open', 'fork/r')], 'o/r')).toBeNull();
  });

  it('the link title is fixed text, never the PR title', () => {
    expect(linkTitle('o/r', 5)).toBe('Pull request #5 (o/r)');
  });
});

describe('jira report: reading GitHub', () => {
  const gh = (o: Partial<{ prs: HeadPr[]; comments: IssueComment[]; branch: boolean; deploy: string | null }> = {}): ReportGithub & { files: string[] } => {
    const files: string[] = [];
    return {
      files,
      pullsByHead: async () => o.prs ?? [{ number: 5, state: 'open', merged: false, headRepo: 'o/r' }],
      issueComments: async () => o.comments ?? [],
      branchExists: async () => o.branch ?? true,
      fileOnBranch: async (_b, p) => (files.push(p), o.deploy ?? null),
    };
  };
  const opts = { key: 'ABC-12', repo: 'o/r', server: 'https://github.com', runId: '1', delivered: false, runFailed: false, deployNext: false, job: 'run' as const };

  it('reads the usage limit marker of this run, from the workflow bot only', async () => {
    const at = (login: string, body: string) => gatherState(gh({ comments: [{ login, at: '', body }] }), opts, {});
    expect((await at(WORKFLOW_BOT, '<!-- zforge:usage-limit 1 -->\nZforge paused')).limited).toBe(true);
    expect((await at(WORKFLOW_BOT, '<!-- zforge:usage-limit 2 -->\nZforge paused')).limited).toBe(false);
    expect((await at(WORKFLOW_BOT, 'see <!-- zforge:usage-limit 1 -->')).limited).toBe(false);
    expect((await at('mallory', '<!-- zforge:usage-limit 1 -->')).limited).toBe(false);
  });

  it('reads a successful deploy.json only; anything else is no deploy', async () => {
    const sha = 'c'.repeat(40);
    const g = gh({ deploy: JSON.stringify({ success: true, commit: sha }) });
    expect((await gatherState(g, opts, {})).deployedCommit).toBe(sha);
    expect(g.files).toEqual(['zforge-evidence/ABC-12/deploy.json']);
    for (const d of [JSON.stringify({ success: false, commit: sha }), JSON.stringify({ success: true, commit: 'HEAD' }), 'not json', null]) {
      expect((await gatherState(gh({ deploy: d }), opts, {})).deployedCommit).toBeNull();
    }
    const nb = gh({ branch: false, deploy: JSON.stringify({ success: true, commit: sha }) });
    expect((await gatherState(nb, opts, {})).deployedCommit).toBeNull();
    expect(nb.files).toEqual([]);
  });

  it('GhCliClient: branchExists and fileOnBranch read 404 bodies as absent and throw on other failures', async () => {
    const { GhCliClient } = await import('../src/github/client.js');
    const calls: string[][] = [];
    const answer = (stdout: string, exitCode: number) => new GhCliClient(async (_c, a) => (calls.push(a), { stdout, exitCode }), 'o/r');
    expect(await answer('zforge/ABC-12\n', 0).branchExists('zforge/ABC-12')).toBe(true);
    expect(calls[0]).toContain('repos/o/r/branches/zforge%2FABC-12');
    expect(await answer('{"message":"Branch not found","status":"404"}', 1).branchExists('zforge/ABC-12')).toBe(false);
    await expect(answer('{"message":"Bad credentials","status":"401"}', 1).branchExists('zforge/ABC-12')).rejects.toThrow();
    await expect(answer('', 1).branchExists('zforge/ABC-12')).rejects.toThrow();
    expect(await answer('{"success":true}', 0).fileOnBranch('zforge/ABC-12', 'zforge-evidence/ABC-12/deploy.json')).toBe('{"success":true}');
    expect(calls.at(-1)!.join(' ')).toContain('contents/zforge-evidence/ABC-12/deploy.json?ref=zforge%2FABC-12');
    expect(await answer('{"message":"Not Found","status":"404"}', 1).fileOnBranch('zforge/ABC-12', 'zforge-evidence/ABC-12/deploy.json')).toBeNull();
    await expect(answer('{"message":"Server Error","status":"500"}', 1).fileOnBranch('zforge/ABC-12', 'x.json')).rejects.toThrow();
    await expect(answer('', 0).fileOnBranch('zforge/ABC-12', '../x')).rejects.toThrow();
  });

  it('REST 404 bodies are told apart from other failures', () => {
    expect(isNotFound('{"message":"Branch not found","status":"404"}')).toBe(true);
    expect(isNotFound('{"message":"Bad credentials","status":"401"}')).toBe(false);
    expect(isNotFound('HTTP 404 Not Found')).toBe(false);
    expect(isNotFound('null')).toBe(false);
  });
});

describe('jira report: reconcile', () => {
  const notices = noticesFor({ ...base, markers: ['<!-- zforge:spec-ready 2026-12-19T10:00:00Z -->'], runFailed: true });

  it('posts the missing notices and the link; a second call posts nothing', async () => {
    const m = memJira();
    expect(await reconcile(m.j, 'ABC-12', notices, { url: 'u', title: 't' }, () => undefined)).toBe(2);
    expect(await reconcile(m.j, 'ABC-12', notices, null, () => undefined)).toBe(0);
    expect(m.posted).toHaveLength(2);
    expect(m.links).toEqual([{ url: 'u', title: 't' }]);
  });

  it('a notice by someone else with the same first line does not count as posted', async () => {
    const m = memJira({ comments: [{ id: '1', author: { accountId: 'mallory', displayName: 'M' }, body: adf(notices[0]!.first), created: '' }] });
    expect(await reconcile(m.j, 'ABC-12', notices, null, () => undefined)).toBe(2);
  });

  it('posts at most NOTICES_PER_REPORT notices per report and warns about the rest', async () => {
    const many = Array.from({ length: 13 }, (_, i) => ({ first: `Zforge: n${i}`, body: `Zforge: n${i}` }));
    const m = memJira();
    const w: string[] = [];
    expect(await reconcile(m.j, 'ABC-12', many, null, (x) => w.push(x))).toBe(NOTICES_PER_REPORT);
    expect(w.join('')).toContain('13 notices are due');
    expect(await reconcile(m.j, 'ABC-12', many, null, () => undefined)).toBe(3);
  });

  it('this run\'s facts are posted first when more notices are due than one report posts', async () => {
    const markers = Array.from({ length: 12 }, (_, i) => `<!-- zforge:review-ready ${String(i).padStart(2, '0').repeat(32)} -->`);
    const n = noticesFor({ ...base, markers, runFailed: true });
    const m = memJira();
    await reconcile(m.j, 'ABC-12', n, null, () => undefined);
    expect(m.posted[0]!.startsWith('Zforge: a run failed (run 99).')).toBe(true);
    expect(m.posted).toHaveLength(NOTICES_PER_REPORT);
  });

  it('a failed post is a warning, never a throw', async () => {
    const m = memJira({ failPost: true });
    const w: string[] = [];
    expect(await reconcile(m.j, 'ABC-12', notices, null, (x) => w.push(x))).toBe(0);
    expect(w).toHaveLength(2);
  });
});

describe('zforge jira report and jira check (CLI)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jira-report-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = join(dir, 'zforge.yaml');
  const valid = readFileSync('test/fixtures/zforge.valid.yaml', 'utf8');
  writeFileSync(cfg, `${valid}\njira:\n  projectKey: ABC\n  tickets: true\n  email: f@acme.example\n  site: acme.atlassian.net\n`);
  const off = join(dir, 'off.yaml');
  writeFileSync(off, valid);
  const ghOk: ReportGithub = {
    pullsByHead: async () => [{ number: 5, state: 'open', merged: false, headRepo: 'o/r' }],
    issueComments: async () => [{ login: WORKFLOW_BOT, at: '', body: '<!-- zforge:spec-ready 2026-12-19T10:00:00Z -->' }],
    branchExists: async () => true,
    fileOnBranch: async () => null,
  };
  const quiet = async <T>(f: () => Promise<T>): Promise<{ r: T; err: string; out: string }> => {
    const e = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const o = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const r = await f();
      return { r, err: e.mock.calls.map((c) => String(c[0])).join(''), out: o.mock.calls.map((c) => String(c[0])).join('') };
    } finally {
      e.mockRestore();
      o.mockRestore();
    }
  };
  const args = (over: string[] = []) => ['--change', 'ABC-12', '--repo', 'o/r', '--run-id', '99', '--job', 'run', '--outcome', 'success', '--stage', 'spec-ready', '--jira-stop', '', '--config', cfg, ...over];

  it('reports from GitHub state with the trusted config, and links the PR with a fixed title', async () => {
    const m = memJira();
    const { r } = await quiet(() => jiraReport(args(), { makeJira: () => m.j, makeGithub: () => ghOk, env: { JIRA_API_TOKEN: 't', GITHUB_SERVER_URL: 'https://github.com' } }));
    expect(r).toBe(0);
    expect(m.posted.map((p) => p.split('\n')[0])).toEqual(['Zforge: spec ready for approval on pull request #5 (2026-12-19T10:00:00Z).']);
    expect(m.links).toEqual([{ url: 'https://github.com/o/r/pull/5', title: 'Pull request #5 (o/r)' }]);
  });

  it('the run job ending at deploy says the deploy job started; the deploy job does not', async () => {
    const m = memJira();
    await quiet(() => jiraReport(args(['--stage', 'deploy']), { makeJira: () => m.j, makeGithub: () => ghOk, env: { JIRA_API_TOKEN: 't' } }));
    expect(m.posted.some((p) => p.startsWith('Zforge: deploy job started'))).toBe(true);
    const d = memJira();
    await quiet(() => jiraReport(args(['--stage', 'deploy', '--job', 'deploy']), { makeJira: () => d.j, makeGithub: () => ghOk, env: { JIRA_API_TOKEN: 't' } }));
    expect(d.posted.some((p) => p.startsWith('Zforge: deploy job started'))).toBe(false);
    const f = memJira();
    await quiet(() => jiraReport(args(['--job', 'deploy', '--outcome', 'failure']), { makeJira: () => f.j, makeGithub: () => ghOk, env: { JIRA_API_TOKEN: 't' } }));
    expect(f.posted.some((p) => p.startsWith('Zforge: the deploy job failed or its approval was refused (run 99).'))).toBe(true);
  });

  it('says no deploy job started when deploy-check skipped it (--deploy-ask no)', async () => {
    for (const [ask, said] of [['no', false], ['yes', true], ['', true]] as const) {
      const m = memJira();
      await quiet(() => jiraReport(args(['--stage', 'deploy', '--deploy-ask', ask]), { makeJira: () => m.j, makeGithub: () => ghOk, env: { JIRA_API_TOKEN: 't' } }));
      expect(m.posted.some((p) => p.startsWith('Zforge: deploy job started')), ask).toBe(said);
    }
  });

  it('a key of another project, Jira off, or no token: nothing is written and the job does not fail', async () => {
    for (const [a, env] of [[args(['--change', 'XYZ-1']), { JIRA_API_TOKEN: 't' }], [args(['--config', off]), { JIRA_API_TOKEN: 't' }], [args(), {}]] as const) {
      const m = memJira();
      const { r } = await quiet(() => jiraReport([...a], { makeJira: () => m.j, makeGithub: () => ghOk, env }));
      expect(r).toBe(0);
      expect(m.posted).toEqual([]);
    }
  });

  it('a GitHub or Jira failure is a warning, exit 0', async () => {
    const m = memJira({ myself: async () => { throw new JiraError('refused', 'Jira token refused or expired'); } });
    const bad: ReportGithub = { ...ghOk, pullsByHead: async () => { throw new Error('gh failed'); } };
    const a = await quiet(() => jiraReport(args(), { makeJira: () => m.j, makeGithub: () => bad, env: { JIRA_API_TOKEN: 't' } }));
    expect(a.r).toBe(0);
    expect(a.err).toContain('::warning::the report on ABC-12 could not be made: gh failed');
    const b = await quiet(() => jiraReport(args(), { makeJira: () => m.j, makeGithub: () => ghOk, env: { JIRA_API_TOKEN: 't' } }));
    expect(b.r).toBe(0);
    expect(b.err).toContain('::warning::');
  });

  it('refuses bad flags', async () => {
    for (const a of [args(['--run-id', '9x']), args(['--job', 'other']), args(['--outcome', 'odd']), args(['--jira-stop', 'other']), args(['--repo', 'bad'])]) {
      await expect(jiraReport(a, { env: {} })).rejects.toThrow();
    }
  });

  it('jira check: works, refused fails, empty token fails, outage warns, off does nothing', async () => {
    const run = (env: NodeJS.ProcessEnv, myself?: () => Promise<{ accountId: string; displayName: string }>, c = cfg) =>
      quiet(() => jiraCheck(['--config', c], { makeJira: () => memJira({ myself }).j, env }));
    expect((await run({ JIRA_API_TOKEN: 't' })).r).toBe(0);
    const refused = await run({ JIRA_API_TOKEN: 't' }, async () => { throw new JiraError('refused', 'x'); });
    expect(refused.r).toBe(1);
    expect(refused.err).toContain('Jira token refused or expired');
    const empty = await run({ JIRA_API_TOKEN: '' });
    expect(empty.r).toBe(1);
    expect(empty.err).toContain('JIRA_API_TOKEN secret is empty');
    const down = await run({ JIRA_API_TOKEN: 't' }, async () => { throw new JiraError('unreachable', 'down'); });
    expect(down.r).toBe(0);
    expect(down.err).toContain('::warning::');
    expect((await run({}, undefined, off)).r).toBe(0);
  });

  it('without jira.email, the e-mail comes from JIRA_EMAIL; with neither, jira check fails', async () => {
    const noMail = join(dir, 'nomail.yaml');
    writeFileSync(noMail, `${valid}\njira:\n  projectKey: ABC\n  tickets: true\n  site: acme.atlassian.net\n`);
    const seen: string[] = [];
    const mk = (o: { email: string }) => (seen.push(o.email), memJira().j);
    const ok = await quiet(() => jiraCheck(['--config', noMail], { makeJira: mk, env: { JIRA_API_TOKEN: 't', JIRA_EMAIL: 'f@acme.example' } }));
    expect(ok.r).toBe(0);
    expect(seen).toEqual(['f@acme.example']);
    await quiet(() => jiraCheck(['--config', noMail], { makeJira: mk, env: { JIRA_API_TOKEN: 't', JIRA_EMAIL: ' f@acme.example\n' } }));
    expect(seen).toEqual(['f@acme.example', 'f@acme.example']);
    expect((await quiet(() => jiraCheck(['--config', noMail], { makeJira: mk, env: { JIRA_API_TOKEN: 't', JIRA_EMAIL: 'not an e-mail' } }))).r).toBe(1);
    const none = await quiet(() => jiraCheck(['--config', noMail], { makeJira: mk, env: { JIRA_API_TOKEN: 't' } }));
    expect(none.r).toBe(1);
    expect(none.err).toContain('JIRA_EMAIL secret');
  });

  it('jiraEnvProblem names the part that is wrong, never the value', () => {
    const cfg = { jira: { projectKey: 'ABC', tickets: true, site: 'acme.atlassian.net' } } as unknown as ZforgeConfig;
    const withMail = { jira: { projectKey: 'ABC', tickets: true, site: 'acme.atlassian.net', email: 'f@acme.example' } } as unknown as ZforgeConfig;
    expect(jiraEnvProblem(cfg, { JIRA_EMAIL: 'f@acme.example' })).toBe('the JIRA_API_TOKEN secret is empty or missing');
    expect(jiraEnvProblem(cfg, { JIRA_API_TOKEN: 't' })).toContain('JIRA_EMAIL secret is empty or missing');
    const named = jiraEnvProblem(cfg, { JIRA_API_TOKEN: 't', JIRA_EMAIL: 'Secretname <x@acme.example>' });
    expect(named).toContain('it has spaces, it has quotes or angle brackets');
    expect(named).not.toContain('Secretname');
    expect(named).not.toContain('acme');
    expect(jiraEnvProblem(cfg, { JIRA_API_TOKEN: 't', JIRA_EMAIL: 'nobody' })).toContain('it has no @');
    expect(jiraEnvProblem(cfg, { JIRA_API_TOKEN: 't', JIRA_EMAIL: 'a@b@c.d' })).toContain('more than one @');
    expect(jiraEnvProblem(cfg, { JIRA_API_TOKEN: 't', JIRA_EMAIL: 'a@localhost' })).toContain('no dot after the @');
    expect(jiraEnvProblem(withMail, {})).toBe('the JIRA_API_TOKEN secret is empty or missing');
    expect(jiraEnvProblem({} as ZforgeConfig, {})).toBe('jira.tickets is not on');
  });

  it('the server URL is a plain https origin or github.com', () => {
    expect(serverUrl({ GITHUB_SERVER_URL: 'https://ghe.acme.example' })).toBe('https://ghe.acme.example');
    expect(serverUrl({ GITHUB_SERVER_URL: 'https://x.example/path?q' })).toBe('https://github.com');
    expect(serverUrl({})).toBe('https://github.com');
  });
});

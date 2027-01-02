import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { onTerminal, type FullRunner } from '../src/cli/runner.js';
import { parseConfig } from '../src/config/load.js';
import type { ZforgeConfig } from '../src/config/schema.js';
import { look, make, ReviewersRefused, type OnTerminal } from '../src/member/github-setup.js';
import type { Project } from '../src/member/project.js';
import { tempFolder } from '../src/member/temp.js';

const P: Project = { root: '/nowhere', repo: 'o/r', defaultBranch: 'main', sha: 'a'.repeat(40) };

const config = (o: { approval?: 'environment' | 'label'; reviewers?: string[]; secrets?: string[]; agents?: boolean; gates?: string; extra?: string } = {}): ZforgeConfig =>
  parseConfig(`client: acme
${o.agents === false ? 'agents: []\nlocalHarnesses: [claude-code]' : 'agents:\n  - harness: claude-code\n    auth: anthropic-key'}
stack:
  language: ts
  testCommand: npm test
codeHost:
  kind: github
  defaultBranch: main
deploy:
  adapter: command
  command: node deploy.mjs
  environment: production
  approval: ${o.approval ?? 'environment'}
  secrets: [${(o.secrets ?? []).join(', ')}]
reviewers: [${(o.reviewers ?? ['alice', 'bob']).join(', ')}]
aiReview:
  enabled: false
${o.gates ?? ''}${o.extra ?? ''}`, 'zforge.yaml');

interface State {
  labels: Set<string>;
  secrets: Set<string>;
  orgSecrets: Set<string>;
  envSecrets: Map<string, Set<string>>;
  /** Environment name and whether it has reviewers. */
  environments: Map<string, boolean>;
  /** Environment name and the only branches that may use it; none: every branch. */
  branches: Map<string, string[]>;
  actions: boolean;
  rules: { name: string; rules: { type: string; parameters?: Record<string, unknown> }[] }[];
  classic?: Record<string, unknown>;
  writers: string[];
  admin: boolean;
  organisation: boolean;
  /** Logins that are not a person. */
  notPeople: string[];
  /** Members of `org/team`; a team that is not here cannot be read. */
  teams: Record<string, (string | null)[]>;
}
interface Call { method: string; path: string; body?: unknown }
type Answer = { status: number; message: string; errors?: unknown[] };

/** A gh that keeps state. `fail` answers a `METHOD path` first; a function may change the state and answer nothing. */
function hub(start: Partial<State> = {}, fail: [RegExp, Answer | (() => Answer | undefined)][] = []) {
  const s: State = {
    labels: new Set(), secrets: new Set(), orgSecrets: new Set(), envSecrets: new Map(), environments: new Map(), branches: new Map(),
    actions: false, rules: [], writers: ['alice', 'bob'], admin: true, organisation: false, notPeople: [], teams: {}, ...start,
  };
  const calls: Call[] = [];
  const ok = (body: unknown) => ({ stdout: JSON.stringify(body), stderr: '', exitCode: 0 });
  const no = (a: Answer) => ({ stdout: JSON.stringify({ message: a.message, status: String(a.status), ...(a.errors === undefined ? {} : { errors: a.errors }) }), stderr: `gh: ${a.message} (HTTP ${a.status})`, exitCode: 1 });
  const missing = no({ status: 404, message: 'Not Found' });
  const names = (set: Set<string>) => ok([{ total_count: set.size, secrets: [...set].map((name) => ({ name })) }]);

  const run: FullRunner = async (cmd, args) => {
    if (cmd !== 'gh' || args[0] !== 'api') throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
    const rest = args.slice(1);
    const method = rest[0] === '-X' ? rest.splice(0, 2)[1]! : 'GET';
    const url = rest.shift()!;
    const input = rest.indexOf('--input');
    const body = input < 0 ? undefined : JSON.parse(readFileSync(rest[input + 1]!, 'utf8')) as Record<string, unknown>;
    calls.push({ method, path: url, ...(body === undefined ? {} : { body }) });
    const path = url.replace(/^repos\/o\/r\/?/, '').replace(/\?.*$/, '');
    for (const [re, a] of fail) {
      if (!re.test(`${method} ${path}`)) continue;
      const answer = typeof a === 'function' ? a() : a;
      if (answer !== undefined) return no(answer);
    }
    let m: RegExpExecArray | null;
    if (url.startsWith('users/')) return ok({ id: url === 'users/alice' ? 11 : 12, type: s.notPeople.includes(url.slice(6)) ? 'Organization' : 'User' });
    const paged = rest.includes('--paginate') && rest.includes('--slurp');
    if ((m = /^orgs\/([^/]+)\/teams\/([^/]+)\/members\?/.exec(url)) !== null) {
      const team = s.teams[`${m[1]}/${m[2]}`];
      return team === undefined ? missing : ok([team.map((login) => (login === null ? null : { login, type: s.notPeople.includes(login) ? 'Bot' : 'User' }))]);
    }
    if (method === 'PUT' && path === 'actions/permissions/workflow') {
      s.actions = (body as { can_approve_pull_request_reviews: boolean }).can_approve_pull_request_reviews;
      return ok({});
    }
    if (method === 'PUT' && (m = /^environments\/([^/]+)$/.exec(path)) !== null) {
      s.environments.set(decodeURIComponent(m[1]!), ((body as { reviewers?: unknown[] }).reviewers?.length ?? 0) > 0);
      return ok({ name: m[1] });
    }
    if (method === 'POST' && (m = /^environments\/([^/]+)\/deployment-branch-policies$/.exec(path)) !== null) {
      s.branches.set(m[1]!, [...(s.branches.get(m[1]!) ?? []), (body as { name: string }).name]);
      return ok(body);
    }
    if (method === 'POST' && path === 'labels') {
      s.labels.add((body as { name: string }).name);
      return ok(body);
    }
    if (method === 'POST' && path === 'rulesets') {
      s.rules.push(body as State['rules'][number]);
      return ok({ id: 1 });
    }
    if (method !== 'GET') return no({ status: 500, message: `unexpected ${method} ${path}` });
    if (path === '') return ok({ default_branch: 'main', owner: { type: s.organisation ? 'Organization' : 'User' }, permissions: { admin: s.admin } });
    if (path === 'actions/secrets') return s.admin ? names(s.secrets) : missing;
    if (path === 'actions/organization-secrets') return s.admin ? names(s.orgSecrets) : missing;
    if ((m = /^environments\/([^/]+)\/secrets$/.exec(path)) !== null) return s.admin ? names(s.envSecrets.get(m[1]!) ?? new Set()) : missing;
    if ((m = /^labels\/(.+)$/.exec(path)) !== null) {
      const name = [...s.labels].find((l) => l.toLowerCase() === decodeURIComponent(m![1]!).toLowerCase());
      return name === undefined ? missing : ok({ name });
    }
    if ((m = /^environments\/([^/]+)\/deployment-branch-policies$/.exec(path)) !== null) {
      const names = s.branches.get(m[1]!) ?? [];
      return ok({ total_count: names.length, branch_policies: names.map((name) => ({ name })) });
    }
    if ((m = /^environments\/([^/]+)$/.exec(path)) !== null) {
      const reviewed = s.environments.get(decodeURIComponent(m[1]!));
      const policy = s.branches.has(m[1]!) ? { protected_branches: false, custom_branch_policies: true } : null;
      return reviewed === undefined ? missing : ok({ protection_rules: reviewed ? [{ type: 'required_reviewers', reviewers: [{ type: 'User' }] }] : [], deployment_branch_policy: policy });
    }
    if (path === 'actions/permissions/workflow') return s.admin ? ok({ default_workflow_permissions: 'read', can_approve_pull_request_reviews: s.actions }) : no({ status: 403, message: 'Must have admin rights' });
    if (path === 'branches/main/protection') return !s.admin ? missing : s.classic === undefined ? no({ status: 404, message: 'Branch not protected' }) : ok(s.classic);
    if (path === 'rules/branches/main') return ok([s.rules.flatMap((r) => r.rules)]);
    if (path === 'rulesets') return ok([s.rules.map((r) => ({ name: r.name }))]);
    if (path === 'collaborators') {
      const pages = [...s.writers.map((login) => [{ login, type: 'User', permissions: { push: true } }]), [{ login: 'reader', type: 'User', permissions: { push: false } }, { login: 'ci[bot]', type: 'Bot', permissions: { push: true } }]];
      return ok(paged ? pages : pages[0]);
    }
    return missing;
  };
  const asked: { file: string; args: string[]; env: Record<string, string | undefined> }[] = [];
  const terminal: OnTerminal = async (file, args, env) => {
    asked.push({ file, args, env });
    const at = args.indexOf('--env');
    if (at < 0) s.secrets.add(args[2]!);
    else s.envSecrets.set(args[at + 1]!, new Set([...(s.envSecrets.get(args[at + 1]!) ?? []), args[2]!]));
    return 0;
  };
  const writes = (): Call[] => calls.filter((c) => c.method !== 'GET');
  return { s, run, terminal, calls, writes, asked };
}

const LABELS = ['zforge', 'zforge:spec-approved', 'zforge:plan-approved'];
const whats = (l: { what: string }[]): string[] => l.map((c) => c.what);

describe('zforge setup on GitHub: a new repository', () => {
  it('lists what is missing, only with GET, makes it, and the second look finds nothing', async () => {
    const h = hub();
    const first = await look(P, config(), h.run, { rule: true });
    expect(h.writes()).toEqual([]);
    expect(first).toMatchObject({ admin: true, differs: [], unknown: [] });
    expect(first.changes.map((c) => c.kind)).toEqual(['environment', 'label', 'label', 'label', 'actions', 'rule', 'secret']);
    expect(whats(first.changes)).toEqual([
      'environment production, which asks alice, bob to approve each deploy',
      ...LABELS.map((l) => `label ${l}`),
      'let GitHub Actions create and approve pull requests',
      'rule "zforge: protect main": one other person must approve each pull request; new commits need a new approval; no force push or deletion (2 people can write). A deploy adds a commit, so approve again before you merge',
      'secret ANTHROPIC_API_KEY (gh asks you for its value)',
    ]);

    const done = await make(first.changes, h.run, h.terminal);
    expect(done.failed).toBeUndefined();
    expect(done.made).toHaveLength(7);
    expect(done.noSecret).toEqual([]);
    expect(done.notes).toEqual(['secret ANTHROPIC_API_KEY is set. GitHub shows only names: if the value was empty or wrong, set it again with: gh secret set ANTHROPIC_API_KEY --repo o/r']);
    expect(h.writes()).toEqual([
      { method: 'PUT', path: 'repos/o/r/environments/production', body: { reviewers: [{ type: 'User', id: 11 }, { type: 'User', id: 12 }] } },
      ...LABELS.map((name) => ({ method: 'POST', path: 'repos/o/r/labels', body: expect.objectContaining({ name, color: expect.stringMatching(/^[0-9a-f]{6}$/) }) })),
      { method: 'PUT', path: 'repos/o/r/actions/permissions/workflow', body: { can_approve_pull_request_reviews: true } },
      {
        method: 'POST', path: 'repos/o/r/rulesets', body: {
          name: 'zforge: protect main', target: 'branch', enforcement: 'active',
          conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
          rules: [
            { type: 'deletion' }, { type: 'non_fast_forward' },
            { type: 'pull_request', parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true, require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: false } },
          ],
        },
      },
    ]);
    expect(h.asked).toEqual([{ file: 'gh', args: ['secret', 'set', 'ANTHROPIC_API_KEY', '--repo', 'o/r'], env: { GH_PROMPT_DISABLED: undefined } }]);
    expect(Object.keys(h.asked[0]!.env)).toEqual(['GH_PROMPT_DISABLED']);

    const before = h.writes().length;
    expect(await look(P, config(), h.run, { rule: true })).toEqual({ changes: [], differs: [], unknown: [], unreadSecrets: [], admin: true });
    expect(h.writes()).toHaveLength(before);
  });

  it('does not look at the branch rule when not asked to', async () => {
    const h = hub();
    expect((await look(P, config(), h.run, { rule: false })).changes.map((c) => c.kind)).not.toContain('rule');
    expect(h.calls.map((c) => c.path).filter((p) => p.includes('rules') || p.includes('collaborators'))).toEqual([]);
  });

  it('with no agent in CI: no secret and no Actions switch', async () => {
    const h = hub();
    const l = await look(P, config({ agents: false }), h.run, { rule: false });
    expect(l.changes.map((c) => c.kind)).toEqual(['environment', 'label', 'label', 'label', 'label']);
    expect(whats(l.changes)).toContain('label zforge:local');
  });

  it('a secret for the deploy goes to the environment, which is made first also with the label approval', async () => {
    const h = hub({ actions: true, labels: new Set([...LABELS, 'zforge:deploy-approved']), secrets: new Set(['ANTHROPIC_API_KEY']) });
    const l = await look(P, config({ approval: 'label', secrets: ['DEPLOY_TOKEN'] }), h.run, { rule: false });
    expect(whats(l.changes)).toEqual(['environment production, for its secrets', 'secret DEPLOY_TOKEN in environment production (gh asks you for its value)']);
    await make([...l.changes].reverse(), h.run, h.terminal);
    expect(h.writes()).toEqual([{ method: 'PUT', path: 'repos/o/r/environments/production', body: {} }]);
    expect(h.asked[0]!.args).toEqual(['secret', 'set', 'DEPLOY_TOKEN', '--repo', 'o/r', '--env', 'production']);
  });

  it('with the label approval and no secret, no environment is made', async () => {
    const h = hub();
    expect(whats((await look(P, config({ approval: 'label' }), h.run, { rule: false })).changes)).toContain('label zforge:deploy-approved');
    expect((await look(P, config({ approval: 'label' }), h.run, { rule: false })).changes.map((c) => c.kind)).not.toContain('environment');
  });

  it('does not ask for a secret that the organisation already shares', async () => {
    const h = hub({ organisation: true, orgSecrets: new Set(['ANTHROPIC_API_KEY']) });
    expect((await look(P, config(), h.run, { rule: false })).changes.map((c) => c.kind)).not.toContain('secret');
  });

  it('what cannot be read is unknown, not a change', async () => {
    const h = hub({ admin: false });
    const l = await look(P, config(), h.run, { rule: true });
    expect(l.admin).toBe(false);
    expect(l.changes.map((c) => c.kind)).not.toContain('secret');
    expect(l.changes.map((c) => c.kind)).not.toContain('actions');
    expect(l.changes.map((c) => c.kind)).not.toContain('rule');
    expect(l.unknown).toEqual([
      'secret ANTHROPIC_API_KEY  ->  gh secret set ANTHROPIC_API_KEY --repo o/r',
      '"Allow GitHub Actions to create and approve pull requests"  ->  turn it on at https://github.com/o/r/settings/actions',
      'a rule that requires a pull request on main  ->  https://github.com/o/r/settings/rules',
    ]);
  });
});

describe('zforge setup on GitHub: what is there stays', () => {
  it('an environment without reviewers is named with its link, and never written', async () => {
    const h = hub({ environments: new Map([['production', false]]) });
    const l = await look(P, config(), h.run, { rule: false });
    expect(l.differs).toEqual([{ what: 'environment production has no required reviewers, so every deploy is refused', link: 'https://github.com/o/r/settings/environments', stops: 'add required reviewers to the environment' }]);
    expect(l.changes.map((c) => c.kind)).not.toContain('environment');
  });

  it('a missing environment with no reviewer in zforge.yaml is not made', async () => {
    const h = hub();
    const l = await look(P, config({ reviewers: [], gates: 'gates:\n  high: [spec, plan, deploy]\n' }), h.run, { rule: false });
    expect(l.changes.map((c) => c.kind)).not.toContain('environment');
    expect(whats(l.differs)).toEqual(['environment production needs required reviewers, and zforge.yaml names none in reviewers']);
  });

  it('reads the environment again right before it writes: one that is there now is left alone', async () => {
    const h = hub();
    const l = await look(P, config(), h.run, { rule: false });
    h.s.environments.set('production', false);
    const done = await make(l.changes, h.run, h.terminal);
    expect(h.writes().map((c) => c.method + c.path)).not.toContain('PUTrepos/o/r/environments/production');
    expect(done.failed).toBeUndefined();
    expect(whats(done.made)).not.toContain(l.changes[0]!.what);
    expect(done.notes).toContain('environment production is there now, so nothing in it was changed: https://github.com/o/r/settings/environments');
  });

  it('a label that someone else made in between is left alone', async () => {
    const h = hub({}, [[/^POST labels/, { status: 422, message: 'Validation Failed', errors: [{ resource: 'Label', code: 'already_exists', field: 'name' }] }]]);
    const l = await look(P, config(), h.run, { rule: false });
    const done = await make(l.changes, h.run, h.terminal);
    expect(done.failed).toBeUndefined();
    expect(done.notes).toContain('label zforge is there now');
  });

  it.each([
    ['a rule', { rules: [{ name: 'mine', rules: [{ type: 'pull_request', parameters: { required_approving_review_count: 0 } }] }] }],
    ['classic protection', { classic: { required_pull_request_reviews: { required_approving_review_count: 0 } } }],
  ])('%s that requires a pull request: no new rule, and stale approvals are named', async (_name, start) => {
    const h = hub(start);
    const l = await look(P, config(), h.run, { rule: true });
    expect(l.changes.map((c) => c.kind)).not.toContain('rule');
    expect(l.differs).toEqual([{ what: 'approvals stay valid after new commits on main', link: 'https://github.com/o/r/settings/rules' }]);
  });

  it('a rule of the same name that does not protect the branch is left as it is', async () => {
    const h = hub({ rules: [{ name: 'zforge: protect main', rules: [] }] });
    const l = await look(P, config(), h.run, { rule: true });
    expect(l.changes.map((c) => c.kind)).not.toContain('rule');
    expect(l.differs).toEqual([{ what: 'a rule "zforge: protect main" is there, but no pull request is required on main (the rule may be off)', link: 'https://github.com/o/r/settings/rules' }]);
  });

  it('a rule that appears in between is not doubled', async () => {
    const h = hub();
    const l = await look(P, config(), h.run, { rule: true });
    h.s.rules.push({ name: 'other', rules: [{ type: 'pull_request' }] });
    const done = await make(l.changes, h.run, h.terminal);
    expect(h.writes().map((c) => c.path)).not.toContain('repos/o/r/rulesets');
    expect(done.notes).toContain('a pull request is required on main now, so no rule was added');
  });
});

describe('zforge setup on GitHub: the branch rule', () => {
  const rule = async (start: Partial<State>, o: { owner?: string; gates?: string } = {}) => {
    const h = hub(start);
    const l = await look(P, config({ ...(o.gates === undefined ? {} : { gates: o.gates }) }), h.run, { rule: true, ...(o.owner === undefined ? {} : { owner: o.owner }) });
    const change = l.changes.find((c) => c.kind === 'rule')!;
    await make([change], h.run, h.terminal);
    const rules = (h.writes()[0]!.body as State['rules'][number]).rules;
    return { what: change.what, parameters: rules.find((r) => r.type === 'pull_request')!.parameters! };
  };

  it('asks no approval when one person can write, and says why', async () => {
    const r = await rule({ writers: ['alice'] }, { owner: '@o/team' });
    expect(r.parameters).toMatchObject({ required_approving_review_count: 0, require_code_owner_review: false, dismiss_stale_reviews_on_push: true });
    expect(r.what).toBe('rule "zforge: protect main": every change goes in by pull request; no force push or deletion. No approval is needed: only one person can write, and nobody can approve their own pull request');
  });

  it('asks a code owner only when the owner is a team', async () => {
    expect((await rule({ teams: { 'o/team': ['alice', 'bob'] } }, { owner: '@o/team' })).parameters).toMatchObject({ required_approving_review_count: 1, require_code_owner_review: true });
    expect((await rule({}, { owner: '@alice' })).parameters).toMatchObject({ require_code_owner_review: false });
  });

  it('says nothing about a deploy when no gate deploys', async () => {
    expect((await rule({}, { gates: 'gates:\n  low: [spec]\n  medium: [spec]\n  high: [spec]\n' })).what).not.toContain('deploy adds');
  });

  const plan = { status: 403, message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' };

  it('on a plan without rulesets: one line, no rule', async () => {
    const h = hub({}, [[/rules\/branches|protection/, plan]]);
    const l = await look(P, config(), h.run, { rule: true });
    expect(l.changes.map((c) => c.kind)).not.toContain('rule');
    expect(l.differs).toEqual([{ what: "no rule protects main: the repository's GitHub plan does not offer one for private repositories", link: 'https://github.com/o/r/settings/rules' }]);
    expect(l.unknown).toEqual([]);
  });

  it('and when only the POST says so, it is no failure', async () => {
    const h = hub({}, [[/^POST rulesets/, plan]]);
    const done = await make((await look(P, config(), h.run, { rule: true })).changes, h.run, h.terminal);
    expect(done.failed).toBeUndefined();
    expect(done.notes).toContain("no rule was added on main: the repository's GitHub plan does not offer one for private repositories");
    expect(h.asked).toHaveLength(1);
  });
});

describe('zforge setup on GitHub: failures', () => {
  const actionsOnly = async (status: number, organisation: boolean) => {
    const h = hub({ organisation }, [[/^PUT actions/, { status, message: 'Conflict with the organization policy' }]]);
    const l = await look(P, config(), h.run, { rule: false });
    return { h, l, done: await make(l.changes, h.run, h.terminal) };
  };

  it.each([409, 403])('names the organisation setting and who can change it, and makes the rest (%i)', async (status) => {
    const h = hub({ organisation: true }, [[/^PUT actions/, { status, message: 'API rate limit exceeded' }]]);
    const l = await look(P, config(), h.run, { rule: true });
    const done = await make(l.changes, h.run, h.terminal);
    expect(done.failed).toBeUndefined();
    expect(done.left).toEqual([]);
    expect(done.refused.map((r) => [r.change.kind, r.why])).toEqual([['actions', `your organisation does not allow it: an organisation owner must turn on "Allow GitHub Actions to create and approve pull requests" at https://github.com/organizations/o/settings/actions. GitHub said: API rate limit exceeded (${status})`]]);
    expect(done.made.map((c) => c.kind)).toEqual(['environment', 'label', 'label', 'label', 'rule', 'secret']);
  });

  it('gives what GitHub said for a repository of a person', async () => {
    expect((await actionsOnly(403, false)).done.failed!.why).toBe('GitHub said: Conflict with the organization policy (403)');
  });

  it('stops at the first failure and says what was made and what was not; the next run does the rest', async () => {
    let fail = true;
    const h = hub({}, [[/^POST labels/, () => (fail && h.s.labels.size === 1 ? { status: 500, message: 'Server Error\u001b[2J' } : undefined)]]);
    const l = await look(P, config(), h.run, { rule: true });
    const done = await make(l.changes, h.run, h.terminal);
    expect(whats(done.made)).toEqual(whats(l.changes.slice(0, 2)));
    expect(done.failed).toMatchObject({ change: l.changes[2], why: 'GitHub said: Server Error[2J (500)' });
    expect(whats(done.left)).toEqual(whats(l.changes.slice(3)));
    expect(h.asked).toEqual([]);

    fail = false;
    const again = await look(P, config(), h.run, { rule: true });
    expect(whats(again.changes)).toEqual(whats(l.changes.slice(2)));
  });

  it('a secret that is not set stops nothing, and the line to set it is given', async () => {
    const h = hub();
    const l = await look(P, config({ secrets: ['DEPLOY_TOKEN'] }), h.run, { rule: false });
    const done = await make(l.changes, h.run, async (_f, args) => (args[2] === 'ANTHROPIC_API_KEY' ? 2 : 0));
    expect(done.failed).toBeUndefined();
    expect(done.noSecret).toEqual(['ANTHROPIC_API_KEY']);
    expect(done.notes).toEqual([
      'secret ANTHROPIC_API_KEY was not set. Set it with: gh secret set ANTHROPIC_API_KEY --repo o/r',
      'secret DEPLOY_TOKEN is set. GitHub shows only names: if the value was empty or wrong, set it again with: gh secret set DEPLOY_TOKEN --env production --repo o/r',
    ]);
    expect(done.made.map((c) => c.name)).toContain('DEPLOY_TOKEN');
  });

  it('keeps the temporary folder and goes on when Ctrl-C comes while gh asks', async () => {
    const before = process.listeners('SIGINT');
    const temp = tempFolder();
    try {
      const mine = process.listeners('SIGINT').filter((l) => !before.includes(l));
      expect(mine).toHaveLength(1);
      let during: unknown[] = [];
      const h = hub();
      const l = await look(P, config(), h.run, { rule: false });
      await make(l.changes, h.run, async () => {
        during = process.listeners('SIGINT');
        return 0;
      });
      expect(during).not.toContain(mine[0]);
      // Still a listener, so Ctrl-C does not end the program.
      expect(during.length).toBeGreaterThan(before.length);
      expect(process.listeners('SIGINT')).toEqual([...before, ...mine]);
      expect(existsSync(temp.dir)).toBe(true);
    } finally {
      temp.remove();
    }
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('runs a program on the terminal and takes a variable out of its environment', async () => {
    process.env['GH_PROMPT_DISABLED'] = '1';
    try {
      expect(await onTerminal(process.execPath, ['-e', 'process.exit(process.env.GH_PROMPT_DISABLED === undefined ? 3 : 4)'], { GH_PROMPT_DISABLED: undefined })).toBe(3);
      expect(await onTerminal('/not/there', [], {})).toBe(1);
    } finally {
      delete process.env['GH_PROMPT_DISABLED'];
    }
  });

  const secretsEnvironment = async (status: number) => {
    const h = hub({}, [[/^PUT environments/, { status, message: 'No' }]]);
    const l = await look(P, config({ approval: 'label', secrets: ['DEPLOY_TOKEN'] }), h.run, { rule: false });
    return make(l.changes, h.run, h.terminal);
  };

  it.each([403, 404, 422])('a refused environment for secrets gives the repository secret and stops nothing (%i)', async (status) => {
    const done = await secretsEnvironment(status);
    expect(done.failed).toBeUndefined();
    expect(done.refused.map((r) => r.why)).toEqual([expect.stringContaining('gh secret set DEPLOY_TOKEN --repo o/r')]);
  });

  it('another failure of an environment for secrets gives no repository secret', async () => {
    const done = await secretsEnvironment(502);
    expect(done.refused).toEqual([]);
    expect(done.failed!.why).toBe('GitHub said: No (502)');
  });

  describe('when GitHub does not take the reviewers', () => {
    const refused = { status: 422, message: 'Failed to create the environment protection rule. Please check the billing plan.' };

    it('names a leftover environment with its link, and setup can show a new list with the label', async () => {
      const h = hub({}, [[/^PUT environments/, () => (h.s.environments.set('production', false), refused)]]);
      const l = await look(P, config(), h.run, { rule: false });
      const done = await make(l.changes, h.run, h.terminal);
      expect(done.made).toEqual([]);
      expect(done.failed!.error).toBeInstanceOf(ReviewersRefused);
      expect(done.failed!.why).toBe("GitHub does not take required reviewers for environment production: Failed to create the environment protection rule. Please check the billing plan. (422). Either the repository's plan has no required reviewers, or a reviewer has no read access to the repository. It left the environment there without reviewers: https://github.com/o/r/settings/environments");
      const next = await look(P, config({ approval: 'label' }), h.run, { rule: false });
      expect(whats(next.changes)).toContain('label zforge:deploy-approved');
      expect(next.changes.map((c) => c.kind)).not.toContain('environment');
    });

    it('says nothing about a leftover when there is none', async () => {
      const h = hub({}, [[/^PUT environments/, refused]]);
      const done = await make((await look(P, config(), h.run, { rule: false })).changes, h.run, h.terminal);
      expect(done.failed!.why).not.toContain('left the environment');
    });
  });
});

describe('zforge setup on GitHub: fix round 1', () => {
  const ENV = 'PUTrepos/o/r/environments/production';
  const sent = (h: ReturnType<typeof hub>): string[] => h.writes().map((c) => c.method + c.path);

  it('I1: a secret that was set after the look is not asked for', async () => {
    const h = hub();
    const l = await look(P, config(), h.run, { rule: false });
    h.s.secrets.add('ANTHROPIC_API_KEY');
    const done = await make(l.changes, h.run, h.terminal);
    expect(h.asked).toEqual([]);
    expect(done.noSecret).toEqual([]);
    expect(done.made.map((c) => c.kind)).not.toContain('secret');
    expect(done.notes).toContain('secret ANTHROPIC_API_KEY is already there');
  });

  it('I1: when the secrets cannot be read right before, gh is not asked and the line is given', async () => {
    let fail = false;
    const h = hub({}, [[/^GET actions\/secrets/, () => (fail ? { status: 502, message: 'Bad Gateway' } : undefined)]]);
    const l = await look(P, config(), h.run, { rule: false });
    fail = true;
    const done = await make(l.changes, h.run, h.terminal);
    expect(h.asked).toEqual([]);
    expect(done.noSecret).toEqual([]);
    expect(done.unreadSecret).toEqual(['ANTHROPIC_API_KEY']);
    expect(done.notes).toContain('could not read whether secret ANTHROPIC_API_KEY is there, so gh did not ask for it. Set it with: gh secret set ANTHROPIC_API_KEY --repo o/r');
  });

  it('I2: no rule is posted when the second read fails', async () => {
    let fail = false;
    const h = hub({}, [[/^GET rules\/branches/, () => (fail ? { status: 502, message: 'Bad Gateway' } : undefined)]]);
    const l = await look(P, config(), h.run, { rule: true });
    fail = true;
    const done = await make(l.changes, h.run, h.terminal);
    expect(sent(h)).not.toContain('POSTrepos/o/r/rulesets');
    expect(done.failed).toMatchObject({ why: 'could not read whether a pull request is required on main, so no rule was added' });
  });

  it('I2: a plan answer at the second read is a line, not a POST', async () => {
    let fail = false;
    const h = hub({}, [[/rules\/branches|protection/, () => (fail ? { status: 403, message: 'Upgrade to GitHub Pro' } : undefined)]]);
    const l = await look(P, config(), h.run, { rule: true });
    fail = true;
    const done = await make(l.changes, h.run, h.terminal);
    expect(sent(h)).not.toContain('POSTrepos/o/r/rulesets');
    expect(done.failed).toBeUndefined();
    expect(done.notes).toContain("no rule was added on main: the repository's GitHub plan does not offer one for private repositories");
  });

  it('I3: no deploy secret is asked for an environment that nobody makes', async () => {
    const h = hub();
    const l = await look(P, config({ reviewers: [], secrets: ['DEPLOY_TOKEN'], gates: 'gates:\n  high: [spec, plan, deploy]\n' }), h.run, { rule: false });
    expect(l.changes.map((c) => c.name)).not.toContain('DEPLOY_TOKEN');
    expect(l.changes.map((c) => c.name)).toContain('ANTHROPIC_API_KEY');
    expect(l.changes.map((c) => c.kind)).not.toContain('environment');
    expect(whats(l.differs)).toContain('secret DEPLOY_TOKEN is not asked for: environment production is not there, and it is not made without reviewers');
  });

  it('I5: a label in another case is named, not taken as there', async () => {
    const h = hub({ labels: new Set(['Zforge', 'zforge:spec-approved', 'zforge:plan-approved']) });
    const l = await look(P, config(), h.run, { rule: false });
    expect(l.changes.map((c) => c.kind)).not.toContain('label');
    expect(l.differs).toEqual([{ what: 'label zforge is there in another case, which zforge does not accept: rename it to zforge', link: 'https://github.com/o/r/labels', stops: 'rename the label' }]);
  });

  it('M2: a default branch that cannot be asked about is unknown', async () => {
    const h = hub();
    const l = await look({ ...P, defaultBranch: 'v2+dev' }, config(), h.run, { rule: true });
    expect(whats(l.changes)).toContain('label zforge');
    expect(l.unknown).toEqual(['a rule that requires a pull request on v2+dev  ->  https://github.com/o/r/settings/rules']);
  });

  it('M5: no writer at all reads as unknown, not as one person', async () => {
    const h = hub({ writers: [] });
    const l = await look(P, config(), h.run, { rule: true });
    expect(l.changes.map((c) => c.kind)).not.toContain('rule');
    expect(l.unknown).toEqual(['a rule that requires a pull request on main  ->  https://github.com/o/r/settings/rules']);
  });

  it('M6: refused reviewers name both causes', async () => {
    const h = hub({}, [[/^PUT environments/, { status: 422, message: 'Validation Failed' }]]);
    const done = await make((await look(P, config(), h.run, { rule: false })).changes, h.run, h.terminal);
    expect(done.failed!.why).toBe("GitHub does not take required reviewers for environment production: Validation Failed (422). Either the repository's plan has no required reviewers, or a reviewer has no read access to the repository");
  });

  it.each<[string, string, Partial<State>, string]>([
    ['a team of one', '@o/team', { teams: { 'o/team': ['alice'] } }, 'the team @o/team has fewer than two members, and nobody can approve their own pull request'],
    ['a team that cannot be read', '@o/team', {}, 'the members of @o/team could not be read'],
  ])('asks no code owner when the owner is %s, and says why', async (_name, owner, start, why) => {
    const h = hub(start);
    const change = (await look(P, config(), h.run, { rule: true, owner })).changes.find((c) => c.kind === 'rule')!;
    expect(change.what).toMatch(new RegExp(`No code owner's approval is required: ${why}$`));
    expect(change.what).not.toContain("a code owner's approval, ");
    await make([change], h.run, h.terminal);
    expect(JSON.stringify(h.writes()[0]!.body)).toContain('"require_code_owner_review":false');
  });

  it('an optional label in another case stops nothing', async () => {
    const h = hub({ labels: new Set(['zforge', 'zforge:spec-approved', 'zforge:plan-approved', 'Zforge:ai-review-override']) });
    const cfg = config();
    cfg.aiReview.enabled = true;
    const l = await look(P, cfg, h.run, { rule: false });
    expect(l.differs).toHaveLength(1);
    expect(l.differs[0]).not.toHaveProperty('stops');
  });

  it('a team member that GitHub gives as null is not counted and crashes nothing', async () => {
    const h = hub({ teams: { 'o/team': ['alice', null] } });
    const change = (await look(P, config(), h.run, { rule: true, owner: '@o/team' })).changes.find((c) => c.kind === 'rule')!;
    expect(change.what).toContain('the team @o/team has fewer than two members');
  });

  it('a bot is not counted as a team member', async () => {
    const h = hub({ teams: { 'o/team': ['alice', 'robo'] }, notPeople: ['robo'] });
    const change = (await look(P, config(), h.run, { rule: true, owner: '@o/team' })).changes.find((c) => c.kind === 'rule')!;
    expect(change.what).toContain('the team @o/team has fewer than two members');
  });

  it('a deploy secret is still asked when its environment cannot be read', async () => {
    const h = hub({ environments: new Map([['production', true]]) }, [[/^GET environments\/production$/, { status: 502, message: 'Bad Gateway' }]]);
    const l = await look(P, config({ secrets: ['DEPLOY_TOKEN'] }), h.run, { rule: false });
    expect(l.changes.map((c) => c.name)).toContain('DEPLOY_TOKEN');
  });

  // The nine mutations that survived the review.
  it('mutation 1: an environment that cannot be read right before the write is not written', async () => {
    let fail = false;
    const h = hub({}, [[/^GET environments\/production$/, () => (fail ? { status: 502, message: 'Bad Gateway' } : undefined)]]);
    const l = await look(P, config(), h.run, { rule: false });
    fail = true;
    const done = await make(l.changes, h.run, h.terminal);
    expect(sent(h)).not.toContain(ENV);
    expect(done.failed!.why).toBe('could not read the environment production, so it was not written');
  });

  it('mutation 2: a reviewer that is not a person is refused', async () => {
    const h = hub({ notPeople: ['bob'] });
    const done = await make((await look(P, config(), h.run, { rule: false })).changes, h.run, h.terminal);
    expect(sent(h)).not.toContain(ENV);
    expect(done.failed!.why).toBe('could not read a person with the login bob on GitHub: check reviewers in zforge.yaml');
  });

  it('mutation 3: writers on every page are counted', async () => {
    const h = hub({ writers: ['alice', 'bob', 'carol'] });
    const l = await look(P, config(), h.run, { rule: true });
    expect(l.changes.find((c) => c.kind === 'rule')!.what).toContain('(3 people can write)');
  });

  it('mutation 4: at most six reviewers are sent', async () => {
    const h = hub();
    const l = await look(P, config({ reviewers: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }), h.run, { rule: false });
    expect(l.changes[0]!.what).toContain('(GitHub takes 6)');
    await make(l.changes, h.run, h.terminal);
    expect((h.writes()[0]!.body as { reviewers: unknown[] }).reviewers).toHaveLength(6);
  });

  it('mutation 5: SIGQUIT neither removes the folder nor ends the program while gh asks', async () => {
    const before = process.listeners('SIGQUIT');
    const temp = tempFolder();
    try {
      const mine = process.listeners('SIGQUIT').filter((l) => !before.includes(l));
      let during: unknown[] = [];
      const h = hub();
      await make((await look(P, config(), h.run, { rule: false })).changes, h.run, async () => {
        during = process.listeners('SIGQUIT');
        return 0;
      });
      expect(mine).toHaveLength(1);
      expect(during).not.toContain(mine[0]);
      expect(during.length).toBeGreaterThan(before.length);
    } finally {
      temp.remove();
    }
  });

  it.each([403, 404])('mutation 6: a %i on the environment is not taken as refused reviewers', async (status) => {
    const h = hub({}, [[/^PUT environments/, { status, message: 'no' }]]);
    const done = await make((await look(P, config(), h.run, { rule: false })).changes, h.run, h.terminal);
    expect(done.failed!.why).toBe(`GitHub said: no (${status})`);
    expect(done.failed!.error).not.toBeInstanceOf(ReviewersRefused);
  });

  it('mutation 8: an unreadable number of writers adds no rule', async () => {
    const h = hub({}, [[/^GET collaborators/, { status: 502, message: 'Bad Gateway' }]]);
    const l = await look(P, config(), h.run, { rule: true });
    expect(l.changes.map((c) => c.kind)).not.toContain('rule');
    expect(l.unknown).toEqual(['a rule that requires a pull request on main  ->  https://github.com/o/r/settings/rules']);
  });

  it('mutation 9: the words of the plan answer in a good answer are not the plan answer', async () => {
    const h = hub(
      { rules: [{ name: 'other', rules: [{ type: 'required_status_checks', parameters: { context: 'Upgrade to GitHub' } }] }] },
      [[/^GET branches\/main\/protection/, { status: 500, message: 'Server Error' }]],
    );
    const l = await look(P, config(), h.run, { rule: true });
    expect(l.differs).toEqual([]);
    expect(l.unknown).toEqual(['a rule that requires a pull request on main  ->  https://github.com/o/r/settings/rules']);
  });
});

describe('zforge setup on GitHub: newcomer 10, the branch rule in plain words', () => {
  const what = async (start: Partial<State>, owner: string) => (await look(P, config(), hub(start).run, { rule: true, owner })).changes.find((c) => c.kind === 'rule')!.what;

  it('with more than one person who can write', async () => {
    expect(await what({}, '@alice')).toBe('rule "zforge: protect main": one other person must approve each pull request; new commits need a new approval; no force push or deletion (2 people can write). A deploy adds a commit, so approve again before you merge');
  });

  it('with one person', async () => {
    expect(await what({ writers: ['alice'] }, '@alice')).toBe('rule "zforge: protect main": every change goes in by pull request; no force push or deletion. No approval is needed: only one person can write, and nobody can approve their own pull request');
  });

  it('with a team as owner', async () => {
    expect(await what({ teams: { 'o/team': ['alice', 'bob'] } }, '@o/team')).toBe('rule "zforge: protect main": one other person must approve each pull request, and where a file has a code owner the approval must be theirs; new commits need a new approval; no force push or deletion (2 people can write). A deploy adds a commit, so approve again before you merge');
  });
});

describe('look and make: the environment of the alerts workflow', () => {
  const alerts = 'alerts:\n  source: sentry\n  url: https://sentry.io\n  organization: acme\n  project: shop\n';
  const cfg = (): ZforgeConfig => config({ approval: 'label', extra: alerts });
  const own = (changes: { what: string }[]): string[] => changes.map((c) => c.what).filter((w) => /zforge-alerts|ALERTS/.test(w));

  it('makes it for the default branch only, with no reviewers, and asks for its secret', async () => {
    const h = hub();
    const l = await look(P, cfg(), h.run, { rule: false });
    expect(own(l.changes)).toEqual(['environment zforge-alerts, open to main only', 'secret ALERTS_TOKEN in environment zforge-alerts (gh asks you for its value)']);
    await make(l.changes, h.run, h.terminal);
    expect(h.writes().filter((c) => c.path.includes('zforge-alerts'))).toEqual([
      { method: 'PUT', path: 'repos/o/r/environments/zforge-alerts', body: { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } } },
      { method: 'POST', path: 'repos/o/r/environments/zforge-alerts/deployment-branch-policies', body: { name: 'main', type: 'branch' } },
    ]);
    expect(h.asked.map((a) => a.args)).toContainEqual(['secret', 'set', 'ALERTS_TOKEN', '--repo', 'o/r', '--env', 'zforge-alerts']);
    expect(own((await look(P, cfg(), h.run, { rule: false })).changes)).toEqual([]);
  });

  it.each([
    ['has reviewers', new Map([['zforge-alerts', true]]), new Map([['zforge-alerts', ['main']]]), 'required reviewers'],
    ['is open to every branch', new Map([['zforge-alerts', false]]), new Map<string, string[]>(), 'open to other branches'],
    ['is open to another branch too', new Map([['zforge-alerts', false]]), new Map([['zforge-alerts', ['main', 'dev']]]), 'open to other branches'],
  ])('names one that %s, and changes nothing in it', async (_, environments, branches, note) => {
    const h = hub({ environments, branches });
    const l = await look(P, cfg(), h.run, { rule: false });
    expect(l.differs.map((d) => d.what).filter((w) => w.includes('zforge-alerts'))).toEqual([expect.stringContaining(note)]);
    expect(own(l.changes).filter((w) => w.startsWith('environment'))).toEqual([]);
  });

  it('says the repository secret where GitHub makes no environment, and does not ask for one in it', async () => {
    const h = hub({}, [[/^PUT environments\/zforge-alerts$/, { status: 422, message: 'Failed' }]]);
    const l = await look(P, cfg(), h.run, { rule: false });
    const done = await make(l.changes, h.run, h.terminal);
    expect(done.refused.map((r) => r.why)).toEqual([expect.stringContaining('every workflow of the repository can read it: gh secret set ALERTS_TOKEN --repo o/r')]);
    expect(h.asked.flatMap((a) => a.args)).not.toContain('ALERTS_TOKEN');
    expect(done.noSecret).not.toContain('ALERTS_TOKEN');
    expect(done.notes).toContain('secret ALERTS_TOKEN was not asked for: environment zforge-alerts is not there');
  });

  it('asks for a repository secret where the plan of a private repository has no environments', async () => {
    const h = hub();
    const run: FullRunner = async (cmd, args, ...rest) => {
      if (args[1] === 'repos/o/r') return { stdout: JSON.stringify({ private: true, owner: { type: 'User' }, default_branch: 'main', permissions: { admin: true } }), stderr: '', exitCode: 0 };
      if (args[1] === 'user') return { stdout: JSON.stringify({ login: 'o', plan: { name: 'free' } }), stderr: '', exitCode: 0 };
      return h.run(cmd, args, ...rest);
    };
    const l = await look(P, cfg(), run, { rule: false });
    expect(own(l.changes)).toEqual(['secret ALERTS_TOKEN (gh asks you for its value). The plan of this private repository has no environments, so every workflow of the repository can read it']);
    await make(l.changes, run, h.terminal);
    expect(h.asked.map((a) => a.args)).toContainEqual(['secret', 'set', 'ALERTS_TOKEN', '--repo', 'o/r']);
    expect(h.writes().filter((c) => c.path.includes('zforge-alerts'))).toEqual([]);
    expect(l.differs.filter((d) => d.what.includes('zforge-alerts'))).toEqual([]);
  });

  it('asks for nothing of it without `alerts`', async () => {
    const l = await look(P, config({ approval: 'label' }), hub().run, { rule: false });
    expect(own(l.changes)).toEqual([]);
  });
});

// The GitHub settings a project needs for `zforge setup`: what is missing, and making it. It only adds: what is
// there is never changed or deleted. A secret's value goes from the member's terminal to gh, never through here.
import { DOCS } from '../docs-url.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FullRunner, OnTerminal } from '../cli/runner.js';
import { cut, needs, plain, type Need } from '../cli/settings.js';
import { ALERTS_SECRET, type ZforgeConfig } from '../config/schema.js';
import { scrubSecrets } from '../evidence/scrub.js';
import { GhCliClient } from '../github/client.js';
import { ProjectError, type Project, type Runner } from './project.js';
import { tempFolder, withoutInterrupt } from './temp.js';

export type { OnTerminal };

export interface Change {
  what: string;
  kind: 'label' | 'actions' | 'environment' | 'secret' | 'rule';
  /** A secret's or an environment's name. */
  name?: string;
  /** The environment a secret goes into. */
  environment?: string;
  /** The command that sets a secret, for a member without a terminal. */
  line?: string;
  make(run: FullRunner, terminal: OnTerminal): Promise<void>;
}
/** `stops`: what a person must do first, or tickets or deploys fail. */
/** `unreadSecrets`: the names of needed secrets that are among `unknown`. */
export interface Look { changes: Change[]; differs: { what: string; link: string; stops?: string }[]; unknown: string[]; unreadSecrets: string[]; admin: boolean }
export interface Made {
  made: Change[];
  /** The first failure; `left` was not tried. */
  failed?: { change: Change; why: string; error: unknown };
  left: Change[];
  /** What GitHub does not allow here: the rest is made. */
  refused: { change: Change; why: string }[];
  noSecret: string[];
  /** Secrets of which it could not be read whether they are there. */
  unreadSecret: string[];
  /** Lines for the member. */
  notes: string[];
}

/** GitHub does not take the environment's reviewers: `setup` can ask for the label approval instead. */
export class ReviewersRefused extends Error {}
/** Nothing was sent or nothing had to change; its message is a line for the member. */
class Skipped extends Error {}
/** GitHub does not allow this change here, which stops no other. */
class Forbidden extends Error {}
/** It could not be read right before whether the secret is there, so gh was not asked. */
class Unread extends Error {}

/** GitHub's limit for an environment. */
const MAX_REVIEWERS = 6;
const ORDER: Change['kind'][] = ['environment', 'label', 'actions', 'rule', 'secret'];
const COLORS: Record<string, [color: string, description: string]> = {
  zforge: ['1d76db', 'zforge works on this'],
  'zforge:spec-approved': ['0e8a16', 'The spec is approved'],
  'zforge:plan-approved': ['0e8a16', 'The plan is approved'],
  'zforge:deploy-approved': ['0e8a16', 'The deploy is approved'],
  'zforge:local': ['5319e7', 'Built on a member\'s computer'],
  'zforge:ai-review-override': ['b60205', 'A person accepts the AI review as it is'],
  'zforge:small': ['fbca04', 'Small ticket: no separate plan, no own check'],
};
const NO_PLAN = "the repository's GitHub plan does not offer one for private repositories";

const said = (s: unknown): string => cut(scrubSecrets(plain(String(s))), 200);

interface Refusal { status: number; message: string; code: string }
interface ErrorBody { status?: unknown; message?: unknown; errors?: { code?: unknown }[] }

/** `gh api -X <method> <path>` with `body` from a private file; undefined when GitHub took it. */
async function send(run: FullRunner, method: 'PUT' | 'POST', path: string, body: unknown): Promise<Refusal | undefined> {
  const { dir, remove } = tempFolder('zforge-api-');
  try {
    const file = join(dir, 'input.json');
    writeFileSync(file, JSON.stringify(body), { mode: 0o600, flag: 'wx' });
    const r = await run('gh', ['api', '-X', method, path, '--input', file]);
    if (r.exitCode === 0) return undefined;
    let answer: ErrorBody | null | undefined;
    try {
      answer = JSON.parse(r.stdout) as ErrorBody | null;
    } catch {
      /* no JSON: only what gh printed */
    }
    return {
      status: Number(answer?.status ?? /HTTP (\d{3})/.exec(r.stderr)?.[1] ?? 0),
      message: said(answer?.message ?? (r.stderr.trim() || 'no answer')),
      code: String(answer?.errors?.[0]?.code ?? ''),
    };
  } finally {
    remove();
  }
}

const githubSaid = (r: Refusal): Error => new Error(`GitHub said: ${r.message} (${r.status})`);

async function read(run: Runner, path: string, ...flags: string[]): Promise<unknown> {
  const r = await run('gh', ['api', path, ...flags]);
  if (r.exitCode !== 0) return undefined;
  try {
    return JSON.parse(r.stdout) as unknown;
  } catch {
    return undefined;
  }
}

function labelChange(repo: string, name: string): Change {
  const [color, description] = COLORS[name] ?? ['ededed', 'Used by zforge'];
  return {
    kind: 'label',
    what: `label ${name}`,
    make: async (run) => {
      const r = await send(run, 'POST', `repos/${repo}/labels`, { name, color, description });
      if (r?.code === 'already_exists') throw new Skipped(`label ${name} is there now`);
      if (r !== undefined) throw githubSaid(r);
    },
  };
}

function actionsChange(repo: string, organisation: boolean): Change {
  return {
    kind: 'actions',
    what: 'let GitHub Actions create and approve pull requests',
    make: async (run) => {
      // Only this field: the token's default permission stays as it is.
      const r = await send(run, 'PUT', `repos/${repo}/actions/permissions/workflow`, { can_approve_pull_request_reviews: true });
      if (r === undefined) return;
      if (organisation && (r.status === 409 || r.status === 403)) {
        // GitHub's words too: a 403 can also be a rate limit, or a login that is not an admin.
        throw new Forbidden(`your organisation does not allow it: an organisation owner must turn on "Allow GitHub Actions to create and approve pull requests" at https://github.com/organizations/${repo.split('/')[0]}/settings/actions. GitHub said: ${r.message} (${r.status})`);
      }
      throw githubSaid(r);
    },
  };
}

/** `reviewers` empty: an environment without protection, for the `secrets`. */
function environmentChange(repo: string, name: string, reviewers: string[], secrets: string[] = []): Change {
  const shown = plain(name);
  const link = `https://github.com/${repo}/settings/environments`;
  const extra = reviewers.length > MAX_REVIEWERS ? ` (GitHub takes ${MAX_REVIEWERS})` : '';
  const logins = reviewers.slice(0, MAX_REVIEWERS);
  return {
    kind: 'environment',
    name,
    what: logins.length === 0 ? `environment ${shown}, for its secrets` : `environment ${shown}, which asks ${logins.join(', ')} to approve each deploy${extra}`,
    make: async (run) => {
      const ids: { type: 'User'; id: number }[] = [];
      for (const login of logins) {
        const user = await read(run, `users/${login}`) as { id?: unknown; type?: unknown } | undefined;
        if (typeof user?.id !== 'number' || user.type !== 'User') throw new Error(`could not read a person with the login ${login} on GitHub: check reviewers in zforge.yaml`);
        ids.push({ type: 'User', id: user.id });
      }
      // Right before the write: PUT replaces the reviewers of an environment that is there.
      const gh = new GhCliClient(run, repo);
      const now = (await gh.environmentState(name)).state;
      if (now === 'ok') throw new Skipped(`environment ${shown} is there now, so nothing in it was changed: ${link}`);
      if (now !== 'missing') throw new Error(`could not read the environment ${shown}, so it was not written`);
      const r = await send(run, 'PUT', `repos/${repo}/environments/${encodeURIComponent(name)}`, ids.length === 0 ? {} : { reviewers: ids });
      if (r === undefined) return;
      // Only on a refusal: a repository secret has a wider scope, so a passing fault must not suggest one.
      if (ids.length === 0 && [403, 404, 422].includes(r.status)) {
        // A plan without environments may refuse it on every run, so it stops nothing else.
        const set = secrets.map((s) => `gh secret set ${s} --repo ${repo}`).join(' and ');
        throw new Forbidden(`GitHub did not make it: ${r.message} (${r.status}). If the repository's plan has no environments, deploy.secrets can only be repository secrets there (${DOCS}/guides/deploy.md#approve-a-deploy): ${set}`);
      }
      if (ids.length === 0 || r.status !== 422) throw githubSaid(r);
      const left = (await gh.environmentState(name)).state === 'ok' ? `. It left the environment there without reviewers: ${link}` : '';
      const causes = ". Either the repository's plan has no required reviewers, or a reviewer has no read access to the repository";
      throw new ReviewersRefused(`GitHub does not take required reviewers for environment ${shown}: ${r.message} (${r.status})${causes}${left}`);
    },
  };
}

/** The alerts workflow's environment: its key is for the default branch only, and no person holds up a scheduled read. */
function branchEnvironmentChange(repo: string, name: string, branch: string, keys: readonly string[]): Change {
  const link = `https://github.com/${repo}/settings/environments`;
  return {
    kind: 'environment',
    name,
    what: `environment ${name}, open to ${plain(branch)} only`,
    make: async (run) => {
      // Right before the write, as environmentChange.
      const now = (await new GhCliClient(run, repo).environmentState(name)).state;
      if (now === 'ok') throw new Skipped(`environment ${name} is there now, so nothing in it was changed: ${link}`);
      if (now !== 'missing') throw new Error(`could not read the environment ${name}, so it was not written`);
      const path = `repos/${repo}/environments/${encodeURIComponent(name)}`;
      const r = await send(run, 'PUT', path, { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } });
      if (r !== undefined) {
        if (![403, 404, 422].includes(r.status)) throw githubSaid(r);
        // A plan without environments may refuse it on every run, so it stops nothing else.
        throw new Forbidden(`GitHub did not make it: ${r.message} (${r.status}). If the repository's plan has no environments, make ${keys.join(', ')} a repository secret, so every workflow of the repository can read it: ${keys.map((k) => `gh secret set ${k} --repo ${repo}`).join(' && ')}`);
      }
      const added = await send(run, 'POST', `${path}/deployment-branch-policies`, { name: branch, type: 'branch' });
      if (added !== undefined) throw new Error(`${githubSaid(added).message}. The environment ${name} is there with no branch, so no read can use it: add ${plain(branch)} at ${link}`);
    },
  };
}

/** `note`: what the member should know before they agree, as a sentence. */
function secretChange(repo: string, need: Need, note?: string): Change {
  const env = need.environment === undefined ? [] : ['--env', need.environment];
  return {
    kind: 'secret',
    name: need.name,
    ...(need.environment === undefined ? {} : { environment: need.environment }),
    line: need.how,
    what: `secret ${need.name}${need.environment === undefined ? '' : ` in environment ${plain(need.environment)}`} (gh asks you for its value)${note === undefined ? '' : `. ${note}`}`,
    make: async (run, terminal) => {
      // Right before: `gh secret set` replaces a secret that is there.
      const { status } = await need.check(new GhCliClient(run, repo));
      if (status === 'ok') throw new Skipped(`secret ${need.name} is already there`);
      if (status !== 'missing') throw new Unread();
      // The alerts environment was refused just before: `--env` would only fail.
      if (need.alerts === true && need.environment !== undefined && (await new GhCliClient(run, repo).environmentState(need.environment)).state === 'missing') {
        throw new Skipped(`secret ${need.name} was not asked for: environment ${need.environment} is not there`);
      }
      // gh asks on the member's terminal; with GH_PROMPT_DISABLED it would not.
      const code = await withoutInterrupt(() => terminal('gh', ['secret', 'set', need.name, '--repo', repo, ...env], { GH_PROMPT_DISABLED: undefined }));
      if (code !== 0) throw new Error('gh did not set it');
    },
  };
}

/** Whether the new rule may ask for a code owner, and else why not. */
async function codeOwner(run: FullRunner, owner: string | undefined): Promise<{ ask: boolean; why?: string }> {
  if (owner === undefined) return { ask: false };
  const shown = plain(owner);
  const own = 'and nobody can approve their own pull request';
  const team = /^@([A-Za-z0-9-]+)\/([A-Za-z0-9_-][A-Za-z0-9._-]*)$/.exec(owner);
  // A person as owner: nobody has to be told why their approval is not required.
  if (team === null) return { ask: false };
  const pages = await read(run, `orgs/${team[1]!}/teams/${team[2]!}/members?per_page=100`, '--paginate', '--slurp');
  if (!Array.isArray(pages)) return { ask: false, why: `the members of ${shown} could not be read` };
  const people = (pages.flat() as ({ type?: unknown } | null)[]).filter((m) => m?.type === 'User');
  return people.length >= 2 ? { ask: true } : { ask: false, why: `the team ${shown} has fewer than two members, ${own}` };
}

function ruleChange(repo: string, branch: string, writers: number, owner: { ask: boolean; why?: string }, deploys: boolean): Change {
  const approvals = writers >= 2 ? 1 : 0;
  const name = ruleName(branch);
  const noOwner = owner.why === undefined ? '' : `. No code owner's approval is required: ${owner.why}`;
  const theirs = owner.ask ? ', and where a file has a code owner the approval must be theirs' : '';
  const how = approvals === 0
    ? 'every change goes in by pull request; no force push or deletion. No approval is needed: only one person can write, and nobody can approve their own pull request'
    : `one other person must approve each pull request${theirs}; new commits need a new approval; no force push or deletion (${writers} people can write)${deploys ? '. A deploy adds a commit, so approve again before you merge' : ''}${noOwner}`;
  return {
    kind: 'rule',
    what: `rule "${name}": ${how}`,
    make: async (run) => {
      const now = await new GhCliClient(run, repo).pullRequestRequired(branch);
      if (now === 'yes') throw new Skipped(`a pull request is required on ${branch} now, so no rule was added`);
      if (now === 'plan') throw new Skipped(`no rule was added on ${branch}: ${NO_PLAN}`);
      if (now !== 'no') throw new Error(`could not read whether a pull request is required on ${branch}, so no rule was added`);
      const r = await send(run, 'POST', `repos/${repo}/rulesets`, {
        name,
        target: 'branch',
        enforcement: 'active',
        // The default branch only: zforge pushes to zforge/* freely. No bypass list.
        conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
        rules: [
          { type: 'deletion' },
          { type: 'non_fast_forward' },
          {
            type: 'pull_request',
            parameters: {
              required_approving_review_count: approvals,
              dismiss_stale_reviews_on_push: true,
              require_code_owner_review: approvals === 1 && owner.ask,
              require_last_push_approval: false,
              required_review_thread_resolution: false,
            },
          },
        ],
      });
      if (r === undefined) return;
      if (/upgrade to github/i.test(r.message)) throw new Skipped(`no rule was added on ${branch}: ${NO_PLAN}`);
      throw githubSaid(r);
    },
  };
}

export const ruleName = (branch: string): string => `zforge: protect ${plain(branch)}`;

/** Whether a rule of setup's name is there, on or off; undefined when the rules cannot be read. */
export async function ownRule(run: Runner, repo: string, branch: string): Promise<boolean | undefined> {
  const sets = await read(run, `repos/${repo}/rulesets?per_page=100`, '--paginate', '--slurp');
  return Array.isArray(sets) ? (sets.flat() as { name?: unknown }[]).some((s) => s.name === ruleName(branch)) : undefined;
}

/** How many people can push; undefined when GitHub does not say. */
async function writers(run: FullRunner, repo: string): Promise<number | undefined> {
  const pages = await read(run, `repos/${repo}/collaborators?per_page=100`, '--paginate', '--slurp');
  if (!Array.isArray(pages)) return undefined;
  const count = (pages.flat() as { type?: unknown; permissions?: { push?: unknown } }[]).filter((c) => c.type !== 'Bot' && c.permissions?.push === true).length;
  // Nobody at all: the list does not say who can push.
  return count === 0 ? undefined : count;
}

async function lookAtRule(p: Project, cfg: ZforgeConfig, run: FullRunner, gh: GhCliClient, owner: string | undefined, out: Look): Promise<void> {
  const branch = p.defaultBranch;
  const link = `https://github.com/${p.repo}/settings/rules`;
  const unknown = (): void => void out.unknown.push(`a rule that requires a pull request on ${plain(branch)}  ->  ${link}`);
  // A branch name that cannot go into the API's path (`v2+dev`) is one more thing that cannot be read.
  const required = await gh.pullRequestRequired(branch).catch(() => 'unreadable' as const);
  if (required === 'unreadable') return unknown();
  if (required === 'plan') return void out.differs.push({ what: `no rule protects ${plain(branch)}: ${NO_PLAN}`, link });
  if (required === 'yes') {
    const { classic, rules } = await gh.staleReviewDismissal(branch);
    if (classic === 'no' && rules === 'no') out.differs.push({ what: `approvals stay valid after new commits on ${plain(branch)}`, link });
    else if (classic !== 'yes' && rules !== 'yes') out.unknown.push(`whether ${plain(branch)} dismisses stale approvals  ->  ${link}`);
    return;
  }
  const own = await ownRule(run, p.repo, branch);
  const count = await writers(run, p.repo);
  if (own === undefined || count === undefined) return unknown();
  if (own) {
    return void out.differs.push({ what: `a rule "${ruleName(branch)}" is there, but no pull request is required on ${plain(branch)} (the rule may be off)`, link });
  }
  const deploys = Object.values(cfg.gates).some((g) => g.includes('deploy'));
  out.changes.push(ruleChange(p.repo, branch, count, count >= 2 ? await codeOwner(run, owner) : { ask: false }, deploys));
}

/**
 * What this zforge.yaml needs and GitHub lacks. Only GET requests. `rule`: also look at the branch rule. `owner`: who
 * owns zforge's files; a team with two or more members makes the new rule ask for a code owner.
 */
export async function look(p: Project, cfg: ZforgeConfig, run: FullRunner, o: { rule: boolean; owner?: string }): Promise<Look> {
  const gh = new GhCliClient(run, p.repo);
  const repository = await gh.repository();
  if (repository === null) throw new ProjectError(`could not read ${p.repo} with gh`);
  const out: Look = { changes: [], differs: [], unknown: [], unreadSecrets: [], admin: repository.admin };
  const deploys = Object.values(cfg.gates).some((g) => g.includes('deploy'));
  // Without a deploy its secrets and their environment are not needed.
  const list = needs(cfg, p.repo, repository.organisation).filter((n) => deploys || n.environment === undefined || n.alerts === true);
  const environments = `https://github.com/${p.repo}/settings/environments`;
  /** Environments that a secret needs and that are not there. */
  const forSecrets = new Set<string>();
  for (const need of list) {
    // With the label approval GitHub makes the environment at the first deploy.
    if (need.kind === 'environment' && need.reviewed !== true && need.alerts !== true) continue;
    const { status, note, how } = await need.check(gh);
    if (status === 'ok') continue;
    if (status !== 'missing') {
      out.unknown.push(`${need.what}  ->  ${need.how}`);
      if (need.kind === 'secret' && need.keepsRunning !== true) out.unreadSecrets.push(need.name);
    } else if (need.keepsRunning === true) {
      out.differs.push({ what: `${need.what} is not there, so zforge posts as github-actions: ${need.how}`, link: `https://github.com/${p.repo}/settings/secrets/actions` });
    } else if (need.kind === 'label') {
      // A note: the label is there in another case. It is not renamed.
      if (note === undefined) out.changes.push(labelChange(p.repo, need.name));
      else out.differs.push({ what: `${need.what} is there in another case, which zforge does not accept: rename it to ${need.name}`, link: `https://github.com/${p.repo}/labels`, ...(need.optional === true ? {} : { stops: 'rename the label' }) });
    } else if (need.kind === 'actions') {
      out.changes.push(actionsChange(p.repo, repository.organisation));
    } else if (need.kind === 'environment' && need.alerts === true) {
      // `how` is given where the plan has no environments: nothing to make, and the secret's line says the rest.
      if (how !== undefined) continue;
      if ((await gh.environmentState(need.name)).state === 'ok') out.differs.push({ what: `${need.what}${note ?? ''}`, link: environments });
      else out.changes.push(branchEnvironmentChange(p.repo, need.name, p.defaultBranch, cfg.alerts?.source === 'command' ? (cfg.alerts.secrets ?? []) : [ALERTS_SECRET]));
    } else if (need.kind === 'environment') {
      if ((await gh.environmentState(need.name)).state === 'ok') out.differs.push({ what: `${need.what} has no required reviewers, so every deploy is refused`, link: environments, stops: 'add required reviewers to the environment' });
      else if (cfg.reviewers.length === 0) out.differs.push({ what: `${need.what} needs required reviewers, and zforge.yaml names none in reviewers`, link: environments, stops: 'name reviewers in zforge.yaml' });
      else out.changes.push(environmentChange(p.repo, need.name, cfg.reviewers));
    } else if (need.alerts === true && how !== undefined) {
      const { environment: _, ...rest } = need;
      out.changes.push(secretChange(p.repo, { ...rest, how }, 'The plan of this private repository has no environments, so every workflow of the repository can read it'));
    } else {
      out.changes.push(secretChange(p.repo, need));
      if (need.environment !== undefined) forSecrets.add(need.environment);
    }
  }
  // gh cannot set a secret in an environment that is not there.
  for (const name of forSecrets) {
    if (out.changes.some((c) => c.kind === 'environment' && c.name === name) || (await gh.environmentState(name)).state !== 'missing') continue;
    if (!list.some((n) => n.kind === 'environment' && n.reviewed === true)) {
      const its = out.changes.filter((c) => c.kind === 'secret' && c.environment === name).map((c) => c.name!);
      out.changes.push(environmentChange(p.repo, name, [], its));
      continue;
    }
    // It needs reviewers and nobody is named: it is not made without them, so its secrets have no place.
    const without = list.filter((n) => n.kind === 'secret' && n.environment === name).map((n) => n.name);
    for (const c of out.changes.filter((c) => c.kind === 'secret' && without.includes(c.name!))) {
      out.differs.push({ what: `secret ${c.name!} is not asked for: environment ${plain(name)} is not there, and it is not made without reviewers`, link: environments });
    }
    out.changes = out.changes.filter((c) => c.kind !== 'secret' || !without.includes(c.name!));
  }
  if (o.rule) await lookAtRule(p, cfg, run, gh, o.owner, out);
  out.changes.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  return out;
}

/**
 * Makes them, the environment first and secrets last. Stops at the first failure, but a secret's failure and what the
 * organisation forbids stop nothing.
 */
export async function make(changes: Change[], run: FullRunner, terminal: OnTerminal): Promise<Made> {
  const sorted = [...changes].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  const out: Made = { made: [], left: [], refused: [], noSecret: [], unreadSecret: [], notes: [] };
  for (const [i, change] of sorted.entries()) {
    try {
      await change.make(run, terminal);
      out.made.push(change);
      // GitHub shows only names, so a wrong or empty value cannot be seen.
      if (change.kind === 'secret') out.notes.push(`secret ${change.name!} is set. GitHub shows only names: if the value was empty or wrong, set it again with: ${change.line!}`);
    } catch (e) {
      if (e instanceof Skipped) {
        out.notes.push(e.message);
      } else if (e instanceof Forbidden) {
        out.refused.push({ change, why: e.message });
      } else if (change.kind === 'secret') {
        (e instanceof Unread ? out.unreadSecret : out.noSecret).push(change.name!);
        const why = e instanceof Unread ? `could not read whether secret ${change.name!} is there, so gh did not ask for it` : `secret ${change.name!} was not set`;
        out.notes.push(`${why}. Set it with: ${change.line!}`);
      } else {
        out.failed = { change, why: (e as Error).message, error: e };
        out.left = sorted.slice(i + 1);
        break;
      }
    }
  }
  return out;
}

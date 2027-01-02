import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { ConfigError, parseConfig } from '../config/load.js';
import { agentSecretName, ALERTS_ENVIRONMENT, ALERTS_SECRET, APP_KEY_SECRET, hasCiAgent, JIRA_EMAIL_SECRET, JIRA_SECRET, type ZforgeConfig, type Gate } from '../config/schema.js';
import { scrubSecrets } from '../evidence/scrub.js';
import { CONTROL, masked, plain, shownProblem } from '../evidence/shown.js';
import type { GhCliClient } from '../github/client.js';
import { SETTING_GROUPS, SETTINGS, settingsMarkdown, type Setting } from '../settings/catalog.js';
import { parse, UsageError } from './context.js';
import { ghClient, validateConfigProblems } from './stage.js';

const MAX_VALUE = 200;
export { plain, shownProblem };

/** `v` with `text` applied to every string and `key` to every key. */
function clean(v: unknown, text: (s: string) => string, key: (s: string) => string): unknown {
  if (typeof v === 'string') return text(v);
  if (Array.isArray(v)) return v.map((x) => clean(x, text, key));
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [key(k), clean(x, text, key)]));
  return v;
}

const scaffoldDeploy = (cfg: ZforgeConfig): boolean => /TODO: set the deploy command/.test(cfg.deploy.command);
/** The scaffold's command is still there and a gate deploys; without a deploy nothing runs it. */
export const deployPlaceholder = (cfg: ZforgeConfig): boolean =>
  scaffoldDeploy(cfg) && Object.values(cfg.gates).some((g) => g.includes('deploy'));

export const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 3)}...` : s);

/** A value of zforge.yaml as one line of JSON, at most MAX_VALUE characters. */
export function shown(v: unknown): string {
  return cut(scrubSecrets(JSON.stringify(clean(v, (s) => masked(plain(s)), plain)) ?? 'null'), MAX_VALUE);
}

/** Like `shown`, but with control characters as escapes instead of removed: the value as it is written. */
export function shownWritten(v: unknown, max: number): string {
  // JSON escapes only the characters below U+0020; the others are escaped here.
  const json = (JSON.stringify(clean(v, masked, (k) => k)) ?? 'null').replace(CONTROL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return cut(scrubSecrets(json), max);
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Where the file has this setting: one [path, value] per list entry or map key, or the empty list itself. */
function present(raw: unknown, segments: string[], at = '', known: string[] = []): [string, unknown][] {
  const [segment, ...rest] = segments as [string, ...string[]];
  if (!isMap(raw)) return [];
  const join = (k: string): string => (at === '' ? plain(k) : `${at}.${plain(k)}`);
  if (segment === '<name>' || segment === '<input>') {
    return Object.entries(raw)
      .filter(([k]) => segment === '<name>' || !known.includes(k))
      .flatMap(([k, v]) => (rest.length === 0 ? [[join(k), v] as [string, unknown]] : present(v, rest, join(k), known)));
  }
  const isList = segment.endsWith('[]');
  const key = isList ? segment.slice(0, -2) : segment;
  if (!Object.hasOwn(raw, key)) return [];
  const value = raw[key];
  if (isList) {
    if (!Array.isArray(value) || value.length === 0) return [[join(key), value]];
    return value.flatMap((v, i) => present(v, rest, `${join(key)}[${i}]`, known));
  }
  return rest.length === 0 ? [[join(key), value]] : present(value, rest, join(key), known);
}

function linesOf(raw: unknown, s: Setting, all: boolean): string[] {
  const segments = s.path.split('.');
  // `<input>` stands for the keys that have no entry of their own.
  const parent = s.path.slice(0, s.path.lastIndexOf('.') + 1);
  const siblings = SETTINGS.filter((x) => x.path.startsWith(parent) && x !== s).map((x) => x.path.slice(parent.length));
  const found = present(raw, segments, '', siblings).map(([path, v]) => `  ${path}: ${shown(v)}`);
  if (found.length > 0 || !all) return found;
  const def = s.required === true ? 'missing (required)' : s.default.startsWith('not set (') ? s.default : `${s.default} (default)`;
  return [`  ${s.path}: ${def}`];
}

/** The fields of one list entry stay together: a run of lines of one list is ordered by the entry's number (stable). */
function byEntry(lines: string[]): string[] {
  const entry = (l: string): [string, number] | undefined => {
    const m = /^ {2}([^:[]*)\[(\d+)\]/.exec(l);
    return m === null ? undefined : [m[1]!, Number(m[2])];
  };
  const out: string[] = [];
  for (let i = 0; i < lines.length;) {
    const list = entry(lines[i]!)?.[0];
    let end = i + 1;
    while (list !== undefined && end < lines.length && entry(lines[end]!)?.[0] === list) end += 1;
    out.push(...lines.slice(i, end).sort((a, b) => (entry(a)?.[1] ?? 0) - (entry(b)?.[1] ?? 0)));
    i = end;
  }
  return out;
}

/** The reviewed third-party entries are the installer's: one line says how many there are. */
function counted(lines: string[]): string[] {
  const own = (l: string): string | undefined => /^ {2}thirdParty\[(\d+)\]/.exec(l)?.[1];
  const count = new Set(lines.map(own).filter((n) => n !== undefined)).size;
  if (count === 0) return lines;
  return [...lines.filter((l) => own(l) === undefined), `  thirdParty: ${count} ${count === 1 ? 'entry' : 'entries'} (--all shows them)`];
}

function settingLines(raw: unknown, all: boolean): string[] {
  const seen = new Set<string>();
  return SETTING_GROUPS.flatMap((group) => {
    // An empty list stands for several settings at once: show it once.
    const lines = SETTINGS.filter((s) => s.group === group).flatMap((s) => linesOf(raw, s, all)).filter((l) => !seen.has(l) && seen.add(l) !== undefined);
    return lines.length === 0 ? [] : [group, ...(all ? byEntry(lines) : counted(byEntry(lines))), ''];
  });
}

// ---------- what the config needs outside zforge.yaml ----------

type Status = 'ok' | 'missing' | 'could not check (needs admin access)';
const UNCHECKED: Status = 'could not check (needs admin access)';

export interface Need {
  kind: 'secret' | 'label' | 'environment' | 'actions';
  /** The secret's, label's or environment's name, as zforge.yaml has it; '' for the Actions switch. */
  name: string;
  /** A secret of this environment. */
  environment?: string;
  /** The environment must have required reviewers. */
  reviewed?: boolean;
  /** `secret NAME`, `label NAME`, ... */
  what: string;
  /** The command or page that provides it. */
  how: string;
  optional?: true;
  /** A missing one stops no run, and `zforge setup` does not ask for it: its own command makes it. */
  keepsRunning?: true;
  /** The agent's own secret. */
  signIn?: true;
  /** Only the alerts workflow needs it: a missing one stops no change. */
  alerts?: true;
  /** Reads GitHub (--remote). `note` is added after the name. */
  check: (gh: GhCliClient) => Promise<{ status: Status; note?: string; how?: string }>;
}

const state = (s: 'ok' | 'missing' | 'unreadable'): Status => (s === 'unreadable' ? UNCHECKED : s);
export const shellArg = (s: string): string => (/^[A-Za-z0-9._-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

async function findSecret(gh: GhCliClient, organisation: boolean, name: string, environment?: string): Promise<{ status: Status; note?: string }> {
  const lists: (string[] | null)[] = [await gh.repoSecretNames()];
  // A missing environment has no secrets; it is reported on its own line.
  if (environment !== undefined && (await gh.environmentState(environment)).state !== 'missing') lists.push(await gh.environmentSecretNames(environment));
  if (lists.some((l) => l?.includes(name))) return { status: 'ok' };
  const org = await gh.orgSecretNames();
  if (org?.includes(name)) return { status: 'ok' };
  if (lists.includes(null)) return { status: UNCHECKED };
  // A user's repository has no organisation secrets; an organisation's may get this one from a list that was not read.
  return org === null && organisation ? { status: UNCHECKED, note: ' (organisation secrets could not be listed)' } : { status: 'missing' };
}

/** `organisation`: the repository's owner is one (only the remote checks use it). */
export function needs(cfg: ZforgeConfig, repo: string, organisation: boolean): Need[] {
  const out: Need[] = [];
  const environment = plain(cfg.deploy.environment);
  const inGates = (gate: Gate): boolean => Object.values(cfg.gates).some((g) => g.includes(gate));
  const secret = (name: string, env?: string, signIn?: true, raw: string = cfg.deploy.environment): void => {
    out.push({
      ...(signIn === undefined ? {} : { signIn }),
      kind: 'secret',
      name,
      ...(env === undefined ? {} : { environment: raw }),
      what: `secret ${name}`,
      how: `gh secret set ${name}${env === undefined ? '' : ` --env ${shellArg(env)}`} --repo ${repo}`,
      check: (gh) => findSecret(gh, organisation, name, env === undefined ? undefined : raw),
    });
  };
  const label = (name: string, optional?: true): void => {
    out.push({
      kind: 'label',
      name,
      what: `label ${name}`,
      how: `gh label create ${name} --repo ${repo}`,
      ...(optional === undefined ? {} : { optional }),
      check: async (gh) => {
        const s = await gh.labelState(name);
        if (s !== 'other-case') return { status: state(s) };
        const at = `https://github.com/${repo}/labels`;
        // Creating it would fail: GitHub takes it for the one that is there.
        return { status: 'missing', note: ` (there is one in another case, which zforge does not accept: rename it at ${at})`, how: `rename it to ${name} at ${at}` };
      },
    });
  };

  const agent = hasCiAgent(cfg) ? agentSecretName(cfg.agents[0]!) : null;
  if (agent !== null) secret(agent, undefined, true);
  if (cfg.jira?.tickets === true) {
    secret(JIRA_SECRET);
    if (cfg.jira.email === undefined) secret(JIRA_EMAIL_SECRET);
  }
  for (const name of cfg.deploy.secrets) secret(name, environment);
  if (cfg.alerts !== undefined) {
    const branch = cfg.codeHost.defaultBranch;
    // The keys of the tool, or what the project's own command needs.
    const keys = cfg.alerts.source === 'command' ? (cfg.alerts.secrets ?? []) : [ALERTS_SECRET];
    out.push({
      kind: 'environment',
      name: ALERTS_ENVIRONMENT,
      alerts: true,
      what: `environment ${ALERTS_ENVIRONMENT}`,
      how: `create it with ${plain(branch)} as its only branch and no reviewers at https://github.com/${repo}/settings/environments`,
      check: async (gh) => {
        const e = await gh.environmentState(ALERTS_ENVIRONMENT);
        if (e.state === 'unreadable') return { status: UNCHECKED };
        if (e.state === 'missing') {
          if (keys.length === 0 || !await gh.privateWithoutEnvironments()) return { status: 'missing' };
          return {
            status: 'missing',
            note: ` (the plan of this private repository has no environments: make ${keys.join(', ')} a repository secret, which every workflow of the repository can read)`,
            how: keys.map((name) => `gh secret set ${name} --repo ${repo}`).join(' && '),
          };
        }
        if (e.reviewers) return { status: 'missing', note: ' (it has required reviewers, so every read waits for a person)' };
        const to = await gh.environmentBranches(ALERTS_ENVIRONMENT);
        if (to === null) return { status: UNCHECKED };
        if (to.length === 1 && to[0] === branch) return { status: 'ok' };
        return { status: 'missing', note: ` (it is open to other branches than ${plain(branch)}, so a workflow of such a branch can read the key)` };
      },
    });
    for (const name of keys) {
      secret(name, ALERTS_ENVIRONMENT, undefined, ALERTS_ENVIRONMENT);
      const key = out.at(-1)!;
      key.alerts = true;
      const find = key.check;
      // Where the plan has no environments, `--env` would fail: then `how` is the repository secret.
      key.check = async (gh) => {
        const found = await find(gh);
        if (found.status !== 'missing' || (await gh.environmentState(ALERTS_ENVIRONMENT)).state !== 'missing' || !await gh.privateWithoutEnvironments()) return found;
        return { status: 'missing', note: ' (as a repository secret: every workflow of the repository can read it)', how: `gh secret set ${name} --repo ${repo}` };
      };
    }
  }
  const app = cfg.github?.app;
  if (app?.enabled === true) {
    out.push({
      kind: 'secret',
      name: APP_KEY_SECRET,
      what: `secret ${APP_KEY_SECRET}`,
      how: `zforge identity --key-file <file.pem> --client-id ${app.clientId}`,
      keepsRunning: true,
      check: (gh) => findSecret(gh, organisation, APP_KEY_SECRET),
    });
  }

  label('zforge');
  if (inGates('spec')) label('zforge:spec-approved');
  if (inGates('plan')) label('zforge:plan-approved');
  if (cfg.deploy.approval === 'label' && inGates('deploy')) label('zforge:deploy-approved');
  if (cfg.localHarnesses.length > 0) label('zforge:local');
  if (cfg.aiReview.enabled) label('zforge:ai-review-override', true);
  // Without the AI review there is no short road: nobody but the builder would look at the code.
  if (cfg.aiReview.enabled && cfg.smallTickets.enabled) label('zforge:small', true);

  if (inGates('deploy')) {
    const reviewed = cfg.deploy.approval === 'environment';
    out.push({
      kind: 'environment',
      name: cfg.deploy.environment,
      reviewed,
      what: `environment ${environment}`,
      how: `create it ${reviewed ? 'with required reviewers ' : ''}at https://github.com/${repo}/settings/environments`,
      // With the label approval GitHub creates the environment by itself on the first deploy.
      ...(reviewed ? {} : { optional: true as const }),
      check: async (gh) => {
        const e = await gh.environmentState(cfg.deploy.environment);
        if (e.state === 'ok' && reviewed && !e.reviewers) return { status: 'missing', note: ' (it has no required reviewers, so every deploy is refused)' };
        return { status: state(e.state) };
      },
    });
  }
  if (hasCiAgent(cfg)) {
    out.push({
      kind: 'actions',
      name: '',
      what: '"Allow GitHub Actions to create and approve pull requests"',
      how: `turn it on at https://github.com/${repo}/settings/actions`,
      check: async (gh) => {
        const on = await gh.actionsMayOpenPullRequests();
        return { status: on === null ? UNCHECKED : on ? 'ok' : 'missing' };
      },
    });
  }
  return out;
}

/** The lines of the needed things; with `gh`, each marked. `failed`: something required is missing. */
async function needLines(list: Need[], gh: GhCliClient | undefined): Promise<{ lines: string[]; failed: boolean }> {
  const lines: string[] = [];
  let failed = false;
  for (const n of list) {
    if (gh === undefined) {
      lines.push(`  ${n.optional ? '(optional) ' : ''}${n.what}  ->  ${n.how}`);
      continue;
    }
    const { status, note, how } = await n.check(gh);
    const optional = n.optional === true && status === 'missing' ? ' (optional)' : '';
    if (status === 'missing' && optional === '' && n.keepsRunning !== true) failed = true;
    lines.push(`  ${status}${optional}: ${n.what}${note ?? ''}${status === 'ok' ? '' : `  ->  ${how ?? n.how}`}`);
  }
  return { lines, failed };
}

/**
 * `zforge settings [--config p] [--all] [--markdown] [--remote --repo o/r]`: the settings of this zforge.yaml by
 * group, then what needs attention. Reads only. Exit 1 when something required is missing or invalid.
 */
export async function settingsCmd(argv: string[]): Promise<number> {
  const v = parse(argv, { all: { type: 'boolean' }, markdown: { type: 'boolean' }, remote: { type: 'boolean' }, repo: { type: 'string' } });
  if (v['markdown'] === true) {
    process.stdout.write(settingsMarkdown());
    return 0;
  }
  const given = typeof v['repo'] === 'string' ? v['repo'] : undefined;
  if (given !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(given)) throw new UsageError('--repo must be owner/name');
  const gh = v['remote'] === true ? ghClient(v) : undefined;

  const path = typeof v['config'] === 'string' ? v['config'] : './zforge.yaml';
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw new ConfigError(`Cannot read config ${path}: ${(e as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch {
    parseConfig(text, path); // throws the usual "Invalid YAML" message
  }
  let cfg: ZforgeConfig | undefined;
  let problems: string[];
  try {
    cfg = parseConfig(text, path);
    problems = validateConfigProblems(cfg);
    if (deployPlaceholder(cfg)) problems.push('deploy.command: still the scaffold placeholder; write the command that deploys');
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    problems = e.message.split('\n').slice(1).map((l) => l.replace(/^\s*-\s*/, ''));
  }

  // Without a deploy nothing runs the scaffold's command, so its TODO is not shown.
  const unused = cfg !== undefined && scaffoldDeploy(cfg) && !deployPlaceholder(cfg);
  const lines = settingLines(raw, v['all'] === true).map((l) => (unused && l.startsWith('  deploy.command: ') ? '  deploy.command: not used: no deploy' : l));
  const out = [...lines, 'Needs your attention', ...problems.map((p) => `  invalid: ${shownProblem(p)}`)];
  let failed = problems.length > 0;
  if (cfg === undefined) {
    out.push('  Fix these first: the secrets, labels and repository settings are listed once zforge.yaml is valid.');
  } else {
    const repository = gh === undefined ? undefined : await gh.repository();
    const list = needs(cfg, given ?? '<owner>/<repo>', repository?.organisation === true);
    if (repository === null) {
      failed = true;
      out.push(`  could not read the repository ${plain(typeof v['repo'] === 'string' ? v['repo'] : process.env['GITHUB_REPOSITORY'] ?? '')} with gh, so nothing was checked (is gh signed in, and is the name right?)`);
      out.push(...(await needLines(list, undefined)).lines);
    } else {
      const r = await needLines(list, gh);
      failed ||= r.failed;
      // `zforge settings` of the member's program, which has `zforge check` to look.
      const member = gh === undefined && process.env['ZFORGE_HANDED_MEMBER'] === '1';
      if (member && r.lines.length > 0) out.push('  Not checked here, so these may be in place already; `zforge check` looks on GitHub:');
      out.push(...r.lines);
      if (gh === undefined && !member) out.push('  To check these on GitHub: node .zforge/zforge.mjs settings --remote --repo ' + (given ?? '<owner>/<repo>'));
    }
  }
  process.stdout.write(`${out.join('\n')}\n`);
  return failed ? 1 : 0;
}

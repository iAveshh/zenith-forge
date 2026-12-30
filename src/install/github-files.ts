/**
 * Reads a project's own .github files and says what follows from them for zforge.yaml. Nothing here writes. The files
 * are untrusted data: they are parsed, never run; a symlink is never followed; an unreadable or malformed file is listed
 * and passed over; every string that comes out of them is stripped of control characters and capped.
 */
import { DOCS } from '../docs-url.js';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import picomatch from 'picomatch';
import { Lexer, parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { ZFORGE_JOB_NAMES, ZFORGE_WORKFLOW_FILES } from '../ci/workflow.js';
import { shownProblem } from '../evidence/shown.js';
import { code } from '../github/safe-text.js';
import { MIGRATION_PATTERNS, type ZforgeConfig } from '../config/schema.js';
import { readNumbered, unsupported } from '../numbers/names.js';

export interface ClientJob { id: string; checkName: string | null; usesCheckout: boolean; conditional: boolean; continueOnError?: boolean }
/** The `pull_request` filters besides paths. null: an entry that is not a string. */
export interface Limits { types?: (string | null)[]; branches?: (string | null)[]; branchesIgnore?: (string | null)[] }
/** `everyPush`: also runs on a `push` without any filter, so its checks report on every commit of every branch; pushes made with GITHUB_TOKEN start no workflow. */
export interface ClientWorkflow { file: string; pullRequest: boolean; pathFiltered: boolean; limits?: Limits; everyPush?: boolean; credentials: boolean; jobs: ClientJob[]; actions: { name: string; with: Record<string, unknown> }[]; images: string[] }
/** `dependabotActions`: Dependabot updates github-actions and does not exclude zforge's workflow. */
export interface GithubFiles { workflows: ClientWorkflow[]; unreadable: string[]; issueForms: string[]; dependabotActions: boolean }
export interface Suggestion { setting: string; why: string; yaml?: string }

/** Bounds on the parsing work: per file, over all workflows, and anchors plus aliases in one file. */
const FILE_MAX = 256 << 10;
const TOTAL_MAX = 4 << 20;
const FILES_MAX = 200;
const ANCHORS_MAX = 200;
/** Jobs, actions and images read from one workflow. */
const ITEMS_MAX = 500;
/** Checks and tier globs in one suggestion, and names in one sentence or for one reason. */
const SUGGEST_MAX = 20;
const TIER_PATHS_MAX = 10;
const NAMES_MAX = 5;
const REASON_NAMES_MAX = 3;
const ZFORGE_WORKFLOW = '.github/workflows/zforge.yml';
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

const clean = (s: string, max = 100): string => s.replace(CONTROL, ' ').slice(0, max);
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, ITEMS_MAX) : []);
/** A name from the project inside a sentence: cleaned before it is put in code, so that its span holds. */
const named = (s: string): string => {
  const shown = shownProblem(s);
  return shown === '' ? '(no name)' : code(shown);
};
/** "a, b, c and 4 more". */
const some = (names: readonly string[], max = NAMES_MAX): string =>
  `${names.slice(0, max).join(', ')}${names.length > max ? ` and ${names.length - max} more` : ''}`;

// ---------- reading ----------

/** True when every part of `rel` under `root` exists and none is a symlink. */
function plain(root: string, rel: string): boolean {
  try {
    const parts = rel.split('/');
    return parts.every((_p, i) => !lstatSync(join(root, ...parts.slice(0, i + 1))).isSymbolicLink());
  } catch {
    return false;
  }
}

/** The names in a folder that is not behind a link, sorted; none when it cannot be read. */
function names(root: string, rel: string): string[] {
  if (!plain(root, rel)) return [];
  try {
    return readdirSync(join(root, rel)).sort();
  } catch {
    return [];
  }
}

/**
 * True for more anchors and aliases than any real file has: resolving them takes seconds. Counted from the tokens, so
 * `*` and `&` inside text do not count.
 */
function tooManyAnchors(text: string): boolean {
  let n = 0;
  let scalar = false;
  for (const token of new Lexer().lex(text)) {
    if (!scalar && (token[0] === '&' || token[0] === '*') && ++n > ANCHORS_MAX) return true;
    scalar = token === '\x1f'; // the lexer's mark: the next token is the text of a plain or block scalar
  }
  return false;
}

/** The size of a regular file that is not behind a link and not too large, or null. */
function sizeOf(root: string, rel: string): number | null {
  if (!plain(root, rel)) return null;
  try {
    const st = lstatSync(join(root, rel));
    return st.isFile() && st.size <= FILE_MAX ? st.size : null;
  } catch {
    return null;
  }
}

/** The YAML map in a regular file of at most FILE_MAX bytes, or null. Never throws. */
function yamlMap(root: string, rel: string): Record<string, unknown> | null {
  try {
    if (sizeOf(root, rel) === null) return null;
    const text = readFileSync(join(root, rel), 'utf8');
    if (tooManyAnchors(text)) return null;
    // Both options bound the time: uniqueKeys checks each key against all earlier ones, and prettyErrors finds the line
    // of each syntax error. A broken or repeated key is GitHub's to report, not ours.
    const v: unknown = parseYaml(text, { logLevel: 'error', uniqueKeys: false, prettyErrors: false });
    return isMap(v) ? v : null;
  } catch {
    return null;
  }
}

/** Whether a workflow holds more than the job token: a secret, or a cloud sign-in through id-token. */
function holdsCredentials(doc: unknown): boolean {
  const seen = new Set<unknown>();
  const stack: unknown[] = [doc];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === 'string') {
      const named = [...v.matchAll(/\bsecrets\s*(?:\.\s*|\[\s*['"])([A-Za-z_][A-Za-z0-9_]*)/gi)];
      if (named.some((m) => m[1]!.toUpperCase() !== 'GITHUB_TOKEN') || /toJSON\(\s*secrets\s*\)/i.test(v)) return true;
    } else if (typeof v === 'object' && v !== null && !seen.has(v)) {
      seen.add(v);
      for (const [k, x] of Object.entries(v)) {
        if ((k === 'secrets' && x === 'inherit') || (k === 'id-token' && x === 'write') || (k === 'permissions' && x === 'write-all')) return true;
        stack.push(x);
      }
    }
  }
  return false;
}

/** The name GitHub gives the job's check run, or null when the file alone cannot tell. */
function checkName(id: string, job: Record<string, unknown>): string | null {
  const strategy = job['strategy'];
  if (job['uses'] !== undefined || (isMap(strategy) && strategy['matrix'] !== undefined)) return null;
  const raw = job['name'] ?? id;
  if (typeof raw !== 'string' || raw.includes('${{')) return null;
  const name = raw.trim();
  return name !== '' && name.length <= 100 && clean(name) === name ? name : null;
}

/** A filter value: one string or a list of them. */
const strings = (v: unknown): (string | null)[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? list(v).map((x) => (typeof x === 'string' ? x : null)) : [null]);

/** A `push` trigger that no filter narrows. */
function runsOnEveryPush(on: unknown): boolean {
  if (on === 'push' || (Array.isArray(on) && on.includes('push'))) return true;
  if (!isMap(on) || !('push' in on)) return false;
  const push = on['push'];
  return !isMap(push) || ['paths', 'paths-ignore', 'branches', 'branches-ignore', 'tags', 'tags-ignore'].every((k) => !(k in push));
}

function readLimits(trigger: unknown): Limits {
  const out: Limits = {};
  if (!isMap(trigger)) return out;
  for (const [key, to] of [['types', 'types'], ['branches', 'branches'], ['branches-ignore', 'branchesIgnore']] as const) {
    if (trigger[key] !== undefined && trigger[key] !== null) out[to] = strings(trigger[key]);
  }
  return out;
}

function readWorkflow(file: string, doc: Record<string, unknown>): ClientWorkflow {
  const on = doc['on'];
  const pullRequest = on === 'pull_request' || (Array.isArray(on) && on.includes('pull_request')) || (isMap(on) && 'pull_request' in on);
  const trigger = isMap(on) ? on['pull_request'] : undefined;
  const w: ClientWorkflow = {
    file: clean(file), pullRequest, pathFiltered: isMap(trigger) && ('paths' in trigger || 'paths-ignore' in trigger),
    credentials: holdsCredentials(doc), jobs: [], actions: [], images: [],
  };
  const limits = readLimits(trigger);
  if (Object.keys(limits).length > 0) w.limits = limits;
  if (runsOnEveryPush(on)) w.everyPush = true;
  const action = (uses: unknown, args: unknown): void => {
    if (typeof uses !== 'string' || w.actions.length >= ITEMS_MAX) return;
    w.actions.push({ name: clean(uses.split('@')[0]!, 200), with: isMap(args) ? args : {} });
  };
  const image = (v: unknown): void => {
    const s = isMap(v) ? v['image'] : v;
    if (typeof s === 'string' && w.images.length < ITEMS_MAX) w.images.push(clean(s, 200));
  };
  for (const [id, job] of Object.entries(isMap(doc['jobs']) ? doc['jobs'] : {}).slice(0, ITEMS_MAX)) {
    if (!isMap(job)) continue;
    const steps = list(job['steps']).filter(isMap);
    w.jobs.push({
      id: clean(id), checkName: checkName(id, job), conditional: job['if'] !== undefined,
      usesCheckout: steps.some((s) => typeof s['uses'] === 'string' && s['uses'].toLowerCase().startsWith('actions/checkout@')),
      // An expression may say true, so only an absent or false value counts as "a failure fails the check".
      ...(job['continue-on-error'] === undefined || job['continue-on-error'] === false ? {} : { continueOnError: true }),
    });
    action(job['uses'], job['with']);
    for (const s of steps) action(s['uses'], s['with']);
    image(job['container']);
    for (const s of Object.values(isMap(job['services']) ? job['services'] : {}).slice(0, ITEMS_MAX)) image(s);
  }
  return w;
}

function updatesZforgeWorkflow(doc: Record<string, unknown> | null): boolean {
  return list(doc?.['updates']).filter(isMap).some((u) => {
    if (u['package-ecosystem'] !== 'github-actions') return false;
    return !list(u['exclude-paths']).some((p) => {
      try {
        return typeof p === 'string' && picomatch.isMatch(ZFORGE_WORKFLOW, p.replace(/^\/+/, ''), { dot: true });
      } catch {
        return false;
      }
    });
  });
}

export function readGithubFiles(root: string): GithubFiles {
  const out: GithubFiles = { workflows: [], unreadable: [], issueForms: [], dependabotActions: false };
  const files = names(root, '.github/workflows').filter((n) => /\.ya?ml$/.test(n) && !ZFORGE_WORKFLOW_FILES.includes(n));
  let total = 0;
  for (const [i, file] of files.entries()) {
    const rel = `.github/workflows/${file}`;
    const size = i < FILES_MAX ? sizeOf(root, rel) : null;
    if (size === null || total + size > TOTAL_MAX) {
      out.unreadable.push(clean(file));
      continue;
    }
    total += size;
    const doc = yamlMap(root, rel);
    let w: ClientWorkflow | null = null;
    try {
      w = doc === null ? null : readWorkflow(file, doc);
    } catch {
      w = null; // a shape nobody expected never stops an install
    }
    if (w === null) out.unreadable.push(clean(file));
    else out.workflows.push(w);
  }
  out.issueForms = names(root, '.github/ISSUE_TEMPLATE').slice(0, FILES_MAX).map((n) => clean(n));
  out.dependabotActions = ['.github/dependabot.yml', '.github/dependabot.yaml'].some((p) => updatesZforgeWorkflow(yamlMap(root, p)));
  return out;
}

// ---------- warnings ----------

/** `*` is any run without `/`, `**` any run, every other character itself. */
function globMatches(pattern: string, branch: string): boolean {
  // at[i]: the pattern read so far can match the first i characters of the branch.
  let at = Array.from({ length: branch.length + 1 }, (_, i) => i === 0);
  for (const part of pattern.match(/\*\*|\*|[^*]/g) ?? []) {
    const next = at.map(() => false);
    for (let i = 0; i <= branch.length; i++) {
      if (part === '**' || part === '*') next[i] = at[i]! || (i > 0 && next[i - 1]! && (part === '**' || branch[i - 1] !== '/'));
      else next[i] = i > 0 && at[i - 1]! && branch[i - 1] === part;
    }
    at = next;
  }
  return at[branch.length]!;
}

/** Whether GitHub's branch pattern matches. null: not known here (unsupported syntax, or a `**\/` that may match nothing). */
function branchMatches(pattern: string, branch: string): boolean | null {
  if (pattern.length > 200 || /[?+[\]\\]/.test(pattern)) return null;
  if (globMatches(pattern, branch)) return true;
  return pattern.includes('**/') && globMatches(pattern.replaceAll('**/', ''), branch) ? null : false;
}

/**
 * The last pattern that matches decides; `!` takes the branch out again. A pattern that cannot be judged leaves the
 * answer open (null) only if it could change it; a later sure match decides again.
 */
function lastMatch(patterns: readonly (string | null)[], branch: string): boolean | null {
  let hit: boolean | null = false;
  for (const p of patterns) {
    if (p === null) {
      hit = null;
      continue;
    }
    const not = p.startsWith('!');
    const m = branchMatches(not ? p.slice(1) : p, branch);
    if (m === true) hit = !not;
    else if (m === null && hit !== !not) hit = null;
  }
  return hit;
}

/**
 * Why the workflow's `pull_request` trigger may not report on a zforge pull request, or null when it does. `undecided`:
 * zforge cannot judge the filter, so it may well report.
 */
function mayNotReport(w: ClientWorkflow, branch: string, show: (s: string) => string = clean): { reason: string; undecided?: true } | null {
  if (w.pathFiltered) return { reason: 'path filter' };
  const { types, branches, branchesIgnore } = w.limits ?? {};
  if (types !== undefined && !types.includes('synchronize')) return { reason: 'types without synchronize' };
  // `wanted`: what lastMatch says when the filter lets the branch through.
  for (const [key, patterns, wanted] of [['branches', branches, true], ['branches-ignore', branchesIgnore, false]] as const) {
    if (patterns === undefined) continue;
    const hit = lastMatch(patterns, branch);
    if (hit === null) return { reason: `${key} has a pattern zforge cannot judge`, undecided: true };
    if (hit !== wanted) return { reason: `${key} leaves out ${show(branch)}` };
  }
  return null;
}

/** An action input that is given. */
const isSet = (v: unknown): boolean => v !== undefined && v !== null && (typeof v !== 'string' || v.trim() !== '');

const requiredName = (r: string | { name: string }): string => (typeof r === 'string' ? r : r.name);

/** A number input of actions/stale; `fallback` when unset, NaN when it cannot be known. */
function days(v: unknown, fallback: number): number {
  if (v === undefined || v === null || v === '') return fallback;
  return typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : Number.NaN;
}

function staleWarnings(g: GithubFiles): string[] {
  return g.workflows.flatMap((w) => {
    const closing = w.actions.filter((a) => a.name.toLowerCase() === 'actions/stale').flatMap((a) => {
      if (['only-labels', 'only-pr-labels', 'any-of-labels', 'any-of-pr-labels'].some((k) => isSet(a.with[k]))) return [];
      const stale = days(a.with['days-before-pr-stale'], days(a.with['days-before-stale'], 60));
      const close = days(a.with['days-before-pr-close'], days(a.with['days-before-close'], 7));
      return stale >= 0 && close >= 0 ? [stale + close] : [];
    });
    if (closing.length === 0) return [];
    return [`${w.file}: actions/stale closes a pull request after ${Math.min(...closing)} days without activity, so a zforge pull request that waits for approval can be closed. Raise the days, or exempt zforge's pull requests.`];
  }).slice(0, NAMES_MAX);
}

/** The warnings that matter on every run: validate-config prints these. */
export function githubRunWarnings(g: GithubFiles, config: ZforgeConfig): string[] {
  const out: string[] = [];
  if (config.ci.enabled) {
    for (const name of (config.ci.requiredChecks ?? []).map(requiredName)) {
      const owners = g.workflows.filter((w) => (w.pullRequest || w.everyPush) && w.jobs.some((j) => j.checkName === name))
        .map((w) => ({ file: w.file, silent: w.everyPush ? null : mayNotReport(w, config.codeHost.defaultBranch) }));
      if (owners.length === 0 || owners.some((o) => o.silent === null)) continue;
      const why = some(owners.map((o) => `${o.file} (${o.silent!.reason})`));
      out.push(owners.some((o) => o.silent!.undecided)
        ? `ci.requiredChecks: ${JSON.stringify(name)}: zforge cannot tell whether it reports on a zforge pull request: ${why}. Check it on a pull request.`
        : `ci.requiredChecks: ${JSON.stringify(name)} may never report on a zforge pull request: ${why}. Leave it out.`);
    }
  }
  return [...out, ...staleWarnings(g)];
}

/** What an install that adds the first issue form warns about. */
export const FORM_WARNING = "the install adds the first file in .github/ISSUE_TEMPLATE: an organisation's default forms no longer show for this repository. Copy the ones you want to keep into that folder.";

/** What the install warns about: `g` as read before the install writes. */
export function githubWarnings(g: GithubFiles, config: ZforgeConfig): string[] {
  const form = g.issueForms.length === 0 ? [FORM_WARNING] : [];
  return [...form, ...githubRunWarnings(g, config)];
}

// ---------- suggestions ----------

const toYaml = (v: unknown): string => stringifyYaml(v, { lineWidth: 0 });

function ciSuggestion(g: GithubFiles, config: ZforgeConfig): Suggestion[] {
  if (config.ci.enabled || config.ci.requiredChecks !== undefined) return [];
  const checks = new Set<string>();
  const left = new Map<string, Set<string>>();
  const leave = (reason: string, name: string): void => {
    left.set(reason, (left.get(reason) ?? new Set()).add(name));
  };
  for (const w of g.workflows.filter((x) => x.pullRequest)) {
    const silent = mayNotReport(w, config.codeHost.defaultBranch, named);
    for (const j of w.jobs) {
      const name = j.checkName;
      if (name === null) leave('check name cannot be known', j.id);
      else if (ZFORGE_JOB_NAMES.includes(name)) leave('named like a zforge job', name);
      else if (!j.usesCheckout) leave('does not check out the code', name);
      else if (j.conditional) leave('has an if', name);
      else if (j.continueOnError) leave('continue-on-error', name);
      else if (silent !== null) leave(silent.reason, name);
      else if (w.credentials) leave('holds credentials', name);
      else checks.add(name);
    }
  }
  if (checks.size === 0) return [];
  for (const name of [...checks].slice(SUGGEST_MAX)) leave(`over the limit of ${SUGGEST_MAX}`, name);
  const skipped = [...left].flatMap(([reason, set]) => {
    const only = [...set].filter((n) => !checks.has(n) || reason.startsWith('over'));
    return only.length === 0 ? [] : [`${reason} (${only.length}: ${some(only.map(named), REASON_NAMES_MAX)})`];
  });
  return [{
    setting: 'ci',
    why: `your pull requests run these checks; zforge can wait for them.${skipped.length > 0 ? ` Left out: ${skipped.join('; ')}.` : ''}${g.unreadable.length > 0 ? ` Not read: ${some(g.unreadable.map(named))}.` : ''}`,
    yaml: toYaml({ ci: { enabled: true, requiredChecks: [...checks].slice(0, SUGGEST_MAX) } }),
  }];
}

function titleSuggestion(g: GithubFiles, config: ZforgeConfig): Suggestion[] {
  const semantic = (w: ClientWorkflow) => w.actions.filter((a) => a.name.toLowerCase() === 'amannn/action-semantic-pull-request');
  const w = g.workflows.find((x) => semantic(x).length > 0);
  if (w === undefined || config.pullRequest !== undefined) return [];
  const inputs = g.workflows.flatMap(semantic).map((a) => a.with);
  const more = ['requireScope', 'scopes', 'subjectPattern'].filter((k) =>
    inputs.some((i) => (k === 'requireScope' ? String(i[k]) === 'true' : isSet(i[k]))));
  return [{
    setting: 'pullRequest.titleStyle',
    why: `${named(w.file)} asks for Conventional Commits titles.${more.length > 0 ? ` It also sets ${more.join(', ')}: zforge's fallback title (\`chore: ...\`) has no scope.` : ''}`,
    yaml: toYaml({ pullRequest: { titleStyle: 'conventional' } }),
  }];
}

const SERVICES = [['postgres', /postgres|postgis|pgvector/], ['mysql', /mysql/], ['mariadb', /mariadb/], ['redis', /redis/], ['valkey', /valkey/], ['mongo', /mongo/]] as const;

/** The image's own name: no registry or owner path, tag or digest. */
const imageName = (image: string): string => image.split('@')[0]!.split('/').pop()!.split(':')[0]!.toLowerCase();

function environmentsSuggestion(g: GithubFiles, config: ZforgeConfig): Suggestion[] {
  if (config.environments !== undefined) return [];
  const images = g.workflows.flatMap((w) => w.images).map(imageName);
  const found = SERVICES.filter(([, re]) => images.some((i) => re.test(i))).map(([name]) => name);
  if (found.length === 0) return [];
  return [{ setting: 'environments', why: `your workflows start ${found.join(', ')}. Tests that need such a service need a stand-in under environments (${DOCS}/guides/services.md).` }];
}

/** A path used inside a glob: its glob characters are literal. */
const literal = (p: string): string => p.replace(/[\\*?[\]{}()!+@|]/g, '\\$&');

/** The globs, each with the tracked files it is there for, for the kinds of path that deserve the high tier. */
function riskyGlobs(files: readonly string[]): Map<string, { kind: string; files: string[] }> {
  const out = new Map<string, { kind: string; files: string[] }>();
  const add = (glob: string, kind: string, file: string): void => {
    const e = out.get(glob);
    if (e === undefined) out.set(glob, { kind, files: [file] });
    else e.files.push(file);
  };
  const dirsOf = (name: string): Set<string> =>
    new Set(files.filter((f) => f === name || f.endsWith(`/${name}`)).map((f) => f.slice(0, f.length - name.length)));
  const beside = [
    { dirs: dirsOf('dbt_project.yml'), folder: 'models', kind: 'dbt models' },
    { dirs: dirsOf('Chart.yaml'), folder: 'templates', kind: 'Helm templates' },
  ];
  for (const f of files) {
    const parts = f.split('/');
    const base = parts.pop()!;
    if (parts.includes('migrations')) add('**/migrations/**', 'migrations', f);
    if (base.endsWith('.tf')) add('**/*.tf', 'Terraform', f);
    if (parts.includes('dags')) add('**/dags/**', 'DAGs', f);
    if (base.endsWith('.proto')) add('**/*.proto', 'API definitions', f);
    const api = /(openapi|swagger)[^/]*\.(yaml|yml|json)$/i.exec(base);
    if (api !== null) add(`**/*${api[1]!}*.{yaml,yml,json}`, 'API definitions', f);
    for (const b of beside) {
      // Each folder above the file that is named `folder` and sits next to the marker file.
      let dir = '';
      for (const part of parts) {
        if (part === b.folder && b.dirs.has(dir) && dir.length <= 200) add(`${literal(dir)}${b.folder}/**`, b.kind, f);
        dir += `${part}/`;
      }
    }
  }
  return out;
}

function tierSuggestion(config: ZforgeConfig, trackedFiles: readonly string[]): Suggestion[] {
  if (config.tiers.default === 'high') return [];
  const high = config.tiers.rules.filter((r) => r.tier === 'high').flatMap((r) => r.paths ?? []).filter((p) => p !== '');
  const covered = high.length > 0 ? picomatch(high, { dot: true }) : (): boolean => false;
  const files = trackedFiles.filter((f) =>
    clean(f, f.length) === f && !/(^|\/)(node_modules|vendor|test|tests|testdata|fixtures|examples|__tests__)\//.test(f));
  const open = [...riskyGlobs(files)].flatMap(([glob, e]) => {
    const file = e.files.find((f) => !covered(f));
    return file === undefined ? [] : [{ glob, kind: e.kind, file }];
  });
  if (open.length === 0) return [];
  // The general globs first, so the cap cuts the folder-by-folder ones.
  const general = (glob: string): number => (glob.startsWith('**/') ? 0 : 1);
  const listed = open.sort((a, b) => general(a.glob) - general(b.glob)).slice(0, TIER_PATHS_MAX);
  const kinds = [...new Set(listed.map((o) => o.kind))].map((k) => `${k} (${named(clean(listed.find((o) => o.kind === k)!.file, 80))})`);
  const more = open.length - listed.length;
  return [{
    setting: 'tiers.rules',
    why: `no high rule covers these: ${kinds.join(', ')}.${more > 0 ? ` ${more} more paths are not listed.` : ''} Add the rule to the ones you have; the high tier needs reviewers.`,
    yaml: toYaml({ tiers: { rules: [{ tier: 'high', paths: listed.map((o) => o.glob) }] } }),
  }];
}

function dependabotSuggestion(g: GithubFiles): Suggestion[] {
  if (!g.dependabotActions) return [];
  return [{
    setting: '.github/dependabot.yml',
    why: `Dependabot updates github-actions, so it also changes ${ZFORGE_WORKFLOW}, which the install writes. Add this to that update entry.`,
    yaml: toYaml({ 'exclude-paths': [ZFORGE_WORKFLOW] }),
  }];
}

/** Under these a numbered file is test data, a document or other people's code, not a migration. */
const NO_MIGRATIONS = /(^|\/)(node_modules|vendor|test|tests|testdata|fixtures|examples|__tests__|docs)\//i;
/** Under `meta/`, or a journal, snapshot or checksum file: the migrations name each other. */
const LINKING = /(^|\/)meta\/|journal|snapshot|\.sum$|\.lock$|(^|\/)migration_lock\.toml$|\.py$/i;
const ANY_FILE = [{ files: ['**'], afterDeploy: 'ask' as const }];

/**
 * The `numberedFiles` patterns to propose (`<folder>/*.<ending>`), for migration folders whose files begin with short
 * numbers. None for date numbers, for names zforge cannot renumber, and where the files name each other: a new file
 * name would not repair such a link.
 */
export function numberedSuggestion(files: readonly string[]): string[] {
  const migration = picomatch([...MIGRATION_PATTERNS], { dot: true, nocase: true });
  const folderOf = (f: string): string => f.slice(0, Math.max(0, f.lastIndexOf('/')));
  const byFolder = new Map<string, string[]>();
  for (const f of files) {
    const folder = folderOf(f);
    const known = byFolder.get(folder);
    if (known === undefined) byFolder.set(folder, [f]);
    else known.push(f);
  }
  /** Per folder, what stands in it or directly below that speaks against a proposal. */
  const linked = new Set<string>();
  for (const f of files) {
    for (const folder of [folderOf(f), folderOf(folderOf(f))]) {
      const inside = f.slice(folder === '' ? 0 : folder.length + 1);
      // A numbered SQL file is a migration, whatever its own name says.
      if (LINKING.test(inside) && !/^V?\d[^/]*\.sql$/i.test(inside)) linked.add(folder);
    }
  }
  const found: string[] = [];
  for (const [folder, here] of byFolder) {
    // A pattern is one line of zforge.yaml.
    if (linked.has(folder) || folder.length > 200 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(folder)) continue;
    const numbered = here.filter((f) => !NO_MIGRATIONS.test(f) && !/\.md$/i.test(f) && migration(f))
      .flatMap((f) => readNumbered(f, ANY_FILE) ?? []);
    if (numbered.some((n) => n.digits.length >= 8) || here.some((f) => unsupported(f, ANY_FILE))) continue;
    const endings = numbered.filter((n) => n.digits.length <= 6).flatMap((n) => /\.[A-Za-z0-9]+$/.exec(n.rest)?.[0].toLowerCase() ?? []);
    for (const ending of new Set(endings)) found.push(`${folder === '' ? '' : `${literal(folder)}/`}*${ending}`);
  }
  return found.sort().slice(0, TIER_PATHS_MAX);
}

function numberedFilesSuggestion(config: ZforgeConfig, trackedFiles: readonly string[]): Suggestion[] {
  if (config.numberedFiles.length > 0) return [];
  const files = numberedSuggestion(trackedFiles);
  if (files.length === 0) return [];
  return [{
    setting: 'numberedFiles',
    why: `${some(files.map((f) => named(clean(f))))} hold files that begin with a number. With this, zforge gives a change a free number before its deploy. A file that was already deployed is renamed only after a person comments \`/zforge update renumber\`. Leave it out when a tool links these files to each other (${DOCS}/daily-use.md#numbered-files).`,
    yaml: toYaml({ numberedFiles: [{ files, afterDeploy: 'ask' }] }),
  }];
}

/** Settings the project's files suggest and `config` does not have. Printed for a person; never written by zforge. */
export function githubSuggestions(g: GithubFiles, config: ZforgeConfig, trackedFiles: readonly string[]): Suggestion[] {
  return [
    ...ciSuggestion(g, config), ...titleSuggestion(g, config), ...environmentsSuggestion(g, config),
    ...tierSuggestion(config, trackedFiles), ...numberedFilesSuggestion(config, trackedFiles), ...dependabotSuggestion(g),
  ];
}

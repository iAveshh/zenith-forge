import { identityOf } from '../github/identity.js';
import { DOCS } from '../docs-url.js';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { classifyRisk, raiseOnly } from '../risk/tier.js';
import { ROADS } from '../road/road.js';
import { humanReviewerRequired, nextStage, requiredGates, type Approval, type RunFacts } from '../gates/gates.js';
import { filledFromModel, reviewerHarnesses, specPlanApprovers, type Harness, type ZforgeConfig } from '../config/schema.js';
import { approvalsFromEvents, authorisedApprovals, GhCliClient } from '../github/client.js';
import { voiceFromEnv } from '../github/voice.js';
import { LOGIN_RE } from '../github/ticket.js';
import { effortLoses } from '../harness/model-needs.js';
import { compareVersions, REVIEWER_HARNESSES, reviewerCanLimitHttp } from '../harness/index.js';
import { hasLocalResources } from '../env/schema.js';
import { hasDefaultRegistry } from '../net/hosts.js';
import { ZFORGE_JOB_NAMES, ZFORGE_WORKFLOW_FILES } from '../ci/workflow.js';
import { spawnRunner } from './runner.js';
import { githubRunWarnings, readGithubFiles } from '../install/github-files.js';
import { checkRegistry } from '../third-party/registry.js';
import { folderHash } from '../env/packs.js';
import { configImages, imageEntryKey } from '../env/resolve.js';
import { localRunModel, runModel, REVIEW_LEVELS } from '../review/level.js';
import { TEST_COMMAND_UNSET } from '../install/detect.js';
import { Blocked, config, csv, parse, parsePr, parseTier, required, UsageError } from './context.js';
import { CLAUDE_CODE_VERSION } from '../harness/claude-code.js';
import { modelNeeds } from '../harness/model-needs.js';

/** Problems beyond the schema: a configured high tier needs at least one human reviewer (A4). */
export function configProblems(cfg: ZforgeConfig): string[] {
  const out: string[] = [];
  if (cfg.approvals.reviewersOnly && cfg.reviewers.length === 0) {
    out.push('approvals.reviewersOnly: true needs at least one login in reviewers, or nobody can approve a spec or a plan');
  }
  const highUsed = cfg.tiers.default === 'high' || cfg.tiers.rules.some((r) => r.tier === 'high');
  if (highUsed && humanReviewerRequired('high') && cfg.reviewers.length === 0) {
    out.push('reviewers: the high tier is configured (tiers.default or a rule), so at least one human reviewer login is required');
  }
  return out;
}

/** Everything validate-config checks beyond the schema; `now` and `pin` are injectable so tests never depend on the wall clock or zforge's pin. */
export function validateConfigProblems(cfg: ZforgeConfig, now: Date = new Date(), pin: string = CLAUDE_CODE_VERSION): string[] {
  return [...checkRegistry(cfg.thirdParty, now).problems.map((p) => `thirdParty: ${p}`), ...configProblems(cfg), ...stackProblems(cfg), ...aiReviewProblems(cfg), ...modelProblems(cfg, pin), ...environmentsProblems(cfg), ...networkProblems(cfg), ...ciProblems(cfg)];
}

/**
 * The CI agent's Claude Code against the models it can run: its own, and the AI reviewer's. CI installs `pin` whatever
 * `agents[].version` says, so that is the version compared. Copilot is never checked.
 */
export function modelProblems(cfg: ZforgeConfig, pin: string = CLAUDE_CODE_VERSION): string[] {
  const agent = cfg.agents[0];
  if (agent?.harness !== 'claude-code') return [];
  const r = cfg.aiReview;
  const used: [setting: string, model: string | undefined][] = [
    [filledFromModel(cfg).agent ? 'model' : 'agents[0].model', agent.model],
    ...(r.enabled ? [['aiReview.model', r.model] as [string, string | undefined], ...REVIEW_LEVELS.map((l): [string, string | undefined] => [`aiReview.levels.${l}.model`, r.levels?.[l]?.model])] : []),
  ];
  return used.flatMap(([setting, model]) => {
    const need = modelNeeds(model);
    if (need === undefined || compareVersions(pin, need) >= 0) return [];
    return [`${setting}: ${model} needs Claude Code ${need} or later, and CI installs ${pin}: set ${setting} to a model ${pin} knows, or run \`zforge install\` from a newer zforge`];
  });
}

/** Where `model` does not arrive as written, or arrives where its id may mean nothing. Never an error. */
export function modelWarnings(cfg: ZforgeConfig): string[] {
  const model = cfg.model;
  if (model === undefined) return [];
  const r = cfg.aiReview;
  // A setting with another model wins over `model`: say which one, and what it keeps `model` from.
  const own: [reach: string, setting: string, value: string | undefined][] = [
    ['CI', 'agents[0].model', cfg.agents[0]?.model],
    ['local runs', 'localModel', cfg.localModel],
    ...(r.enabled
      ? [['the AI reviewer', 'aiReview.model', r.model] as [string, string, string | undefined], ...REVIEW_LEVELS.map((l): [string, string, string | undefined] => [`the reviewer at level ${l}`, `aiReview.levels.${l}.model`, r.levels?.[l]?.model])]
      : []),
  ];
  const out = own.flatMap(([reach, setting, value]) => (value === undefined || value === model ? [] : [`model: ${model} does not reach ${reach}: ${setting} is ${value}; if that is not meant, remove that line`]));
  // The rest is about one id that `model` handed to two readers; with localModel set, the local side has its own.
  const filled = filledFromModel(cfg);
  if (!filled.local) return out;
  const ci = cfg.agents[0];
  const other = cfg.localHarnesses.find((h) => h !== ci?.harness);
  if (filled.agent && ci?.auth === 'openrouter-key' && cfg.localHarnesses.includes('claude-code')) {
    out.push(`model: ${model} is an OpenRouter id (agents[0].auth is openrouter-key), and claude-code local runs get it too; set localModel`);
  } else if (filled.agent && ci !== undefined && other !== undefined) {
    out.push(`model: ${model} goes to ${ci.harness} in CI and to ${other} in local runs, so both get the same model id; if one does not know it, set agents[0].model or localModel`);
  } else if (!filled.agent && cfg.localHarnesses.includes('claude-code') && cfg.localHarnesses.includes('copilot')) {
    out.push(`model: ${model} goes to both claude-code and copilot in local runs, so both get the same model id; if one does not know it, pass \`zforge run --model\` for that one`);
  }
  return out;
}

/**
 * A thinking effort that has no effect where it goes: with Copilot, or with the model a run gets from zforge.yaml.
 * Never an error. `setting` is what a person changes.
 */
export function effortWarnings(cfg: ZforgeConfig): { setting: 'effort' | 'aiReview.effort'; what: string }[] {
  const places: [local: boolean, harness: Harness][] = [...cfg.agents.map((a): [boolean, Harness] => [false, a.harness]), ...cfg.localHarnesses.map((h): [boolean, Harness] => [true, h])];
  const out = new Map<string, 'effort' | 'aiReview.effort'>();
  for (const [setting, value] of [['effort', cfg.effort], ['aiReview.effort', cfg.aiReview.effort]] as const) {
    if (value === undefined) continue;
    const said = `${setting}: ${value} has no effect`;
    const reviewer = setting === 'aiReview.effort';
    for (const [local, harness] of places) {
      if (harness === 'copilot') {
        out.set(`${said} on Copilot runs: only Claude Code takes it`, setting);
        continue;
      }
      if (reviewer && !cfg.aiReview.enabled) continue;
      const run = local ? localRunModel : runModel;
      const stages = !reviewer ? ['build'] : ['ai-review', ...(cfg.aiReview.secondLook?.enabled === true ? ['second-look'] : [])];
      for (const tier of ['low', 'medium', 'high'] as const) {
        for (const stage of stages) {
          const model = run(cfg, harness, stage, tier);
          const lost = effortLoses(model, value);
          if (lost !== undefined) out.set(`${said} with ${model}${lost === 'high' ? ': it runs as high' : ''}`, setting);
        }
      }
    }
  }
  return [...out].map(([what, setting]) => ({ setting, what }));
}

/** The installer's placeholder for a project whose type it could not tell. */
export function stackProblems(cfg: ZforgeConfig): string[] {
  return cfg.stack.testCommand.trim() === TEST_COMMAND_UNSET ? ['stack.testCommand: not set yet; write the command that runs your tests'] : [];
}

/** An image written in `environments` needs a thirdParty entry of its name and digest (its age is checked with the registry). */
export function environmentsProblems(cfg: ZforgeConfig): string[] {
  return configImages(cfg.environments).filter((image) => {
    const key = imageEntryKey(image);
    return !cfg.thirdParty.some((e) => e.name === key.name && e.version === key.version);
  }).map((image) => `environments: image ${image} has no thirdParty entry`);
}

/** network checks beyond the schema: Claude Code only for now, and a registry for a language with no default. */
export function networkProblems(cfg: ZforgeConfig): string[] {
  const n = cfg.network;
  if (n === undefined || n.mode === 'off') return [];
  const out: string[] = [];
  if (reviewerHarnesses(cfg).some((h) => h !== 'claude-code')) {
    out.push('network limits work with Claude Code only for now; set network.mode to off or use claude-code');
  }
  if (!hasDefaultRegistry(cfg) && n.deps.length === 0) {
    out.push(`network.deps: stack.language ${JSON.stringify(cfg.stack.language)} has no default package registry; name it under network.deps (for example registry.npmjs.org) or set network.mode to off`);
  }
  return out;
}

/** ci checks beyond the schema: a required check must not share the name of a job of zforge's own workflow. */
export function ciProblems(cfg: ZforgeConfig): string[] {
  const out: string[] = [];
  (cfg.ci.requiredChecks ?? []).forEach((r, i) => {
    const name = typeof r === 'string' ? r : r.name;
    if (ZFORGE_JOB_NAMES.includes(name)) out.push(`ci.requiredChecks[${i}]: ${JSON.stringify(name)} is a job name of zforge's own workflow; its check run says nothing about your CI, so name one of your own checks`);
  });
  return out;
}

/** Whether one GitHub branch pattern admits a `zforge/<id>` branch; 'maybe' when a simple look cannot tell. */
function admitsZforge(pattern: string): 'yes' | 'no' | 'maybe' {
  if (['**', 'zforge/**', 'zforge/*'].includes(pattern)) return 'yes';
  // `?` and `+` apply to the character before them, so it is not part of the fixed prefix.
  const prefix = pattern.split(/[*[]|.[?+]/)[0]!;
  if (!prefix.startsWith('zforge/') && !'zforge/'.startsWith(prefix)) return 'no';
  // Without a `/` or `**` a pattern cannot match the slash in `zforge/<id>`.
  return pattern.includes('/') || pattern.includes('**') ? 'maybe' : 'no';
}

/** Whether a push to a `zforge/*` branch starts the workflow. */
function pushAdmitsZforge(text: string): 'yes' | 'no' | 'maybe' {
  let on: unknown;
  try {
    on = (parseYaml(text) as { on?: unknown } | null)?.on;
  } catch {
    return /^[^#\n]*\bpush\b/m.test(text) ? 'maybe' : 'no';
  }
  if (typeof on === 'string') return on === 'push' ? 'yes' : 'no';
  if (Array.isArray(on)) return on.includes('push') ? 'yes' : 'no';
  if (typeof on !== 'object' || on === null || !('push' in on)) return 'no';
  const f = ((on as { push: unknown }).push ?? {}) as Record<string, unknown>;
  const list = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).map(String);
  let branch: 'yes' | 'no' | 'maybe' = 'yes';
  if (f['branches'] !== undefined) {
    const all = list(f['branches']);
    const found = all.filter((p) => !p.startsWith('!')).map(admitsZforge);
    const negated = all.some((p) => p.startsWith('!'));
    if (found.every((x) => x === 'no')) branch = 'no';
    else branch = !negated && found.includes('yes') ? 'yes' : 'maybe';
  } else if (f['branches-ignore'] !== undefined) {
    const found = list(f['branches-ignore']).map(admitsZforge);
    if (found.includes('yes')) branch = 'no';
    else if (found.includes('maybe')) branch = 'maybe';
  } else if (f['tags'] !== undefined || f['tags-ignore'] !== undefined) {
    return 'no';
  }
  // The documented empty commit changes no file: a path filter is not judged here.
  if (branch !== 'no' && (f['paths'] !== undefined || f['paths-ignore'] !== undefined)) return 'maybe';
  return branch;
}

/** A sign that a workflow fetches or takes over the code of a pull request or of the run that started it. */
const TAKES_HEAD = /gh\s+pr\s+checkout|refs\/pull\/|\bpull\/\$\{\{|head\.(sha|ref)\b|head_(sha|ref|branch|commit)\b|^[^#\n]*\bref\s*:.*\$\{\{|download-artifact/m;

/**
 * Whether an event other than `pull_request*` and `push` can run the zforge branch's code. `create` runs the workflow on
 * the ref just created (a zforge branch, or a tag or branch a person makes from one). `issue_comment` and `workflow_run`
 * run on the default branch, so only when the text takes the head's code (or, for the latter, its artifacts).
 */
function otherEventRunsZforgeCode(text: string): boolean {
  let on: unknown;
  try {
    on = (parseYaml(text) as { on?: unknown } | null)?.on;
  } catch {
    on = [...text.matchAll(/^[^#\n]*\b(create|issue_comment|workflow_run)\b/gm)].map((m) => m[1]!);
  }
  const events = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys((on ?? {}) as object);
  return events.includes('create') || ((events.includes('issue_comment') || events.includes('workflow_run')) && TAKES_HEAD.test(text));
}

/**
 * Warnings (never errors) when `ci.enabled`, each its own sentence naming the file: a workflow of the client's (not
 * zforge's own) whose text names `pull_request` (also `_target`, `_review`, `_review_comment`), that another event can start
 * on the zforge branch's code (see above), or that a push to `zforge/*` may start, uses a secret other than GITHUB_TOKEN (`secrets.X`, `secrets['X']`,
 * `toJSON(secrets)`), `secrets: inherit`, `id-token: write`, or a self-hosted runner. The client's CI runs agent-written
 * code once a person starts it, with whatever that CI can reach. A text search cannot tell where a secret is defined
 * (repository, environment or organisation level), nor what a reusable workflow from another repository uses.
 */
export function ciSecretWarnings(cfg: ZforgeConfig, workflows: readonly { name: string; text: string }[]): string[] {
  if (!cfg.ci.enabled) return [];
  const out: string[] = [];
  const limit = 'A text search cannot tell where a secret is defined (repository, environment or organisation level), or what a reusable workflow from another repository uses.';
  for (const { name: w, text } of workflows) {
    if (ZFORGE_WORKFLOW_FILES.includes(w)) continue;
    const push = /^[^#\n]*\bpull_request(_target|_review|_review_comment)?\b/m.test(text) || otherEventRunsZforgeCode(text) ? 'yes' : pushAdmitsZforge(text);
    if (push === 'no') continue;
    const runs = `once a person starts the client's CI, agent-written code runs there with it${push === 'maybe' ? ' (if its push filter admits zforge/*)' : ''}`;
    const found = [
      ...[...text.matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]!),
      ...[...text.matchAll(/secrets\[\s*(['"])([^'"\]]+)\1\s*\]/g)].map((m) => m[2]!),
    ];
    const names = [...new Set(found)].filter((n) => n !== 'GITHUB_TOKEN');
    if (names.length > 0) {
      out.push(`ci.enabled: ${w} uses secrets (${names.slice(0, 5).join(', ')}${names.length > 5 ? ', ...' : ''}); ${runs} with them. ${limit}`);
    }
    if (/toJSON\(\s*secrets\s*\)/i.test(text)) out.push(`ci.enabled: ${w} passes all secrets on with toJSON(secrets); ${runs} with every secret it can reach. ${limit}`);
    if (/^[^#\n]*\bsecrets\s*:\s*inherit\b/m.test(text)) out.push(`ci.enabled: ${w} has \`secrets: inherit\`, which hands every secret to a called workflow; ${runs} with them. ${limit}`);
    if (/^[^#\n]*\bid-token\s*:\s*write\b/m.test(text)) out.push(`ci.enabled: ${w} has \`id-token: write\` (cloud access with no stored secret); ${runs} with that access.`);
    if (/^[^#\n]*\bruns-on\s*:.*self-hosted/m.test(text) || /^[^#\n]*\bruns-on\s*:\s*\n(?:\s*-.*\n)*?\s*-\s*self-hosted/m.test(text)) out.push(`ci.enabled: ${w} runs on a self-hosted runner; ${runs} on a machine of the client's, with whatever it can reach.`);
  }
  return out;
}

/** Warning (never an error) when `ci.enabled` and `environments` asks for local resources: the client's CI does not start them. */
export function ciEnvironmentWarnings(cfg: ZforgeConfig): string[] {
  if (!cfg.ci.enabled || !hasLocalResources(cfg.environments)) return [];
  return [`ci.enabled with environments: your own CI must provide the same services (${DOCS}/guides/services.md#services-in-your-own-ci), or tests that need them fail there`];
}

/** Warning (never an error) when `aiReview.levelByTier.low` is set but no change can get the low tier. */
export function tierLevelWarnings(cfg: ZforgeConfig): string[] {
  if (cfg.aiReview.levelByTier?.low === undefined) return [];
  if (cfg.tiers.default === 'low') return [];
  if (cfg.tiers.rules.some((r) => r.tier === 'low' && (r.labels?.length ?? 0) > 0)) return [];
  return ["aiReview.levelByTier.low is set, but a change normally cannot get the low tier: tiers.default is not low and no tier rule for low has labels. The tier is set from the issue's labels (or tiers.default) when the spec is drafted, before any file changes, and later only raised; a path rule for low counts only if a pull request already exists then. Set tiers.default: low, add a label rule for low, or remove levelByTier.low"];
}

/**
 * Warnings (never errors) when `ci.enabled`: a workflow of the client's (not zforge's own) that can post check runs
 * or commit statuses (`checks: write`, `statuses: write`, `write-all`) or sets no top-level `permissions:` (a `permissions:` on a job only does not count; the repository
 * default may be write). Agent-written code runs in the client's CI once a person approves it, so it could post a
 * report under a required name. `workflows` are the files under .github/workflows with their text.
 */
export function ciWorkflowPermissionWarnings(cfg: ZforgeConfig, workflows: readonly { name: string; text: string }[]): string[] {
  if (!cfg.ci.enabled) return [];
  const out: string[] = [];
  const fix = 'give the workflow `permissions: contents: read`; agent-written code that runs there could post a report under a required check name';
  for (const { name, text } of workflows) {
    if (ZFORGE_WORKFLOW_FILES.includes(name)) continue;
    const has = (re: RegExp): boolean => re.test(text);
    const found = [
      has(/^[^#\n]*\bchecks\s*:\s*write\b/m) ? 'checks: write' : null,
      has(/^[^#\n]*\bstatuses\s*:\s*write\b/m) ? 'statuses: write' : null,
      has(/^[^#\n]*\bpermissions\s*:\s*write-all\b/m) ? 'write-all' : null,
    ].filter((x): x is string => x !== null);
    if (found.length > 0) out.push(`ci.enabled: ${name} grants ${found.join(', ')}; ${fix}.`);
    else if (!has(/^permissions\s*:/m)) out.push(`ci.enabled: ${name} has no top-level \`permissions:\` key, so it gets the repository default (possibly write); ${fix}.`);
  }
  return out;
}

/** aiReview checks beyond the schema (only when the reviewer is enabled). */
export function aiReviewProblems(cfg: ZforgeConfig): string[] {
  const r = cfg.aiReview;
  if (!r.enabled) return [];
  const out: string[] = [];
  // The reviewer runs on the CI agent's harness and on each local harness: every one must be able to hold the reviewer
  // to its allowance (REVIEWER_HARNESSES), whatever aiReview.e2e allows.
  for (const h of reviewerHarnesses(cfg)) {
    if (!reviewerCanLimitHttp(h)) out.push(`aiReview.enabled: the AI reviewer needs a harness that can hold it to its allowance (${REVIEWER_HARNESSES.join(', ')}); ${h} cannot`);
  }
  if (r.depth === 'thorough' && (r.level !== undefined || r.levelByTier !== undefined)) out.push('aiReview.depth: thorough is the old name of level max; remove depth and set aiReview.level: max');
  const first = cfg.agents[0];
  if (first?.harness === 'claude-code' && first.auth === 'openrouter-key') {
    for (const l of REVIEW_LEVELS) {
      const m = r.levels?.[l]?.model;
      if (m !== undefined && !m.startsWith('anthropic/')) out.push(`aiReview.levels.${l}.model: claude-code on OpenRouter runs Claude models only: set model to an anthropic/ id`);
    }
  }
  r.rules.forEach((rule, i) => {
    if (rule.check.trim() === '') out.push(`aiReview.rules[${i}].check: must not be empty`);
    if (rule.paths.length === 0 || rule.paths.some((p) => p.trim() === '')) out.push(`aiReview.rules[${i}].paths: needs at least one non-empty glob`);
  });
  const e = r.e2e;
  if (e === undefined) return out;
  if (e.ready !== undefined && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(e.ready)) {
    out.push('aiReview.e2e.ready: must be an http://localhost or http://127.0.0.1 URL');
  }
  if (!Number.isInteger(e.readyTimeoutSeconds) || e.readyTimeoutSeconds < 1) out.push('aiReview.e2e.readyTimeoutSeconds: must be a positive whole number');
  if (e.use.length > 0 && (e.start === undefined || e.start.trim() === '')) out.push('aiReview.e2e.use: browser or api needs aiReview.e2e.start');
  return out;
}

/**
 * Item 7: an approval given early must not cover code pushed later. Warn (never refuse) when the default branch does not
 * dismiss stale pull request approvals: classic protection's dismiss_stale_reviews, or a ruleset's
 * dismiss_stale_reviews_on_push or require_last_push_approval (A11). Classic protection needs admin to read: unreadable
 * is "could not be checked", never "absent".
 */
export function staleApprovalWarning(branch: string, r: { classic: 'yes' | 'no' | 'unreadable'; rules: 'yes' | 'no' | 'unreadable' }): string | null {
  if (r.classic === 'yes' || r.rules === 'yes') return null;
  const fix = `turning on "Dismiss stale pull request approvals when new commits are pushed" (branch protection) or "Dismiss stale pull request approvals" / "Require approval of the most recent reviewable push" (a ruleset) is recommended; see ${DOCS}/guides/set-up-by-hand.md#protect-the-default-branch. On the high tier with a deploy, the deploy adds a commit that dismisses the reviewer's approval, so approve once more before you merge`;
  if (r.classic === 'unreadable' || r.rules === 'unreadable') {
    return `could not check whether ${branch} dismisses stale pull request approvals (${r.classic === 'unreadable' ? 'branch protection needs admin access to read' : 'branch protection: off'}; rulesets: ${r.rules === 'unreadable' ? 'unreadable' : 'none that dismiss'}). If it does not, an approval given early also covers code pushed later: ${fix}`;
  }
  return `${branch} does not dismiss stale pull request approvals: an approval given early also covers code pushed later. ${fix[0]!.toUpperCase()}${fix.slice(1)}`;
}

function readWorkflowFile(name: string): string | null {
  try {
    return readFileSync(join('.github', 'workflows', name), 'utf8');
  } catch {
    return null;
  }
}

/** Every .yml/.yaml file under .github/workflows of the checked-out repository (none when the folder is missing). */
function readWorkflowFiles(): { name: string; text: string }[] {
  try {
    return readdirSync(join('.github', 'workflows')).filter((n) => /\.ya?ml$/.test(n)).sort().flatMap((name) => {
      const text = readWorkflowFile(name);
      return text === null ? [] : [{ name, text }];
    });
  } catch {
    return [];
  }
}

export async function validateConfig(argv: string[]): Promise<number> {
  const v = parse(argv, { reviewers: { type: 'boolean' }, 'deploy-approval': { type: 'boolean' }, 'baseline-tests': { type: 'boolean' }, 'ci-wait-minutes': { type: 'boolean' }, 'app-bot-id': { type: 'boolean' }, remote: { type: 'boolean' }, repo: { type: 'string' }, 'pack-hash': { type: 'string' } });
  // --pack-hash <dir>: the folder hash a person writes into environments.packs.<id>; needs no config.
  if (typeof v['pack-hash'] === 'string') {
    process.stdout.write(`${folderHash(v['pack-hash'])}\n`);
    return 0;
  }
  const cfg = config(v);
  const problems = validateConfigProblems(cfg);
  if (problems.length > 0) throw new Blocked('invalid config', problems);
  const workflows = readWorkflowFiles();
  for (const w of ciSecretWarnings(cfg, workflows)) process.stderr.write(`warning: ${w}
`);
  for (const w of ciEnvironmentWarnings(cfg)) process.stderr.write(`warning: ${w}\n`);
  for (const w of ciWorkflowPermissionWarnings(cfg, workflows)) process.stderr.write(`warning: ${w}\n`);
  for (const w of tierLevelWarnings(cfg)) process.stderr.write(`warning: ${w}\n`);
  for (const w of modelWarnings(cfg)) process.stderr.write(`warning: ${w}\n`);
  for (const w of effortWarnings(cfg)) process.stderr.write(`warning: ${w.what}\n`);
  for (const w of githubRunWarnings(readGithubFiles('.'), cfg)) process.stderr.write(`warning: ${w}\n`);
  // --remote [--repo o/r]: the repository settings zforge relies on, read with the caller's gh (warnings only).
  if (v['remote'] === true) {
    const branch = cfg.codeHost.defaultBranch;
    let w: string | null;
    try {
      w = staleApprovalWarning(branch, await ghClient(v).staleReviewDismissal(branch));
    } catch (e) {
      w = `could not check the protection of ${branch}: ${(e as Error).message}`;
    }
    if (w !== null) process.stderr.write(`warning: ${w}\n`);
  }
  // --reviewers: print the configured reviewer logins (comma-separated) for the trusted workflow.
  // --deploy-approval: print deploy.approval, so the workflow's comments name the right human step.
  // --baseline-tests: print stack.baselineTests (true or false), so the workflow measures the baseline or not.
  // --ci-wait-minutes: print ci.waitMinutes (read at run time, not rendered), the longest wait for the client's checks.
  const out = v['reviewers'] === true ? cfg.reviewers.join(',') : v['deploy-approval'] === true ? cfg.deploy.approval
    : v['baseline-tests'] === true ? String(cfg.stack.baselineTests) : v['ci-wait-minutes'] === true ? String(cfg.ci.waitMinutes) : v['app-bot-id'] === true ? String(identityOf(cfg).appId ?? 0) : 'ok';
  process.stdout.write(`${out}\n`);
  return 0;
}

export function ghClient(v: Record<string, unknown>): GhCliClient {
  const repo = typeof v['repo'] === 'string' ? v['repo'] : process.env['GITHUB_REPOSITORY'];
  if (!repo) throw new UsageError('--repo or GITHUB_REPOSITORY is required with --pr or --remote');
  try {
    return new GhCliClient(spawnRunner, repo, voiceFromEnv());
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

export async function classify(argv: string[]): Promise<number> {
  const v = parse(argv, {
    pr: { type: 'string' },
    repo: { type: 'string' },
    paths: { type: 'string' },
    labels: { type: 'string' },
    floor: { type: 'string' },
    issue: { type: 'string' },
  });
  const cfg = config(v);
  let changedPaths: string[] | null = csv(v['paths']);
  let labels = csv(v['labels']);
  if (typeof v['pr'] === 'string') {
    if (v['paths'] !== undefined || v['labels'] !== undefined) throw new UsageError('--pr cannot be combined with --paths/--labels');
    const pr = parsePr(v['pr']);
    const gh = ghClient(v);
    changedPaths = await gh.changedPaths(pr);
    // Current labels plus every label ever added: removing a risk label (e.g. by the agent's gh pr edit) never lowers.
    const added = (await gh.labelEvents(pr)).filter((e) => e.action === 'labeled').map((e) => e.label);
    labels = [...new Set([...(await gh.labels(pr)), ...added])];
  }
  if (typeof v['issue'] === 'string') {
    if (v['paths'] !== undefined || v['labels'] !== undefined) throw new UsageError('--issue cannot be combined with --paths/--labels');
    labels = [...new Set([...labels, ...(await ghClient(v).issueLabels(parsePr(v['issue'])))])];
  }
  let tier = classifyRisk(cfg, { changedPaths, labels });
  if (typeof v['floor'] === 'string') tier = raiseOnly(tier, parseTier(v['floor'], 'floor'));
  process.stdout.write(tier + '\n');
  return 0;
}

const BOOLS = ['specDrafted', 'planDrafted', 'built', 'verified', 'deployed'] as const;

function parseJson(text: string, flag: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UsageError(`--${flag} is not valid JSON: ${(e as Error).message}`);
  }
}

export function parseFacts(text: string): RunFacts {
  const o = parseJson(text, 'facts');
  if (typeof o !== 'object' || o === null || Array.isArray(o)) throw new UsageError('--facts must be a JSON object');
  const r = o as Record<string, unknown>;
  for (const k of BOOLS) if (typeof r[k] !== 'boolean') throw new UsageError(`--facts.${k} must be a boolean`);
  if (r['reviewApproved'] !== undefined && typeof r['reviewApproved'] !== 'boolean') throw new UsageError('--facts.reviewApproved must be a boolean');
  const asking = r['changesRequested'];
  if (asking !== undefined && (!Array.isArray(asking) || asking.some((l) => typeof l !== 'string'))) throw new UsageError('--facts.changesRequested must be a list of logins');
  for (const k of ['specUpdatedAt', 'planUpdatedAt', 'specWrittenAt', 'planWrittenAt', 'planUnraisedAt', 'specUnraisedAt', 'aiFirstReviewAt', 'deployUpdatedAt', 'ticketChangedAt']) {
    if (r[k] !== undefined && (typeof r[k] !== 'string' || Number.isNaN(Date.parse(r[k])))) {
      throw new UsageError(`--facts.${k} must be an ISO timestamp string`);
    }
  }
  if (r['aiReview'] !== undefined) parseAiReview(r['aiReview']);
  if (r['ci'] !== undefined) parseCi(r['ci']);
  if (r['road'] !== undefined) parseRoad(r['road']);
  if (r['scan'] !== undefined) parseScan(r['scan']);
  if (r['checks'] !== undefined) parseChecks(r['checks']);
  if (r['specQuestions'] !== undefined) parseSpecQuestions(r['specQuestions']);
  return r as unknown as RunFacts;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Exactly the shape of SpecQuestions: numbers, a login, times and booleans. Anything more is refused, so no words of an
 * agent can travel in this fact to a prompt.
 */
function parseSpecQuestions(x: unknown): void {
  const object = (v: unknown, keys: string[]): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).every((k) => keys.includes(k));
  const bad = (what: string): never => {
    throw new UsageError(`--facts.specQuestions${what}`);
  };
  if (!object(x, ['count', 'needsAnswer', 'approved', 'settled'])) bad(' must be {count, needsAnswer, settled, approved?}');
  const q = x as Record<string, unknown>;
  const count = q['count'];
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) bad('.count must be a whole number');
  for (const k of ['needsAnswer', 'settled']) {
    const list = q[k];
    if (!Array.isArray(list) || list.some((n) => !Number.isInteger(n) || (n as number) < 1 || (n as number) > (count as number))) bad(`.${k} must be a list of question numbers`);
  }
  const a = q['approved'];
  if (a === undefined) return;
  const time = (v: unknown): boolean => typeof v === 'string' && ISO_TIME.test(v) && !Number.isNaN(Date.parse(v));
  if (!object(a, ['by', 'at', 'since', 'until', 'words']) || typeof a['by'] !== 'string' || !LOGIN_RE.test(a['by']) || !time(a['at']) || !time(a['since']) || !time(a['until']) || typeof a['words'] !== 'boolean') {
    bad('.approved must be {by: login, at: ISO time, since: ISO time, until: ISO time, words: boolean}');
  }
}

/** Only what nextStage reads; an unknown road must not read as the normal one. */
function parseRoad(x: unknown): void {
  const road = typeof x === 'object' && x !== null ? (x as Record<string, unknown>)['road'] : undefined;
  if (!(ROADS as readonly unknown[]).includes(road)) throw new UsageError(`--facts.road.road must be one of ${ROADS.join(', ')}`);
}

const SCAN_STATES = ['clean', 'fix', 'person', 'failed', 'unscanned'];

function parseScan(x: unknown): void {
  const s = (typeof x === 'object' && x !== null ? x : {}) as Record<string, unknown>;
  if (typeof s['state'] !== 'string' || !SCAN_STATES.includes(s['state']) || !Number.isInteger(s['rounds']) || (s['rounds'] as number) < 0) {
    throw new UsageError(`--facts.scan must be {state: ${SCAN_STATES.join('|')}, rounds: whole number}`);
  }
}

const CHECKS_STATES = ['clean', 'fix', 'person', 'none', 'unfinished', 'unchecked'];

function parseChecks(x: unknown): void {
  const c = (typeof x === 'object' && x !== null ? x : {}) as Record<string, unknown>;
  if (typeof c['state'] !== 'string' || !CHECKS_STATES.includes(c['state']) || !Number.isInteger(c['rounds']) || (c['rounds'] as number) < 0) {
    throw new UsageError(`--facts.checks must be {state: ${CHECKS_STATES.join('|')}, rounds: whole number}`);
  }
}

const CI_STATES = ['green', 'pending', 'missing', 'failed', 'unknown'];

function parseCi(x: unknown): void {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) throw new UsageError('--facts.ci must be an object');
  const c = x as Record<string, unknown>;
  for (const k of ['enabled', 'waited']) if (typeof c[k] !== 'boolean') throw new UsageError(`--facts.ci.${k} must be a boolean`);
  if (typeof c['state'] !== 'string' || !CI_STATES.includes(c['state'])) throw new UsageError(`--facts.ci.state must be one of ${CI_STATES.join(', ')}`);
  if (typeof c['fixRounds'] !== 'number' || !Number.isInteger(c['fixRounds']) || c['fixRounds'] < 0) throw new UsageError('--facts.ci.fixRounds must be a whole number');
}

const AI_BOOLS = ['enabled', 'reviewedCode', 'green', 'repliesNewer', 'onlyDecisionsOpen', 'onlyAnsweredDecisions', 'fixNoop', 'resumeRequested', 'paused', 'overridden'] as const;

function parseAiReview(x: unknown): void {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) throw new UsageError('--facts.aiReview must be an object');
  const a = x as Record<string, unknown>;
  for (const k of AI_BOOLS) if (typeof a[k] !== 'boolean') throw new UsageError(`--facts.aiReview.${k} must be a boolean`);
  // Optional (an older caller leaves it out): when given, a boolean.
  for (const k of ['reviewerOwed', 'rerunReviewOnResume']) if (a[k] !== undefined && typeof a[k] !== 'boolean') throw new UsageError(`--facts.aiReview.${k} must be a boolean`);
  if (a['greenAt'] !== undefined && (typeof a['greenAt'] !== 'string' || Number.isNaN(Date.parse(a['greenAt'])))) {
    throw new UsageError('--facts.aiReview.greenAt must be an ISO timestamp string');
  }
  if (a['accepted'] !== undefined) {
    const x = a['accepted'] as { criteria?: unknown; at?: unknown } | null;
    if (!Array.isArray(x?.criteria) || x.criteria.some((n) => !Number.isInteger(n) || (n as number) < 1) || typeof x.at !== 'string' || Number.isNaN(Date.parse(x.at))) {
      throw new UsageError('--facts.aiReview.accepted must be {criteria: numbers, at: ISO timestamp}');
    }
  }
}

/**
 * The config decides whether the AI reviewer runs, not the facts: off drops any aiReview fact; on without one (an
 * older caller) means nothing was reviewed (fail closed).
 */
function withAiReview(facts: RunFacts, enabled: boolean): RunFacts {
  const { aiReview, ...rest } = facts;
  if (!enabled) return rest;
  return {
    ...rest,
    aiReview: { ...(aiReview ?? {
      reviewedCode: false, green: false, repliesNewer: false, onlyDecisionsOpen: false, onlyAnsweredDecisions: false, fixNoop: false,
      resumeRequested: false, paused: false, overridden: false,
    }), enabled: true },
  };
}

export function parseApprovals(text: string): Approval[] {
  const o = parseJson(text, 'approvals');
  if (!Array.isArray(o)) throw new UsageError('--approvals must be a JSON array');
  return o.map((a, i) => {
    const r = a as Record<string, unknown> | null;
    if (!r || (r['gate'] !== 'spec' && r['gate'] !== 'plan' && r['gate'] !== 'deploy') || typeof r['actor'] !== 'string' || (r['at'] !== undefined && typeof r['at'] !== 'string')) {
      throw new UsageError(`--approvals[${i}] must be {gate: spec|plan|deploy, actor: string, at?: string}`);
    }
    return r as unknown as Approval;
  });
}

function extraBots(v: Record<string, unknown>): string[] {
  return typeof v['bots'] === 'string' ? csv(v['bots']) : [];
}

export async function nextStageCmd(argv: string[]): Promise<number> {
  const v = parse(argv, {
    tier: { type: 'string' },
    facts: { type: 'string' },
    pr: { type: 'string' },
    repo: { type: 'string' },
    approvals: { type: 'string' },
    bots: { type: 'string' },
  });
  const tier = parseTier(required(v, 'tier'));
  const facts = parseFacts(required(v, 'facts'));
  let approvals: Approval[];
  if (typeof v['approvals'] === 'string' && typeof v['pr'] === 'string') throw new UsageError('--approvals cannot be combined with --pr');
  let cfg: ZforgeConfig;
  if (typeof v['approvals'] === 'string') {
    approvals = parseApprovals(v['approvals']);
    cfg = config(v);
  } else if (typeof v['pr'] === 'string') {
    const pr = parsePr(v['pr']);
    const gh = ghClient(v);
    cfg = config(v);
    // Approver authority (A6): no [bot] login, and write, maintain or admin on the repository (failed lookup: ignored);
    // with approvals.reviewersOnly, spec and plan only from a reviewer.
    approvals = await authorisedApprovals(approvalsFromEvents(await gh.labelEvents(pr)), (l) => gh.permission(l), extraBots(v), specPlanApprovers(cfg));
  } else {
    throw new UsageError('--pr or --approvals is required');
  }
  const f = withAiReview(facts, cfg.aiReview.enabled);
  process.stdout.write(nextStage(requiredGates(cfg, tier), approvals, ['github-actions[bot]', ...extraBots(v)], f, tier, cfg.deploy.approval) + '\n');
  return 0;
}

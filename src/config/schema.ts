import { z } from 'zod';
import { environmentsSchema, safeText } from '../env/schema.js';
import { isHostName } from '../net/hosts.js';
import { MIN_NODE_TOOL, TOOL_VERSION_RE } from '../stack/tools.js';

export type Harness = 'claude-code' | 'copilot' | 'cursor';
export type Tier = 'low' | 'medium' | 'high';
export type Gate = 'spec' | 'plan' | 'deploy';
/** The values of Claude Code's `--effort`; only these may reach a command line. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];
export type AuthKind = 'anthropic-key' | 'openrouter-key' | 'openai-compatible' | 'claude-licence' | 'copilot-org' | 'copilot-licence';

/** One agent: the harness that runs and how it signs in. */
export interface AgentEntry {
  harness: Harness;
  auth: AuthKind;
  model?: string;
  version?: string;
  baseUrl?: string;
  secret?: string;
}

/** A Jira Cloud site host: the Jira token is sent to this host (or to api.atlassian.com) and nowhere else. */
export const JIRA_SITE_RE = /^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/;
/** The repository secret that holds the Jira API token (jira.tickets). */
export const JIRA_SECRET = 'JIRA_API_TOKEN';
/** The repository secret that holds zforge's Jira e-mail when jira.email is not set (a public repository keeps it out of zforge.yaml). */
export const JIRA_EMAIL_SECRET = 'JIRA_EMAIL';
/** The repository secret that holds the private key of the project's own GitHub App (github.app). */
export const APP_KEY_SECRET = 'ZFORGE_GITHUB_APP_KEY';
/** The secret that holds the key of the monitoring tool (`alerts`): only the alerts workflow has it. */
export const ALERTS_SECRET = 'ALERTS_TOKEN';
/** The GitHub environment of the alerts workflow, which holds that secret: open to the default branch only, no reviewers. */
export const ALERTS_ENVIRONMENT = 'zforge-alerts';
/** The Jira issue link type whose inward links block a ticket, when jira.blocksLinkType is not set. */
export const JIRA_BLOCKS_DEFAULT = 'Blocks';

/** What a config that still names OpenCode is told (docs/decisions.md, 2026-12-16). */
export const OPENCODE_REMOVED = 'OpenCode support was removed (2026-12-16); use claude-code or copilot';
/** The removal message for an `opencode` value; otherwise zod's own message (or `fallback`). */
const harnessError = (fallback?: string) => (iss: { input?: unknown }): string | undefined => (iss.input === 'opencode' ? OPENCODE_REMOVED : fallback);
const harness = z.enum(['claude-code', 'copilot', 'cursor'], { error: harnessError() });
/** Every harness id the config accepts (implemented or not; see IMPLEMENTED_HARNESSES in src/harness/index.ts). */
export const HARNESS_IDS = harness.options;
/**
 * Harnesses a member may run locally: the implemented ones (IMPLEMENTED_HARNESSES in src/harness/index.ts, which this
 * module cannot import without a cycle; test/config.test.ts keeps the two equal).
 */
export const LOCAL_HARNESS_IDS = ['claude-code', 'copilot'] as const satisfies readonly Harness[];
/**
 * Harnesses whose adapter has the reviewer allowance (`HeadlessOpts.reviewer`); src/harness/index.ts re-exports it.
 * OpenCode support was removed (2026-12-16), so it has no adapter at all. Copilot has none: it documents no
 * path-scoped read deny, so its reviewer could read /proc/self/environ (the credential).
 */
export const REVIEWER_HARNESSES = ['claude-code'] as const satisfies readonly Harness[];

/**
 * The harnesses the AI reviewer would run on: the CI agent's (the workflow's reviewer) and every local harness (a
 * member's `zforge run` of ai-review). One list for CI, local runs, validate-config, the installer and the status app.
 */
export function reviewerHarnesses(c: { agents: readonly Pick<AgentEntry, 'harness'>[]; localHarnesses: readonly Harness[] }): Harness[] {
  return [...new Set<Harness>([...c.agents.map((a) => a.harness), ...c.localHarnesses])];
}

/** The CI reviewer's harness: the CI agent's, else (agents: []) the first local harness; undefined when there is none. */
export function ciReviewerHarness(c: { agents: readonly Pick<AgentEntry, 'harness'>[]; localHarnesses: readonly Harness[] }): Harness | undefined {
  return c.agents[0]?.harness ?? c.localHarnesses[0];
}

/**
 * `aiReview.enabled` when zforge.yaml does not set it (owner, 2026-12-19): on when every harness the reviewer would
 * run on can run it (REVIEWER_HARNESSES), off when one cannot or there is none. An explicit value always wins.
 */
export function aiReviewDefault(c: { agents: readonly Pick<AgentEntry, 'harness'>[]; localHarnesses: readonly Harness[] }): boolean {
  const hs = reviewerHarnesses(c);
  return hs.length > 0 && hs.every((h) => (REVIEWER_HARNESSES as readonly Harness[]).includes(h));
}
const tier = z.enum(['low', 'medium', 'high']);
const gate = z.enum(['spec', 'plan', 'deploy']);

export const thirdPartyEntry = z.strictObject({
  name: z.string().min(1),
  version: z.string().min(1),
  license: z.string().min(1),
  reviewedAt: z.string().min(1),
  source: z.string().min(1),
});

/** Exact semver (no ranges, no `v` prefix, no build metadata): safe to interpolate into a shell line. */
export const EXACT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

const exactVersion = z.string().regex(EXACT_SEMVER, 'must be an exact semver version such as 1.2.3 (no ranges, no v prefix)');
const secretName = (example: string) => z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, `must be an environment variable name such as ${example}`);

/**
 * The agent's `secret` is sent to the configured endpoint, so it may not name a GitHub, Actions, runner or loader
 * variable (that would hand, for example, the job token to a third party) or one the shell or Node reads.
 */
const RESERVED_SECRET = /^(?:(?:GITHUB_|GH_|ACTIONS_|RUNNER_|LD_)|(?:PATH|HOME|SHELL|BASH_ENV|ENV|NODE_OPTIONS)$)/;

/**
 * A tool version of stack.tools, interpolated into the workflow. A string only: unquoted, YAML reads 3.10 as the number
 * 3.1.
 */
const toolVersion = z.string({ error: 'must be a version in quotes, such as "3.12"' }).regex(TOOL_VERSION_RE, 'must be a version such as "3.12" or "22.x"');
const stackTools = z
  .strictObject({
    node: toolVersion
      // Not a version at all: the message above says so, not this one.
      .refine((v) => !(Number(v.split('.')[0]) < MIN_NODE_TOOL), `zforge's own tools need Node ${MIN_NODE_TOOL} or later`)
      .optional(),
    python: toolVersion.optional(),
    java: toolVersion.optional(),
    go: toolVersion.optional(),
    dotnet: toolVersion.optional(),
  })
  .refine((t) => Object.keys(t).length > 0, 'needs at least one tool; remove the line when there is none');

/** `model` is interpolated into the workflow and passed to a harness CLI, so its characters are restricted. */
export const modelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/, 'must be a model id of letters, digits and . _ : / - starting with a letter or digit (128 at most)');

const effort = z.enum(EFFORTS, { error: 'must be low, medium, high, xhigh or max' });

/**
 * `smallTickets.notCounted` when zforge.yaml does not set it: files whose lines do not make a change larger
 * (docs/superpowers/specs/2026-12-27-small-tickets-design.md); a deleted file always counts. Matched as measureChange
 * does: dot files too, upper and lower case alike.
 */
export const SMALL_NOT_COUNTED: readonly string[] = [
  '**/test/**', '**/tests/**', '**/__tests__/**', '**/*.test.*', '**/*.spec.*', '**/test_*.py', '**/*_test.py', '**/*_test.go', 'src/test/**',
  'docs/**', '**/*.md',
];

/** Database migrations and schemas, as file patterns. */
export const MIGRATION_PATTERNS: readonly string[] = [
  '**/migrations/**', '**/migration/**', '**/*.sql', '**/db/migrate/**', '**/db/schema.rb', '**/alembic/versions/**',
];

/** Package, lock and build files, as file patterns. */
export const PACKAGE_FILES: readonly string[] = [
  '**/package.json', '**/package-lock.json', '**/npm-shrinkwrap.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/bun.lock', '**/bun.lockb',
  '**/requirements*.txt', '**/requirements/**/*.{txt,in}', '**/setup.py', '**/setup.cfg', '**/pdm.lock', '**/pyproject.toml', '**/Pipfile', '**/Pipfile.lock', '**/poetry.lock', '**/uv.lock',
  '**/deno.lock', '**/pnpm-workspace.yaml', '**/*.gemspec', '**/mix.exs', '**/mix.lock', '**/pubspec.yaml', '**/pubspec.lock',
  '**/go.work', '**/go.work.sum', '**/go.mod', '**/go.sum', '**/Cargo.toml', '**/Cargo.lock', '**/Gemfile', '**/Gemfile.lock', '**/composer.json', '**/composer.lock',
  '**/pom.xml', '**/*.gradle', '**/*.gradle.kts', '**/gradle.properties', '**/gradle.lockfile', '**/libs.versions.toml',
  '**/gradle-wrapper.properties', '**/*.csproj', '**/*.fsproj', '**/packages.config', '**/packages.lock.json', '**/Directory.Packages.props',
];

const DOCKER_PATTERNS = ['**/Dockerfile*', '**/*.Dockerfile', '**/Containerfile', '**/docker-compose*', '**/compose.{yml,yaml}', '**/compose.*.{yml,yaml}'];

/** Package, lock, build and Docker files. */
export const PACKAGE_PATTERNS: readonly string[] = [...PACKAGE_FILES, ...DOCKER_PATTERNS];

/** `.github/` and the files that steer the agents or zforge, where a few lines change what every later run does. */
export const STEERING_PATTERNS: readonly string[] = ['.github/**', '**/CLAUDE.md', '**/AGENTS.md', '**/.claude/**', '**/zforge.yaml'];

/**
 * `smallTickets.never`: migrations, package and lock files, Dockerfiles, `.github/`, and the files that steer the agents.
 * Wins over `notCounted`.
 */
export const SMALL_NEVER: readonly string[] = [
  ...MIGRATION_PATTERNS,
  ...PACKAGE_PATTERNS,
  ...STEERING_PATTERNS,
];

const filePatterns = z.array(z.string().min(1, 'must be a file pattern such as "docs/**"'));
const wholeFrom1 = (max: number) => {
  const error = `must be a whole number from 1 to ${max}`;
  return z.number({ error }).int(error).min(1, error).max(max, error);
};

const REPAIR_LINES = 'must be a whole number from 0 to 200';
const reviewLevelSchema = z.enum(['low', 'balanced', 'max']);
const levelEntry = z.strictObject({ model: modelId });

const agentEntry = z.strictObject({
  harness,
  auth: z.enum(['anthropic-key', 'openrouter-key', 'openai-compatible', 'claude-licence', 'copilot-org', 'copilot-licence']),
  /** `model` and `baseUrl` are interpolated into the workflow, so their characters are restricted. */
  model: modelId.optional(),
  version: exactVersion.optional(),
  baseUrl: z.string().regex(/^https:\/\/[A-Za-z0-9._:/-]+$/, 'must be an https URL of letters, digits and . _ : / -').optional(),
  /** Name of the secret that holds the endpoint's key (openai-compatible only). */
  secret: secretName('LLM_API_KEY')
    .refine((n) => !RESERVED_SECRET.test(n), 'is a reserved variable name; store the endpoint key under its own name such as LLM_API_KEY')
    .optional(),
});

/** The secret names of the fixed sign-ins; an `openai-compatible` endpoint key may not reuse one of them. */
const OTHER_SIGN_IN_SECRETS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'COPILOT_GITHUB_TOKEN'];

/**
 * Name of the repository secret the agent step holds for this entry (null when the job token signs in). Mirrors
 * `ciAuth(entry).secretName` of the adapters (test/conformance.test.ts keeps the two equal); the config uses it to
 * keep the agent credential out of `deploy.secrets`.
 */
export function agentSecretName(a: Pick<AgentEntry, 'harness' | 'auth' | 'secret'>): string | null {
  switch (a.auth) {
    case 'anthropic-key': return 'ANTHROPIC_API_KEY';
    case 'claude-licence': return 'CLAUDE_CODE_OAUTH_TOKEN';
    case 'openrouter-key': return 'OPENROUTER_API_KEY';
    case 'copilot-licence': return 'COPILOT_GITHUB_TOKEN';
    case 'copilot-org': return null;
    case 'openai-compatible': return a.secret ?? null;
  }
}

/** Sign-in options each harness supports. cursor has none: it is accepted only through the legacy `harness:` key. */
const AUTH_BY_HARNESS: Record<Harness, readonly AuthKind[]> = {
  'claude-code': ['anthropic-key', 'claude-licence', 'openrouter-key'],
  copilot: ['copilot-licence', 'copilot-org', 'openrouter-key', 'openai-compatible'],
  cursor: [],
};

/** One network allow-list entry: an exact host name, nothing else (see src/net/hosts.ts). */
const hostEntry = z.string().refine(isHostName, { error: (iss) => `${JSON.stringify(iss.input)} is not an exact host name (lower-case, with a dot; no wildcard, port, path or IP address)` });

export type NetworkMode = 'off' | 'report' | 'enforce';

/** Which settings of a parsed config were filled from `model` (they cannot be told apart by value). */
const FILLED = new WeakMap<object, { agent: boolean; local: boolean }>();
export function filledFromModel(c: object): { agent: boolean; local: boolean } {
  return FILLED.get(c) ?? { agent: false, local: false };
}

/** The key is sent to this address: https, and nothing in it that could carry a second credential. */
function isAlertsUrl(v: string): boolean {
  if (!/^https:\/\/[^\s?#@\\]+$/.test(v)) return false;
  try {
    return new URL(v).hostname !== '';
  } catch {
    return false;
  }
}
/** Names that the alerts command may not get as a secret: the runner's own, and what decides how a program starts. */
const ALERTS_RESERVED = /^(?:(?:GITHUB_|GH_|ACTIONS_|RUNNER_|LD_|INPUT_)|(?:PATH|HOME|LANG|CI|SHELL|BASH_ENV|ENV|NODE_OPTIONS)$)/;

const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,99}$/, 'must be the short name of the tool, such as acme (small letters, digits, - and _)');

/** Production alerts that open tickets (docs/superpowers/specs/2027-01-02-alert-tickets-design.md). */
const alertsSchema = z.strictObject({
  source: z.enum(['sentry', 'glitchtip', 'command'], { error: 'must be sentry, glitchtip or command' }),
  /** `url`, `organization` and `project`: with sentry and glitchtip only. `command` and `secrets`: with command only. */
  url: z.string().refine(isAlertsUrl, 'must be the https address of your monitoring tool such as https://sentry.io, without a user or a query').optional(),
  organization: slug.optional(),
  project: slug.optional(),
  command: z.string().min(1).max(4000).regex(/^[^\u0000-\u001f\u007f\u2028\u2029]*$/, 'must be a single line').optional(),
  secrets: z
    .array(secretName('MY_TOOL_TOKEN').refine((n) => !ALERTS_RESERVED.test(n), 'is a reserved variable name; store the key under its own name such as MY_TOOL_TOKEN'))
    .max(20)
    .refine((names) => new Set(names).size === names.length, 'lists a name twice')
    .optional(),
  environment: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'must be the name of an environment such as production').default('production'),
  everyMinutes: z.literal([15, 30, 60, 360, 1440], { error: 'must be 15, 30, 60, 360 or 1440' }).default(60),
  minEvents: wholeFrom1(1_000_000).default(10),
  maxNewPerDay: wholeFrom1(50).default(3),
  maxOpen: wholeFrom1(100).default(10),
  publicTickets: z.boolean().default(false),
}).superRefine((a, ctx) => {
  const command = a.source === 'command';
  const check = (key: 'url' | 'organization' | 'project' | 'command' | 'secrets', needed: boolean, refused: boolean): void => {
    if (needed && a[key] === undefined) ctx.addIssue({ code: 'custom', path: [key], message: `is required with source: ${a.source}` });
    if (refused && a[key] !== undefined) ctx.addIssue({ code: 'custom', path: [key], message: `is not used with source: ${a.source}` });
  };
  for (const key of ['url', 'organization', 'project'] as const) check(key, !command, command);
  check('command', command, !command);
  check('secrets', false, !command);
});

export const zforgeConfigSchema = z.strictObject({
  client: z.string().min(1),
  /** The single-agent form; `agents` is the other. Exactly one of the two must be given. */
  harness: harness.optional(),
  /** Exact CLI version the CI installs. Required for copilot; optional and ignored for claude-code (its pin is an adapter constant). */
  harnessVersion: exactVersion.optional(),
  /** The CI agent: at most one entry; empty only when localHarnesses names a harness (a local-only team). */
  agents: z.array(agentEntry).optional(),
  /** Harnesses members may run locally (`zforge run`); the install writes their files too. */
  localHarnesses: z.array(z.enum(LOCAL_HARNESS_IDS, { error: harnessError('must be an implemented harness: claude-code or copilot') })).default([]),
  /** The model every agent uses: it fills `agents[0].model` and `localModel` where they are not set. */
  model: modelId.optional(),
  /** The model local runs use (`zforge run --model` overrides it); default: `model`, else the harness's own default. */
  localModel: modelId.optional(),
  /** The thinking effort of every agent but the reviewer (Claude Code only). Absent: none is passed. */
  effort: effort.optional(),
  stack: z.strictObject({
    language: z.string().min(1),
    testCommand: z.string().min(1),
    /**
     * The client's formatter (e.g. `pnpm fmt`). Never given to the agent: the workflow's trusted `run-format` runs it
     * after the build and verify runs and keeps only its changes to the files the change touches. One line: it is the
     * subject of the format commit.
     */
    formatCommand: z.string().min(1).regex(/^[^\r\n]*$/, 'must be a single line').optional(),
    buildCommand: z.string().min(1).optional(),
    /**
     * The project's own linter and type checker, run on every change: a problem the change brings in stops it, and
     * problems the project already had are only counted. Not set: no such check. One line each: they are quoted in
     * comments.
     */
    lintCommand: z.string().min(1).regex(/^[^\r\n]*$/, 'must be a single line').optional(),
    typeCommand: z.string().min(1).regex(/^[^\r\n]*$/, 'must be a single line').optional(),
    /** Dependency install, run by the trusted `deps` workflow step with NO secrets in its env (e.g. `npm ci`). */
    installCommand: z.string().min(1).optional(),
    /**
     * Re-runs of a failing test command in the trusted `run-tests` (0 or 1; default 1). Never after a timeout, never the
     * build command. `test-result.json` records both exits and `flaky: true` when the retry passed.
     */
    testRetries: z.union([z.literal(0), z.literal(1)]).default(1),
    /**
     * Before the first build of a change, one trusted `run-tests` on the branch as it is then (the base plus evidence),
     * recorded as `baseline.json`. Red: a warning comment, and the run goes on (default true).
     */
    baselineTests: z.boolean().default(true),
    /**
     * The language tools the run and deploy jobs install (official setup actions, every cache off) before
     * zforge's own steps. Absent: what the runner image has. Changing it needs a re-install.
     */
    tools: stackTools.optional(),
  }),
  // How pull request titles look: `conventional` for a project whose check asks for Conventional Commits titles.
  pullRequest: z.strictObject({ titleStyle: z.enum(['plain', 'conventional']) }).optional(),
  codeHost: z.strictObject({
    kind: z.literal('github'),
    defaultBranch: z.string().min(1),
  }),
  /**
   * The GitHub App that gives zforge its own name and logo on GitHub (`zforge identity` writes it). `botId` is how
   * zforge knows the App again, also after a rename. Absent stays absent.
   */
  github: z
    .strictObject({
      app: z
        .strictObject({
          enabled: z.boolean().default(true),
          slug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,33})$/, 'must be the slug of a GitHub App, such as zforge-acme'),
          clientId: z.string().regex(/^[A-Za-z0-9._]{5,64}$/, 'must be the client id of a GitHub App'),
          botId: z.number().int().positive(),
        })
        .optional(),
    })
    .optional(),
  deploy: z.strictObject({
    adapter: z.literal('command'),
    command: z.string().min(1),
    timeoutSeconds: z.number().int().positive().default(600),
    environment: z.string().min(1),
    /**
     * How a deploy is approved: the GitHub environment's reviewers, or a label on plans without them.
     * UNVERIFIED(cc-env-plans): which plans those are (assumed: private repositories on GitHub Free, Pro and Team).
     */
    approval: z.enum(['environment', 'label']).default('environment'),
    /** Names of GitHub ENVIRONMENT secrets passed to the trusted deploy step only (never to the agent step). */
    secrets: z.array(secretName('DEPLOY_TOKEN')).default([]),
  }),
  tiers: z
    .strictObject({
      default: tier.default('medium'),
      rules: z
        .array(
          z.strictObject({
            tier,
            paths: z.array(z.string()).optional(),
            labels: z.array(z.string()).optional(),
          }),
        )
        .default([]),
    })
    .prefault({}),
  gates: z
    .strictObject({
      low: z.array(gate).default(['spec']),
      medium: z.array(gate).default(['spec', 'plan', 'deploy']),
      high: z.array(gate).default(['spec', 'plan', 'deploy']),
    })
    .prefault({}),
  advisor: z
    .strictObject({
      enabled: z.boolean().default(true),
      model: z.string().optional(),
    })
    .prefault({}),
  /** GitHub logins of the human reviewers requested for high-tier changes (validate-config requires one when high is configured). */
  reviewers: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/, 'must be a GitHub login')).default([]),
  /**
   * Who approves a spec or plan. `reviewersOnly`: only a login in `reviewers` (and, as always, with write access and
   * not a bot). Off (the default): any person with write access. The deploy approval is not limited by it.
   */
  approvals: z.strictObject({ reviewersOnly: z.boolean().default(false) }).prefault({}),
  telemetry: z.strictObject({ optIn: z.boolean().default(false) }).prefault({}),
  /** The scan for keys and passwords in the commits of a change (docs/superpowers/specs/2026-12-31-security-scans-design.md). */
  securityScan: z.strictObject({ secrets: z.enum(['stop', 'warn', 'off']).default('stop'), packages: z.enum(['stop', 'warn', 'off']).default('stop') }).prefault({}),
  /** The short road for small tickets (the label `zforge:small`): what counts as small. */
  smallTickets: z
    .strictObject({
      enabled: z.boolean().default(true),
      maxLines: wholeFrom1(500).default(25),
      maxFiles: wholeFrom1(50).default(3),
      notCounted: filePatterns.default(() => [...SMALL_NOT_COUNTED]),
      never: filePatterns.default(() => [...SMALL_NEVER]),
    })
    .prefault({}),
  /**
   * Item 8: zforge merges the default branch into a change's branch (never a rebase). auto (default): before the
   * plan, build or verify when the branch is behind, and at any stage when the protected paths differ. false: only a
   * person's `/zforge update` merges (the facts block still shows the base); differing protected paths stop with a comment.
   */
  branchUpdate: z.strictObject({ auto: z.boolean().default(true) }).prefault({}),
  /**
   * The merge line (docs/superpowers/specs/2026-12-24-merge-line-design.md): a person comments `/zforge merge` on a
   * finished change and zforge lands the changes one after another. false: only people merge.
   * repairLines: docs/superpowers/specs/2026-12-27-changes-that-meet-design.md, part 2.
   */
  mergeLine: z
    .strictObject({
      enabled: z.boolean().default(true),
      // The largest repair (added and removed lines) that zforge lands at a turn without a new `/zforge merge`; 0: none.
      repairLines: z
        .number({ error: REPAIR_LINES })
        .int(REPAIR_LINES)
        .min(0, REPAIR_LINES)
        .max(200, REPAIR_LINES)
        .default(40),
    })
    .prefault({}),
  /**
   * Files that carry a number, such as migrations (docs/superpowers/specs/2026-12-27-changes-that-meet-design.md,
   * part 1): zforge gives a change a free number before its deploy. Empty (the default): nothing changes.
   */
  numberedFiles: z
    .array(z.strictObject({
      files: filePatterns.min(1, 'must name at least one file pattern such as "migrations/*.sql"'),
      afterDeploy: z.enum(['ask', 'renumber'], { error: 'must be ask or renumber' }).default('ask'),
    }))
    .default([]),
  thirdParty: z.array(thirdPartyEntry).default([]),
  /** Local stand-ins for outside services (design: cloud environments, step E1). Absent stays absent. */
  environments: environmentsSchema.optional(),
  /**
   * Network limits for the code the agent writes (docs/superpowers/specs/2026-12-20-network-limits-design.md). Absent:
   * nothing changes. `off` is the default mode; `report` logs what would be refused; `enforce` refuses. Exact host names
   * only. There is no `agent` list in version 1.
   */
  network: z
    .strictObject({
      mode: z.enum(['off', 'report', 'enforce']).default('off'),
      deps: z.array(hostEntry).default([]),
      tests: z.array(hostEntry).default([]),
      deploy: z.array(hostEntry).default([]),
    })
    .optional(),
  /**
   * Optional Jira: when set, specs, pull requests and tickets carry an id of this project. With `tickets: true` a Jira
   * Cloud ticket of this project starts a change by its key (docs/superpowers/specs/2026-12-19-jira-tickets-design.md).
   * The new fields have no defaults, so a config with only `projectKey` parses exactly as before.
   */
  jira: z
    .strictObject({
      projectKey: z.string().regex(/^[A-Z][A-Z0-9_]{1,9}$/, 'must be a Jira project key such as ABC (capitals, digits or _, 2 to 10 characters)'),
      tickets: z.boolean().optional(),
      site: z.string().regex(JIRA_SITE_RE, 'must be a Jira Cloud host such as acme.atlassian.net (no https://, no path)').optional(),
      cloudId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'must be a Jira Cloud id (a UUID)').optional(),
      email: z.string().regex(/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{1,63}$/, 'must be the e-mail address of the Jira account zforge uses').optional(),
      people: z.record(z.string().regex(/^[A-Za-z0-9:_-]{1,128}$/, 'must be a Jira account id'), z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/, 'must be a GitHub login')).optional(),
      blocksLinkType: z.string().regex(/^[^\u0000-\u001f\u007f]{1,60}$/, 'must be the name of a Jira issue link type, 1 to 60 characters').optional(),
    })
    .optional(),
  /** Absent: nothing reads alerts. */
  alerts: alertsSchema.optional(),
  /**
   * The AI pull-request reviewer. `enabled` absent: on where the harness can run it, else off (aiReviewDefault,
   * resolved in the transform below, so ZforgeConfig always carries a boolean). Values that validate-config checks
   * (ready host, empty check, timeout) are accepted here and reported by validateConfigProblems so the message names
   * the field.
   */
  aiReview: z
    .strictObject({
      enabled: z.boolean().optional(),
      depth: z.enum(['balanced', 'thorough']).default('balanced'),
      model: modelId.optional(),
      // The thinking effort of the reviewer and its second look. Absent: none is passed (`effort` is not theirs).
      effort: effort.optional(),
      // The review level (low, balanced, max) and the reviewer's model for each level. Without them: depth and model as before.
      level: reviewLevelSchema.optional(),
      levels: z
        .strictObject({ low: levelEntry.optional(), balanced: levelEntry.optional(), max: levelEntry.optional() })
        .optional(),
      // The review level by risk tier; each tier optional. A tier without an entry gets `level` (else depth).
      levelByTier: z.strictObject({ low: reviewLevelSchema.optional(), medium: reviewLevelSchema.optional(), high: reviewLevelSchema.optional() }).optional(),
      // The second look: one more short agent run that checks each new high and medium finding. Default off.
      secondLook: z.strictObject({ enabled: z.boolean().default(false), level: reviewLevelSchema.optional() }).optional(),
      e2e: z
        .strictObject({
          start: z.string().optional(),
          ready: z.string().optional(),
          readyTimeoutSeconds: z.number().int().default(120),
          use: z.array(z.enum(['api', 'browser'])).default([]),
          command: z.string().optional(),
        })
        .optional(),
      rules: z.array(z.strictObject({ paths: z.array(z.string()), check: z.string() })).default([]),
    })
    .prefault({}),
  /**
   * The client's own CI checks, read after verify (and after the AI review). Off by default. `requiredChecks` and
   * `waitMinutes` are read from this file at run time, not rendered, so changing them needs no new install.
   */
  ci: z
    .strictObject({
      enabled: z.boolean().default(false),
      requiredChecks: z
        .array(z.union([
          safeText(100).trim().min(1),
          z.strictObject({ name: safeText(100).trim().min(1), app: z.number().int().positive().optional() }),
        ]))
        .min(1)
        .max(20)
        .optional(),
      waitMinutes: z.number().int().min(0).max(30).default(10),
    })
    .prefault({})
    .superRefine((ci, ctx) => {
      const names = (ci.requiredChecks ?? []).map((r) => (typeof r === 'string' ? r : r.name));
      names.forEach((n, i) => {
        if (names.indexOf(n) !== i) ctx.addIssue({ code: 'custom', path: ['requiredChecks', i], message: `${n} is listed twice` });
      });
    }),
}, {
  // A file from before the key was removed gets the way out, not only "unrecognized key".
  error: (i) => (i.code === 'unrecognized_keys' && i.keys.includes('clientCi')
    ? `clientCi was removed (it never changed a run): delete it, and use ci.enabled with ci.requiredChecks${i.keys.length > 1 ? `. Unrecognized keys: ${i.keys.filter((k) => k !== 'clientCi').join(', ')}` : ''}`
    : undefined),
}).superRefine((c, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
  const keepOutOfDeploy = (a: Pick<AgentEntry, 'harness' | 'auth' | 'secret'>): void => {
    const held = agentSecretName(a);
    if (held === null) return;
    if (c.deploy.secrets.includes(held)) {
      issue(['deploy', 'secrets'], `deploy.secrets may not include ${held}: it is the agent's credential, and the deploy command never sees it`);
    }
    if (c.alerts?.secrets?.includes(held)) issue(['alerts', 'secrets'], `alerts.secrets may not include ${held}: it is the agent's credential`);
  };
  c.localHarnesses.forEach((h, i) => {
    if (c.localHarnesses.indexOf(h) !== i) issue(['localHarnesses', i], `${h} is listed twice`);
  });
  if (c.jira?.tickets === true) {
    const j = c.jira;
    if (j.projectKey === 'ISSUE') issue(['jira', 'projectKey'], 'the project key ISSUE cannot be used with jira.tickets: its keys would collide with issue-<n> change ids');
    if ((j.site === undefined) === (j.cloudId === undefined)) issue(['jira'], 'set exactly one of jira.site and jira.cloudId when jira.tickets is true');
  }
  if (c.deploy.secrets.includes(JIRA_SECRET)) issue(['deploy', 'secrets'], `deploy.secrets may not include ${JIRA_SECRET}: the deploy command never sees the Jira token`);
  if (c.deploy.secrets.includes(JIRA_EMAIL_SECRET)) issue(['deploy', 'secrets'], `deploy.secrets may not include ${JIRA_EMAIL_SECRET}: it reaches only the trusted Jira steps`);
  if (c.deploy.secrets.includes(APP_KEY_SECRET)) issue(['deploy', 'secrets'], `deploy.secrets may not include ${APP_KEY_SECRET}: the deploy command never sees the key of zforge's GitHub App`);
  // Without the limit the agent's code runs as the user of the trusted step, which holds the App's token.
  if (c.github?.app?.enabled === true && (c.network === undefined || c.network.mode === 'off')) {
    issue(['github', 'app'], 'needs network.mode report or enforce: run `zforge settings set network.mode report`, or remove github.app from zforge.yaml');
  }
  if (c.deploy.secrets.includes(ALERTS_SECRET)) issue(['deploy', 'secrets'], `deploy.secrets may not include ${ALERTS_SECRET}: it is the key of the alerts workflow`);
  for (const name of [JIRA_SECRET, JIRA_EMAIL_SECRET, APP_KEY_SECRET, ALERTS_SECRET]) {
    if (c.alerts?.secrets?.includes(name)) issue(['alerts', 'secrets'], `alerts.secrets may not include ${name}: it is a secret of zforge's own`);
  }
  if (c.agents === undefined) {
    if (c.harness === undefined) issue(['harness'], 'set either harness or agents');
    if (c.harness === 'copilot' && c.harnessVersion === undefined) {
      issue(['harnessVersion'], 'harnessVersion is required when harness is copilot (the exact Copilot CLI version you tested, e.g. 1.2.3)');
    }
    if (c.harness === 'claude-code') keepOutOfDeploy({ harness: c.harness, auth: 'anthropic-key' });
    if (c.harness === 'copilot') keepOutOfDeploy({ harness: c.harness, auth: 'copilot-licence' });
    return;
  }
  if (c.harness !== undefined || c.harnessVersion !== undefined) {
    issue(['agents'], 'use either harness (with harnessVersion) or agents, not both');
  }
  const [a, ...rest] = c.agents;
  if (rest.length > 0) {
    issue(['agents'], 'agents must have at most one entry');
    return;
  }
  if (a === undefined) {
    if (c.localHarnesses.length === 0) issue(['agents'], 'agents may be empty only when localHarnesses names at least one harness');
    return;
  }
  const at = (key: keyof AgentEntry, message: string) => issue(['agents', 0, key], message);
  if (!AUTH_BY_HARNESS[a.harness].includes(a.auth)) at('auth', `auth ${a.auth} is not supported for harness ${a.harness}`);
  if (a.harness === 'copilot' && a.version === undefined) at('version', 'version is required for copilot (the exact Copilot CLI version you tested, e.g. 1.2.3)');
  const model = a.model ?? c.model;
  if (a.harness === 'claude-code' && a.auth === 'openrouter-key' && !model?.startsWith('anthropic/')) {
    at('model', 'claude-code on OpenRouter runs Claude models only: set model to an anthropic/ id');
  }
  if (a.harness === 'copilot' && a.auth === 'openrouter-key' && model === undefined) at('model', 'model is required for openrouter-key');
  for (const key of ['baseUrl', 'secret'] as const) {
    if (a.auth === 'openai-compatible' && a[key] === undefined) at(key, `${key} is required for openai-compatible`);
    if (a.auth !== 'openai-compatible' && a[key] !== undefined) at(key, `${key} is only allowed with auth openai-compatible`);
  }
  if (a.auth === 'openai-compatible' && model === undefined) at('model', 'model is required for openai-compatible');
  // OPENROUTER_API_KEY stays allowed: an OpenRouter key is itself an OpenAI-compatible endpoint key, so pointing
  // openai-compatible at OpenRouter with it hands it to no one it was not meant for.
  if (a.secret !== undefined && OTHER_SIGN_IN_SECRETS.includes(a.secret)) {
    at('secret', `${a.secret} is the secret of another sign-in; store the endpoint key under its own name such as LLM_API_KEY`);
  }
  if (a.secret === JIRA_SECRET) at('secret', `${JIRA_SECRET} is the Jira token of the trusted ticket step; the agent never sees it`);
  if (a.secret === JIRA_EMAIL_SECRET) at('secret', `${JIRA_EMAIL_SECRET} reaches only the trusted Jira steps; the agent never sees it`);
  if (a.secret === APP_KEY_SECRET) at('secret', `${APP_KEY_SECRET} is the key of zforge's GitHub App; the agent never sees it`);
  if (a.secret === ALERTS_SECRET) at('secret', `${ALERTS_SECRET} is the key of the alerts workflow; the agent never sees it`);
  keepOutOfDeploy(a);
}).transform((c) => {
  // The refinement above guarantees that exactly one form is present, and a harness in agents or localHarnesses.
  const legacy = (id: Harness): AgentEntry => ({
    harness: id,
    auth: id === 'copilot' ? 'copilot-licence' : 'anthropic-key',
    ...(c.harnessVersion === undefined ? {} : { version: c.harnessVersion }),
  });
  // `model` fills what is not set, here, so every reader of the two specific settings sees it.
  const agents: AgentEntry[] = (c.agents ?? [legacy(c.harness!)]).map((a) => (a.model === undefined && c.model !== undefined ? { ...a, model: c.model } : a));
  const localModel = c.localModel ?? c.model;
  const first = agents[0];
  const id: Harness = first?.harness ?? c.localHarnesses[0]!;
  const version: string | undefined = first?.version;
  const enabled = c.aiReview.enabled ?? aiReviewDefault({ agents, localHarnesses: c.localHarnesses });
  const out = { ...c, ...(localModel === undefined ? {} : { localModel }), agents, harness: id, harnessVersion: version, aiReview: { ...c.aiReview, enabled } };
  if (c.model !== undefined) FILLED.set(out, { agent: agents.length > 0 && c.agents?.[0]?.model === undefined, local: c.localModel === undefined });
  return out;
});

export type ThirdPartyEntry = z.infer<typeof thirdPartyEntry>;
export type ZforgeConfig = z.infer<typeof zforgeConfigSchema>;

/** The logins that alone approve a spec or plan (`approvals.reviewersOnly`); undefined when any writer does. */
export function specPlanApprovers(c: Pick<ZforgeConfig, 'approvals' | 'reviewers'>): string[] | undefined {
  return c.approvals.reviewersOnly ? c.reviewers : undefined;
}

/** Who approves a spec or plan, as zforge's texts say it (`approvers`: specPlanApprovers). Logins without `@`. */
export function approverWords(approvers: readonly string[] | undefined): string {
  return approvers === undefined ? 'a person with write access' : `a reviewer with write access (${approvers.join(', ')})`;
}

/** A sentence's first letter in capitals. */
export const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** The login the project's GitHub App posts as; undefined without one. */
export function appLogin(c: Pick<ZforgeConfig, 'github'>): string | undefined {
  return c.github?.app === undefined ? undefined : `${c.github.app.slug}[bot]`;
}

/** True when zforge.yaml configures a CI agent (`agents` is empty for a local-only team). */
export function hasCiAgent(config: Pick<ZforgeConfig, 'agents'>): boolean {
  return config.agents.length > 0;
}

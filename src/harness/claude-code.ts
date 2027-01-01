import { extractCost, extractTokens, type Billing } from '../evidence/cost.js';
import type { CiAuth, HarnessAdapter, HeadlessOpts, InstallFile } from './types.js';

/** Fixed path convention for the zforge CLI inside a client repo (built in a later task). */
export const ZFORGE_CLI = 'node .zforge/zforge.mjs';
/** For a hook that must also run after the agent changed into a subfolder: hooks run in its current folder. */
const ZFORGE_CLI_FROM_ROOT = 'node "${CLAUDE_PROJECT_DIR}/.zforge/zforge.mjs"';

/**
 * The ONLY zforge CLI subcommands the agent may call (A5). Everything else (deploy, install, cost record, run-tests,
 * evidence init/raise-tier, facts, next-stage, classify, third-party, hook, validate-config) is trusted workflow code.
 */
export const AGENT_CLI_SUBCOMMANDS = ['evidence write', 'evidence verify', 'checkpoint record', 'checkpoint check'] as const;

/**
 * UNVERIFIED(cc-npm-pkg): the npm package `@anthropic-ai/claude-code` and this version were confirmed with `npm view` on
 * 2026-12-21. The review bench installed and ran it on a GitHub runner (run 50905271348); the rendered zforge workflow
 * has not been seen to do so yet (runbook row 0.ii).
 * Why this version: 2.1.354 is the first release whose changelog and binary list Sonnet 5.6 (`claude-sonnet-5-6`).
 * `claude --help` of 2.1.354 (linux-x64 package, 2026-12-27) prints `--effort <level>  Effort level for the current session
 * (low, medium, high, xhigh, max)`. Which models take it: model-needs.ts.
 */
export const CLAUDE_CODE_VERSION = '2.1.354';
const MIN_VERSION = '2.1.300';

/**
 * The reviewer's limit on one answer, in tokens. The model sometimes writes one answer without end. At Claude Code's own limit
 * (128000 per request with claude-sonnet-5-6, 2.1.354) that takes about 9.5 minutes, and a second one uses up the review's 20
 * (trial run 51182983055). At 32000 it ends after about 140 s, Claude Code tells the model to go on, and the review finishes
 * (run 51189009755). acceptance/trusted-copy.md has the figures.
 */
export const REVIEW_MAX_OUTPUT_TOKENS = '32000';

/**
 * Steps (`--max-turns`) of one run when the caller gives none. The builder's verify stage needs 57 to 61 and more with Haiku
 * and failed at 60 (runs 51595552884, 51596920779); the reviewer and the second look keep 60. The cost cap stays.
 */
const BUILDER_MAX_TURNS = 120;
const REVIEWER_MAX_TURNS = 60;

/**
 * Shell line failing the job when `claude --version` is below the minimum. A small inline numeric compare in
 * `node -e` (the bundled CLI is not available at install time); fails closed on unparseable output.
 */
export function versionCheckLine(min: string): string {
  const js =
    'const p=s=>/(\\d+)\\.(\\d+)\\.(\\d+)/.exec(s).slice(1).map(Number);' +
    'const a=p(process.argv[1]),b=p(process.argv[2]);' +
    'for(let i=0;i<3;i++){if(a[i]!==b[i])process.exit(a[i]>b[i]?0:1)}';
  return `node -e '${js}' "$(claude --version)" "${min}" || { echo "::error::claude version is below the minimum ${min}"; exit 1; }`;
}

/** The workflow expression for a repository secret. */
export const secretRef = (name: string): string => `\${{ secrets.${name} }}`;

/** A sign-in that is one secret under one env name. */
export const oneSecret = (envName: string, secretName: string, advisor: boolean, extra: Record<string, string> = {}): CiAuth => ({
  env: { ...extra, [envName]: secretRef(secretName) }, secretName, permissions: {}, advisor,
});

const PUSH_ALLOW = 'Bash(git push origin HEAD)';
const BASE_ALLOWED = [
  'Read', 'Edit', 'Write', 'Glob', 'Grep',
  'Bash(git status *)', 'Bash(git diff *)', 'Bash(git log *)', 'Bash(git show *)',
  'Bash(git add *)', 'Bash(git rm *)', 'Bash(git commit *)', 'Bash(git checkout *)', 'Bash(git switch *)',
  'Bash(git branch *)', 'Bash(git push origin HEAD)',
  // No gh pr comment, edit or create: the agent writes zforge-work/say.md and trusted code posts it.
  'Bash(gh pr view *)', 'Bash(gh pr checks *)',
  ...AGENT_CLI_SUBCOMMANDS.map((s) => `Bash(${ZFORGE_CLI} ${s} *)`),
];
/**
 * Deny rules, VERIFIED syntax (https://code.claude.com/docs/en/permissions.md and cli-reference.md, retrieved
 * 2026-12-09): gitignore-style paths; an `Edit(...)` deny applies to all built-in file-editing tools (Write,
 * NotebookEdit); deny is evaluated before allow; `./path` is relative to the cwd, `~/` the home dir, `//abs` absolute.
 * Checked on 2.1.319 (2026-12-19, acceptance/phase1-results.md 0.iii, 0.iv): one comma-joined --disallowedTools element
 * denies every rule in it, and `Read(//proc/**)` denies reads under /proc.
 * Bash writes (redirections, tee, sed) are only partly covered by Edit rules, so the workflow's protected-path guard
 * remains the backstop.
 */
const DENIED = [
  'Edit(.git/**)', 'Edit(./.claude/**)', 'Edit(./.zforge/**)', 'Edit(./zforge-packs/**)', 'Edit(./.github/workflows/**)',
  'Edit(./zforge.yaml)', 'Edit(./CODEOWNERS)', 'Edit(./.github/CODEOWNERS)',
  'Edit(./.npmrc)', 'Edit(./.gitattributes)', 'Edit(./.gitmodules)',
  'Edit(~/.gitconfig)', 'Edit(~/.config/git/**)', 'Edit(~/.npmrc)',
  'Edit(~/.config/gh/**)', 'Edit(~/.config/npm/**)', 'Edit(~/.bashrc)', 'Edit(~/.profile)', 'Edit(~/.bash_profile)', 'Edit(~/.zshrc)',
  'Read(~/.ssh/**)', 'Read(~/.config/gh/**)', 'Read(//proc/**)',
  // `git show/diff/log --output=<path>` writes arbitrary files past the Edit rules. A mid-pattern `*` in a Bash rule
  // is documented; it blocked `git show --output` on 2.1.319 (0.iv). The workflow guard is the backstop.
  'Bash(git show *--output*)', 'Bash(git diff *--output*)', 'Bash(git log *--output*)',
  // zforge comments as the same bot: the agent adds comments and never changes or removes one.
  'Bash(gh pr comment *--edit-last*)', 'Bash(gh pr comment *--delete-last*)',
  // Parity with the Copilot deny list: history rewriting, branch deletion/renaming and branch creation. Deny is
  // evaluated before allow, so these do not conflict with the `Bash(git branch *)`, `git commit *`, `git checkout *`
  // and `git switch *` allow entries. `Bash(git x -y *)` also matches the bare command (0.xv, --amend on 2.1.319).
  'Bash(git branch -D *)', 'Bash(git branch -d *)', 'Bash(git branch -m *)', 'Bash(git branch --delete *)',
  'Bash(git commit --amend *)', 'Bash(git checkout -- *)', 'Bash(git push --delete *)',
  'Bash(git switch -c *)', 'Bash(git checkout -b *)', 'Bash(git switch --create *)',
  // Only a plain `git rm <files>`: without -r and -f git itself refuses a folder and a file with changes that are not
  // committed, so everything removed can be brought back from git (a quoted pattern such as '*' still matches many
  // files). The second rule denies a flag after a file name (a file name that holds " -" is refused too).
  'Bash(git rm -*)', 'Bash(git rm * -*)',
  // Shared dangerous commands every adapter denies explicitly (test/conformance.test.ts), even though `dontAsk` mode
  // already refuses anything not allowed: defence against a broader allow rule added through allowedBashPrefixes.
  'Bash(git push --force *)', 'Bash(git reset *)', 'Bash(git config *)', 'Bash(gh pr merge *)',
  'Bash(gh api *)', 'Bash(gh secret *)', 'Bash(git worktree *)',
  // Waiting tools need no permission, so `dontAsk` lets them through, and -p then waits for what they scheduled: a
  // plan agent once re-checked its PR until the run was killed. `Agent` stays: the reviewer is a subagent.
  'ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList', 'Monitor',
];

/** The reviewer's HTTP host: `localhost` or `127.0.0.1`, with an optional port, and nothing else (it goes into rules). */
export function reviewerHost(host: string): string {
  if (!/^(localhost|127\.0\.0\.1)(:[0-9]{1,5})?$/.test(host)) throw new Error(`invalid reviewer host ${JSON.stringify(host)}: localhost or 127.0.0.1, with an optional port`);
  return host;
}

/** The only places the reviewer writes: its output, and the e2e folder the screenshot command writes to. */
export const REVIEW_DIR = 'zforge-work/review';
export const E2E_DIR = 'zforge-work/e2e';
/** The reviewer's output files in REVIEW_DIR. */
export const REVIEW_OUTPUT_FILES = ['findings.json', 'e2e.md', 'e2e.json'] as const;
/** The request body file the skill names (in REVIEW_DIR); Copilot can allow only named files. */
export const REVIEW_REQUEST_FILE = 'data/request.json';

/**
 * The zforge CLI subcommands the AI REVIEWER may call: its only access to the app zforge started. They pin every
 * request to the `aiReview.e2e.ready` origin. Not part of AGENT_CLI_SUBCOMMANDS: the builder's allowance does not change.
 */
export const REVIEWER_CLI_SUBCOMMANDS = ['review http', 'review screenshot', 'review burst'] as const;

/** Commands the reviewer never runs: raw HTTP and browser tools could reach any host, with the credential in the env. */
export const REVIEWER_DENIED_COMMANDS = ['curl', 'wget', 'nc', 'ncat', 'ssh', 'scp', 'rsync', 'npx', 'playwright', 'npm', 'python', 'python3'];

/**
 * The AI reviewer's allowance (stage ai-review): read tools, writes to its output files, `zforge-work/review/data/`
 * (request bodies) and E2E_DIR only, and the reviewer CLI wrappers (no raw curl or browser: a prefix rule cannot
 * hold them to one host). No git at all: `git diff*` would also match `git difftool -x <cmd>` (any command) and
 * `git diff --no-index` reads any file; zforge writes the diff to `zforge-work/review/diff.patch` instead.
 * `dontAsk` refuses everything else; the deny list repeats the dangerous parts in case of a broader rule. The builder's
 * lists above are not used. `host` and `browser` are validated here but give no extra rule: the wrappers read the
 * origin from the protected zforge.yaml themselves.
 */
function reviewerRules(r: NonNullable<HeadlessOpts['reviewer']>): { allowed: string[]; denied: string[] } {
  if (r.host !== undefined) reviewerHost(r.host);
  const allowed = [
    'Read', 'Glob', 'Grep',
    ...[...REVIEW_OUTPUT_FILES.map((f) => `${REVIEW_DIR}/${f}`), `${REVIEW_DIR}/data/**`, `${E2E_DIR}/**`].flatMap((p) => [`Edit(./${p})`, `Write(./${p})`]),
    ...REVIEWER_CLI_SUBCOMMANDS.map((c) => `Bash(${ZFORGE_CLI} ${c} *)`),
  ];
  const denied = [
    ...DENIED,
    'Bash(git *)', 'Bash(git)', 'Bash(git push*)', 'Bash(git difftool*)', 'Bash(git * --no-index*)', 'Bash(git * --ext-diff*)',
    'Bash(gh *)', 'WebFetch',
    // Shell operators inside an allowed command: a redirect could overwrite trusted code (`> .zforge/zforge.mjs`), a
    // pipe, list, background or substitution could run another command. Mid-pattern `*` as in the --output rules above;
    // UNVERIFIED(cc-operator-deny) that these match as intended. A newline cannot be expressed here.
    'Bash(*>*)', 'Bash(*<*)', 'Bash(*|*)', 'Bash(*;*)', 'Bash(*&*)', 'Bash(*`*)', 'Bash(*$(*)', 'Bash(*$*)', 'WebSearch', ...REVIEWER_DENIED_COMMANDS.map((c) => `Bash(${c} *)`),
  ];
  return { allowed, denied };
}

function validatePrefix(p: string): string {
  if (p.trim() === '' || /[,()*]/.test(p)) throw new Error(`invalid allowedBashPrefixes entry: ${JSON.stringify(p)}`);
  return p;
}

export const claudeCodeAdapter: HarnessAdapter = {
  id: 'claude-code',
  advisor: 'native',
  minVersion: MIN_VERSION,
  costReporting: true,
  showsToolCalls: true,
  ciSetup: [`npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}`, versionCheckLine(MIN_VERSION)],

  ciAuth(entry) {
    switch (entry.auth) {
      case 'anthropic-key':
        return oneSecret('ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY', true);
      case 'claude-licence':
        // A `claude setup-token` token in CLAUDE_CODE_OAUTH_TOKEN signs `claude -p` in on a runner (seen 2026-12-13, phase1-results.md 0.xviii).
        return oneSecret('CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', true);
      case 'openrouter-key':
        // UNVERIFIED(cc-openrouter): OpenRouter serves Claude Code through these variables; ANTHROPIC_API_KEY is set
        // empty so that no other key takes precedence. The advisor is not assumed to work through it.
        return oneSecret('ANTHROPIC_AUTH_TOKEN', 'OPENROUTER_API_KEY', false, {
          ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_API_KEY: '',
        });
      default:
        throw new Error(`auth ${entry.auth} is not supported for harness claude-code`);
    }
  },

  headless(prompt, opts) {
    // A local run: no push (zforge pushes) and no gh at all. gh would act with the member's own login, which can
    // add approval labels; the ticket is in zforge-work/ticket.md and zforge reads GitHub itself.
    let allowed: string[];
    let denied: string[];
    if (opts.reviewer) {
      ({ allowed, denied } = reviewerRules(opts.reviewer));
    } else {
      const base = opts.local ? BASE_ALLOWED.filter((r) => r !== PUSH_ALLOW && !r.startsWith('Bash(gh ')) : BASE_ALLOWED;
      denied = opts.local ? [...DENIED, 'Bash(git push*)', 'Bash(gh *)'] : DENIED;
      allowed = [...base, ...(opts.allowedBashPrefixes ?? []).map((p) => `Bash(${validatePrefix(p)} *)`)];
    }
    // The builder's run is streamed: it shows the tool calls, which `checkpoint confirm` reads. The CI reviewer's is not.
    const stream = opts.local === true || !opts.reviewer;
    const args = [
      '-p', prompt,
      '--output-format', stream ? 'stream-json' : 'json',
      ...(stream ? ['--verbose'] : []),
      '--permission-mode', 'dontAsk',
      '--allowedTools', allowed.join(','),
      '--disallowedTools', denied.join(','),
      '--max-turns', String(opts.maxTurns ?? (opts.reviewer ? REVIEWER_MAX_TURNS : BUILDER_MAX_TURNS)),
      '--max-budget-usd', String(opts.maxBudgetUsd ?? 10),
    ];
    if (opts.model) args.push('--model', opts.model);
    if (opts.effort) args.push('--effort', opts.effort);
    // A local run loads only the repository's (protected) project settings, not the member's user or local settings
    // (their allow rules and hooks), and no MCP server (none is given). Both flags are in `claude --help` of 2.1.319.
    if (opts.local) args.push('--setting-sources', 'project', '--strict-mcp-config');
    // The documented switches for the same: no /loop or cron, no background tasks.
    const env: Record<string, string> = { CLAUDE_CODE_DISABLE_CRON: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' };
    if (!opts.advisorEnabled) env['CLAUDE_CODE_DISABLE_ADVISOR_TOOL'] = '1';
    if (opts.reviewer) env['CLAUDE_CODE_MAX_OUTPUT_TOKENS'] = REVIEW_MAX_OUTPUT_TOKENS;
    return { command: 'claude', args, env };
  },

  streamLine(line) {
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      return null;
    }
    if (typeof v !== 'object' || v === null || (v as Record<string, unknown>)['type'] !== 'assistant') return null;
    const content = ((v as { message?: { content?: unknown } }).message ?? {}).content;
    if (!Array.isArray(content)) return null;
    const texts = content.flatMap((c: unknown) => {
      const t = c as { type?: unknown; text?: unknown };
      return t?.type === 'text' && typeof t.text === 'string' && t.text !== '' ? [t.text] : [];
    });
    return texts.length > 0 ? texts.join('\n') : null;
  },

  parseRun(stdout, env = {}) {
    const billing = billingOf(stdout, env);
    let json: unknown;
    try {
      json = JSON.parse(stdout);
    } catch {
      // A streamed run prints one JSON object per line; the last `result` line is the run's outcome.
      json = lastResultLine(stdout);
      if (json === undefined) return { costUsd: null, tokens: null, billing, raw: stdout, isError: true };
    }
    const isError = typeof json === 'object' && json !== null && (json as Record<string, unknown>)['is_error'] === true;
    return { costUsd: extractCost(json), tokens: extractTokens(json), billing, raw: stdout, isError };
  },

  runFailure(stdout) {
    let json: unknown;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = lastResultLine(stdout);
    }
    if (typeof json !== 'object' || json === null) return null;
    const o = json as Record<string, unknown>;
    const parts = [o['subtype'], o['result']].filter((x): x is string => typeof x === 'string' && x.trim() !== '');
    return parts.length > 0 ? parts.join(': ') : null;
  },

  usageLimit(stdout) {
    let json: unknown;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = lastResultLine(stdout);
    }
    if (typeof json !== 'object' || json === null) return null;
    const o = json as Record<string, unknown>;
    if (o['is_error'] !== true) return null;
    const text = typeof o['result'] === 'string' ? o['result'] : '';
    // The field first: the wording can change. The text for a version that has no field.
    if (o['api_error'] !== 'usage_limit_reached' && !LIMIT_TEXT.test(text)) return null;
    const name = LIMIT_NAME.exec(text)?.[1] ?? null;
    return { name: name === 'usage' ? null : name, resets: LIMIT_RESETS.exec(text)?.[1] ?? null };
  },

  installFiles(core, config) {
    const settings: Record<string, unknown> = {
      hooks: {
        // No `timeout` for stop and pre-deploy: the default is long enough. pre-commit has 60 seconds (the unit, 0.viii on
        // 2.1.319), then the command runs.
        Stop: [{ hooks: [{ type: 'command', command: `${ZFORGE_CLI} hook stop` }] }],
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', if: `Bash(${ZFORGE_CLI} deploy *)`, command: `${ZFORGE_CLI} hook pre-deploy` },
              // No `if`: a commit hides in chains and behind options of git; the hook itself ends at once for the rest.
              { type: 'command', command: `${ZFORGE_CLI_FROM_ROOT} hook pre-commit`, timeout: 60 },
            ],
          },
        ],
      },
    };
    if (config.advisor.enabled && config.advisor.model) settings['advisorModel'] = config.advisor.model;
    // Merging with a client's existing .claude/settings.json and CLAUDE.md is the installer's job (Task 15).
    return [
      ...core.skills.map((s) => ({ path: `.claude/skills/${s.name}/SKILL.md`, content: s.content })),
      ...core.agents.map((a) => ({ path: `.claude/agents/${a.name}.md`, content: a.content })),
      { path: '.claude/settings.json', content: JSON.stringify(settings, null, 2) + '\n' },
      { path: 'CLAUDE.md', content: '@AGENTS.md\n' },
      { path: 'AGENTS.md', content: core.agentsMd },
    ] satisfies InstallFile[];
  },
};

// Claude Code 2.1.354 at a limit: "You've hit your 5-hour limit · resets 3:20am (UTC)". An API key's ordinary 429 and
// "Credit balance is too low" are no usage limit and match neither.
const LIMIT_TEXT = /^You['’]ve hit your .{0,40}?limit\b/;
const LIMIT_NAME = /^You['’]ve hit your ([A-Za-z0-9][A-Za-z0-9 -]{0,30}) limit\b/;
const LIMIT_RESETS = /· resets ((?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, (?:\d{4}, )?)?\d{1,2}(?::\d{2})?(?:am|pm) \([A-Za-z0-9_+:/-]{1,40}\))/;

/**
 * With one of these set, `apiKeySource` is `none` although an API is billed (seen on 2.1.357, where it is also `none`
 * for a licence and for CLAUDE_CODE_OAUTH_TOKEN). The names are those in the 2.1.357 program.
 */
const API_WITHOUT_KEY: ReadonlySet<string> = new Set([
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
]);
/** CLAUDE_CODE_USE_* switches that say nothing about who is billed. Any other one is a provider zforge does not know. */
const NOT_A_PROVIDER = /^CLAUDE_CODE_USE_(?:POWERSHELL_TOOL|NATIVE_FILE_SEARCH|COWORK_PLUGINS|CCR_V\d+)$/;

/** Who is billed, from the stream's `init` event (only a streamed run has one); null when there is none. */
function billingOf(stdout: string, env: NodeJS.ProcessEnv): Billing | null {
  for (const line of stdout.split('\n')) {
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof v !== 'object' || v === null) continue;
    const o = v as Record<string, unknown>;
    if (o['type'] !== 'system' || o['subtype'] !== 'init') continue;
    const source = o['apiKeySource'];
    if (typeof source !== 'string' || source === '') return null;
    if (source !== 'none') return 'api';
    // `0` and `false` switch a provider off: that is not money charged.
    const on = Object.keys(env).filter((n) => !['', '0', 'false'].includes(env[n] ?? ''));
    if (on.some((n) => API_WITHOUT_KEY.has(n))) return 'api';
    return on.some((n) => n.startsWith('CLAUDE_CODE_USE_') && !NOT_A_PROVIDER.test(n)) ? null : 'licence';
  }
  return null;
}

/** The last stdout line that is a JSON object of `type` `result`, or undefined. */
export function lastResultLine(stdout: string): unknown {
  const lines = stdout.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const v: unknown = JSON.parse(lines[i]!);
      if (typeof v === 'object' && v !== null && (v as Record<string, unknown>)['type'] === 'result') return v;
    } catch {
      /* not a JSON line */
    }
  }
  return undefined;
}

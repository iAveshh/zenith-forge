import { stringify } from 'yaml';
import { APP_KEY_SECRET, ciReviewerHarness, hasCiAgent, JIRA_EMAIL_SECRET, JIRA_SECRET, type Effort, type ZforgeConfig } from '../config/schema.js';
import { appInUse, type App } from '../github/app.js';
import { configVoice, harnessVoice, resolveAuthor, resolveVoice, ticketVoice, withAuthor } from './voice-shell.js';
import type { CiAuth, HarnessAdapter } from '../harness/types.js';
import {
  CONFIG_SCRIPT, DEPLOY_CHECK_SCRIPT, EARLY_FAILURE_SCRIPT, HEALTH_SCRIPT, JIRA_CHECK_SCRIPT, JIRA_REPORT_SCRIPT, LINE_FAILED_SCRIPT, LINE_SCRIPT, PROMPT_PLACEHOLDER, restartScript, SETTLE_FAILED_SCRIPT, SETTLE_SCRIPT, REVIEW_TOOLS_SCRIPT, SCAN_TOOLS_SCRIPT, STALE_SCRIPT, TICKET_SCRIPT, ticketScript, agentSecretCheck,
  STEP_SHELL, stackToolsScript, type AiReviewRender, type LoopMode, deployHarnessScript, restoreStepScript, deployStepScript, depsScript, harnessCommand, EFFORT_PLACEHOLDER, MODEL_PLACEHOLDER, predeployScript, gateScript,
  resolveScript, runHarnessScript, PRELUDE_CORE, PRELUDE_LOADER, PRELUDE_SHA256, envStartScript, netSetupScript,
} from './script.js';
import { agentHosts, networkLists } from '../net/hosts.js';
import type { ResolvedEnv } from '../env/resolve.js';
import { hasLocalResources } from '../env/schema.js';
import { stackCommandPrefixes } from './prefixes.js';
import { commandsFingerprint, signInFingerprint } from './sign-in.js';
import { REVIEW_RUN_JOB_MINUTES, RUN_JOB_MINUTES } from './timeouts.js';

export { stackCommandPrefixes };

/**
 * Every third-party action the workflow uses, with its ref. These are MAJOR-VERSION TAGS, which a tag move can
 * silently change. The installer / onboarding MUST replace them with full commit SHAs (a SHA cannot be fabricated
 * here); a test asserts every `uses:` is listed here with an explicit ref.
 *
 * All of them are node24, so self-hosted runners need 2.327.1 or later. They ran on GitHub-hosted runners in the
 * 2026-12-11 trial (acceptance/phase1-results.md, step 0.xxii); self-hosted runners were not tried.
 */
export const PINNED_ACTIONS = {
  'actions/checkout': 'actions/checkout@v7',
  'actions/setup-node': 'actions/setup-node@v7',
  'actions/upload-artifact': 'actions/upload-artifact@v7',
  // Only with github.app. v3 is v3.5.0 here: its commit is in core/action-pins.json (tag, client-id input, MIT checked).
  'actions/create-github-app-token': 'actions/create-github-app-token@v3',
  // Only with stack.tools.
  'actions/setup-python': 'actions/setup-python@v7',
  'actions/setup-java': 'actions/setup-java@v6',
  'actions/setup-go': 'actions/setup-go@v7',
  'actions/setup-dotnet': 'actions/setup-dotnet@v6',
} as const;

type Step = Record<string, unknown>;

const TEMP = '${{ runner.temp }}';
const SKIP_GUARD = "env.ZFORGE_SKIP != '1'";
/**
 * The run job's limit set-up and install, with the limit on and the merge line: left out for a `/zforge merge` run (resolve,
 * before them, sets ZFORGE_MERGE_RUN). Its loop ends at the first iteration, so it starts no agent and runs nothing of the
 * change; without the install there is nothing to limit. Should it get further, net_active stops it (no ZFORGE_NET).
 */
const notMergeRun = (config: ZforgeConfig): string => (netOn(config) && config.mergeLine.enabled ? `${SKIP_GUARD} && env.ZFORGE_MERGE_RUN != '1'` : SKIP_GUARD);
/** ci.enabled, or a lint or type command: the config step writes the job's start, so the run loop knows how much job time is left. */
const CI_JOB_START = 'date +%s > "$RUNNER_TEMP/zforge-job-start"\n';

// Expressions live only in `if:` and `env:` (never in `run:`), see script.ts.
const RUN_IF = [
  "(github.event_name == 'issues' && github.event.label.name == 'zforge' && github.event.sender.type != 'Bot')",
  "(github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository" +
    " && github.event.sender.type != 'Bot'" +
    " && (github.event.action == 'synchronize' || startsWith(github.event.label.name, 'zforge:')))",
  "(github.event_name == 'issue_comment' && github.event.issue.pull_request" +
    " && github.event.sender.type != 'Bot'" +
    " && startsWith(github.event.comment.body, '/zforge')" +
    " && (github.event.comment.author_association == 'OWNER'" +
    " || github.event.comment.author_association == 'MEMBER'" +
    " || github.event.comment.author_association == 'COLLABORATOR'))",
].join(' || ');
/** With the AI reviewer on, the restart job's workflow_dispatch runs the job too (a person with write access can as well). */
const DISPATCH_IF = "(github.event_name == 'workflow_dispatch')";
const PERSON_IF = " && (github.event.comment.author_association == 'OWNER'" +
  " || github.event.comment.author_association == 'MEMBER'" +
  " || github.event.comment.author_association == 'COLLABORATOR'))";
/**
 * With the AI reviewer on, a decision answer or a person's dismissal starts a run too, with the same author checks as
 * `/zforge`: a reply in a review thread (pull_request_review_comment) or an issue comment starting `/decide ` or
 * `/dismiss `. The run reads the answers first.
 */
const REVIEW_COMMENT_IF = "(github.event_name == 'pull_request_review_comment' && github.event.pull_request.head.repo.full_name == github.repository" +
  " && startsWith(github.event.pull_request.head.ref, 'zforge/')" +
  " && github.event.sender.type != 'Bot' && github.event.comment.in_reply_to_id" + PERSON_IF;
const ANSWER_IF = [
  REVIEW_COMMENT_IF,
  "(github.event_name == 'issue_comment' && github.event.issue.pull_request" +
    " && github.event.sender.type != 'Bot'" +
    " && startsWith(github.event.comment.body, '/decide ')" + PERSON_IF,
  "(github.event_name == 'issue_comment' && github.event.issue.pull_request" +
    " && github.event.sender.type != 'Bot'" +
    " && startsWith(github.event.comment.body, '/dismiss ')" + PERSON_IF,
].join(' || ');

/**
 * Set in the run job's harness step (aiReview on): the run was started by a decision answer, so it only reads and
 * persists answers unless the change waits for them (see the run loop). 'true' or 'false', never comment text.
 */
const ANSWER_RUN = "${{ github.event_name == 'pull_request_review_comment' || (github.event_name == 'issue_comment' && startsWith(github.event.comment.body, '/decide ')) }}";

/**
 * Set in the same places (aiReview on): the run was started by a `/dismiss` comment. It is not an answer run. With a CI
 * agent it only reads and records the dismissals and ends; in local mode it goes through the loop. 'true' or 'false',
 * never comment text.
 */
const DISMISS_RUN = "${{ github.event_name == 'issue_comment' && startsWith(github.event.comment.body, '/dismiss ') }}";

/** The turn token of a dispatched run of the merge line ('' in every other run); the shell matches it before use. */
const TURN_INPUT = '${{ github.event.inputs.turn }}';
const VERIFIED_INPUT = '${{ github.event.inputs.verified }}';
/** 'yes' in a run that the restart job started (a lint or type command set): it keeps the checks' count of restarts. */
const RESTARTED_INPUT = '${{ github.event.inputs.restarted }}';

/** The AI reviewer's part of the render, or null when it is off (the workflow is then exactly as without it). */
/** The Jira project key when jira.tickets is on (a person's dispatch may start a Jira change), else undefined. */
function jiraTicketsKey(config: ZforgeConfig): string | undefined {
  return config.jira?.tickets === true ? config.jira.projectKey : undefined;
}

/** The Jira secrets of a trusted Jira step: the token, and the e-mail too when jira.email is not in zforge.yaml. */
const jiraEnv = (config: ZforgeConfig): Record<string, string> => ({
  [JIRA_SECRET]: `\${{ secrets.${JIRA_SECRET} }}`,
  ...(config.jira?.email === undefined ? { [JIRA_EMAIL_SECRET]: `\${{ secrets.${JIRA_EMAIL_SECRET} }}` } : {}),
});
/** A lint or type command is set: the run loop runs the checks, and the restart job goes on with what they leave. */
const checksOn = (config: ZforgeConfig): boolean => config.stack.lintCommand !== undefined || config.stack.typeCommand !== undefined;
/** The restart job: for the AI reviewer's loop and for the checks. */
const restarts = (config: ZforgeConfig): boolean => config.aiReview.enabled || checksOn(config);
/** The workflow has a workflow_dispatch trigger: the restart job, jira.tickets, or a turn of the merge line. */
const hasDispatch = (config: ZforgeConfig): boolean => restarts(config) || jiraTicketsKey(config) !== undefined || config.mergeLine.enabled;
/** What the run loop needs to know of that trigger: null when there is none. */
const dispatchRender = (config: ZforgeConfig): { jiraStart: boolean } | null => (hasDispatch(config) ? { jiraStart: jiraTicketsKey(config) !== undefined } : null);

function aiRender(config: ZforgeConfig): AiReviewRender | null {
  const r = config.aiReview;
  if (!r.enabled) return null;
  const harness = ciReviewerHarness(config) ?? 'claude-code';
  return { harness, e2eStart: r.e2e?.start !== undefined, e2eCommand: r.e2e?.command !== undefined, ...(jiraTicketsKey(config) === undefined ? {} : { jiraStart: true }), ...(r.secondLook?.enabled === true ? { secondLook: true } : {}), ...(r.levelByTier !== undefined ? { tierLevel: true } : {}) };
}
/** network.mode is report or enforce: the render has the limit's set-up step and its calls. Anything else renders none of it. */
const netOn = (config: ZforgeConfig): boolean => config.network !== undefined && config.network.mode !== 'off';
const aiBrowser = (config: ZforgeConfig): boolean => config.aiReview.enabled && config.aiReview.e2e?.use.includes('browser') === true;
/** Where the review-tools step installs Playwright and its browser (outside the repository). */
const TOOLS = `${TEMP}/zforge-tools`;

export interface RenderOptions {
  /** Maps a PINNED_ACTIONS ref (`owner/repo@tag`) to a 40-hex commit SHA; that action is then rendered as `owner/repo@<sha>`. */
  pins?: Record<string, string> | undefined;
  /** Ships the scripts' comment lines too. For tests, which check that leaving them out changes nothing bash reads. */
  keepComments?: boolean;
  /** Each trusted step carries the shared prelude itself instead of loading .zforge/prelude.sh. For tests that read the steps' logic. */
  inlinePrelude?: boolean;
  /** The resolved local resources (`environments`): services, start steps and variables. Required when zforge.yaml has resources. */
  env?: ResolvedEnv;
}

/** GitHub does not run a workflow file over 500 KB (docs.github.com/en/actions/reference/limits). */
export const WORKFLOW_MAX_BYTES = 500_000;

// Whole lines only. A line inside a quoted string or heredoc that starts with # would go too: no script has one
// (test/workflow.test.ts, "workflow size").
const withoutComments = (script: string): string => script.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
/** The shared prelude is not carried in each step: the step loads .zforge/prelude.sh by its sha256 (PRELUDE_LOADER). */
const withLoader = (script: string): string => script.replace(PRELUDE_CORE, () => PRELUDE_LOADER);

let activePins: Record<string, string> = {};
/** The resolved local resources of the render in progress, or null (no resources: nothing below is rendered). */
let activeEnv: ResolvedEnv | null = null;

/** The names of the local resources' variables, for the agent's prompt (empty without resources). */
const envVarNames = (): string[] => (activeEnv === null ? [] : Object.keys(activeEnv.vars).sort());

/** The `ZFORGE_<RESOURCE>_<OUTPUT>` variables and the list of their names, added to a step's env; a clash throws. */
function withEnvVars(stepEnv: Record<string, string>): Record<string, string> {
  if (activeEnv === null) return stepEnv;
  const add: Record<string, string> = { ...activeEnv.vars, ZFORGE_ENV_NAMES: Object.keys(activeEnv.vars).sort().join(' ') };
  for (const k of Object.keys(add)) if (k in stepEnv) throw new Error(`the local resources' variable ${k} is already in the step's env`);
  return { ...stepEnv, ...add };
}
const pinned = (ref: string): string => {
  const sha = activePins[ref];
  return sha === undefined ? ref : `${ref.slice(0, ref.indexOf('@'))}@${sha}`;
};

export function validatePins(pins: Record<string, string>): void {
  const known = new Set<string>(Object.values(PINNED_ACTIONS));
  for (const [k, v] of Object.entries(pins)) {
    if (!known.has(k)) throw new Error(`unknown action pin key ${JSON.stringify(k)}; expected one of ${[...known].join(', ')}`);
    if (typeof v !== 'string' || !/^[0-9a-f]{40}$/.test(v)) throw new Error(`pin for ${k} must be a 40-character lowercase hex commit SHA`);
  }
}

const checkout = (ref?: string): Step => ({ uses: pinned(PINNED_ACTIONS['actions/checkout']), with: { ...(ref === undefined ? {} : { ref }), 'fetch-depth': 0, 'persist-credentials': false } });
// package-manager-cache off: from v5 setup-node caches npm on its own when package.json names it, and a cache that
// agent-authored code can fill is a way to poison a later job.
const setupNode = (): Step => ({ uses: pinned(PINNED_ACTIONS['actions/setup-node']), with: { 'node-version': 22, 'package-manager-cache': false } });

/** A zforge change's run only: not a pull request of another branch. */
const CHANGE_REF_IF = "github.event_name != 'pull_request' || startsWith(github.event.pull_request.head.ref, 'zforge/')";

/**
 * stack.tools: the official setup action of each declared tool, every cache off (see setupNode), then the step that
 * publishes their folders for the config step's stack PATH. They run before zforge's own setup-node, so its Node
 * stays the one the trusted steps use, and before any repository code.
 */
function toolSteps(config: ZforgeConfig): Step[] {
  const tools = config.stack.tools;
  if (tools === undefined) return [];
  const setup = (id: string, action: keyof typeof PINNED_ACTIONS, inputs: Record<string, unknown>): Step =>
    ({ id: `tool-${id}`, uses: pinned(PINNED_ACTIONS[action]), if: CHANGE_REF_IF, with: inputs });
  const { node, python, java, go, dotnet } = tools;
  const steps: Step[] = [];
  if (node !== undefined) steps.push(setup('node', 'actions/setup-node', { 'node-version': node, 'package-manager-cache': false }));
  // update-environment off: it would set LD_LIBRARY_PATH for every later step, the trusted ones too.
  if (python !== undefined) steps.push(setup('python', 'actions/setup-python', { 'python-version': python, 'update-environment': false }));
  if (java !== undefined) steps.push(setup('java', 'actions/setup-java', { distribution: 'temurin', 'java-version': java }));
  if (go !== undefined) steps.push(setup('go', 'actions/setup-go', { 'go-version': go, cache: false }));
  if (dotnet !== undefined) steps.push(setup('dotnet', 'actions/setup-dotnet', { 'dotnet-version': dotnet, cache: false }));
  steps.push({
    id: 'stack-tools', name: 'Note where the declared tools are', if: CHANGE_REF_IF,
    ...(python === undefined ? {} : { env: { PYTHON_PATH: '${{ steps.tool-python.outputs.python-path }}' } }),
    run: stackToolsScript(tools),
  });
  return steps;
}

const EVENT_ENV = {
  EVENT_NAME: '${{ github.event_name }}',
  ISSUE_NUMBER: '${{ github.event.issue.number }}',
};

/**
 * github.app: the token zforge speaks with, good for one hour, for this repository only and with the three rights. A
 * missing key or a failed request leaves the output empty (the resolve step says so) and the run goes on.
 */
const voiceStep = (app: App): Step => ({
  id: 'voice', name: 'Make the token zforge speaks with (its GitHub App)', if: CHANGE_REF_IF, 'continue-on-error': true, 'timeout-minutes': 2,
  uses: pinned(PINNED_ACTIONS['actions/create-github-app-token']),
  with: {
    'client-id': app.clientId, 'private-key': `\${{ secrets.${APP_KEY_SECRET} }}`,
    owner: '${{ github.repository_owner }}', repositories: '${{ github.event.repository.name }}',
    'permission-contents': 'read', 'permission-issues': 'write', 'permission-pull-requests': 'write',
  },
});

/** What a step that posts by the App gets: the token, and the number of the App's bot (how its own posts are found). */
const voiceEnv = (app: App | undefined): Record<string, string> =>
  app === undefined ? {} : { ZFORGE_GITHUB_VOICE_TOKEN: '${{ steps.voice.outputs.token }}', ZFORGE_GITHUB_APP_BOT_ID: String(app.botId) };

/** Steps shared by the run and deploy jobs, up to (not including) the harness step. */
function prepSteps(config: ZforgeConfig, adapter: HarnessAdapter, withStale: boolean): Step[] {
  const dispatch = hasDispatch(config);
  const jiraKey = jiraTicketsKey(config);
  // The run job only (withStale): the deploy job gets neither the key nor the token.
  const app = withStale ? appInUse(config) : undefined;
  const steps: Step[] = [
    checkout(),
    ...toolSteps(config),
    setupNode(),
    {
      id: 'config', name: 'Take zforge.yaml from the default branch',
      env: { DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}', GH_TOKEN: '${{ github.token }}', ZFORGE_COMMANDS: commandsFingerprint(config), ZFORGE_PRELUDE: PRELUDE_SHA256, PR_NUMBER: '${{ github.event.pull_request.number }}', PR_BRANCH: '${{ github.event.pull_request.head.ref }}' },
      // The client's CI and the checks: the job's start, for their time rules (the run job's loop reads it).
      run: config.ci.enabled || checksOn(config) ? CONFIG_SCRIPT.replace('set -euo pipefail\n', () => `set -euo pipefail\n${CI_JOB_START}`) : CONFIG_SCRIPT,
    },
    {
      id: 'resolve', name: 'Resolve change id and check out zforge branch',
      env: {
        ...EVENT_ENV,
        PR_NUMBER: '${{ github.event.pull_request.number }}',
        PR_HEAD_REF: '${{ github.event.pull_request.head.ref }}',
        // The comment that started a comment run: a number, read through the API by the CLI (never its text here).
        COMMENT_ID: '${{ github.event.comment.id }}',
        DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}',
        GH_TOKEN: '${{ github.token }}',
        ...(dispatch ? { DISPATCH_CHANGE: '${{ github.event.inputs.change }}' } : {}),
        GATE_CHANGE: '${{ needs.gate.outputs.change }}',
        ...voiceEnv(app),
        ...(app === undefined ? {} : { ZFORGE_VOICE_SLUG: '${{ steps.voice.outputs.app-slug }}' }),
        // Q4: the person who added the label; the CLI checks their role (never used in the shell's text).
        SENDER_LOGIN: '${{ github.event.sender.login }}',
        // Whether the comment is a merge command, for when it cannot be read through the API: true or false, never its text.
        ...(config.mergeLine.enabled ? { MERGE_COMMENT: "${{ github.event_name == 'issue_comment' && startsWith(github.event.comment.body, '/zforge merge') }}" } : {}),
      },
      // Review-thread replies are resolved only where they were before the merge line added its own dispatch.
      run: resolveScript(dispatch, jiraKey, config.mergeLine.enabled, config.aiReview.enabled || jiraKey !== undefined),
    },
    {
      id: 'early', name: 'Say that the run stopped early', if: "failure() && steps.resolve.outcome == 'skipped' && steps.config.outputs.told != '1'",
      env: { PR_NUMBER: '${{ github.event.pull_request.number }}', ISSUE_NUMBER: '${{ github.event.issue.number }}', GATE_CHANGE: '${{ needs.gate.outputs.change }}', GH_REPO: '${{ github.repository }}', GH_TOKEN: '${{ github.token }}' },
      run: EARLY_FAILURE_SCRIPT,
    },
    {
      id: 'ticket', name: 'Fetch ticket text to a file', if: SKIP_GUARD,
      // jira.tickets: the Jira token reaches this step (before any repository code) and the jira-report job only.
      env: { ...EVENT_ENV, ZFORGE_TICKET: `${TEMP}/ticket.md`, GH_TOKEN: '${{ github.token }}', DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}', ...voiceEnv(app), ...(jiraKey === undefined ? {} : jiraEnv(config)) },
      run: jiraKey === undefined ? TICKET_SCRIPT : ticketScript(jiraKey),
    },
  ];
  if (withStale) {
    steps.push({
      id: 'stale', name: 'Remove stale approval labels',
      if: `${SKIP_GUARD} && github.event_name == 'pull_request' && github.event.action == 'synchronize'`,
      env: { BEFORE_SHA: '${{ github.event.before }}', AFTER_SHA: '${{ github.event.after }}', GH_TOKEN: '${{ github.token }}' },
      run: STALE_SCRIPT,
    });
  }
  // No CI agent (a local-only team): nothing to install.
  const afterConfig = steps.findIndex((st) => st['id'] === 'config') + 1;
  const setup = !hasCiAgent(config) ? undefined : typeof adapter.ciSetup === 'function' ? adapter.ciSetup(config) : adapter.ciSetup;
  if (activeEnv !== null && activeEnv.steps.length > 0) {
    // Emulators that need a command start here: after the trusted config, before resolve (so before any repository
    // code), with no secret and no token.
    steps.splice(afterConfig, 0, {
      id: 'env-start', name: 'Start local emulators (trusted, before any repository code)',
      if: CHANGE_REF_IF,
      run: envStartScript(activeEnv.steps),
    });
  }
  if (setup && setup.length > 0) {
    // Runs BEFORE resolve (before the PR branch is checked out), from RUNNER_TEMP with npm config neutralised, so an
    // agent-committed .npmrc or package.json cannot redirect the registry or script shell.
    steps.splice(afterConfig, 0, {
      id: 'harness-setup', name: 'Install and check the harness',
      if: CHANGE_REF_IF,
      // Two different paths: npm exits when user and global config are the same file. The second does not exist and
      // only root could create it.
      env: { NPM_CONFIG_USERCONFIG: '/dev/null', NPM_CONFIG_GLOBALCONFIG: '/nonexistent/zforge-npmrc' },
      run: ['set -euo pipefail', 'cd "$RUNNER_TEMP"', ...setup].join('\n') + '\n',
    });
  }
  if (withStale && aiBrowser(config)) {
    // Run job only, before resolve as harness-setup: the reviewer's screenshots use this Playwright, never the repository's.
    steps.splice(steps.findIndex((st) => st['id'] === 'resolve'), 0, {
      id: 'review-tools', name: 'Install the reviewer browser (outside the repository)',
      if: CHANGE_REF_IF,
      env: { NPM_CONFIG_USERCONFIG: '/dev/null', NPM_CONFIG_GLOBALCONFIG: '/nonexistent/zforge-npmrc', PLAYWRIGHT_BROWSERS_PATH: `${TOOLS}/browsers` },
      run: REVIEW_TOOLS_SCRIPT,
    });
  }
  // Both jobs: the deploy job scans too. Without the program (a failed download, an offline runner) the scan says it
  // could not run; the job goes on.
  steps.splice(steps.findIndex((st) => st['id'] === 'resolve'), 0, { id: 'scan-tools', name: 'Install the key scan program', if: CHANGE_REF_IF, 'continue-on-error': true, 'timeout-minutes': 5, run: SCAN_TOOLS_SCRIPT });
  // Right after the trusted config, before anything that can run repository code.
  if (app !== undefined) steps.splice(afterConfig, 0, voiceStep(app));
  return steps;
}

/** The env variable of `auth.env` that holds the agent secret, or null (copilot-org). Fails closed on any other shape. */
function credentialEnv(auth: CiAuth): string | null {
  // Only an expression can reach a secret; a model id or URL that merely contains "secrets." is plain text.
  const refs = Object.entries(auth.env).filter(([, v]) => v.includes('${{'));
  if (auth.secretName === null) {
    if (refs.length > 0) throw new Error('sign-in without a secret must not reference one');
    return null;
  }
  if (refs.length !== 1 || refs[0]![1] !== `\${{ secrets.${auth.secretName} }}`) {
    throw new Error(`sign-in must hold exactly its one secret ${auth.secretName}`);
  }
  return refs[0]![0];
}

/**
 * runJob: the run job's agent step, which also runs the loop of a change labelled zforge:local (ZFORGE_LOCAL=1, set by
 * resolve) in local mode. For such a change GitHub gives it an EMPTY credential (the expression below), so no model
 * credential reaches the runner; the script refuses to go on if one arrives anyway, and never starts the agent then.
 */
function harnessStep(config: ZforgeConfig, adapter: HarnessAdapter, auth: CiAuth, script: (cmd: string, head: string, credential: string | null, projectCommands: string[], mode: LoopMode, format: boolean, ai: AiReviewRender | null, envNames: string[], ci: boolean, net: boolean, jiraId: boolean, line: boolean, dispatch: { jiraStart: boolean } | null, checks: boolean) => string, extraIf = '', runJob = false): Step {
  // Throws for adapters without a headless implementation; the error propagates to the caller.
  const prefixes = stackCommandPrefixes(config);
  const entry = config.agents[0]!;
  const cred = credentialEnv(auth);
  const h = adapter.headless(PROMPT_PLACEHOLDER, {
    cwd: '.', advisorEnabled: config.advisor.enabled && auth.advisor, allowedBashPrefixes: prefixes, allowedShellPrefixes: prefixes,
    // Claude Code: the model is read when a run starts (harnessCommand). Copilot's stays fixed at install.
    ...(entry.harness === 'claude-code' ? { model: MODEL_PLACEHOLDER } : entry.model === undefined ? {} : { model: entry.model }),
    // The effort is read the same way. The placeholder is no Effort: harnessCommand replaces it.
    ...(entry.harness === 'claude-code' ? { effort: EFFORT_PLACEHOLDER as Effort } : {}),
    secretEnvVars: cred === null ? [] : [cred],
  });
  const fixed = harnessFixedEnv(config, cred);
  for (const k of [...Object.keys(auth.env), ...Object.keys(h.env)]) {
    if (k in fixed) throw new Error(`the harness env may not override ${k}`);
  }
  for (const k of Object.keys(h.env)) if (k in auth.env) throw new Error(`the harness env may not override ${k}`);
  const authEnv = { ...auth.env };
  if (runJob && cred !== null) authEnv[cred] = `\${{ env.ZFORGE_LOCAL != '1' && secrets.${auth.secretName} || '' }}`;
  // The reviewer's screenshots load the Playwright the review-tools step installed (run job only).
  const tools: Record<string, string> = runJob && aiBrowser(config)
    ? { ZFORGE_PLAYWRIGHT_DIR: `${TOOLS}/node_modules/playwright`, PLAYWRIGHT_BROWSERS_PATH: `${TOOLS}/browsers` } : {};
  if (runJob && config.aiReview.enabled) {
    tools['ZFORGE_ANSWER_RUN'] = ANSWER_RUN;
    tools['ZFORGE_DISMISS_RUN'] = DISMISS_RUN;
  }
  if (runJob && config.mergeLine.enabled) tools['ZFORGE_TURN'] = TURN_INPUT;
  if (runJob && checksOn(config)) tools['ZFORGE_RESTARTED'] = RESTARTED_INPUT;
  if (runJob) Object.assign(tools, voiceEnv(appInUse(config)));
  if (runJob && config.mergeLine.enabled && config.aiReview.enabled) tools['ZFORGE_VERIFIED_SIG'] = VERIFIED_INPUT;
  return {
    id: 'harness', name: 'Run the zforge harness', if: SKIP_GUARD + extraIf,
    // The only places the agent credential appears: this step, in the run and deploy jobs, under the env name the
    // adapter's ciAuth gives it.
    env: withEnvVars({ ...fixed, ...authEnv, ...h.env, ...tools }),
    run: script(harnessCommand(h), cred === null ? '' : agentSecretCheck(cred, auth.secretName!, runJob), cred, prefixes, runJob ? 'either' : 'agent', runJob && config.stack.formatCommand !== undefined, aiRender(config), envVarNames(), config.ci.enabled, netOn(config), runJob && config.jira?.projectKey !== undefined, runJob && config.mergeLine.enabled, runJob ? dispatchRender(config) : null, checksOn(config)),
  };
}

function harnessFixedEnv(config: ZforgeConfig, cred: string | null): Record<string, string> {
  return {
    // GH_TOKEN stays for every sign-in: the trusted gh calls use it, and copilot-org signs in with it.
    GH_TOKEN: '${{ github.token }}',
    DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}',
    ZFORGE_CONFIG: `${TEMP}/zforge.yaml`,
    ZFORGE_STATE_DIR: TEMP,
    ZFORGE_TICKET: `${TEMP}/ticket.md`,
    // Compared with zforge.yaml before the agent starts (sign-in-check).
    ZFORGE_SIGN_IN: signInFingerprint(config),
    // The NAME of the credential variable, so the failure reports can blank its value whatever it is called.
    ZFORGE_CREDENTIAL_ENV: cred ?? '',
    // An endpoint key of your own may be a GitHub token in a form zforge does not know (person_pushed).
    ...(config.agents[0]?.auth === 'openai-compatible' ? { ZFORGE_CREDENTIAL_OWN: '1' } : {}),
    // The client's CI (ci.enabled): the trusted shell reads the checks and counts fix rounds.
    ...(config.ci.enabled ? { ZFORGE_CI: '1' } : {}),
  };
}

/**
 * Step `harness` of the run job when zforge.yaml has no CI agent (`agents: []`): the loop in local mode, with no
 * credential and no agent; it checks what members pushed with `zforge run` (the command `false` is never started:
 * run_harness refuses in local mode).
 */
function noAgentHarnessStep(config: ZforgeConfig): Step {
  const prefixes = stackCommandPrefixes(config);
  return {
    id: 'harness', name: 'Run the zforge harness (no CI agent)', if: SKIP_GUARD,
    env: withEnvVars({ ...harnessFixedEnv(config, null), ...(config.aiReview.enabled ? { ZFORGE_ANSWER_RUN: ANSWER_RUN, ZFORGE_DISMISS_RUN: DISMISS_RUN } : {}), ...(config.mergeLine.enabled ? { ZFORGE_TURN: TURN_INPUT } : {}), ...(checksOn(config) ? { ZFORGE_RESTARTED: RESTARTED_INPUT } : {}), ...voiceEnv(appInUse(config)) }),
    run: runHarnessScript('false', '', null, prefixes, 'local', config.stack.formatCommand !== undefined, aiRender(config), envVarNames(), config.ci.enabled, netOn(config), false, config.mergeLine.enabled, dispatchRender(config), checksOn(config)),
  };
}

/** Trusted dependency install BEFORE the harness: NO secrets and no token in its env (install scripts run repo code). */
function depsStep(config: ZforgeConfig, deploy = false): Step[] {
  const cmd = config.stack.installCommand;
  if (cmd === undefined) return [];
  stackCommandPrefixes(config);
  // The limit on: the install runs as zforge-code through the trusted CLI, which needs the trusted step's env (the prelude is
  // loaded). So the step holds GH_TOKEN: the prelude signs gh in, and the stop comment needs it. The install never gets it
  // (run-tests starts the account's command with `env -i`, after `unset GH_TOKEN GITHUB_TOKEN`). A prelude without the
  // token was not feasible: the failure comment of net_stop could not be posted.
  if (netOn(config)) return [{ id: 'deps', name: 'Install dependencies (as zforge-code; this step holds the job token, the install never gets it; isolated from later steps)', if: deploy ? SKIP_GUARD : notMergeRun(config), env: TRUSTED_ENV(), run: depsScript(cmd, true, deploy) }];
  return [{ id: 'deps', name: 'Install dependencies (no secrets, isolated from later steps)', if: SKIP_GUARD, run: depsScript(cmd) }];
}

/**
 * The network limit's set-up step of the run job (only with the limit on): accounts, rules and the proxy, before any step
 * that runs repository code. The deploy job has no step of its own for it (the workflow's size limit): its `predeploy`
 * step, the first trusted step there, ends with net_setup. The mode and the lists are literals of the render, from the protected config (the config step compares
 * the fingerprint that covers them); the default registry is part of the deps list.
 */
function netStep(config: ZforgeConfig): Step[] {
  if (!netOn(config)) return [];
  return [{ id: 'net', name: 'Set up the network limit (trusted, before any repository code)', if: notMergeRun(config), env: { ...TRUSTED_ENV(), ...netEnv(config) }, run: netSetupScript() }];
}
/** What net_setup reads: the mode and the lists, literals of the render (empty with the limit off). */
function netEnv(config: ZforgeConfig): Record<string, string> {
  if (!netOn(config)) return {};
  const lists = networkLists(config);
  return { ZFORGE_NET_MODE: config.network!.mode, ZFORGE_NET_DEPS: lists.deps.join(' '), ZFORGE_NET_TESTS: lists.tests.join(' '), ZFORGE_NET_AGENT: agentHosts(config).join(' ') };
}

/** Uploads the evidence files the trusted persist step staged (never the agent-writable workspace folder). */
const artifactStep = (): Step => ({
  name: 'Upload the evidence artifact', if: 'always()',
  uses: pinned(PINNED_ACTIONS['actions/upload-artifact']),
  with: {
    name: 'zforge-evidence-${{ github.job }}-${{ github.run_id }}-${{ github.run_attempt }}',
    path: `${TEMP}/zforge-evidence-artifact`,
    'if-no-files-found': 'ignore',
  },
});

/** The run job's verified CODE SIG (job output, written by the trusted harness shell). */
const VERIFIED_CODE = '${{ needs.run.outputs.code }}';

const TRUSTED_ENV = (ci = false): Record<string, string> => ({
  GH_TOKEN: '${{ github.token }}',
  DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}',
  ZFORGE_CONFIG: `${TEMP}/zforge.yaml`,
  ZFORGE_STATE_DIR: TEMP,
  ZFORGE_TICKET: `${TEMP}/ticket.md`,
  ...(ci ? { ZFORGE_CI: '1' } : {}),
});

/**
 * The restart job (aiReview on): after the run job, whatever its result, when the loop stopped inside an open AI review
 * round. The ONLY job with actions: write, and its only step besides the trusted setup is `zforge review restart`,
 * which decides (shouldRestart, with the run job's result) and dispatches the next run from the default branch with
 * the change id as its input. No secret, no
 * PR code runs.
 */
function restartJob(config: ZforgeConfig): Record<string, unknown> {
  const line = config.mergeLine.enabled;
  const ai = config.aiReview.enabled;
  const checks = checksOn(config);
  const open = [...(ai ? ["needs.run.outputs.ai_stage != ''"] : []), ...(checks ? ["needs.run.outputs.checks_more == 'yes'"] : [])].join(' || ');
  // No next run on records that could not be taken back (W128).
  const settle = hasCiAgent(config);
  return {
    needs: settle ? ['run', 'settle'] : 'run',
    if: `always() && ${ai && checks ? `(${open})` : open}${settle ? " && (needs.settle.result == 'success' || needs.settle.result == 'skipped')" : ''}`,
    permissions: { contents: 'read', actions: 'write' },
    'runs-on': 'ubuntu-latest',
    'timeout-minutes': 5,
    // The merge line: a turn goes on when its next run was started.
    ...(line ? { outputs: { restarted: '${{ steps.restart.outputs.restarted }}' } } : {}),
    steps: [
      // The default branch, never the event's ref: nothing of the change is checked out here.
      checkout('${{ github.event.repository.default_branch }}'), setupNode(),
      {
        id: 'config', name: 'Take zforge.yaml from the default branch',
        env: { DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}', GH_TOKEN: '${{ github.token }}', ZFORGE_COMMANDS: commandsFingerprint(config) },
        run: CONFIG_SCRIPT,
      },
      {
        id: 'restart', name: `Start the next run of the ${ai ? 'AI review' : 'change'} (trusted)`,
        env: {
          GH_TOKEN: '${{ github.token }}', DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}',
          JOB_OUTCOME: '${{ needs.run.result }}', CHANGE: '${{ needs.run.outputs.change }}',
          ...(ai ? { AI_STAGE: '${{ needs.run.outputs.ai_stage }}', ITERATIONS: '${{ needs.run.outputs.iterations }}', OUT_OF_TIME: '${{ needs.run.outputs.out_of_time }}' } : {}),
          // ZFORGE_CHECKS_RESTART: the run it starts is marked as one, and keeps the checks' count of restarts.
          ...(checks ? { CHECKS_MORE: '${{ needs.run.outputs.checks_more }}', ZFORGE_CHECKS_RESTART: 'yes' } : {}),
          // Only the AI reviewer's runs have the input that takes the verified code on.
          ...(line ? { ZFORGE_TURN: TURN_INPUT, ...(ai ? { ZFORGE_VERIFIED_SIG: '${{ needs.run.outputs.line_verified }}' } : {}) } : {}),
        },
        run: restartScript(line, ai, checks),
      },
    ],
  };
}

/**
 * A settle job (W128), rendered twice where an agent runs in CI: after `run` and after `deploy`, when that job did not end
 * with success. An agent holds the job token, so in a killed job what it pushed is never checked: this job takes the
 * verification record and the trusted records back (src/cli/settle.ts). No agent, no secret, only the default branch's
 * CLI. No concurrency group: it must not wait behind the change's next run.
 */
function settleJob(config: ZforgeConfig, after: 'run' | 'deploy'): Record<string, unknown> {
  return {
    needs: ['gate', after],
    if: `always() && needs.gate.outputs.change != '' && needs.${after}.result != 'success' && needs.${after}.result != 'skipped' && needs.${after}.outputs.local != '1'`,
    permissions: { contents: 'write', actions: 'read', 'pull-requests': 'write' },
    'runs-on': 'ubuntu-latest',
    'timeout-minutes': 5,
    steps: [
      checkout('${{ github.event.repository.default_branch }}'), setupNode(),
      {
        id: 'config', name: 'Take zforge.yaml from the default branch',
        env: { DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}', GH_TOKEN: '${{ github.token }}', ZFORGE_COMMANDS: commandsFingerprint(config) },
        run: CONFIG_SCRIPT,
      },
      {
        id: 'settle', name: 'Take back what the job left unchecked (trusted)', 'timeout-minutes': 3,
        env: { GH_TOKEN: '${{ github.token }}', DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}', CHANGE: '${{ needs.gate.outputs.change }}', JOB: after },
        run: SETTLE_SCRIPT,
      },
      {
        id: 'unsettled', name: 'Say that it could not be taken back', if: 'failure() || cancelled()',
        env: { GH_TOKEN: '${{ github.token }}', GH_REPO: '${{ github.repository }}', CHANGE: '${{ needs.gate.outputs.change }}' },
        run: SETTLE_FAILED_SCRIPT,
      },
    ],
  };
}

/**
 * The deploy-check job (deploy.approval: environment), between run and deploy: no approval is asked for when an earlier
 * run already has a deploy of this change and code open, the pull request is closed or merged, or the protected files
 * differ from the default branch as it is now (W73, with one comment). Its NAME carries change and code, which is what a
 * later run reads. No agent, no PR code, no secret, only the default branch's CLI; rights: contents and actions, read,
 * and pull-requests, write, for that comment. When it fails, the deploy is asked for as always.
 */
function deployCheckJob(config: ZforgeConfig): Record<string, unknown> {
  return {
    name: 'deploy-check (${{ needs.gate.outputs.change }} ${{ needs.run.outputs.code }})',
    needs: ['gate', 'run'],
    if: "needs.run.outputs.stage == 'deploy'",
    permissions: { contents: 'read', actions: 'read', 'pull-requests': 'write' },
    'runs-on': 'ubuntu-latest',
    'timeout-minutes': 5,
    outputs: { ask: '${{ steps.check.outputs.ask }}' },
    steps: [
      checkout('${{ github.event.repository.default_branch }}'), setupNode(),
      {
        id: 'config', name: 'Take zforge.yaml from the default branch',
        env: { DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}', GH_TOKEN: '${{ github.token }}', ZFORGE_COMMANDS: commandsFingerprint(config) },
        run: CONFIG_SCRIPT,
      },
      {
        id: 'check', name: 'Ask for the deploy? (trusted)',
        env: { GH_TOKEN: '${{ github.token }}', DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}', CHANGE: '${{ needs.gate.outputs.change }}', CODE: VERIFIED_CODE },
        run: DEPLOY_CHECK_SCRIPT,
      },
    ],
  };
}

/**
 * A jira-report job (jira.tickets on), rendered twice: after `run` and after `deploy` (the deploy job waits behind its
 * environment approval, so a single report after it would tell the ticket too late). Read-only GitHub rights; the Jira
 * token and the trusted CLI only. It reconciles: whatever ran before, it posts the notices GitHub state calls for and
 * the ticket lacks. No PR code is checked out and no agent text is read.
 */
function jiraReportJob(config: ZforgeConfig, after: 'run' | 'deploy'): Record<string, unknown> {
  const key = jiraTicketsKey(config)!;
  const onKey = `startsWith(needs.gate.outputs.change, '${key}-')`;
  // After run: the report also waits for deploy-check, whose `no` means no deploy job starts.
  const checked = after === 'run' && config.deploy.approval === 'environment';
  return {
    needs: after === 'run' ? ['gate', 'run', ...(checked ? ['deploy-check'] : [])] : ['gate', 'run', 'deploy'],
    if: after === 'run' ? `always() && ${onKey}` : `always() && needs.deploy.result != 'skipped' && ${onKey}`,
    // queue: max, so no waiting report is dropped (each carries facts of its own run: a failure, a delivered stop).
    concurrency: { group: 'zforge-jira/${{ needs.gate.outputs.change }}', 'cancel-in-progress': false, queue: 'max' },
    // A report never turns the workflow red (a failed checkout, or a timeout while Jira asks to wait): notices only.
    'continue-on-error': true,
    permissions: { contents: 'read', 'pull-requests': 'read', issues: 'read' },
    'runs-on': 'ubuntu-latest',
    'timeout-minutes': 5,
    steps: [
      checkout('${{ github.event.repository.default_branch }}'), setupNode(),
      {
        id: 'config', name: 'Take zforge.yaml from the default branch',
        env: { DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}', GH_TOKEN: '${{ github.token }}', ZFORGE_COMMANDS: commandsFingerprint(config) },
        run: CONFIG_SCRIPT,
      },
      {
        id: 'report', name: 'Tell the Jira ticket (trusted)',
        env: {
          GH_TOKEN: '${{ github.token }}', ...jiraEnv(config),
          CHANGE: '${{ needs.gate.outputs.change }}', JOB: after,
          JOB_OUTCOME: after === 'run' ? '${{ needs.run.result }}' : '${{ needs.deploy.result }}',
          RUN_STAGE: '${{ needs.run.outputs.stage }}', JIRA_STOP: after === 'run' ? '${{ needs.run.outputs.jira_stop }}' : '',
          ...(checked ? { DEPLOY_ASK: '${{ needs.deploy-check.outputs.ask }}' } : {}),
        },
        run: JIRA_REPORT_SCRIPT,
      },
    ],
  };
}

/** Monday's run, and the other days' at the same time. */
const WEEKLY_CRON = '17 5 * * 1';
const OTHER_DAYS_CRON = '17 5 * * 0,2-6';

/**
 * The merge line's job (mergeLine.enabled): the only writer of refs/zforge/line, and the one that merges and starts the
 * next turn. After every job of a run, whatever their result, when the run was a turn or gave a line output; after a
 * closed pull request of a zforge branch; and in the daily run (a lost turn). One at a time; no agent credential, and
 * nothing of a change is checked out or run.
 */
function lineJob(config: ZforgeConfig, restart: boolean): Record<string, unknown> {
  const closed = "(github.event_name == 'pull_request' && github.event.action == 'closed' && github.event.pull_request.head.repo.full_name == github.repository" +
    " && startsWith(github.event.pull_request.head.ref, 'zforge/'))";
  return {
    needs: ['gate', 'run', 'deploy', ...(restart ? ['restart'] : []), ...(hasCiAgent(config) ? ['settle', 'settle-deploy'] : [])],
    if: `always() && (github.event_name == 'schedule' || ${closed} || github.event.inputs.turn != '' || needs.run.outputs.line != '')`,
    concurrency: { group: 'zforge-line', 'cancel-in-progress': false, queue: 'max' },
    permissions: { contents: 'write', 'pull-requests': 'write', issues: 'write', actions: 'write' },
    'runs-on': 'ubuntu-latest',
    'timeout-minutes': 10,
    steps: [
      checkout('${{ github.event.repository.default_branch }}'), setupNode(),
      {
        id: 'config', name: 'Take zforge.yaml from the default branch',
        env: { DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}', GH_TOKEN: '${{ github.token }}', ZFORGE_COMMANDS: commandsFingerprint(config) },
        run: CONFIG_SCRIPT,
      },
      {
        id: 'line', name: 'One step of the merge line (trusted)',
        env: {
          GH_TOKEN: '${{ github.token }}', DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}',
          CHANGE: '${{ needs.gate.outputs.change || github.event.inputs.change }}', TURN: TURN_INPUT, JOB_OUTCOME: '${{ needs.run.result }}',
          RUN_LINE: '${{ needs.run.outputs.line }}', RUN_STAGE: '${{ needs.run.outputs.line_stage }}', RUN_TIP: '${{ needs.run.outputs.line_tip }}',
          RUN_BASE: '${{ needs.run.outputs.line_base }}', RESTARTED: restart ? '${{ needs.restart.outputs.restarted }}' : '',
          RUN_LIMITED: '${{ needs.run.outputs.line_limited }}', RUN_VERIFIED: '${{ needs.run.outputs.line_verified }}',
          COMMENT_ID: '${{ github.event.comment.id }}',
          // A closed pull request: a word after a merge by hand (line/by-hand.ts). Checked by the CLI.
          CLOSED_PR: '${{ github.event.pull_request.number }}', CLOSED_REF: '${{ github.event.pull_request.head.ref }}',
          CLOSED_BASE: '${{ github.event.pull_request.base.ref }}',
          CLOSED_HEAD: '${{ github.event.pull_request.head.sha }}', CLOSED_MERGE: '${{ github.event.pull_request.merge_commit_sha }}',
          CLOSED_MERGED: "${{ github.event.action == 'closed' && github.event.pull_request.merged }}",
        },
        run: LINE_SCRIPT,
      },
      {
        id: 'line-failed', name: 'Say that merging could not be finished', if: "(failure() || cancelled()) && steps.line.outcome != 'success'",
        env: { GH_TOKEN: '${{ github.token }}', GH_REPO: '${{ github.repository }}', CHANGE: '${{ needs.gate.outputs.change || github.event.inputs.change }}' },
        run: LINE_FAILED_SCRIPT,
      },
    ],
  };
}

/**
 * Every job key the render can produce, and those of zforge-alerts.yml. `ci.requiredChecks` may not name one of these (a job of any workflow with the same
 * name would otherwise count as the client's check). A test renders the widest config and checks each key is here.
 */
export const ZFORGE_JOB_NAMES: readonly string[] = ['gate', 'run', 'deploy-check', 'deploy', 'settle', 'settle-deploy', 'restart', 'jira-report', 'jira-report-deploy', 'line', 'health', 'alerts-fetch', 'alerts-write'];

/** zforge's own workflow file names (never counted as the client's). */
export const ZFORGE_WORKFLOW_FILES: readonly string[] = ['zforge.yml', 'zforge.yaml', 'zforge-alerts.yml'];

/** github.app: the run job's scripts as voice-shell.ts changes them (before the prelude is replaced by its loader). */
function speakAs(jobs: Record<string, { steps: Step[] }>, app: App, credential: string | null, jira: boolean): void {
  for (const [job, { steps }] of Object.entries(jobs)) {
    // Only the run job has the App's token; the author of zforge's commits is the App's in every job.
    const voice = job === 'run';
    for (const st of steps) {
      if (typeof st['run'] !== 'string') continue;
      let run: string = st['run'];
      run = withAuthor(run, app);
      if (st['id'] === 'resolve') run = resolveAuthor(run, app);
      if (voice && st['id'] === 'config') run = configVoice(run);
      else if (voice && st['id'] === 'resolve') run = resolveVoice(run, app);
      else if (voice && st['id'] === 'ticket') run = ticketVoice(run, jira);
      else if (voice && st['id'] === 'harness') run = harnessVoice(run, credential);
      st['run'] = run;
    }
  }
}

/** Render .github/workflows/zforge.yml. Throws if the adapter cannot run headless. */
export function renderWorkflow(config: ZforgeConfig, adapter: HarnessAdapter, opts: RenderOptions = {}): string {
  const pins = opts.pins ?? {};
  validatePins(pins);
  const hasResources = hasLocalResources(config.environments);
  if (hasResources && opts.env === undefined) throw new Error('the workflow needs the resolved environments (RenderOptions.env); run the install');
  activePins = pins;
  activeEnv = hasResources ? opts.env! : null;
  try {
    const strip = opts.keepComments === true ? (s: string): string => s : withoutComments;
    const yaml = renderDoc(config, adapter, opts.inlinePrelude === true ? strip : (s) => strip(withLoader(s)));
    const bytes = Buffer.byteLength(yaml);
    // inlinePrelude is for tests that read the steps' logic: the shipped render (the loader in place of the prelude) is what GitHub runs.
    if (!opts.keepComments && opts.inlinePrelude !== true && bytes > WORKFLOW_MAX_BYTES) {
      throw new Error(`the rendered workflow is ${bytes} bytes; GitHub does not run a workflow file over 500 KB`);
    }
    return yaml;
  } finally {
    activePins = {};
    activeEnv = null;
  }
}

// A function, so that no object is shared in the document (the YAML writer would emit an anchor and alias).
const workflowPermissions = (): Record<string, string> => ({ contents: 'write', 'pull-requests': 'write', issues: 'write' });

/**
 * One run or deploy job of a change at a time, whatever event started it, in the order they came (queue: max; the default
 * keeps one waiting job and drops the others). A function: see workflowPermissions.
 */
const changeQueue = (): Record<string, unknown> => ({ group: 'zforge/${{ needs.gate.outputs.change }}', 'cancel-in-progress': false, queue: 'max' });

/** `services:` of the run and deploy jobs (the deploy job runs the trusted tests again); a function, so no object is shared. */
function servicesBlock(): Record<string, unknown> {
  if (activeEnv === null || activeEnv.services.length === 0) return {};
  const services: Record<string, unknown> = {};
  for (const sv of activeEnv.services) {
    services[sv.id] = { image: sv.image, ports: [...sv.ports], ...(Object.keys(sv.env).length === 0 ? {} : { env: { ...sv.env } }), ...(sv.options === undefined ? {} : { options: sv.options }) };
  }
  return { services };
}

function renderDoc(config: ZforgeConfig, adapter: HarnessAdapter, ship: (script: string) => string): string {
  // No CI agent (agents: [], a local-only team): no agent step, no credential and no deploy agent step. The deploy
  // step's own checkpoint check refuses a deploy whose pre-deploy checkpoint was not recorded.
  const auth = hasCiAgent(config) ? adapter.ciAuth(config.agents[0]!) : null;
  const run = auth === null ? noAgentHarnessStep(config) : harnessStep(config, adapter, auth, runHarnessScript, '', true);
  // A change labelled zforge:local never runs the deploy agent: predeploy refuses a missing pre-deploy checkpoint.
  const deployAgent = auth === null ? [] : [harnessStep(config, adapter, auth, deployHarnessScript, " && steps.predeploy.outputs.need_agent == '1' && env.ZFORGE_LOCAL != '1'")];
  const authPermissions = auth?.permissions ?? {};
  // A job-level block replaces the workflow's, so a sign-in that needs more (copilot-org) gets the whole set again.
  // With ci.enabled the agent's job token also reads check runs and commit statuses (never writes them, never reads logs).
  const ciRead: Record<string, string> = config.ci.enabled ? { checks: 'read', statuses: 'read' } : {};
  const agentJobPermissions = (): Record<string, unknown> =>
    Object.keys(authPermissions).length === 0 && !config.ci.enabled ? {} : { permissions: { ...workflowPermissions(), ...authPermissions, ...ciRead } };
  const deploySecrets: Record<string, string> = {};
  for (const n of config.deploy.secrets) deploySecrets[n] = `\${{ secrets.${n} }}`;
  const ai = aiRender(config);
  // Only the environment's approval waits for a person; with `label` the workflow has no such job.
  const deployCheck = config.deploy.approval === 'environment';
  const doc = {
    name: 'zforge',
    on: {
      issues: { types: ['labeled'] },
      // closed (the merge line): a pull request merged or closed by hand frees its turn.
      pull_request: { types: ['labeled', 'synchronize', ...(config.mergeLine.enabled ? ['closed'] : [])] },
      issue_comment: { types: ['created'] },
      // With the merge line every day, once: a lost turn is freed only by a step that runs. The health job stays weekly.
      schedule: [{ cron: WEEKLY_CRON }, ...(config.mergeLine.enabled ? [{ cron: OTHER_DAYS_CRON }] : [])],
      // The restart job's next run of a change whose AI review round is still open.
      ...(ai === null ? {} : {
        // A decision answer in a review thread.
        pull_request_review_comment: { types: ['created'] },
      }),
      // The restart job's next run, a turn of the merge line, or a person starting a Jira change by its key (jira.tickets).
      ...(!hasDispatch(config) ? {} : {
        workflow_dispatch: { inputs: {
          change: { description: jiraTicketsKey(config) === undefined ? `Zforge change id (${restarts(config) ? 'the restart job' : 'the merge line'} sets it)` : `Zforge change id: a Jira key such as ${jiraTicketsKey(config)}-123 to start a change${restarts(config) ? ' (the restart job sets it too)' : ''}`, required: true, type: 'string' },
          ...(config.mergeLine.enabled ? { turn: { description: 'The merge line sets it', required: false, type: 'string' } } : {}),
          ...(config.mergeLine.enabled && ai !== null ? { verified: { description: 'The restart job sets it', required: false, type: 'string' } } : {}),
          ...(checksOn(config) ? { restarted: { description: 'The restart job sets it', required: false, type: 'string' } } : {}),
        } },
      }),
    },
    permissions: workflowPermissions(),
    jobs: {
      // First the change id, then the queue: a job-level group may use it, the workflow's may not. An event that starts
      // nothing never enters a change's queue, where it could replace or delay a run.
      gate: {
        if: ai !== null ? `${RUN_IF} || ${ANSWER_IF} || ${DISPATCH_IF}` : hasDispatch(config) ? `${RUN_IF} || ${DISPATCH_IF}` : RUN_IF,
        // Write: the 👀 on a comment (a comment on a pull request is an issue comment; a review reply is a pull request's).
        permissions: { issues: 'write', 'pull-requests': 'write' },
        'runs-on': 'ubuntu-latest',
        'timeout-minutes': 5,
        outputs: { change: '${{ steps.gate.outputs.change }}' },
        steps: [{
          id: 'gate', name: 'Find the change this event belongs to',
          env: {
            ...EVENT_ENV, PR_HEAD_REF: '${{ github.event.pull_request.head.ref }}', COMMENT_ID: '${{ github.event.comment.id }}', GH_TOKEN: '${{ github.token }}',
            ...(!hasDispatch(config) ? {} : { DISPATCH_CHANGE: '${{ github.event.inputs.change }}' }),
          },
          run: gateScript(hasDispatch(config)),
        }],
      },
      run: {
        needs: 'gate',
        if: "needs.gate.outputs.change != ''",
        concurrency: changeQueue(),
        ...agentJobPermissions(),
        ...servicesBlock(),
        'runs-on': 'ubuntu-latest',
        // With the reviewer a job runs review-loop stages for up to AI_TIME_BUDGET (30 minutes), plus one run and its tests.
        'timeout-minutes': ai === null ? RUN_JOB_MINUTES : REVIEW_RUN_JOB_MINUTES,
        // code: the CODE SIG of the verified tip (set with stage=deploy); the deploy job deploys only that code.
        // ai_stage, iterations, out_of_time, change: set when the loop stopped inside an open AI review round (restart).
        outputs: {
          stage: '${{ steps.harness.outputs.stage }}', code: '${{ steps.harness.outputs.code }}',
          // zforge:local, read before any agent: the settle job leaves such a change alone (W128).
          ...(auth === null ? {} : { local: '${{ steps.resolve.outputs.local }}' }),
          ...(checksOn(config) ? { checks_more: '${{ steps.harness.outputs.checks_more }}', ...(ai === null ? { change: '${{ steps.harness.outputs.change }}' } : {}) } : {}),
          ...(ai === null ? {} : {
            ai_stage: '${{ steps.harness.outputs.ai_stage }}', iterations: '${{ steps.harness.outputs.iterations }}',
            out_of_time: '${{ steps.harness.outputs.out_of_time }}', change: '${{ steps.harness.outputs.change }}',
          }),
          // The merge line: set by the loop for a turn, a merge command or a finished change with a merge request.
          ...(config.mergeLine.enabled ? {
            line: '${{ steps.harness.outputs.line }}', line_stage: '${{ steps.harness.outputs.line_stage }}',
            line_tip: '${{ steps.harness.outputs.line_tip }}', line_base: '${{ steps.harness.outputs.line_base }}',
            line_limited: '${{ steps.harness.outputs.line_limited }}', line_verified: '${{ steps.harness.outputs.line_verified }}',
          } : {}),
          // jira.tickets: resolve refused a dispatch of a delivered ticket (the run-side jira-report says so on the ticket).
          ...(jiraTicketsKey(config) === undefined ? {} : { jira_stop: '${{ steps.resolve.outputs.jira_stop }}' }),
        },
        steps: [...prepSteps(config, adapter, true), ...netStep(config), ...depsStep(config), run, artifactStep()],
      },
      ...(deployCheck ? { 'deploy-check': deployCheckJob(config) } : {}),
      deploy: {
        needs: deployCheck ? ['gate', 'run', 'deploy-check'] : ['gate', 'run'],
        // With the check: it skips the deploy only when it says `no`; when it failed, the deploy is asked for.
        if: deployCheck
          ? "!cancelled() && needs.run.result == 'success' && needs.run.outputs.stage == 'deploy' && needs.deploy-check.outputs.ask != 'no'"
          : "needs.run.outputs.stage == 'deploy'",
        concurrency: changeQueue(),
        // With deploy.approval: environment (default) this environment's required reviewers are the approval gate
        // (deploy-gate refuses one without them). With label the gate is zforge:deploy-approved in the stage machine,
        // and the environment may have no reviewers.
        environment: config.deploy.environment,
        ...(auth === null ? {} : { outputs: { local: '${{ steps.resolve.outputs.local }}' } }),
        // actions: read lets predeploy's deploy-gate read the environment's protection rules. A job block replaces the
        // workflow's, so the whole set is listed.
        permissions: { ...workflowPermissions(), ...authPermissions, ...ciRead, actions: 'read' },
        ...servicesBlock(),
        'runs-on': 'ubuntu-latest',
        'timeout-minutes': 30,
        steps: [
          ...prepSteps(config, adapter, false),
          // Trusted checks FIRST (no secrets): the stage must be deploy and the evidence complete; outputs the
          // verified remote tip.
          { id: 'predeploy', name: 'Check stage and evidence before deploy', if: SKIP_GUARD, env: { ...TRUSTED_ENV(config.ci.enabled), ZFORGE_VERIFIED_CODE: VERIFIED_CODE, ZFORGE_JOB_ENVIRONMENT: config.deploy.environment, ...netEnv(config) }, run: predeployScript(auth === null, ai, config.ci.enabled, netOn(config), checksOn(config)) },
          // The agent runs only to record a missing pre-deploy checkpoint; it never runs the deploy.
          ...deployAgent,
          // Trusted (no deploy secrets): the tree := the verified remote tip, with no untracked or ignored file.
          {
            id: 'restore', name: 'Restore the verified tree', if: SKIP_GUARD,
            env: { ...TRUSTED_ENV(config.ci.enabled), ZFORGE_VERIFIED_TIP: '${{ steps.predeploy.outputs.tip }}', ZFORGE_VERIFIED_CODE: VERIFIED_CODE },
            run: restoreStepScript(netOn(config)),
          },
          // AFTER the agent step, so the agent cannot alter the installed dependencies the deploy uses.
          ...depsStep(config, true),
          {
            // Environment secrets reach ONLY this trusted step (deploy.secrets), never the agent step.
            id: 'deploy', name: 'Deploy (trusted)', if: SKIP_GUARD,
            env: withEnvVars({ ...TRUSTED_ENV(config.ci.enabled), ZFORGE_VERIFIED_TIP: '${{ steps.predeploy.outputs.tip }}', ZFORGE_VERIFIED_CODE: VERIFIED_CODE, ...deploySecrets }),
            run: deployStepScript(config.deploy.secrets, ai, config.ci.enabled, netOn(config), config.stack.installCommand !== undefined, config.mergeLine.enabled, checksOn(config)),
          },
          artifactStep(),
        ],
      },
      ...(auth === null ? {} : { settle: settleJob(config, 'run'), 'settle-deploy': settleJob(config, 'deploy') }),
      ...(restarts(config) ? { restart: restartJob(config) } : {}),
      ...(jiraTicketsKey(config) === undefined ? {} : { 'jira-report': jiraReportJob(config, 'run'), 'jira-report-deploy': jiraReportJob(config, 'deploy') }),
      ...(config.mergeLine.enabled ? { line: lineJob(config, restarts(config)) } : {}),
      health: {
        if: config.mergeLine.enabled ? `github.event_name == 'schedule' && github.event.schedule == '${WEEKLY_CRON}'` : "github.event_name == 'schedule'",
        permissions: { contents: 'read' },
        'runs-on': 'ubuntu-latest',
        'timeout-minutes': 5,
        steps: [
          checkout(), setupNode(),
          { name: 'Validate zforge config', env: { DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}' }, run: HEALTH_SCRIPT },
          ...(jiraTicketsKey(config) === undefined ? [] : [{ name: 'Check the Jira token', env: jiraEnv(config), run: JIRA_CHECK_SCRIPT }]),
        ],
      },
    },
  };
  const app = appInUse(config);
  if (app !== undefined) speakAs(doc.jobs as unknown as Record<string, { steps: Step[] }>, app, auth === null ? null : credentialEnv(auth), jiraTicketsKey(config) !== undefined);
  // Every run step uses the trusted shell (no BASH_ENV / ENV startup file); see STEP_SHELL.
  for (const job of Object.values(doc.jobs) as { steps: Step[] }[]) {
    job.steps = job.steps.map((st) => (typeof st['run'] === 'string' ? { ...st, run: ship(st['run']), shell: STEP_SHELL } : st));
  }
  return stringify(doc, { lineWidth: 0 });
}

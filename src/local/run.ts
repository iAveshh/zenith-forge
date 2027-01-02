/**
 * `zforge run <change-id>`: the next agent stage of one change on the member's own machine, with their own signed-in
 * harness CLI, in a throwaway worktree. The trusted parts stay here: the zforge checkout must equal the default
 * branch, the stage is computed from trusted facts (src/local/trusted-facts.ts), the agent may not push (its harness
 * denies it, and the remote branch is re-read before the push), protected paths are checked, and only this command
 * commits the evidence and pushes, as the member.
 */
import { DOCS } from '../docs-url.js';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir as osTmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ConfigError, parseConfig } from '../config/load.js';
import { approverWords, capital, OPENCODE_REMOVED, specPlanApprovers, type ZforgeConfig, type Harness, type Tier } from '../config/schema.js';
import { stackCommandPrefixes } from '../ci/prefixes.js';
import { requiredGates, type Stage } from '../gates/gates.js';
import { identityOf, isGateRecord, isZforgeAuthorEmail, WORKFLOW_BOT, type Identity } from '../github/identity.js';
import { APPROVER_ROLES, approvalsFromEvents, isBotLogin, type ChecksClient, type CommandRunner, type LocalGithubClient } from '../github/client.js';
import { folderDocStandard } from '../evidence/folder.js';
import { OVERVIEW_MARK } from '../alerts/texts.js';
import { changedComment, changeSummary, deliveredStop, overviewStop, parentUnreadStop, terminalStop, readTicket, recordHasParent, snapshotRecord, TICKET_HEADER, ticketFile, ticketName, type TicketSnapshot } from '../github/ticket.js';
import { compareVersions, getAdapter, localVersionOk, REVIEWER_HARNESSES } from '../harness/index.js';
import { modelNeeds } from '../harness/model-needs.js';
import { limitLine } from '../harness/usage-limit.js';
import type { HarnessAdapter } from '../harness/types.js';
import { cleanLine, createProgressWriter, pruneProgress } from './progress.js';
import { renumberedComment, type Renamed } from '../numbers/comments.js';
import { askedByOf, askedOf, editedYesOf, numbersNote, numbersStep, type NumbersStep } from '../numbers/update.js';
import { pendingSpend } from './spend.js';
import { lookBeforePush, scanProgram, type InstallScan, type KeyScanProgram } from './key-scan.js';
import { askLine } from '../member/ask.js';
import { COMMAND_NOTES, projectCommandsText, stagePrompt, type CommandNoteKind } from './prompt.js';
import { checksStartFix } from '../cli/checks.js';
import { readSwitched } from '../cli/review.js';
import type { ChecksFact } from '../checks/record.js';
import { scanStartFix } from '../cli/scan.js';
import { scanRecord } from '../gates/facts.js';
import { parseScanRecord, uncheckedPackages } from '../scan/record.js';
import { scanHolds } from '../scan/text.js';
import { blockingStops, dropCheckpoint, loadCheckpoints, requiredCheckpointsBefore, saveCheckpoints, stopsInForce } from '../checkpoints/checkpoints.js';
import { confirmRecords, refreshStops } from '../checkpoints/confirm.js';
import { planMovedLocal, planMovedComment, planNote } from '../github/plan-moved.js';
import { serverUrl } from '../cli/jira.js';
import { ANSWERS_MAX, answerLines, commandDone, judgeFix, pendingCommand, peopleFor, UNANSWERED_RETRIES, type FixJudged, type PendingResult } from '../github/command.js';
import { changedConfig, changedHooks, disposeSnapshot, replaceRefs, snapshotGitConfig, snapshotHooks, type GitSnapshot } from './hardened-git.js';
import type { RoadFacts } from '../road/road.js';
import { buildPrText, deployedCodeSig, scanOfTip, PR_SOURCES, READ_MAX } from '../cli/pr-body.js';
import { integrityCounts, testIntegrity } from '../evidence/test-integrity.js';
import { featureContext, postOnce, relationLines, type FeatureContext, type RelationsClient } from '../github/relations.js';
import {
  autoOffComment, baseLine, conflictComment, failedUpdateComment, fileList, measure, mergeCommit, mergeProblem, mergeTreeAvailable, refusedComment, spawnGit, updatedComment,
  updateReason, upToDateComment, mergedChanges, type RunGit,
} from '../git/branch-update.js';
import { measureChange } from '../road/road.js';
import { roadStopPlain, shortRoadNote } from '../road/texts.js';
import { PROTECTED_PATHS } from '../install/install.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { readCi } from '../checks/read.js';
import { writeCiResults } from '../checks/results.js';
import { codeSig, ciCommits, localStage, ownSubject, ticketSnap, verifiedAt, type Git } from './trusted-facts.js';
import {
  CI_OWNED, clearReviewOutputs, commitEvidence, makeReadOnly, prepareEvidence, protectedSig, protectedViolations, recordRun, REPLIES_INPUT, FIX_EMPTY, writeFixEmpty,
  readSecondLook, restoreOutsideWork, restoreReviewOutputs, snapshotReviewOutputs, takeReplies, treeOutsideWork, writeReviewEvidence, writeReviewInputs, writeWorkFiles, agentSaid, fixAnswers, earlierFix } from './run-steps.js';
import { reviewerCommand } from '../cli/harness-args.js';
import { loadProfile } from '../env/profile.js';
import { resolveEnvironments } from '../env/resolve.js';
import { hasLocalResources } from '../env/schema.js';
import { forwardedEnv, minimalEnv } from '../cli/run-tests.js';
import { toolPath } from '../cli/runner.js';
import { scrubSecrets } from '../evidence/scrub.js';
import type { Finding } from '../review/findings.js';
import { readSpecText, reviewFactsText } from '../review/prompt-facts.js';
import { readReplies, readReviewRecord } from '../review/records.js';
import { localRunModel, reviewLevel } from '../review/level.js';
import { candidatesFromRaw, SECOND_LOOK_INPUT, SECOND_LOOK_NOTE, SECOND_LOOK_SKILL, secondLookInput } from '../review/second-look.js';
import { killTree, releaseChild, type AppContext } from '../stack/win-processes.js';
import { removeRunFolder } from './remove-run-folder.js';
import { appendReviewLog, installDeps, COMMAND_OUT, E2E_DIR, REVIEW_LOG_ENV, runCheck, startApp, stopApp } from '../review/e2e.js';
import { isJiraChange, issueNumberOf } from '../change-id.js';
import { jiraClient, JiraError, type JiraClient, type JiraClientOptions } from '../jira/client.js';
import { answerByHand, hasJiraId, questionFacts } from '../evidence/document.js';
import { jiraNumber, readJiraTicket } from '../jira/ticket.js';
import { jiraRelationsClient } from '../jira/relations.js';

export interface RunOptions {
  changeId: string;
  /** Harness id; default localHarnesses[0]. */
  harness?: string;
  /** Model for the harness; overrides localModel and the agents entry. */
  model?: string;
  /** Keep the worktree after a successful run. */
  keep: boolean;
  /** owner/name of the GitHub repository. */
  repo: string;
  /** A directory inside the member's checkout. */
  cwd: string;
  /** The running zforge CLI file: it must be the default branch's .zforge/zforge.mjs. */
  selfPath: string;
  /** The member's environment (default process.env). GH_TOKEN and GITHUB_TOKEN never reach the harness. */
  env?: NodeJS.ProcessEnv;
  /** Minutes the agent may run (default 30); then its process group is killed and nothing is pushed. */
  timeoutMinutes?: number;
}

/** Runs the harness; after `timeoutMs` its whole process group is killed and `timedOut` is true. */
export type SpawnHarness = (cmd: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; onLine?: (line: string) => void }) => Promise<{ exitCode: number; stdout: string; timedOut: boolean; signalled?: boolean }>;

export interface RunDeps {
  /** With the relation reads and a REST issue comment (GhCliClient) items 5 and 8 work as in CI; a client without them reads no relations. */
  gh: LocalGithubClient & Partial<RelationsClient> & Partial<ChecksClient> & { postComment?(n: number, body: string): Promise<number> };
  /** git in a directory, with the given env (default: the member's). */
  git?: (cwd: string, env?: NodeJS.ProcessEnv) => Git;
  spawnHarness?: SpawnHarness;
  /** Runs the harness version command. */
  run?: CommandRunner;
  now?: () => Date;
  tmpdir?: () => string;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Starts the app before a local AI review (default: src/review/e2e.ts startApp). */
  startApp?: typeof startApp;
  installDeps?: typeof installDeps;
  /** Stops it afterwards (default: stopApp); a returned line is printed as a warning. */
  stopApp?: (pid: number, ctx: AppContext) => string | null | void;
  /** The Jira client of a Jira change (default: src/jira/client.ts jiraClient). */
  jira?: (o: JiraClientOptions) => JiraClient;
  /** Puts the key scan's program on the computer (default: src/scan/tool.ts ensureBetterleaks). */
  installScan?: InstallScan;
  /** A question on the terminal; undefined where there is none (default: src/member/ask.ts). */
  ask?: (question: string) => Promise<string | undefined>;
}

export const SKILLS: Partial<Record<Stage, string>> = {
  'draft-spec': 'zforge-intake', 'draft-plan': 'zforge-plan', build: 'zforge-build', verify: 'zforge-verify', 'ai-review': 'zforge-review', 'ai-fix': 'zforge-build',
  'scan-fix': 'zforge-build', 'checks-fix': 'zforge-build',
};
/** The stages whose agent runs the tests, which use the local resources' variables. */
const TEST_STAGES: readonly string[] = ['build', 'verify', 'ai-fix', 'scan-fix', 'checks-fix'];

/**
 * The names of the local resources' variables: for the agent's prompt (as the workflow's prompt has them), and for the
 * app and the e2e command of a local AI review (as the workflow's ZFORGE_ENV_NAMES). Resolved from
 * the installed packs in the worktree; names only, never values. A config that does not resolve gives no note: the CI run
 * (and the install) refuse it with the reasons.
 */
function localEnvNames(config: ZforgeConfig, dir: string): string[] {
  const env = config.environments;
  if (!hasLocalResources(env) || env === undefined) return [];
  try {
    const profile = env.profile === undefined ? null : loadProfile(join(dir, 'zforge-packs', 'profiles', `${env.profile}.yaml`), env.profileSha256 ?? '');
    return Object.keys(resolveEnvironments(env, { catalogDir: join(dir, '.zforge', 'packs'), clientDir: join(dir, 'zforge-packs') }, profile).vars).sort();
  } catch {
    return [];
  }
}

/** What a local AI review may never change (read-only for the reviewer run, as the workflow's guard_before). */
const REVIEW_READ_ONLY = ['.zforge', 'zforge.yaml'];

/** The way on when CI did not answer: a local run cannot start it. */
const NUDGE = 'If nothing happens, open the run of the zforge workflow in the Actions tab, or comment /zforge on the pull request, then run again.';
const CI_WAIT = "It waits for your own CI's required checks. CI reads them: push an empty commit or comment /zforge on the pull request when they have finished.";
/** answerByHand for the terminal, which draws no Markdown. */
const inFile = (spec: string): string => answerByHand(spec).replace(/`/g, '');

/** What each waiting stage waits on, as `zforge run` prints it. */
export const WAITS_ON: Readonly<Record<string, string>> = {
  'await-spec-approval': 'It waits for a person with write access to add the label zforge:spec-approved.',
  'await-spec-answer': 'It waits for an answer to a question of the spec: a person with write access comments /zforge revise <answer> on the pull request; then run this command again. No label is needed.',
  'await-plan-approval': 'It waits for a person with write access to add the label zforge:plan-approved.',
  'await-review': 'It waits for a configured reviewer to approve the pull request; then comment /zforge.',
  'await-deploy-approval': 'It waits for the deploy approval (a person with write access adds the label zforge:deploy-approved).',
  'await-decision': 'It waits for answers to the AI reviewer\'s decision questions on the pull request: a person with write access writes /decide <id> <answer> as a new comment. CI reads the answers by itself; run this command again after the last one.',
  'await-ai-review-help': 'The AI review is paused (no progress, or the reviewer\'s output was incomplete): a person with write access comments /zforge to resume it, closes one finding with /dismiss <id> <reason>, or adds the label zforge:ai-review-override.',
  // The client's CI (ci.enabled). The CI fix round never reaches a local run: a failure waits here, and /zforge fix runs the round.
  ci: CI_WAIT,
  'await-ci': CI_WAIT,
  'scan-fix': 'It waits for the builder to repair what the security scan found.',
  'await-scan': 'It waits for a person on the security scan: the zforge comment on the pull request says why and what to do.',
  'checks-fix': 'It waits for the builder to repair the new lint and type problems.',
  'await-checks': 'It waits for a person on the lint and type checks: the zforge comment on the pull request says why and what to do.',
  deploy: 'It waits for CI to deploy it after the deploy approval.',
  // Never computed by next-stage: only the run of a turn in CI solves conflicts.
  resolve: 'The builder solves merge conflicts in CI, in a turn of the merge line.',
  done: 'It is done.',
};

/**
 * `WAITS_ON`, with the reviewers named where approvals.reviewersOnly leaves the approval to them. `kept`: a plan or code
 * exists, so a question of the spec is answered in the file, not by a redraft. `checks`: the state of the lint and type
 * checks; while they have not run to the end there may be no comment to read.
 */
export function waitsOn(stage: string, config: ZforgeConfig, kept = false, checks?: ChecksFact['state']): string | undefined {
  if (stage === 'await-checks' && checks === 'unchecked') return `It waits for CI to run the lint and type checks on the newest code. CI runs them after a push; run this command again when it has finished. ${NUDGE}`;
  if (stage === 'await-checks' && checks === 'unfinished') return 'It waits for the lint and type checks to finish. CI goes on in a new run; if the pull request has a zforge comment about the checks, comment /zforge. Then run this command again.';
  if (stage === 'await-spec-answer' && kept) return `It waits for an answer to a question of the spec. A person with write access answers it in the file. ${inFile('spec.md of this change')} After that, run this command again. No label is needed.`;
  const approvers = specPlanApprovers(config);
  const doc = /^await-(spec|plan)-approval$/.exec(stage)?.[1];
  return approvers === undefined || doc === undefined ? WAITS_ON[stage] : `It waits for ${approverWords(approvers)} to add the label zforge:${doc}-approved.`;
}

/** git with these arguments in `cwd`; rejects with git's stderr on a non-zero exit. */
export function gitRunner(cwd: string, env: NodeJS.ProcessEnv = process.env): Git {
  return (args, extra) =>
    new Promise((resolve, reject) => {
      execFile(toolPath('git', env), args, { cwd, env: { ...env, ...extra }, encoding: 'utf8', maxBuffer: 256 << 20 }, (e, stdout, stderr) => {
        if (e) reject(new Error(`git ${args[0] ?? ''} failed: ${(stderr || e.message).trim()}`));
        else resolve(stdout);
      });
    });
}

/** A CommandRunner in `env` (stdout collected, stderr dropped). */
function envRunner(env: NodeJS.ProcessEnv): CommandRunner {
  return (cmd, args) =>
    new Promise((resolve) => {
      let stdout = '';
      const child = spawn(toolPath(cmd, env), args, { env, stdio: ['ignore', 'pipe', 'ignore'] });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d: string) => (stdout += d));
      child.on('error', (e) => resolve({ stdout: `spawn failed: ${e.message}`, exitCode: 1 }));
      child.on('close', (code) => resolve({ stdout, exitCode: code ?? 1 }));
    });
}

/** How long spawnStreaming waits on Windows, after a timeout or a signal, before it stops waiting for the output. */
const FORCE_MS = 3000;

/**
 * The harness streams to the terminal; its stdout is also kept, for the run's cost. With `onLine`, each complete stdout
 * line goes to it instead of the terminal as raw bytes (the caller shows what it wants of the line). It runs in its own process group
 * (so a timeout kills everything it started) with no stdin (the prompt is an argument); Ctrl-C and SIGTERM to this
 * command are passed on to that group. On Windows each of these is one forced kill of the harness's process tree; a
 * process that kill does not reach can hold the output open, so the result is then forced after FORCE_MS. After a
 * signal the result says `signalled`, and the exit code on Windows is 130, whatever the harness ended with.
 */
export const spawnStreaming: SpawnHarness = (cmd, args, o) =>
  new Promise((resolve) => {
    let stdout = '';
    let timedOut = false;
    let signalled = false;
    let pending = '';
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ['ignore', 'pipe', 'inherit'], detached: true });
    const group = (sig: NodeJS.Signals): void => {
      try {
        killTree(child, sig);
      } catch {
        /* gone */
      }
    };
    let forced: NodeJS.Timeout | undefined;
    let settled = false;
    const forceLater = (): void => {
      if (process.platform !== 'win32' || settled) return;
      forced ??= setTimeout(() => {
        releaseChild(child);
        done({ exitCode: child.exitCode ?? 1, stdout });
      }, FORCE_MS);
    };
    const onSignal = (sig: NodeJS.Signals): void => {
      signalled = true;
      group(sig);
      forceLater();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    let hard: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      group('SIGTERM');
      // On Windows the first call is already a forced kill of the tree.
      if (process.platform !== 'win32') hard = setTimeout(() => group('SIGKILL'), 5000);
      forceLater();
    }, o.timeoutMs);
    // Decoded as a stream, so a character split across two chunks is not garbled.
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text: string) => {
      stdout += text;
      if (o.onLine === undefined) {
        process.stdout.write(text);
        return;
      }
      pending += text;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const l of lines) o.onLine(l);
    });
    const done = (r: { exitCode: number; stdout: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forced !== undefined) clearTimeout(forced);
      if (pending !== '') o.onLine?.(pending);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      // Whatever the agent left running in its group goes too.
      group('SIGKILL');
      if (hard !== undefined) clearTimeout(hard);
      // On Windows the harness may have ended with 0 before the signal's kill: an aborted run must not go on to push.
      resolve({ ...r, ...(signalled && process.platform === 'win32' ? { exitCode: 130 } : {}), timedOut, ...(signalled ? { signalled } : {}) });
    };
    child.on('error', (e) => done({ exitCode: 127, stdout: `spawn failed: ${e.message}` }));
    child.on('close', (code) => done({ exitCode: code ?? 1, stdout }));
  });

/** Whether a line of output is a JSON value (a harness event), not plain text. */
const isJson = (l: string): boolean => {
  try {
    JSON.parse(l);
    return true;
  } catch {
    return false;
  }
};

/**
 * What a local run does with each stdout line of a harness that has streamLine (undefined without one: the output is
 * shown raw). Assistant text goes to the terminal as `  › <line>` and to the progress file, cleaned. Lines that are
 * not JSON (an error message, say), and for an adapter with echoUntilRecognised every line until the first recognised
 * one, go to the terminal as they came; never to the progress file.
 */
export function streamHandler(
  adapter: Pick<HarnessAdapter, 'streamLine' | 'echoUntilRecognised'>,
  show: (line: string) => void,
  progress: { line(text: string): void } | null,
): ((line: string) => void) | undefined {
  const streamLine = adapter.streamLine?.bind(adapter);
  if (streamLine === undefined) return undefined;
  let recognised = false;
  return (l) => {
    const text = streamLine(l);
    if (text === null) {
      if (!isJson(l) || (adapter.echoUntilRecognised === true && !recognised)) show(l);
      return;
    }
    recognised = true;
    const cleaned = cleanLine(text);
    if (cleaned === null) return;
    show(`  › ${cleaned}`);
    progress?.line(cleaned);
  };
}

/**
 * The pull request's title and body (buildPrText) from the evidence and the code of the committed `tip` (as CI reads
 * the remote tip; never the worktree files), read with `git` (the hardened runner once the agent has run).
 */
async function prText(git: Git, worktree: string, baseSha: string, tip: string, id: string, config: ZforgeConfig, env: NodeJS.ProcessEnv, more: { relations?: string[]; runGit?: RunGit; repo?: string; stage?: string; road?: RoadFacts | undefined } = {}): Promise<{ title: string; body: string }> {
  const numstat = await git(['diff', '--numstat', `${baseSha}...${tip}`, '--', '.', ':(exclude)zforge-evidence']).catch(() => null);
  // The test-integrity line, as CI's pr-body. The member's git config applies here: no external diff, no textconv, and
  // the usual a/ b/ prefixes. --text, as in CI, so a binary-looking test file shows its lines. A patch as large as CI's
  // read limit is unknown, as in CI.
  const patch = await git(['diff', '-M', '-U0', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', `${baseSha}...${tip}`, '--', '.', ':(exclude)zforge-evidence']).catch(() => null);
  const files: Partial<Record<(typeof PR_SOURCES)[number], string | null>> = {};
  for (const n of PR_SOURCES) files[n] = await git(['cat-file', 'blob', `${tip}:zforge-evidence/${id}/${n}`]).catch(() => null);
  // Item 8, as CI's pr-body: the base measured on the committed tip.
  let line: string | undefined;
  if (more.runGit !== undefined) {
    const t = (await git(['rev-parse', `${tip}^{commit}`]).catch(() => '')).trim();
    line = baseLine(/^[0-9a-f]{40}$/.test(t) ? await measure(more.runGit, t, baseSha, PROTECTED_PATHS).catch(() => null) : null, config.codeHost.defaultBranch);
  }
  // The lint and type checks' record of the tip, as CI's pr-body.
  const checks = { text: await git(['cat-file', 'blob', `${tip}:zforge-evidence/${id}/checks.json`]).catch(() => null) };
  // The commit the text is built from, and its CODE SIG: what the description may say about reviews and deploys.
  const commit = (await git(['rev-parse', `${tip}^{commit}`]).catch(() => '')).trim();
  const sig = await codeSig(git, tip, id).catch(() => undefined);
  const deployedCode = await deployedCodeSig(git, files['deploy.json'] ?? null, id);
  const common = (await git(['rev-parse', '--git-common-dir']).catch(() => '')).trim();
  const scan = common === '' || commit === '' ? undefined : await scanOfTip(git, resolve(worktree, common), commit, id);
  return buildPrText({
    id, evidenceDir: join(worktree, 'zforge-evidence', id), numstat, config, secrets: secretValuesFrom(env), files,
    ...(sig === undefined ? {} : { code: sig }), ...(deployedCode === undefined ? {} : { deployedCode }),
    ...(more.repo === undefined ? {} : { repo: more.repo }),
    road: more.road,
    checks,
    ...(scan === undefined ? {} : { scan }),
    ...(more.stage === undefined ? {} : { state: { stage: more.stage, failed: false, tip: commit } }),
    integrity: testIntegrity(patch !== null && Buffer.byteLength(patch) < READ_MAX ? patch : null),
    ...(more.relations === undefined ? {} : { relations: more.relations }), ...(line === undefined ? {} : { baseLine: line }),
  });
}

/** A zforge comment on an issue (REST, so it works on an issue as on a pull request), once per marker. */
async function issueNotice(gh: RunDeps['gh'], n: number, text: string): Promise<void> {
  const post = gh.postComment;
  if (typeof post !== 'function') return;
  await postOnce({ issueComments: (x) => gh.issueComments(x), comment: async (x, b) => void (await post.call(gh, x, b)) }, n, text);
}

/**
 * git on the member's repository as numbered files read it: no replace ref or signature output changes what is read, and
 * the branches of other changes that were fetched are dropped afterwards.
 */
async function withMemberGit<T>(rg: RunGit, use: (git: RunGit) => Promise<T>): Promise<T> {
  const git: RunGit = (args) => rg(['--no-replace-objects', '-c', 'log.showSignature=false', '-c', 'fetch.recurseSubmodules=false', ...args]);
  try {
    return await use(git);
  } finally {
    for (const ref of (await git(['for-each-ref', '--format=%(refname)', 'refs/zforge-numbers'])).stdout.split('\n').filter(Boolean)) await git(['update-ref', '-d', ref]);
  }
}

/**
 * Item 8, as CI's branch_update: the default branch merged into zforge/<id> before the agent (a pending /zforge update,
 * or automatically: protected paths that differ, or a stage that drafts the plan, builds or verifies while behind), with
 * the same functions; the member pushes the merge as a fast-forward. Resolves to the merge commit, or null when nothing
 * was merged; conflicts and refusals stop the run (one comment each, as CI). With numberedFiles, numbered files get free
 * numbers first, as CI's `update plan`: the renaming is made on an index of its own, never the member's.
 */
async function localUpdate(o: {
  gh: RunDeps['gh']; rg: RunGit; wt: Git; pr: number; id: string; branch: string; defaultBranch: string; baseSha: string; start: string; stage: Stage;
  command: number | null; verified: boolean; out: (l: string) => void; err: (l: string) => void;
  /** c3: branchUpdate.auto. */
  auto: boolean;
  config: ZforgeConfig;
  /** git on the worktree with the index at `file`. */
  withIndex: (file: string) => RunGit;
  /** I2: records an answer to the command (`update <id>`) in a trusted commit, as CI's claim. */
  claim: (line: string) => Promise<void>;
}): Promise<string | null> {
  const answered = async (): Promise<void> => {
    if (o.command !== null) await o.claim(`update ${o.command}`);
  };
  /** In a local run zforge posts as the member: the workflow's bot, or a person with write access. */
  const ours = async (c: { login: string; bot?: boolean | undefined }): Promise<boolean> => {
    if (isGateRecord(c)) return true;
    if (c.bot === true || isBotLogin(c.login)) return false;
    const role = await o.gh.permissionStrict(c.login);
    return role !== null && APPROVER_ROLES.has(role);
  };
  /** Once by its first line; an answer to a command once for that command. */
  const say = async (text: string): Promise<void> => {
    const [marker = '', second = ''] = text.split('\n');
    const command = second.startsWith('<!-- zforge:command-handled ') ? second : '';
    try {
      let there = false;
      for (const c of await o.gh.issueComments(o.pr)) {
        if (c.body.includes(marker) && c.body.includes(command) && (!marker.startsWith('<!-- zforge:numbers-') || (await ours(c)))) there = true;
      }
      if (!there) await o.gh.comment(o.pr, text);
    } catch (e) {
      o.err(`warning: the comment could not be posted on #${o.pr}: ${firstLine(e)}`);
    }
  };
  // W39, as CI: the answer to a command rests on the default branch as it is now, or the command is not used up.
  if (o.command !== null) {
    let now: string;
    try {
      await o.wt(['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${o.defaultBranch}:refs/remotes/origin/${o.defaultBranch}`]);
      now = (await o.wt(['rev-parse', '--verify', '-q', `refs/remotes/origin/${o.defaultBranch}^{commit}`])).trim();
    } catch (e) {
      throw new Stop(`${o.defaultBranch} could not be read from origin (${firstLine(e)}); /zforge update is not used up. Run again.`);
    }
    if (now !== o.baseSha) throw new Stop(`${o.defaultBranch} moved since this run started; /zforge update is not used up. Run zforge run again.`);
  }
  let f;
  try {
    f = await measure(o.rg, o.start, o.baseSha, PROTECTED_PATHS);
  } catch (e) {
    if (!(await mergeTreeAvailable(o.rg))) {
      throw new Stop(`Git 2.38 or later is needed: zforge run measures ${o.branch} against ${o.defaultBranch} with git merge-tree --write-tree (A10). Update Git and run again.`);
    }
    if (o.command !== null) await say(failedUpdateComment({ changeId: o.id, defaultBranch: o.defaultBranch, id: o.command }));
    await answered();
    o.err(`warning: ${o.branch} could not be measured against ${o.defaultBranch}: ${firstLine(e)}; not updated`);
    return null;
  }
  let reason: ReturnType<typeof updateReason> | 'numbers' = updateReason(f, o.stage, o.command !== null, o.auto);
  // Where the merge is measured from: the branch's tip, or zforge's renaming of numbered files on top of it.
  let from = o.start;
  const atStart = f;
  let renames: Renamed[] = [];
  if (o.config.numberedFiles.length > 0) {
    let step: NumbersStep;
    const index = mkdtempSync(join(osTmpdir(), 'zforge-numbers-'));
    try {
      step = await withMemberGit(o.rg, (git) => numbersStep({ git, gh: o.gh, askedBy: askedByOf(o.gh, o.pr), asked: askedOf(o.gh, o.pr, ours), edited: editedYesOf(o.gh, o.pr), commitIn: o.withIndex(join(index, 'index')) }, {
        tip: o.start, base: o.baseSha, changeId: o.id, stage: o.stage, config: o.config, protectedPaths: PROTECTED_PATHS, merging: reason !== null,
        due: o.command !== null || (o.auto && (o.stage === 'draft-plan' || o.stage === 'build' || o.stage === 'verify')),
        ...(o.command === null ? {} : { handled: o.command, renumber: o.command }), localRun: true, pr: o.pr, defaultBranch: o.defaultBranch,
      }));
      if (step.kind === 'go' && step.from !== o.start) {
        from = step.from;
        renames = step.renames;
        f = await measure(o.rg, from, o.baseSha, PROTECTED_PATHS);
        if (f.behind > 0) reason ??= 'numbers';
      }
    } catch (e) {
      if (o.command !== null) await say(failedUpdateComment({ changeId: o.id, defaultBranch: o.defaultBranch, id: o.command }));
      await answered();
      o.err(`warning: the numbered files of ${o.branch} could not be checked: ${firstLine(e)}; not updated`);
      return null;
    } finally {
      rmSync(index, { recursive: true, force: true });
    }
    if (step.kind === 'stop') {
      await say(step.text);
      await answered();
      throw new Stop(`${o.branch} has numbered files that need a person. Nothing was run (await-numbers): do what the comment on #${o.pr} asks, and run again.`, 0, true);
    }
  }
  const push = async (c: string, what: string): Promise<void> => {
    try {
      await o.wt(['-c', 'core.hooksPath=/dev/null', 'push', '--quiet', '--no-verify', 'origin', `${c}:refs/heads/${o.branch}`]);
    } catch (e) {
      throw new Stop(`${what} could not be pushed (${firstLine(e)}); nothing was run. Run again.`);
    }
    await o.wt(['reset', '-q', '--hard', c]);
  };
  const renamed = (commit: string, merge?: { defaultBranch: string; behind: number }): string =>
    renumberedComment({ changeId: o.id, commit, renames, verified: o.verified, ...(merge === undefined ? {} : { merge }) });
  // Nothing to merge: the renaming alone.
  if (from !== o.start && f.behind === 0) {
    await push(from, 'the renaming of numbered files');
    await say(renamed(from));
    o.out(`Renamed numbered files on ${o.branch} (commit ${from}).`);
    return from;
  }
  if (reason === null && !o.auto && f.protectedDiffer && f.behind > 0) {
    await say(autoOffComment({ changeId: o.id, defaultBranch: o.defaultBranch, tip: o.start, base: o.baseSha, pr: o.pr }));
    throw new Stop(`the protected files on ${o.branch} differ from ${o.defaultBranch} and automatic updates are off (branchUpdate.auto: false); nothing was run. Comment /zforge update on #${o.pr} and run again.`);
  }
  if (reason === null) {
    if (o.command !== null) await say(upToDateComment({ changeId: o.id, defaultBranch: o.defaultBranch, id: o.command }));
    await answered();
    return null;
  }
  const command = o.command === null ? {} : { command: { id: o.command } };
  if (f.conflicts.length > 0) {
    await say(conflictComment({ changeId: o.id, defaultBranch: o.defaultBranch, tip: o.start, base: o.baseSha, facts: atStart.conflicts.length > 0 ? atStart : f, ...command }));
    await answered();
    throw new Stop(`${o.branch} is ${f.behind} commits behind ${o.defaultBranch}, and merging it conflicts in ${fileList(f.conflicts, 10)}. Nothing was run (await-conflict-help): merge ${o.defaultBranch} into ${o.branch}, resolve the conflicts, push, and run again.`, 0, true);
  }
  const problem = await mergeProblem(o.rg, f, from, o.baseSha, PROTECTED_PATHS).catch((e: unknown) => `the merge could not be checked (${firstLine(e)})`);
  if (problem !== null) {
    await say(refusedComment({ changeId: o.id, defaultBranch: o.defaultBranch, tip: o.start, base: o.baseSha, why: problem, ...command }));
    await answered();
    throw new Stop(`${o.branch} was not updated with ${o.defaultBranch}: ${problem}; nothing was run`);
  }
  // A renaming carries the command itself.
  const c = await mergeCommit(o.rg, { tree: f.tree!, tip: from, base: o.baseSha, changeId: o.id, defaultBranch: o.defaultBranch, localRun: true, ...(o.command === null || from !== o.start ? {} : { handled: o.command }) });
  await push(c, `the merge of ${o.defaultBranch} into ${o.branch}`);
  if (renames.length > 0) await say(renamed(c, { defaultBranch: o.defaultBranch, behind: f.behind }));
  else if (reason !== 'numbers' && (reason !== 'behind' || o.verified)) await say(updatedComment({ changeId: o.id, defaultBranch: o.defaultBranch, commit: c, reason, behind: f.behind, verified: o.verified }));
  o.out(`Merged ${o.defaultBranch} into ${o.branch} (commit ${c}).`);
  return c;
}

/** Opens the change's pull request with `text` and labels it zforge:local; resolves to its number. */
async function openPr(gh: LocalGithubClient, branch: string, base: string, id: string, text: { title: string; body: string }, repo: string): Promise<number> {
  let n: number;
  try {
    n = await gh.openPr({ head: branch, base, ...text });
  } catch (e) {
    throw new Stop(`the pull request of ${id} could not be opened: ${firstLine(e)}`);
  }
  try {
    await gh.addLabel(n, 'zforge:local');
  } catch (e) {
    throw new Stop(`could not add the label zforge:local to #${n}: ${firstLine(e)}. Create it once with: gh label create zforge:local --repo ${repo}`);
  }
  return n;
}

/**
 * The member's Playwright package for a local reviewer's browser checks (ZFORGE_PLAYWRIGHT_DIR), when it exists outside
 * every directory in `repos` (the repository's own Playwright is the branch's, which the reviewer must not run); else null.
 */
function playwrightOutside(env: NodeJS.ProcessEnv, repos: string[]): string | null {
  const dir = env['ZFORGE_PLAYWRIGHT_DIR'];
  if (dir === undefined || dir === '') return null;
  let real: string;
  try {
    real = realpathSync(resolve(dir));
  } catch {
    return null;
  }
  for (const r of repos) {
    let repo: string;
    try {
      repo = realpathSync(r);
    } catch {
      continue;
    }
    if (real === repo || real.startsWith(repo + sep)) return null;
  }
  return real;
}

/** One refusal: a line for the member and the exit code. */
class Stop extends Error {
  constructor(
    message: string,
    readonly code = 1,
    readonly toStdout = false,
  ) {
    super(message);
  }
}

const firstLine = (e: unknown): string => String(e instanceof Error ? e.message : e).split('\n')[0]!;

/** The remote tip of a branch (git ls-remote), or null when it does not exist. */
async function remoteTip(git: Git, branch: string): Promise<string | null> {
  const out = (await git(['ls-remote', 'origin', `refs/heads/${branch}`])).trim();
  const line = out.split('\n').find((l) => l.endsWith(`\trefs/heads/${branch}`));
  return line ? line.split('\t')[0]! : null;
}

/** Who moved the branch from `from` to `to`: zforge's own commit when all of them are, else "a push". */
async function movedBy(git: Git, branch: string, id: string, from: string, to: string | null): Promise<string> {
  try {
    await git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', 'origin', `refs/heads/${branch}`]);
    const subjects = (await git(['log', '--format=%s', `${from}..${String(to)}`])).split('\n').filter(Boolean);
    // The whole subject must be zforge's form: it is printed.
    const head = `zforge: evidence for ${id} `;
    const own = (s: string): boolean => (s.startsWith(head) && /^\([a-z0-9-]+\)$/.test(s.slice(head.length))) || s === `zforge: stamp for ${id}`;
    return subjects.length > 0 && subjects.every(own) ? `zforge's own commit "${subjects[0]}"` : 'a push';
  } catch {
    return 'a push';
  }
}

/**
 * The commands that save the commits of the local zforge branch under another name and free the branch, so that the next
 * run starts. A folder that has the branch checked out is only detached: it keeps every file.
 */
async function saveSteps(git: Git, branch: string, id: string): Promise<string> {
  const tip = (await git(['rev-parse', '--short', `refs/heads/${branch}`])).trim();
  const holder = (await git(['worktree', 'list', '--porcelain']).catch(() => ''))
    .split('\n\n')
    .find((b) => b.split('\n').includes(`branch refs/heads/${branch}`));
  const path = holder?.split('\n')[0]!.slice('worktree '.length);
  const steps = [
    `git branch kept/${id}-${tip} ${branch}`,
    ...(path === undefined ? [] : [existsSync(path) ? `git -C "${path}" switch --detach` : 'git worktree prune']),
    `git branch -D ${branch}`,
  ];
  return `To save the commits and go on, run these in your checkout, then run again (the next run does the stage again; the saved branch keeps the commits${path === undefined ? '' : ', the folder keeps its files'}):\n${steps.map((c) => `  ${c}`).join('\n')}`;
}

/**
 * The branch moved on GitHub during the run. When all that was added since `from` is the baseline commit CI makes before
 * a build (its push of this command's own update merge starts that run), the run's commits are made again on top of it
 * and true is returned: the branch can be pushed. Anything else: false, with the branch as it was. No rebase: each
 * commit keeps the files the checks before the push saw, plus CI's records (a replay could drop a merge, and with it what
 * the merge hid). `gitWith(env)` is the run's hardened git with more environment.
 */
async function onTopOfBaseline(gitWith: (extra: NodeJS.ProcessEnv) => Git, tmp: string, branch: string, id: string, from: string, to: string): Promise<boolean> {
  const git = gitWith({});
  // What CI's baseline persist can hold: the baseline, and with network.mode on the network record (net_report writes it
  // for the install and the test run). persist_evidence stages every evidence file that differs, but before a build no
  // other step writes one (cost.json is written only by agent runs).
  const record = `zforge-evidence/${id}/baseline.json`;
  const records = [record, `zforge-evidence/${id}/network.json`];
  const touched = new Set<string>();
  const lines = async (args: string[]): Promise<string[]> => (await git(args)).split('\n').filter(Boolean);
  const dir = mkdtempSync(join(tmp, 'zforge-idx-'));
  try {
    await git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', 'origin', `refs/heads/${branch}`]);
    if ((await git(['rev-parse', 'FETCH_HEAD'])).trim() !== to) return false;
    // CI's side: a straight line of baseline commits, each with the baseline and at most the network record, both regular
    // files (a deleted one, any other file, or a commit without files is another push).
    const theirs = await lines(['rev-list', '--reverse', '--topo-order', `${from}..${to}`]);
    let parent = from;
    for (const c of theirs) {
      const [parents, subject] = (await git(['log', '-1', '--format=%P%n%s', c])).split('\n');
      const files = (await git(['diff-tree', '--no-commit-id', '--name-only', '-r', '--no-renames', '-z', c])).split('\0').filter(Boolean);
      if (parents !== parent || subject !== `zforge: evidence for ${id} (baseline)` || !files.includes(record)) return false;
      if (!files.every((f) => records.includes(f))) return false;
      for (const f of files) touched.add(f);
      parent = c;
    }
    if (theirs.length === 0 || parent !== to) return false;
    const blobs: string[] = [];
    for (const f of touched) {
      const blob = /^100644 blob ([0-9a-f]{40,64})\t/.exec(await git(['ls-tree', to, '--', f]))?.[1];
      if (blob === undefined) return false;
      blobs.push('--cacheinfo', `100644,${blob},${f}`);
    }
    // The run's side: a straight line too.
    const head = (await git(['rev-parse', `refs/heads/${branch}`])).trim();
    const ours = await lines(['rev-list', '--reverse', '--topo-order', `${from}..${head}`]);
    parent = from;
    let tip = to;
    for (const c of ours) {
      const [parents, name, email, date] = (await git(['log', '-1', '--format=%P%n%an%n%ae%n%aI', c])).split('\n');
      if (parents !== parent) return false;
      parent = c;
      const g = gitWith({ GIT_INDEX_FILE: join(dir, 'index'), GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date });
      await g(['read-tree', c]);
      await g(['update-index', '--add', ...blobs]);
      const tree = (await g(['write-tree'])).trim();
      tip = (await g(['commit-tree', tree, '-p', tip, '-m', (await git(['log', '-1', '--format=%B', c])).replace(/\n+$/, '')])).trim();
    }
    if (parent !== head || tip === to) return false;
    await git(['update-ref', `refs/heads/${branch}`, tip, head]);
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // Only for a worktree that is kept: its index and CI's records follow the new commit.
  await git(['reset', '-q']).then(() => git(['checkout', '-q', 'HEAD', '--', ...touched])).catch(() => '');
  return true;
}

/** The approval the change waits at once `stage` is pushed, when that is certain: the description's box. */
const waitingAfter = (stage: Stage, config: ZforgeConfig, tier: Tier, asks: boolean): string | undefined => {
  if (stage === 'draft-spec' && asks) return 'await-spec-answer';
  const gate = stage === 'draft-spec' ? 'spec' : stage === 'draft-plan' ? 'plan' : null;
  return gate !== null && requiredGates(config, tier).includes(gate) ? `await-${gate}-approval` : undefined;
};

/** The `built` fact of this checkout: the build left its test output. */
function codeBuilt(path: string, id: string): boolean {
  try {
    return readFileSync(join(path, 'zforge-evidence', id, 'test-output.txt'), 'utf8').trim() !== '';
  } catch {
    return false;
  }
}

/** A question of the spec in this checkout needs an answer (documentation standard 3): nothing asks for the label then. */
function asksAnswer(path: string, id: string): boolean {
  const root = join(path, 'zforge-evidence', id);
  if (folderDocStandard({ root, changeId: id }) < 3) return false;
  try {
    return questionFacts(readFileSync(join(root, 'spec.md'), 'utf8')).needsAnswer.length > 0;
  } catch {
    return false;
  }
}

/** What comes after a pushed stage: its human gate, or another run. */
export function nextStep(stage: Stage, config: ZforgeConfig, tier: Tier, asks = false): string {
  const gates = requiredGates(config, tier);
  const who = approverWords(specPlanApprovers(config));
  if (stage === 'draft-spec' && asks) return 'an answer to a question of the spec (a person with write access comments /zforge revise <answer> on the pull request; no label is needed)';
  if (stage === 'draft-spec' && gates.includes('spec')) return `spec approval (${who} adds the label zforge:spec-approved)`;
  if (stage === 'draft-plan' && gates.includes('plan')) return `plan approval (${who} adds the label zforge:plan-approved)`;
  if (stage === 'verify' && config.aiReview.enabled) return 'the AI review (run again; it runs the reviewer)';
  if (stage === 'ai-review' || stage === 'ai-fix') return 'CI records and posts the review; run again when it asks';
  if (stage === 'scan-fix') return 'CI scans the change again; run again when it asks';
  if (stage === 'checks-fix') return 'CI checks the change again; run again when it asks';
  if (stage === 'verify' && tier === 'high') return 'the review (a configured reviewer approves the pull request)';
  if (stage === 'verify' && gates.includes('deploy')) return 'the deploy approval';
  return 'run again';
}

/** The stages a member runs locally and CI then checks (local_stage), and what `zforge run` says while CI has one to check. */
type LocalStage = 'build' | 'verify' | 'ai-review' | 'ai-fix';
const WAITING: Record<LocalStage, string> = {
  build: 'Waiting for CI to test', verify: 'Waiting for CI to verify', 'ai-review': 'Waiting for CI to record and post the AI review of',
  'ai-fix': 'Waiting for CI to record the fix of',
};

/**
 * The local run CI has yet to check, mirroring the workflow's local_pushed and local_stage: the newest evidence commit
 * on `start` (subject "zforge: evidence for ", topological order, but no ticket, baseline or await-decision
 * record) when it is a local run's commit (a Zforge-Local-Run
 * line, no Zforge-Verified-Code line: every CI persist commit carries one) of build, verify, ai-review or ai-fix that
 * CI would accept. CI accepts a local build only when the branch has code since the default branch (branch_has_code),
 * and a local verify or ai-review only when the tip's CODE SIG is that commit's (an ai-review also only when no
 * decision answer was recorded since); otherwise it posts "ready for a local
 * run" and persists nothing, so waiting would never end. A local ai-fix is pending only when CI's handling of it
 * commits (it carries replies, which CI consumes, or code that is not verified); CI takes one that does neither once
 * and then posts "ready". Null when nothing is pending. The caller waits only when this is the stage localStage
 * computes: CI accepts no local commit of another stage either.
 */
export async function pendingLocalRun(git: Git, start: string, baseSha: string, changeId: string, who: Identity): Promise<LocalStage | null> {
  const PREFIX = 'zforge: evidence for ';
  // CI's "(ticket...)", "(baseline)", "(scan)", "(checks)" and "(await-decision)" records are no stage: they must not hide a member's run (N2,
  // W109, as local_pushed).
  const stageRun = (s: string): boolean => s.startsWith(PREFIX) && !s.startsWith(`${PREFIX}${changeId} (ticket`) && s !== `${PREFIX}${changeId} (baseline)` && s !== `${PREFIX}${changeId} (scan)` && s !== `${PREFIX}${changeId} (checks)` && s !== `${PREFIX}${changeId} (await-decision)`;
  const line = (await git(['log', '--topo-order', '--format=%H %s', start, '--not', baseSha])).split('\n').find((l) => stageRun(l.slice(41)));
  if (line === undefined) return null;
  const commit = line.slice(0, 40);
  const body = await git(['log', '-1', '--format=%B', commit]);
  if (!/^Zforge-Local-Run: /m.test(body) || /^Zforge-Verified-Code/m.test(body)) return null;
  const m = /^zforge: evidence for (\S+) \((build|verify|ai-review|ai-fix)\)$/.exec(line.slice(41));
  if (m === null || m[1] !== changeId) return null;
  const stage = m[2] as LocalStage;
  // As local_stage: a review or fix commit made by a CI agent (the workflow bot as author or committer, or the App as
  // author) is never a member's local run.
  if (stage === 'ai-review' || stage === 'ai-fix') {
    const names = await git(['log', '-1', '--format=%an%n%ae%n%cn%n%ce', commit]);
    if (names.includes(WORKFLOW_BOT) || isZforgeAuthorEmail(names.split('\n')[1] ?? '', who)) return null;
  }
  if (stage === 'ai-fix') {
    for (const n of [REPLIES_INPUT, FIX_EMPTY]) if ((await git(['ls-tree', '--name-only', commit, '--', `zforge-evidence/${changeId}/${n}`])).trim() !== '') return 'ai-fix';
    return (await verifiedAt(git, commit, changeId, baseSha)).verified ? null : 'ai-fix';
  }
  if (stage === 'build') {
    // As branch_has_code: anything that cannot be compared counts as no code.
    const code = await git(['diff', '--name-only', `${baseSha}...${start}`, '--', '.', ':(exclude)zforge-evidence']).catch(() => '');
    return code.trim() !== '' ? 'build' : null;
  }
  // As local_stage: a review made before a decision answer was recorded is not taken.
  if (stage === 'ai-review' && (await git(['diff', '--name-only', commit, start, '--', `zforge-evidence/${changeId}/ai-review-decisions.json`])).trim() !== '') return null;
  try {
    return (await codeSig(git, start, changeId)) === (await codeSig(git, commit, changeId)) ? stage : null;
  } catch {
    return null;
  }
}

/**
 * Whether CI ended its check of the tip's code without verifying it: red tests, a test run without a result, or
 * evidence that is not complete. CI says so with its "(verify)" record. While it has recorded only the build, it still
 * checks; a member's own commit of that name carries no Zforge-Verified-Code line.
 */
async function ciUnverified(git: Git, tip: string, base: string, changeId: string): Promise<boolean> {
  const subject = `zforge: evidence for ${changeId} (verify)`;
  const records = (await git(['log', '--topo-order', '--format=%H %s', '--grep=^Zforge-Verified-Code: ', tip, '--not', base])).split('\n');
  const commit = records.find((l) => l.slice(41) === subject)?.slice(0, 40);
  if (commit === undefined || !/^Zforge-Verified-Code: none$/m.test(await git(['log', '-1', '--format=%B', commit]))) return false;
  return (await codeSig(git, commit, changeId)) === (await codeSig(git, tip, changeId));
}

/** The run ended at its limit of steps (the workflow's step_limit check). */
function stepLimit(stdout: string): boolean {
  const read = (t: string): unknown => {
    try {
      return JSON.parse(t);
    } catch {
      return null;
    }
  };
  const all = read(stdout);
  return (all === null ? stdout.split('\n').map(read) : [all]).some((x) => {
    const r = x as { type?: unknown; subtype?: unknown } | null;
    return r?.type === 'result' && r.subtype === 'error_max_turns';
  });
}

export async function runLocal(o: RunOptions, d: RunDeps): Promise<number> {
  const env = o.env ?? process.env;
  const gitIn = d.git ?? ((cwd: string, e: NodeJS.ProcessEnv = env) => gitRunner(cwd, e));
  const out = d.out ?? ((l: string) => process.stdout.write(l + '\n'));
  const err = d.err ?? ((l: string) => process.stderr.write(l + '\n'));
  const now = d.now ?? (() => new Date());
  const id = o.changeId;
  const branch = `zforge/${id}`;
  let worktree: string | null = null;
  let keepWorktree = false;
  let progress: ReturnType<typeof createProgressWriter> | null = null;
  let git: Git | null = null;
  let snap: GitSnapshot | null = null;
  let unlock: (() => void) | null = null;
  let runTmp = '';
  // B1: a /zforge command this run claimed, and whether it was answered (a claimed command that fails says so once).
  let claim: { pr: number; kind: CommandNoteKind; id: number } | null = null;
  let claimDone = false;
  let said: string | null = null;
  try {
    const top = (await gitIn(o.cwd)(['rev-parse', '--show-toplevel'])).trim();
    git = gitIn(top);
    const g = git;

    // 1. The default branch, from the zforge.yaml that step 2 proves equal to the default branch's.
    await g(['fetch', '--quiet', 'origin']);
    let defaultBranch: unknown;
    try {
      defaultBranch = (parseYaml(readFileSync(join(top, 'zforge.yaml'), 'utf8')) as { codeHost?: { defaultBranch?: unknown } } | null)?.codeHost?.defaultBranch;
    } catch {
      defaultBranch = undefined;
    }
    if (typeof defaultBranch !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(defaultBranch) || defaultBranch.includes('..')) {
      throw new Stop('zforge.yaml in this checkout names no valid codeHost.defaultBranch');
    }
    // The checkout does not choose what is trusted: a pushed branch could name itself.
    let real: string;
    try {
      real = await d.gh.defaultBranch();
    } catch (e) {
      throw new Stop(`could not read the default branch of ${o.repo} from GitHub (${firstLine(e)}); nothing was run`);
    }
    if (real !== defaultBranch) {
      throw new Stop(`zforge.yaml in this checkout names ${defaultBranch} as codeHost.defaultBranch, but the default branch of ${o.repo} on GitHub is ${cleanLine(real)}: check out ${cleanLine(real)}, update it and run again`);
    }
    const base = `origin/${defaultBranch}`;
    let baseSha: string;
    try {
      // In full: a tag or a local branch named origin/<branch> would win over the short name.
      baseSha = (await g(['rev-parse', '--verify', '-q', `refs/remotes/${base}^{commit}`])).trim();
    } catch {
      throw new Stop(`${base} does not exist: is ${defaultBranch} the default branch on GitHub?`);
    }

    // 2. Trusted CLI and config: byte-equal to the default branch's.
    const outdated = new Stop(`update your checkout: zforge on ${defaultBranch} changed`);
    const blob = async (rev: string): Promise<string> => (await g(['rev-parse', '--verify', '-q', rev])).trim();
    let same: boolean;
    try {
      const [cliBase, cliHere, yamlBase, yamlHere] = [
        await blob(`${baseSha}:.zforge/zforge.mjs`),
        (await g(['hash-object', '--no-filters', '--', o.selfPath])).trim(),
        await blob(`${baseSha}:zforge.yaml`),
        (await g(['hash-object', '--no-filters', '--', join(top, 'zforge.yaml')])).trim(),
      ];
      // git on Windows checks zforge.yaml out with CRLF line endings; the run reads the default branch's text anyway.
      same = cliBase === cliHere && (yamlBase === yamlHere
        || readFileSync(join(top, 'zforge.yaml'), 'utf8').replace(/\r\n/g, '\n') === await g(['show', `${baseSha}:zforge.yaml`]));
    } catch {
      same = false;
    }
    if (!same) throw outdated;
    const yamlText = await g(['show', `${baseSha}:zforge.yaml`]);
    let config: ZforgeConfig;
    try {
      config = parseConfig(yamlText, `zforge.yaml on ${defaultBranch}`);
    } catch (e) {
      // The error is printed on one line: keep every issue (one that names OpenCode says it was removed). Each line is
      // cleaned (zod echoes an unknown key, which may hold control characters) and kept to cleanLine's length.
      if (e instanceof ConfigError) throw new Stop(e.message.split('\n').map((l) => cleanLine(l)).filter((l): l is string => l !== null).join(' '));
      throw e;
    }

    // 3. The harness: listed for local runs, and new enough.
    const harnessId = o.harness ?? config.localHarnesses[0];
    if (harnessId === undefined) throw new Stop('zforge.yaml lists no localHarnesses');
    if (harnessId === 'opencode') throw new Stop(OPENCODE_REMOVED);
    if (!(config.localHarnesses as readonly string[]).includes(harnessId)) throw new Stop(`${harnessId} is not in localHarnesses`);
    const adapter = getAdapter(harnessId as Harness);
    const cli = adapter.id === 'claude-code' ? 'claude' : adapter.id;
    const version = await localVersionOk(adapter, d.run ?? envRunner(env));
    if (!version.ok) {
      if (version.found !== null && adapter.minVersion !== null) throw new Stop(`${cli} ${version.found} is older than ${adapter.minVersion}`);
      throw new Stop(`${cli} did not run (${cli} ${adapter.id === 'copilot' ? 'version' : '--version'} failed): install it and sign in`);
    }
    if (adapter.id === 'claude-code') {
      // Local runs pass --setting-sources and --strict-mcp-config; a CLI that does not list both must not run.
      let help = '';
      try {
        help = (await (d.run ?? envRunner(env))('claude', ['--help'])).stdout;
      } catch {
        /* treated as no flags listed */
      }
      if (!help.includes('--setting-sources') || !help.includes('--strict-mcp-config'))
        throw new Stop(`claude ${version.found} does not list --setting-sources and --strict-mcp-config in its help; local runs need both (update Claude Code)`);
    }

    // 4a. A re-labelled ticket (item 10, as the workflow's resolve): delivered, or its pull request closed, and none open.
    const ticketNo = issueNumberOf(id);
    if (ticketNo !== null) {
      // The alerts overview is no ticket (as the workflow's guard). A ticket that cannot be read is told further down.
      const body = await d.gh.issueInfo(ticketNo).then((i) => i.body, () => '');
      if (body.includes(OVERVIEW_MARK)) throw new Stop(terminalStop(overviewStop()));
      const evidenceOnDefault = (await g(['ls-tree', '-d', '--name-only', baseSha, '--', `zforge-evidence/${id}`]).catch(() => '')).trim() !== '';
      let prs: Awaited<ReturnType<typeof d.gh.pullsByHead>> = [];
      try {
        prs = await d.gh.pullsByHead(branch);
      } catch {
        err(`warning: the pull requests of ${branch} could not be read; the re-label check uses ${defaultBranch} only`);
      }
      const stop = deliveredStop({ issue: ticketNo, repo: o.repo, defaultBranch, evidenceOnDefault, prs });
      if (stop !== null) throw new Stop(terminalStop(stop));
    } else {
      // A Jira key or another id: as CI's resolve, a merged or closed pull request with none open gets no agent run.
      const own = (await d.gh.pullsByHead?.(branch).catch(() => {
        err(`warning: the pull requests of ${branch} could not be read; the run goes on`);
        return [];
      }) ?? []).filter((p) => p.headRepo.toLowerCase() === o.repo.toLowerCase());
      if (own.length > 0 && !own.some((p) => p.state === 'open')) throw new Stop(`pull request #${Math.max(...own.map((p) => p.number))} of ${branch} is merged or closed; nothing was run. Reopen it to go on, or start a new ticket.`);
    }

    // 4. The branch: from the remote zforge/<id> when it exists, else from the default branch.
    let startRemote = await remoteTip(g, branch);
    if (startRemote !== null) await g(['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    let start = startRemote ?? baseSha;
    // A local zforge branch is reset to START: refuse when that would drop commits of the member's.
    let localTip = '';
    try {
      localTip = (await g(['rev-parse', '--verify', '-q', `refs/heads/${branch}`])).trim();
    } catch {
      /* none */
    }
    if (localTip !== '' && localTip !== start) {
      const behind = await g(['merge-base', '--is-ancestor', localTip, start]).then(() => true, () => false);
      if (!behind) {
        const list = (await g(['log', '-n', '10', '--format=%h %s', `${start}..${localTip}`])).split('\n').map((l) => cleanLine(l)).filter((l) => l !== null);
        throw new Stop(`your local branch ${branch} has commits not on GitHub: ${list.join(', ')}\n${await saveSteps(g, branch, id)}`);
      }
    }
    const tmp = (d.tmpdir ?? osTmpdir)();
    runTmp = tmp;
    const path = join(tmp, `zforge-run-${id}-${now().getTime().toString(36)}${randomBytes(4).toString('hex')}`);
    try {
      await g(['worktree', 'add', '--quiet', '-B', branch, path, start]);
    } catch (e) {
      throw new Stop(`could not create a worktree on ${branch}: ${firstLine(e)} (a worktree kept by an earlier run may hold the branch: git worktree list)`);
    }
    worktree = path;
    const wt = gitIn(path);

    // 5. The stage CI would run.
    const issueNumber = issueNumberOf(id);
    // The ticket as the workflow's ticket step reads it (items 1 and 3): the agent's file and the snapshot.
    let ticketText = ticketFile({ issue: null, comments: [], commentsLeft: 0, refs: [] });
    let snapshot: TicketSnapshot | null = null;
    // Item 5, as CI's ticket step: the relations, feature.md and the stop of a blocked ticket or a feature's parent.
    let feature: FeatureContext | null = null;
    let parentUnread = false;
    // The ticket's title and description, for the Jira id check below.
    let ticketWords = '';
    if (issueNumber !== null) {
      try {
        const t = await readTicket(d.gh, issueNumber, (m) => err(`warning: ${m}`));
        ticketText = ticketFile(t.parts);
        snapshot = t.snapshot;
        ticketWords = `${t.snapshot.title}\n${t.snapshot.body}`;
        parentUnread = t.parentUnread;
        feature = await featureContext(d.gh, {
          n: issueNumber, parent: t.parent, repo: o.repo, defaultBranch, parentUnread: t.parentUnread,
          blob: (m, name) => g(['cat-file', 'blob', `${baseSha}:zforge-evidence/issue-${m}/${name}`]),
        }).catch(() => null);
        if (feature !== null && !feature.relations.read && typeof d.gh.issueRelations === 'function') err('warning: the sub-issues and dependencies of the ticket could not be read; the facts say so');
      } catch {
        const t = await d.gh.issueText(issueNumber);
        ticketWords = `${t.title}\n${t.body}`;
        ticketText = ticketFile({ issue: { number: issueNumber, title: t.title, body: t.body, author: t.author, labels: [], assignees: [], updatedAt: '', state: 'open', isPr: false }, comments: [], commentsLeft: 0, refs: [] });
        err('warning: the ticket could not be read with its labels, comments and references; it has its title and description only, and no snapshot is taken');
      }
    }
    // A Jira change (jira.tickets): the ticket read with the member's own JIRA_EMAIL and JIRA_API_TOKEN, before any agent.
    // A local run writes nothing to Jira (CI's report job does, after the push).
    const jiraCfg = config.jira?.tickets === true ? config.jira : undefined;
    if (jiraCfg !== undefined && isJiraChange(id, jiraCfg.projectKey)) {
      const email = env['JIRA_EMAIL'] ?? '';
      const token = env['JIRA_API_TOKEN'] ?? '';
      if (email === '' || token === '') throw new Stop(`${id} is a Jira ticket: set JIRA_EMAIL and JIRA_API_TOKEN (your own Jira account and API token) to read it; nothing was run`);
      try {
        const jira = (d.jira ?? jiraClient)({ site: jiraCfg.site, cloudId: jiraCfg.cloudId, email, token, projectKey: jiraCfg.projectKey });
        const t = await readJiraTicket(jira, config, id, (l) => d.gh.permission(l), (m) => err(`warning: ${m}`));
        if (t.stop !== null) throw new Stop(terminalStop(t.stop.text));
        ticketText = ticketFile(t.parts);
        snapshot = t.snapshot;
        // Item 5 for Jira, as CI's ticket step: parent, parts and blockers (a stop is said here only, nothing goes to Jira).
        if (t.issue !== null && typeof d.gh.pullsByHead === 'function') {
          const gh = d.gh as { pullsByHead: NonNullable<typeof d.gh.pullsByHead> };
          const rc = jiraRelationsClient(jira, gh, t.issue, t.parentKey, config);
          feature = await featureContext(rc, {
            n: jiraNumber(id), parent: t.parent, repo: o.repo, defaultBranch, project: jiraCfg.projectKey, prOpen: (await d.gh.prForBranch(branch).catch(() => null)) !== null,
            blob: (m, name) => g(['cat-file', 'blob', `${baseSha}:zforge-evidence/${jiraCfg.projectKey}-${m}/${name}`]),
          }).catch(() => null);
          if (feature?.stop) throw new Stop(terminalStop(feature.stop.text));
          if (rc.childrenUnread) err(`warning: the child tickets of ${id} could not be read; no parts check was made`);
        }
      } catch (e) {
        if (e instanceof Stop) throw e;
        throw new Stop(`the Jira ticket ${id} could not be read (${e instanceof JiraError ? e.message : firstLine(e)}); nothing was run`);
      }
    }
    if (issueNumber !== null && feature?.stop) {
      await issueNotice(d.gh, issueNumber, feature.stop.text).catch((e: unknown) => err(`warning: the comment could not be posted on #${issueNumber}: ${firstLine(e)}`));
      throw new Stop(terminalStop(feature.stop.text));
    }
    const relations = issueNumber === null ? (feature === null ? undefined : relationLines(feature.relations)) : feature === null ? relationLines({ self: issueNumber, read: false, parent: null, parts: [], blockers: [], openOwnParts: 0 }) : relationLines(feature.relations);
    // Item 8: git that measures and merges in the worktree, before the agent (the member's own configuration).
    const rg = spawnGit(env, path);
    let pr = await d.gh.prForBranch(branch);
    // A pushed spec always has its pull request (an earlier run may have pushed it and then failed to open one).
    if (pr === null && startRemote !== null && (await wt(['ls-tree', '--name-only', start, '--', `zforge-evidence/${id}/spec.md`])).trim() !== '') {
      pr = await openPr(d.gh, branch, defaultBranch, id, await prText(wt, path, baseSha, start, id, config, env, { relations, runGit: rg, ...(o.repo === undefined ? {} : { repo: o.repo }) }), o.repo);
    }
    // The ticket against its snapshot on this change (item 1), as CI's loop does before any agent.
    const snapSig = await ticketSnap(wt, start, baseSha, id);
    if (issueNumber !== null && snapSig !== null && snapshot === null) {
      throw new Stop(`the ticket #${issueNumber} could not be read, so it cannot be checked against the ticket the spec was approved for; nothing was run`);
    }
    // C1, as CI: a snapshot signed with a parent that cannot be read now cannot be compared.
    if (snapshot !== null && snapSig !== null && snapSig !== snapshot.sig && parentUnread
      && recordHasParent(await wt(['cat-file', 'blob', `${start}:zforge-evidence/${id}/ticket.md`]).catch(() => null))) {
      throw new Stop(terminalStop(parentUnreadStop(snapshot.number)).replace('comment `/zforge` to try again.', 'run again later.'));
    }
    if (snapshot !== null && snapSig !== null && snapSig !== snapshot.sig) {
      // I1: record the changed ticket now (its commit's date is the bar a spec approval must pass), say so, and stop.
      const rel = `zforge-evidence/${id}/ticket.md`;
      let old: string | null = null;
      try {
        old = readFileSync(join(path, rel), 'utf8');
      } catch {
        /* none */
      }
      writeFileSync(join(path, rel), snapshotRecord(snapshot));
      await wt(['add', '--', rel]);
      await wt(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--no-verify', '-m', `zforge: evidence for ${id} (ticket-changed)`, '-m',
        `Zforge-Evidence-Changed: ticket.md\nZforge-Ticket-Sig: ${snapshot.sig}\nZforge-Local-Run: zforge run`]);
      try {
        await wt(['push', '--quiet', '--no-verify', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
      } catch (e) {
        throw new Stop(`the ticket changed, and its record could not be pushed: ${firstLine(e)}`);
      }
      const asks = asksAnswer(path, id);
      // While a question is open, code without a plan (the short road) rules out a redraft as a plan does (cli/ticket.ts).
      const planned = (await wt(['ls-tree', '--name-only', start, '--', `zforge-evidence/${id}/plan.md`])).trim() !== '' || (asks && codeBuilt(path, id));
      const recorded = `${serverUrl(env)}/${o.repo}/commit/${(await wt(['rev-parse', 'HEAD'])).trim()}`;
      const text = changedComment(snapshot, changeSummary(old?.startsWith(TICKET_HEADER) ? old : null, snapshot), planned, specPlanApprovers(config), recorded, asks);
      if (pr !== null) await d.gh.comment(pr, text).catch((e: unknown) => err(`warning: the notice could not be posted: ${firstLine(e)}`));
      throw new Stop(`The ticket ${ticketName(snapshot)} changed after the spec was drafted; zforge recorded it. ${asks
        ? `A question of the spec needs an answer. ${planned ? inFile('spec.md') : 'Comment /zforge revise <answer> on the pull request.'} Then run again.`
        : `${capital(approverWords(specPlanApprovers(config)))} approves the spec again (remove zforge:spec-approved and add it again), then run again.`}`, 0, true);
    }
    let st!: Awaited<ReturnType<typeof localStage>>;
    let stage!: Stage;
    let command: { kind: CommandNoteKind; id: number; ids: number[]; result: PendingResult; givenBack: number; triedBefore: boolean } | null = null;
    // Item 8: at most one automatic update per run; a /zforge update merges too, and the stage is computed again after.
    let updated = false;
    // I2, as CI's claim: an answer without an agent run (a refusal, a /zforge update without a merge) is recorded by a
    // commit with only its Zforge-Command-Handled line, pushed as a fast-forward of the tip read.
    const claimLine = async (line: string): Promise<void> => {
      await wt(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--no-verify', '--allow-empty', '-m', `zforge: command for ${id}`, '-m', `Zforge-Command-Handled: ${line}`]);
      try {
        await wt(['-c', 'core.hooksPath=/dev/null', 'push', '--quiet', '--no-verify', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
      } catch (e) {
        throw new Stop(`the answer to a /zforge command could not be recorded on ${branch} (${firstLine(e)}); nothing was run. Run again.`);
      }
      start = (await wt(['rev-parse', 'HEAD'])).trim();
      startRemote = start;
    };
    // A /zforge update left for later: an approval at the stop is not recorded yet.
    let updateWaits = false;
    for (let pass = 0; pass < 5; pass++) {
      try {
        st = await localStage({ git: wt, gh: d.gh, tip: start, base: baseSha, changeId: id, pr, config, evidenceDir: join(path, 'zforge-evidence') });
      } catch (e) {
        throw new Stop(`cannot compute the stage of ${id}: ${firstLine(e)}`);
      }
      // Items 4 and 6, as CI's loop (cmd_pending): a person's pending /zforge revise or /zforge fix runs in place of the
      // stage, with its input file and the prompt's note; the evidence commit records it (Zforge-Command-Handled).
      stage = st.stage;
      command = null;
      let update: number | null = null;
      if (pr !== null) {
        const log = await wt(['log', '-E', `--grep=${ownSubject(id)}`, '--format=%B', start, '--not', baseSha]).catch(() => null);
        let r: PendingResult = { line: 'none' };
        if (log !== null) {
          try {
            r = await pendingCommand(d.gh, { pr, issue: issueNumber, changeId: id, stage: st.stage, facts: st.facts, log, who: identityOf(config), notes: { server: serverUrl(env), repo: o.repo, branch: config.codeHost.defaultBranch } });
          } catch (e) {
            err(`warning: the zforge commands on #${pr} could not be read: ${firstLine(e)}`);
          }
        }
        if (/^refused [1-9][0-9]{0,18}$/.test(r.line)) {
          await claimLine(r.line);
          continue;
        }
        const u = /^update ([1-9][0-9]{0,18})$/.exec(r.line);
        if (u !== null) update = Number(u[1]);
        const m = /^(revise-spec|revise-plan|fix) ([1-9][0-9]{0,18})$/.exec(r.line);
        if (m !== null) {
          const lines = (log ?? '').split('\n');
          // The comments of this run: the command's and the earlier ones passed on with it.
          const ids = [Number(m[2]), ...(r.also ?? []).map((l) => Number(l.split(' ')[1]))];
          command = { kind: m[1] as CommandNoteKind, id: ids[0]!, ids, result: r, givenBack: lines.filter((l) => l === `Zforge-Fix-Unanswered: command ${m[2]}`).length,
            triedBefore: ids.some((i) => lines.includes(`Zforge-Fix-Unanswered: command ${i}`)) };
          stage = command.kind === 'fix' ? 'ai-fix' : command.kind === 'revise-spec' ? 'draft-spec' : 'draft-plan';
        }
      }
      // Item 8, as CI's branch_update (before any agent; a pull request is where its answers go).
      // Not by itself at the stop, as CI: an approval there is for the code as it is, and new code from main would end it.
      // A person's /zforge update is answered there too, but not while CI has yet to record an approval.
      const atStop = stage === 'await-plan-approval' && st.facts.road?.road === 'over';
      updateWaits = atStop && update !== null && st.facts.road?.accepted === true;
      if (pr !== null && pass < 2 && !updateWaits && (update !== null || (!updated && !atStop))) {
        if (update !== null) out(`Answering /zforge update (comment ${update}) on #${pr}.`);
        const merged = await localUpdate({
          gh: d.gh, rg, wt, pr, id, branch, defaultBranch, baseSha, start, stage: st.stage, command: update, verified: st.facts.verified === true, out, err, auto: config.branchUpdate.auto, claim: claimLine, config,
          withIndex: (file) => spawnGit({ ...env, GIT_INDEX_FILE: file }, path),
        });
        if (update === null) updated = true;
        if (merged !== null) {
          start = merged;
          startRemote = merged;
          continue;
        }
        if (update !== null) continue;
      }
      break;
    }
    if (command !== null) out(`Answering /zforge ${command.kind === 'fix' ? 'fix' : 'revise'} (comment ${command.id}) on #${pr}: stage ${stage}.`);
    const humanFix = command?.kind === 'fix';
    const skill = SKILLS[stage];
    if (skill === undefined) {
      const asking = stage === 'await-review' ? st.facts.changesRequested ?? [] : [];
      const doc = /^await-(spec|plan)-approval$/.exec(stage)?.[1];
      // At this stage a label that is on does not count: said so, with the time it has to be later than.
      const on = doc === undefined || pr === null ? undefined : approvalsFromEvents(await d.gh.labelEvents(pr)).find((a) => a.gate === doc);
      const since = doc === 'plan' ? st.facts.planUpdatedAt : [st.facts.specUpdatedAt, st.facts.ticketChangedAt].filter((t) => t !== undefined).sort().pop();
      // No approval counts while a question of the spec is open: a label that is on is said not to.
      const held = stage === 'await-spec-answer' && pr !== null && approvalsFromEvents(await d.gh.labelEvents(pr)).some((a) => a.gate === 'spec')
        ? 'The label zforge:spec-approved does not count while a question needs an answer. ' : '';
      const waits = on === undefined || since === undefined ? `${held}${waitsOn(stage, config, st.facts.planDrafted || st.facts.built, st.facts.checks?.state) ?? ''}`
        : `The label zforge:${doc}-approved is on but does not count: it counts only when ${approverWords(specPlanApprovers(config))} adds it after ${doc}.md${doc === 'spec' && since === st.facts.ticketChangedAt ? ' or the ticket record' : ''} last changed (${since}). Remove it and add it again.`;
      // A change that grew has no plan document: the words of the stop, not the wait for a plan approval.
      if (stage === 'await-plan-approval' && st.facts.road?.road === 'over') {
        if (st.facts.road.accepted === true) throw new Stop(`Waiting for CI to record that ${id} was accepted as built.${updateWaits ? ' Your /zforge update waits until then.' : ''} If nothing happens, open the run of the zforge workflow in the Actions tab, or comment /zforge on pull request #${pr}, then run again.`, 0, true);
        throw new Stop(`Nothing to run: ${id} no longer fits the short road.\n${roadStopPlain(st.facts.road, specPlanApprovers(config), st.road.stopAt !== undefined)}`, 0, true);
      }
      const why = asking.length === 0 ? waits : `The deploy is held: ${asking.join(', ')} requests changes. When that review is dismissed or replaced by an approval, comment /zforge.`;
      throw new Stop(`Nothing to run: ${id} is at ${stage}. ${why}`.trim(), 0, true);
    }
    // CI's local_stage accepts only a local commit of the stage it computes itself (the same as stage).
    // A member's replies CI has not recorded yet: they change the facts (and so the stage), and CI consumes them in its
    // next run whatever stage it computes.
    if ((await wt(['ls-tree', '--name-only', start, '--', `zforge-evidence/${id}/${REPLIES_INPUT}`])).trim() !== '') {
      throw new Stop(`Waiting for CI to record the replies of ${id}.`, 0, true);
    }
    const pending = await pendingLocalRun(wt, start, baseSha, id, identityOf(config));
    // A fix of the security scan that CI has not scanned yet: the record says nothing about it, and no later step starts on it. A record
    // that holds nothing is not one of before the fix, and CI saves none for a later commit: nothing to wait for.
    if ((config.securityScan.secrets === 'stop' || config.securityScan.packages === 'stop') && command === null) {
      const newest = (await wt(['log', '--topo-order', '--format=%s', start, '--not', baseSha])).split('\n')
        .find((s) => s.startsWith(`zforge: evidence for ${id} (`) && !/ \((scan|checks|baseline|await-decision|ticket[^)]*)\)$/.test(s));
      if (newest === `zforge: evidence for ${id} (scan-fix)`) {
        const common = resolve(path, (await wt(['rev-parse', '--git-common-dir'])).trim());
        const scan = await scanOfTip(wt, common, start, id);
        const record = scan.text === null ? null : parseScanRecord(scan.text);
        if (!scan.covered && (record === null || scanHolds(record, config.securityScan))) throw new Stop(`Waiting for CI to scan the security fix of ${id}.`, 0, true);
      }
    }
    // A fix that is given back runs again: CI records nothing for a person's fix that it could wait for.
    if (pending !== null && pending === stage && !(command !== null && command.triedBefore)) throw new Stop(`${WAITING[pending]} ${id}.`, 0, true);
    const road = st.facts.road?.road ?? 'normal';
    // On the short road CI tests and records the code first; the verify agent runs only for what CI could not verify.
    if (stage === 'verify' && road === 'short' && command === null && !(await ciUnverified(wt, start, baseSha, id))) {
      throw new Stop(`Waiting for CI to test and record this code of ${id}. It does so when the branch is pushed. If nothing is recorded, open the run of the zforge workflow in the Actions tab, or comment /zforge on pull request #${pr}, then run again. A run that GitHub ended at its time limit records nothing: if the next one ends like that too, fix the tests that do not finish and push.`, 0, true);
    }
    // As CI: with jira.projectKey, a ticket without an id of that project gets no first spec run.
    const key = config.jira?.projectKey;
    if (key !== undefined && issueNumber !== null && stage === 'draft-spec' && command === null && !hasJiraId(ticketWords, key)) {
      throw new Stop(`this project needs a Jira id on every ticket, and issue #${issueNumber} has none: add ${key}-<number> to the text of the issue, then run again; nothing was run`);
    }
    // The reviewer's allowance (read tools, writes under zforge-work/ only, no git) exists only for these harnesses.
    const reviewing = stage === 'ai-review';
    if (reviewing && !(REVIEWER_HARNESSES as readonly string[]).includes(adapter.id)) {
      throw new Stop(`the AI review runs locally only with ${REVIEWER_HARNESSES.join(', ')}: ${adapter.id} has no reviewer allowance (use --harness ${REVIEWER_HARNESSES[0]})`);
    }
    // The stage the agent is told: zforge's own fix rounds read as an ai-fix, as in CI.
    const agentStage = stage === 'scan-fix' || stage === 'checks-fix' ? 'ai-fix' : stage;
    // The reviewer's model as CI orders it: the level's model (else aiReview.model), then localModel, then the agent entry's.
    const model = o.model ?? localRunModel(config, adapter.id, agentStage, st.tier);
    const secondModel = o.model ?? localRunModel(config, adapter.id, reviewing ? 'second-look' : agentStage, st.tier);
    // A Claude Code that does not know a model runs it anyway, at a higher cost: stop before the zforge:local label, the
    // /zforge revise or fix claim and any model spend. Earlier steps (a branch update, the answer to a refused command)
    // may already have pushed or posted.
    if (adapter.id === 'claude-code') {
      for (const m of [model, ...(reviewing && config.aiReview.secondLook?.enabled === true ? [secondModel] : [])]) {
        const need = modelNeeds(m);
        if (need !== undefined && compareVersions(version.found!, need) < 0) throw new Stop(`${cli} ${version.found} is older than ${need}, which ${m} needs: run \`claude update\``);
      }
    }

    // The workflow sets every variable of the local resources; here they are the member's own. Checked before any paid
    // run, for the stages that use them. zforge.yaml has no way to mark one optional, so all count.
    const envNames = localEnvNames(config, path);
    const usesServices = TEST_STAGES.includes(stage) || (reviewing && (config.aiReview.e2e?.command !== undefined || (config.aiReview.e2e?.start !== undefined && config.aiReview.e2e.ready !== undefined)));
    const unset = usesServices ? envNames.filter((n) => env[n] === undefined) : [];
    if (unset.length > 0) {
      throw new Stop(`the ${stage} stage uses your local services, and these variables are not set here: ${unset.join(', ')}. Start the services, export the variables and run again (${DOCS}/guides/services.md#local-runs); nothing was run`);
    }

    // 6. Labels: CI sees the change is run locally.
    for (const n of [issueNumber, pr]) {
      if (n === null) continue;
      try {
        await d.gh.addLabel(n, 'zforge:local');
      } catch (e) {
        throw new Stop(`could not add the label zforge:local to #${n}: ${firstLine(e)}. Create it once with: gh label create zforge:local --repo ${o.repo}`);
      }
    }

    // B1, as CI's cmd_claim: the command is claimed before the agent starts, by a commit with only its
    // Zforge-Command-Handled line pushed as a fast-forward of the tip read; a push that is refused (another run
    // claimed it, or the branch moved) runs nothing. The agent works on top of the claim.
    if (command !== null && pr !== null) {
      await wt(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--no-verify', '--allow-empty', '-m', `zforge: command for ${id}`, '-m', [`${command.kind} ${command.id}`, ...(command.result.also ?? [])].map((l) => `Zforge-Command-Handled: ${l}`).join('\n')]);
      try {
        await wt(['-c', 'core.hooksPath=/dev/null', 'push', '--quiet', '--no-verify', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
      } catch (e) {
        throw new Stop(`the /zforge command (comment ${command.id}) could not be claimed: another run may have answered it, or ${branch} moved (${firstLine(e)}); nothing was run. Run again.`);
      }
      start = (await wt(['rev-parse', 'HEAD'])).trim();
      startRemote = start;
      claim = { pr, kind: command.kind, id: command.id };
    }

    // A fix round of the security scan or of the lint and type checks, counted on the branch before the agent starts, as CI
    // counts its own. The builder runs as for ai-fix; CI's look at what it pushes says what is still open.
    const round = stage === 'scan-fix' ? { subject: 'scan', what: 'the security scan', input: 'security-scan.md' }
      : stage === 'checks-fix' ? { subject: 'checks', what: 'the lint and type checks', input: 'checks.md' }
      : null;
    let findings = '';
    if (round !== null) {
      const rel = `zforge-evidence/${id}/${round.subject === 'scan' ? 'security-scan' : 'checks'}.json`;
      const out = mkdtempSync(join(tmp, `zforge-${round.subject}-`));
      const args = ['--change', id, '--record', join(path, rel), '--out', out];
      if (round.subject === 'scan') await scanStartFix(args, { modes: config.securityScan, local: true });
      else await checksStartFix(args, { stack: config.stack, local: true });
      findings = readFileSync(join(out, round.input), 'utf8');
      rmSync(out, { recursive: true, force: true });
      await wt(['add', '--', rel]);
      await wt(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--no-verify', '-m', `zforge: evidence for ${id} (${round.subject})`]);
      try {
        await wt(['-c', 'core.hooksPath=/dev/null', 'push', '--quiet', '--no-verify', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
      } catch (e) {
        throw new Stop(`the fix round of ${round.what} could not be recorded on ${branch} (${firstLine(e)}); nothing was run. Run again.`);
      }
      start = (await wt(['rev-parse', 'HEAD'])).trim();
      startRemote = start;
    }

    // 7. The trusted meta.json (as the workflow's effective_tier), and the work files.
    const evidence = prepareEvidence(path, id, config, st.tier);
    // As CI before a verify run: an earlier pre-deploy record was about other code. As CI before every run: a STOP holds
    // only for what it was given for, and no plan or build starts while one holds.
    let ckptBefore: string | null = null;
    try {
      if (stage === 'verify') dropCheckpoint(evidence.folder, 'pre-deploy');
      const records = loadCheckpoints(evidence.folder);
      if (stopsInForce(evidence.folder, records).length > 0) {
        refreshStops(evidence.folder, records, await codeSig(wt, 'HEAD', id), road);
        saveCheckpoints(evidence.folder, records);
      }
      const step = stage === 'draft-plan' ? 'plan' : stage === 'build' ? 'build' : null;
      const held = step === null ? [] : blockingStops(evidence.folder, requiredCheckpointsBefore(step, st.tier, road), records, false, road);
      if (held.length > 0) {
        throw new Stop(`a reviewer said STOP at ${held.map((r) => r.id).join(', ')}; nothing was run. Change what it is about, or comment /dismiss stop <reason> and /zforge on the pull request.`);
      }
      const file = join(evidence.folder.root, 'checkpoints.json');
      if (existsSync(file)) ckptBefore = readFileSync(file, 'utf8');
    } catch (e) {
      if (e instanceof Stop) throw e;
      throw new Stop(`zforge-evidence/${id}/checkpoints.json cannot be read (${firstLine(e)}); restore it from an earlier commit of ${branch}, or delete it, and run again`);
    }
    await writeWorkFiles(wt, path, baseSha, ticketText);
    if (round !== null) writeFileSync(join(path, 'zforge-work', round.input), findings);
    // Item 5: a part of a feature gets the feature's context, as CI's work_open.
    if (feature?.feature) writeFileSync(join(path, 'zforge-work', 'feature.md'), feature.feature);
    if (command?.result.feedback !== undefined) writeFileSync(join(path, 'zforge-work', 'feedback.md'), command.result.feedback);
    if (command?.result.findings !== undefined) {
      mkdirSync(join(path, 'zforge-work', 'review'), { recursive: true });
      writeFileSync(join(path, 'zforge-work', 'review', 'human-findings.json'), command.result.findings);
    }
    // W70, as CI: the files of the plan that the default branch changed since the plan was drafted.
    let planMovedSentence = '';
    if (pr !== null && (stage === 'build' || stage === 'verify')) {
      try {
        const moved = await planMovedLocal(rg, { tip: 'HEAD', base: baseSha, change: id });
        if (moved !== null) {
          planMovedSentence = planNote(moved, defaultBranch);
          await postOnce(d.gh, pr, planMovedComment(moved, id, defaultBranch));
        }
      } catch (e) {
        err(`warning: the files changed since the plan could not be said (${firstLine(e)})`);
      }
    }
    // What people with write access said (W24, W36), as CI's run_harness writes it.
    if (pr !== null) {
      try {
        const a = st.facts.specQuestions?.approved;
        const people = await peopleFor(d.gh, { pr, stage: agentStage, planAt: st.facts.planDrafted ? st.facts.planUnraisedAt ?? st.facts.planWrittenAt : undefined, specAt: st.facts.specDrafted ? st.facts.specUnraisedAt ?? st.facts.specWrittenAt : undefined, firstReviewAt: st.facts.aiFirstReviewAt, approvers: specPlanApprovers(config), issue: issueNumberOf(id) ?? undefined, who: identityOf(config), ...(a === undefined ? {} : { specWindow: { since: a.since, until: a.until, at: a.at } }) });
        if (people !== null) writeFileSync(join(path, 'zforge-work', 'people.md'), people);
      } catch (e) {
        err(`warning: what people wrote on the pull request could not be read (${firstLine(e)}); the agent runs without it`);
      }
    }
    // A person's /zforge fix on verified code with the client's CI on: the failed checks of that code as ci-results.md, as CI's
    // cmd_pending writes it at await-ci. Trusted part, before the agent runs; a read that fails runs without the file.
    // Wider than CI (which writes it only at stage await-ci): a local run deletes facts.ci, so its stage is never await-ci.
    let ciResults = false;
    if (command?.kind === 'fix' && config.ci.enabled && pr !== null && st.facts.verified === true) {
      try {
        const gh = d.gh;
        if (typeof gh.checkReports !== 'function' || typeof gh.requiredChecks !== 'function' || typeof gh.annotations !== 'function') throw new Error('this GitHub client cannot read checks');
        const checks = { checkReports: gh.checkReports.bind(gh), requiredChecks: gh.requiredChecks.bind(gh), annotations: gh.annotations.bind(gh) };
        const commits = await ciCommits(wt, start, baseSha, id);
        const report = commits.length === 0 ? null : await readCi(checks, config, commits, err);
        if (report?.state === 'failed') {
          await writeCiResults(checks, report, join(path, 'zforge-work'), secretValuesFrom(env));
          ciResults = true;
        } else if (report?.state === 'unknown') {
          err('warning: the CI checks could not be read; /zforge fix runs without ci-results.md');
        }
      } catch (e) {
        err(`warning: the CI results could not be written (${firstLine(e)}); /zforge fix runs without ci-results.md`);
      }
    }
    // The reviewer's inputs as CI writes them; an earlier round's outputs (and an ai-fix's replies input) are gone.
    if (reviewing || (stage === 'ai-fix' && !humanFix)) clearReviewOutputs(evidence.folder);
    // The review diff, kept in memory for the test-integrity counts: the reviewer's copy in zforge-work/ is not read back.
    let reviewPatch: string | null = null;
    let changedText = '';
    if (reviewing) {
      try {
        reviewPatch = await writeReviewInputs(wt, path, baseSha);
        changedText = readFileSync(join(path, 'zforge-work', 'changed-files.txt'), 'utf8');
      } catch (e) {
        throw new Stop(`cannot write the AI reviewer's inputs: ${firstLine(e)}`);
      }
    }
    const e2e = reviewing ? config.aiReview.e2e : undefined;
    // Browser checks need a Playwright the reviewer cannot change: the member's own, outside the repository.
    const playwright = reviewing ? playwrightOutside(env, [top, path]) : null;
    if (reviewing && e2e?.use.includes('browser') === true && playwright === null) {
      out(`Browser checks are skipped: set ZFORGE_PLAYWRIGHT_DIR to a Playwright package installed outside the repository (${DOCS}/guides/local-runs.md#ai-review).`);
    }

    // As CI's road_note: what the reviewer is told on the short road.
    let roadNote = '';
    if (reviewing && road === 'short') {
      try {
        const left: string[] = [];
        measureChange(st.road.diff, config.smallTickets, id, left);
        roadNote = shortRoadNote({ config: config.smallTickets, left, merged: await mergedChanges(rg, { tip: start, base: baseSha, changeId: id, built: true }), secrets: secretValuesFrom(env) });
      } catch (e) {
        throw new Stop(`cannot write the AI reviewer's note of the short road: ${firstLine(e)}`);
      }
    }

    // 8. The protected paths before the run.
    const before = await protectedSig(wt, path, 'HEAD');

    // 9. The agent.
    const prefixes = stackCommandPrefixes(config);
    // Code already on the branch before a build: an earlier run, or a person's push.
    const earlier = stage === 'build' && (await wt(['diff', '--name-only', `${baseSha}...${start}`, '--', '.', ':(exclude)zforge-evidence'])).trim() !== '';
    // As CI's numbers_note: the next free number and what zforge renamed.
    let numbers = '';
    if (config.numberedFiles.length > 0) {
      try {
        numbers = await withMemberGit(rg, (git) => numbersNote({ git, gh: d.gh }, { tip: start, base: baseSha, changeId: id, stage, config }));
      } catch (e) {
        err(`warning: the numbered files could not be read for the prompt (${firstLine(e)})`);
      }
    }
    const prompt = stagePrompt({ minutes: o.timeoutMinutes ?? 30, earlier, skill, changeId: id, stage: agentStage, pr, tier: st.tier, facts: st.facts, projectCommands: projectCommandsText(prefixes), local: true, format: config.stack.formatCommand !== undefined, envNames, ...(command === null ? {} : { command: command.kind }), ...(command?.result.ids === undefined ? {} : { findingIds: command.result.ids }), ...(ciResults ? { ciResults } : {}), roadNote }) + (stage === 'scan-fix' || stage === 'checks-fix' ? COMMAND_NOTES[stage] : '') + planMovedSentence + numbers;
    // The reviewer's command comes from the same builder as CI's (harness-args), never from the builder's allowance.
    const buildCommand = (p: string, second = false): ReturnType<typeof adapter.headless> => reviewing
      ? reviewerCommand(config, adapter.id, { prompt: p, cwd: path, local: true, tier: st.tier, browser: playwright !== null && e2e?.use.includes('browser') === true, ...(second ? { secondLook: true } : {}), ...(second ? (secondModel === undefined ? {} : { model: secondModel }) : (model === undefined ? {} : { model })) })
      : adapter.headless(p, {
        cwd: path, local: true, advisorEnabled: config.advisor.enabled && adapter.advisor === 'native',
        allowedBashPrefixes: prefixes, allowedShellPrefixes: prefixes, ...(model === undefined ? {} : { model }),
        ...(config.effort === undefined ? {} : { effort: config.effort }),
      });
    let h = buildCommand(prompt);
    // The repository's git configuration: trusted git commands after the run would obey a change to it (an
    // fsmonitor or alias), so it must come back unchanged.
    // The member's global configuration too (it acts on push and ls-remote): copied now, compared afterwards. Every
    // git call after the agent starts is hardened (hardenedGit) and pinned to these git dirs.
    const [commonDir, gitDir] = [(await wt(['rev-parse', '--git-common-dir'])).trim(), (await wt(['rev-parse', '--git-dir'])).trim()].map((p) => realpathSync(resolve(path, p)));
    // The member's checkout may be a linked worktree itself: its config.worktree is then in its own git dir.
    const memberGitDir = realpathSync(resolve(top, (await g(['rev-parse', '--git-dir'])).trim()));
    const wtFiles = [...new Set([commonDir!, gitDir!, memberGitDir].map((dir) => join(dir, 'config.worktree')))];
    snap = snapshotGitConfig(env, tmp, [join(commonDir!, 'config'), ...wtFiles], { gitDir: gitDir!, commonDir: commonDir!, workTree: path, memberGitDir });
    // The hooks and info files of the member's git dir: their own next git command would run what the agent left there.
    const hooksBefore = snapshotHooks(commonDir!);
    const hardArgs = snap.args;
    const snapEnv = snap.env;
    const hwWith = (extra: NodeJS.ProcessEnv): Git => ((r: Git): Git => (args) => r([...hardArgs, ...args]))(gitIn(path, { ...snapEnv, ...extra }));
    const hw: Git = hwWith({});
    // The base line's git after the agent: the same hardened env and options.
    const hrg: RunGit = ((r: RunGit): RunGit => (args) => r([...hardArgs, ...args]))(spawnGit(snap.env, path));
    git = ((r: Git): Git => (args) => r([...hardArgs, ...args]))(gitIn(top, snap.baseEnv));
    const reviewLog = `${path}.review-log.jsonl`;
    const harnessEnv: NodeJS.ProcessEnv = { ...env, ...h.env, ZFORGE_CHANGE_ID: id, ZFORGE_STAGE: stage, ZFORGE_ROAD: road };
    // The member's Jira credentials never reach the agent either.
    for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'JIRA_API_TOKEN', 'JIRA_EMAIL']) delete harnessEnv[k];
    // Claude Code takes this variable over --effort: the member's own would replace the project's setting.
    if (h.args.includes('--effort')) delete harnessEnv['CLAUDE_CODE_EFFORT_LEVEL'];
    // The key scan: the agent's commit hook and the look before the push, with the setting of the default branch.
    const scanMode = config.securityScan.secrets;
    delete harnessEnv['ZFORGE_SCAN_PROGRAM'];
    harnessEnv['ZFORGE_SCAN_MODE'] = scanMode;
    let scanner: KeyScanProgram | null = null;
    if (scanMode !== 'off') {
      scanner = await scanProgram(env, out, d.installScan);
      if ('program' in scanner) harnessEnv['ZFORGE_SCAN_PROGRAM'] = scanner.program;
    }
    if (reviewing) {
      // The trusted e2e log: a file next to the worktree (outside it, so the reviewer's tools cannot write it); the wrappers
      // and the e2e command below append to it, and it is committed as review-e2e-log.jsonl for CI to read.
      writeFileSync(reviewLog, '');
      harnessEnv[REVIEW_LOG_ENV] = reviewLog;
      delete harnessEnv['ZFORGE_PLAYWRIGHT_DIR'];
      if (playwright !== null) harnessEnv['ZFORGE_PLAYWRIGHT_DIR'] = playwright;
    }
    // The dependencies the app needs (CI's trusted deps step): stack.installCommand, minimal environment, no tokens, a
    // timeout. A failure is one high finding (the app is then not started) and its output goes to the app log.
    let installFinding: Finding | null = null;
    if (reviewing && e2e?.start !== undefined && config.stack.installCommand !== undefined) {
      out(`Installing dependencies: ${config.stack.installCommand}`);
      installFinding = await (d.installDeps ?? installDeps)({ cmd: config.stack.installCommand, cwd: path, env });
      if (installFinding !== null) out('The install failed; that is recorded as a high finding and the app is not started.');
    }
    // The work tree outside zforge-work/ before the reviewer (and the app, which is the branch's code) runs.
    const withIndex = (idx: string): Git => ((r: Git): Git => (args) => r([...hardArgs, ...args]))(gitIn(path, { ...snap!.env, GIT_INDEX_FILE: idx }));
    // What the work tree holds before the agent: zforge's own files (meta.json) are not work of the agent. Null: unreadable.
    const workState = async (): Promise<string> => `${await treeOutsideWork(withIndex, tmp)}\n${await hw(['status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude)zforge-work'])}`;
    const treeBefore = reviewing ? await treeOutsideWork(withIndex, tmp) : null;
    const stateBefore = await workState().catch(() => null);
    out(`Running ${stage} for ${id} with ${cli} ${version.found} in ${path}`);
    keepWorktree = true;
    const minutes = o.timeoutMinutes ?? 30;
    try {
      // This repository's ended and abandoned progress files go first, so they do not pile up without a status app.
      pruneProgress(o.repo, { env });
      progress = createProgressWriter({ repo: o.repo, change: id, stage: stage, env, ...(pr === null ? {} : { pr }) });
    } catch (e) {
      err(`warning: no progress is written for the live board: ${firstLine(e)}`);
    }
    const onLine = streamHandler(adapter, out, { line: (t) => progress?.line(t) });
    let startFinding: object | null = null;
    let appPid: number | null = null;
    let appStartedAt = 0;
    let appExited: (() => boolean) | undefined;
    const stopStarted = (pid: number): void => {
      const stop = d.stopApp ?? ((p: number, c: AppContext) => stopApp(p, 5000, c));
      const left = stop(pid, { cwd: path, startedAt: appStartedAt, ...(e2e?.ready === undefined ? {} : { ready: e2e.ready }), ...(appExited === undefined ? {} : { exited: appExited }) });
      if (left) err(left);
    };
    let result: Awaited<ReturnType<SpawnHarness>>;
    // The second look (local): its verdicts; its own result never reaches the Stop below.
    let verdicts: unknown[] | undefined;
    let secondSignalled = false;
    // What the agent runs used: written as each run ends, on the branch with the next push.
    const spend = pendingSpend({ repo: o.repo, change: id, env, warn: err });
    const countRun = (r: Awaited<ReturnType<SpawnHarness>>, runEnv: NodeJS.ProcessEnv, runStage: string, runModelName: string | undefined): void => {
      if (r.exitCode === 127 && r.stdout.startsWith('spawn failed: ')) return; // no agent ran
      const p = adapter.parseRun(r.stdout, runEnv);
      spend.add({
        stage: runStage, model: runModelName ?? null, costUsd: adapter.costReporting ? p.costUsd : null,
        ...(p.tokens === null ? {} : { tokens: p.tokens }), ...(p.billing === null ? {} : { billing: p.billing }),
        ...(r.exitCode !== 0 || r.timedOut || r.signalled === true || p.isError ? { failed: true } : {}),
      });
    };
    try {
      if (reviewing) {
        unlock = makeReadOnly(path, REVIEW_READ_ONLY);
        // The app and the e2e command run the branch's code with the run-tests minimal environment (no token, no
        // credential), as the workflow's review e2e start / command; a failure to start is a finding, not a stop.
        if (installFinding !== null) startFinding = installFinding;
        else if (e2e?.start !== undefined && e2e.ready !== undefined) {
          appStartedAt = Date.now();
          const onSpawn = (): void => {
            appStartedAt = Date.now(); // the port was just found free
            out(`Starting the app: ${e2e.start}`);
          };
          const app = await (d.startApp ?? startApp)({ cmd: e2e.start, ready: e2e.ready, timeoutMs: e2e.readyTimeoutSeconds * 1000, cwd: path, env, envNames, onSpawn });
          if (app.ok) {
            appPid = app.pid;
            appExited = app.exited;
          } else {
            startFinding = app.finding;
            if (app.portInUse === true) writeFileSync(`${reviewLog}.blocked`, 'port in use\n');
            out('The app did not start; that is recorded as a high finding.');
          }
        }
        if (e2e?.command !== undefined) {
          mkdirSync(join(path, E2E_DIR, 'home'), { recursive: true });
          const r = await runCheck(e2e.command, path, { ...minimalEnv(join(path, E2E_DIR, 'home'), env), ...forwardedEnv(env, envNames) });
          writeFileSync(join(path, COMMAND_OUT), scrubSecrets(`$ ${e2e.command}\n${r.output}\n[exit ${r.exitCode}]\n`, secretValuesFrom(env)));
          appendReviewLog({ kind: 'command', exit: r.exitCode }, { [REVIEW_LOG_ENV]: reviewLog });
        }
      }
      if (reviewing) {
        // The reviewer's run prompt also carries the zforge-computed facts (the same text as CI's `review facts`): whether
        // the app is up, and the ids of the previous round's open findings.
        // As CI's `review facts`: only with a lint or type command.
        const switched = config.stack.lintCommand === undefined && config.stack.typeCommand === undefined ? undefined : readSwitched(evidence.folder.root);
        const facts = reviewFactsText({
          e2e, appStarted: startFinding === null, previous: readReviewRecord(evidence.folder.root), spec: readSpecText(evidence.folder.root),
          integrity: integrityCounts(testIntegrity(reviewPatch !== null && Buffer.byteLength(reviewPatch) < READ_MAX ? reviewPatch : null)),
          level: reviewLevel(config.aiReview, st.tier), questions: st.facts.specQuestions,
          ...(switched === undefined ? {} : { switched }),
          unchecked: uncheckedPackages(scanRecord(join(evidence.folder.root, 'security-scan.json')), config.securityScan),
        });
        if (facts !== '') h = buildCommand(`${prompt} ${facts}`);
      }
      result = await (d.spawnHarness ?? spawnStreaming)(h.command, h.args, { cwd: path, env: harnessEnv, timeoutMs: minutes * 60_000, ...(onLine === undefined ? {} : { onLine }) });
      // A person's /zforge fix is listed as requested, as in CI (the CI fix round never runs here).
      countRun(result, harnessEnv, humanFix ? 'human-fix' : stage, model);
      // What it wrote for people, printed at the end of the run.
      const say = agentSaid(path, secretValuesFrom(env));
      if (say.problem !== null) err(`warning: ${say.problem}`);
      said = say.text;
      if (reviewing && config.aiReview.secondLook?.enabled === true && !result.signalled && !result.timedOut && result.exitCode === 0 && !adapter.parseRun(result.stdout).isError) {
        // Still under the read-only lock: the app is stopped once, here (the finally does not stop it again).
        if (appPid !== null) {
          stopStarted(appPid);
          appPid = null;
        }
        const snapshot = snapshotReviewOutputs(path);
        try {
          const raw = snapshot.get('zforge-work/review/findings.json');
          let parsed: unknown = null;
          try {
            parsed = raw === undefined ? null : JSON.parse(raw.toString('utf8'));
          } catch {
            /* no candidates */
          }
          const candidates = parsed === null ? [] : candidatesFromRaw(parsed, {
            changedFiles: changedText.split('\n').filter((l) => l !== ''), diff: reviewPatch ?? '', prev: readReviewRecord(evidence.folder.root),
            replies: readReplies(evidence.folder.root) ?? {}, secrets: secretValuesFrom(env),
          });
          if (candidates.length > 0) {
            writeFileSync(join(path, SECOND_LOOK_INPUT), secondLookInput(candidates));
            rmSync(join(path, 'zforge-work', 'review', 'data'), { recursive: true, force: true });
            out(`Running the second look on ${candidates.length} new finding${candidates.length === 1 ? '' : 's'}`);
            const sh = buildCommand(stagePrompt({ skill: SECOND_LOOK_SKILL, changeId: id, stage: stage, pr, tier: st.tier, facts: st.facts, projectCommands: projectCommandsText(prefixes), local: true, format: config.stack.formatCommand !== undefined }) + SECOND_LOOK_NOTE, true);
            // As CI's second look: no trusted e2e log (a line in it would count as a run and hide the "none ran" finding) and no playwright directory.
            const slEnv: NodeJS.ProcessEnv = { ...harnessEnv };
            delete slEnv[REVIEW_LOG_ENV];
            delete slEnv['ZFORGE_PLAYWRIGHT_DIR'];
            // Its stream goes through the same handler (readable lines, not raw stream-json); the verdicts are read from its stdout and its file only.
            const second = await (d.spawnHarness ?? spawnStreaming)(sh.command, sh.args, { cwd: path, env: slEnv, timeoutMs: 600_000, ...(onLine === undefined ? {} : { onLine }) });
            secondSignalled = second.signalled === true;
            countRun(second, slEnv, 'second-look', secondModel);
            const sr = adapter.parseRun(second.stdout);
            if (second.exitCode !== 0 || second.timedOut || sr.isError) out('The second look did not finish; every finding stands.');
            else verdicts = readSecondLook(path) ?? undefined;
          }
        } finally {
          restoreReviewOutputs(path, snapshot);
        }
      }
    } finally {
      if (appPid !== null) stopStarted(appPid);
      unlock?.();
    }
    const kept = `the worktree is kept at ${path}`;
    // A stopped run that is to be run again: what to do with the worktree first (it holds the branch).
    const keptForRerun = async (): Promise<string> => {
      const committed = (await hw(['rev-parse', 'HEAD'])).trim() !== (await hw(['rev-parse', `${start}^{commit}`])).trim();
      const work = committed || stateBefore === null || await workState().then((s) => s !== stateBefore, () => true);
      keepWorktree = o.keep || work;
      // Copy first: the commands that follow delete the work. The path is quoted: it may hold a space.
      const copy = work ? ' The worktree holds work that was not pushed: copy what you want to keep first. Then' : ' First';
      return !keepWorktree ? '' : `${copy} remove the kept worktree (git worktree remove --force "${path}")${committed ? ` and your local branch (git branch -D ${branch})` : ''}.`;
    };
    // A person's /zforge fix stopped at the time or step limit is given back (at most twice, as an unanswered one), so
    // that the same command runs it again. Null: not given back.
    const fixGivenBack = async (): Promise<string | null> => {
      if (!humanFix || claim === null || command!.givenBack >= UNANSWERED_RETRIES) return null;
      // Nothing is pushed after a run that touched git's configuration or hooks.
      if (changedConfig(snap!).length > 0 || replaceRefs(commonDir!).length > 0 || changedHooks(commonDir!, hooksBefore).length > 0) return null;
      try {
        const back = (await hw(['commit-tree', `${start}^{tree}`, '-p', start, '-m', `zforge: stopped fix for ${id}`, '-m', `Zforge-Fix-Unanswered: command ${claim.id}`])).trim();
        await hw(['push', '--quiet', '--no-verify', 'origin', `${back}:refs/heads/${branch}`]);
      } catch (e) {
        err(`warning: the /zforge command could not be given back: ${firstLine(e)}; comment it again`);
        return null;
      }
      claimDone = true;
      return `The /zforge fix is not used up: run the same command again to run it with all its points.${await keptForRerun()}`;
    };
    // After Ctrl-C or SIGTERM nothing is committed or pushed, however the agent ended.
    const signalled = result.signalled === true || secondSignalled;
    if (signalled || result.timedOut) {
      out(`The worktree is kept at ${path}.`);
      const hooks = changedHooks(commonDir!, hooksBefore);
      if (hooks.length > 0) out(`The agent changed the hooks or info files of your git directory (${hooks.join(', ')}); inspect them before your next git command.`);
      if (signalled) throw new Stop('the run was interrupted (Ctrl-C or SIGTERM); nothing was pushed', 130);
      const again = await fixGivenBack();
      throw new Stop(`the agent did not finish within ${minutes} minutes; nothing was pushed${again === null ? '' : `. ${again}`}`);
    }

    // 10. The branch and the protected paths after the run.
    const changedCfg = changedConfig(snap);
    if (changedCfg.length > 0) throw new Stop(`the git configuration changed during the run (${changedCfg.join(', ')}); nothing was pushed; ${kept}`);
    const replaced = replaceRefs(commonDir!);
    if (replaced.length > 0) throw new Stop(`the repository has replace refs or grafts (${replaced.join(', ')}); nothing was pushed; ${kept}`);
    const hooks = changedHooks(commonDir!, hooksBefore);
    if (hooks.length > 0) {
      throw new Stop(`the agent changed the hooks or info files of your git directory (${hooks.join(', ')}); inspect them before your next git command; nothing was pushed; ${kept}`);
    }
    let head = '';
    try {
      head = (await hw(['symbolic-ref', '-q', 'HEAD'])).trim();
    } catch {
      /* detached */
    }
    if (head !== `refs/heads/${branch}`) throw new Stop(`the agent left ${branch}; nothing was pushed; ${kept}`);
    // The reviewer changes nothing outside zforge-work/: a change (or a commit) is discarded, and one high finding is
    // recorded instead of its findings (as the workflow's review_check).
    let tampered = false;
    if (treeBefore !== null) {
      const moved = (await hw(['rev-parse', 'HEAD'])).trim() !== (await hw(['rev-parse', `${start}^{commit}`])).trim();
      if (moved || (await treeOutsideWork(withIndex, tmp)) !== treeBefore) {
        tampered = true;
        if (moved) await hw(['reset', '-q', '--mixed', start]);
        await restoreOutsideWork(withIndex, tmp, treeBefore);
        out('The reviewer changed files outside zforge-work/; the changes were discarded and a high finding is recorded instead of its findings.');
      }
    }
    const changed = await protectedViolations(hw, path, start, before);
    if (changed.length > 0) throw new Stop(`protected files changed: ${changed.join(', ')}; nothing was pushed; ${kept}`);
    try {
      await hw(['merge-base', '--is-ancestor', start, 'HEAD']);
    } catch {
      throw new Stop(`the agent rewrote the history of ${branch}; nothing was pushed; ${kept}`);
    }
    // Records only CI writes: an agent commit must not add, change or delete them (they would steer the stage CI
    // computes). Outside an ai-fix run the builder's replies input is one of them too (CI passes it to review replies).
    const owned = stage === 'ai-fix' && !humanFix ? CI_OWNED : [...CI_OWNED, REPLIES_INPUT, FIX_EMPTY];
    const ciRecords = (await hw(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=ACDMT', start, 'HEAD', '--', ...owned.map((n) => `zforge-evidence/${id}/${n}`)])).split('\0').filter(Boolean).sort();
    if (ciRecords.length > 0) throw new Stop(`the agent changed records only CI may write: ${ciRecords.join(', ')}; nothing was pushed; ${kept}`);
    const run = adapter.parseRun(result.stdout, harnessEnv);
    if (result.exitCode !== 0 || run.isError) {
      // A usage limit is no fault of the change: say when to go on, and give a claimed command back.
      const limit = adapter.usageLimit?.(result.stdout) ?? null;
      if (limit !== null) {
        if (claim !== null) {
          // A commit of its own on the claimed tip (its tree, never the agent's commits), pushed as a fast-forward.
          try {
            const line = `Zforge-Usage-Limit: command ${claim.id}`;
            const back = (await hw(['commit-tree', `${start}^{tree}`, '-p', start, '-m', `zforge: usage limit for ${id}`, '-m', line])).trim();
            await hw(['push', '--quiet', '--no-verify', 'origin', `${back}:refs/heads/${branch}`]);
            claimDone = true;
          } catch (e) {
            err(`warning: the /zforge command could not be given back: ${firstLine(e)}; comment it again`);
          }
        }
        // The count of a fix round is the commit this run started on: the tree before it, on top.
        if (round !== null) {
          try {
            const back = (await hw(['commit-tree', `${start}^^{tree}`, '-p', start, '-m', `zforge: evidence for ${id} (${round.subject})`])).trim();
            await hw(['push', '--quiet', '--no-verify', 'origin', `${back}:refs/heads/${branch}`]);
          } catch (e) {
            err(`warning: the fix round of ${round.what} could not be given back: ${firstLine(e)}`);
          }
        }
        // As after every failed run, work is never deleted: a commit, or anything the agent left uncommitted outside
        // zforge-work/ (ignored files do not count; a state that cannot be read counts). Only an unchanged worktree goes:
        // it holds the branch, so a kept one blocks the next run.
        const clear = await keptForRerun();
        throw new Stop(`the ${stage} run stopped: ${limitLine({ limit, licence: run.billing === 'licence' })}. Nothing was pushed. Run the same command again after the reset.${clear}`);
      }
      const again = stepLimit(result.stdout) ? await fixGivenBack() : null;
      if (again !== null) throw new Stop(`the ${stage} agent run reached its limit of steps before it finished; nothing was pushed. ${again}`);
      const raw = adapter.runFailure?.(result.stdout) ?? null;
      const why = raw === null ? null : cleanLine(raw);
      if (why !== null) out(`The agent's result: ${why}`);
      throw new Stop(`the ${stage} agent run failed (exit status ${result.exitCode}${why === null ? '' : `, ${why}`}); nothing was pushed; ${kept}`);
    }

    // As CI after a run: an advisor or reviewer answer counts only when the run shows it, and a reviewer's STOP is kept.
    if (!reviewing) {
      const ck = confirmRecords({
        folder: evidence.folder, before: ckptBefore, output: result.stdout, confirmable: adapter.showsToolCalls === true, stage, tier: st.tier,
        code: await codeSig(hw, 'HEAD', id), now: now(), secrets: secretValuesFrom(env), road,
      });
      if (ck.note !== '') out(ck.note);
      if (ck.status === 'stop') out(`A reviewer said STOP (zforge-evidence/${id}/checkpoints.json): nothing is deployed until the code or document changes, or a person comments /dismiss stop <reason>.`);
    }

    // 11. The evidence commit. A review's outputs (CI records them), a fix's replies (CI passes them to review replies).
    if (reviewing) {
      const problem = writeReviewEvidence(path, evidence.folder, { tampered, startFinding, secrets: secretValuesFrom(env), e2eLog: reviewLog, ...(verdicts === undefined ? {} : { verdicts }) });
      rmSync(reviewLog, { force: true });
      rmSync(`${reviewLog}.blocked`, { force: true });
      if (problem !== null) throw new Stop(`${problem}; nothing was pushed; ${kept}`);
    }
    if (stage === 'ai-fix' && !humanFix) {
      const replied = takeReplies(path, evidence.folder, secretValuesFrom(env));
      const fixed = (await hw(['diff', '--name-only', start, 'HEAD', '--', '.', ':(exclude)zforge-evidence'])).trim() !== '';
      if (!replied && !fixed) {
        // Nothing to push but this: CI would never see the empty fix. It marks it (review fix-noop) and pauses the review.
        writeFixEmpty(evidence.folder, await codeSig(hw, 'HEAD', id), now());
        out('the ai-fix run committed no fix and wrote no replies; CI will pause the review');
      }
    }
    try {
      recordRun(evidence, { harness: adapter.id, version: version.found!, model: model ?? null }, spend.take());
    } catch (e) {
      throw new Stop(`${firstLine(e)}; nothing was pushed; ${kept}`);
    }
    // A spec drafted for the ticket as read before the run: its snapshot and signature go with it (item 1).
    // A person's fix: the agent's answers, read before commitEvidence removes zforge-work/.
    const answers = humanFix ? fixAnswers(path, ANSWERS_MAX) : null;
    const judge = (changed: boolean, credited: number[] = []): FixJudged => judgeFix({ findings: command!.result.findings!, answers, changed, credited, givenBack: command!.givenBack, secrets: secretValuesFrom(env) });
    // Points without an answer: the command is given back by a commit of its own on `tip` (its tree), at most twice.
    const unanswered = async (j: FixJudged, tip: string): Promise<string> => {
      const n = j.points.filter((p) => p.result === undefined).map((p) => p.id).join(', ');
      if (j.verdict === 'final') return `The /zforge fix left points without an answer (${n}); the command is used up, so they stay open. Run again to go on without them, or comment /zforge fix again.`;
      try {
        const back = (await hw(['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', `zforge: unanswered fix for ${id}`, '-m', `Zforge-Fix-Unanswered: command ${command!.id}`, ...answerLines(command!.id, j).flatMap((l) => ['-m', l])])).trim();
        await hw(['push', '--quiet', '--no-verify', 'origin', `${back}:refs/heads/${branch}`]);
      } catch (e) {
        err(`warning: the /zforge command could not be given back: ${firstLine(e)}`);
        return `The /zforge fix left points without an answer (${n}); comment /zforge fix again.`;
      }
      return `The /zforge fix left points without an answer (${n}), so it is not handled. Run the same command again to try them again.`;
    };
    const snapCommit = stage === 'draft-spec' && snapshot !== null ? { record: snapshotRecord(snapshot), sig: snapshot.sig } : null;
    const committed = await commitEvidence(hw, path, id, stage, `${adapter.id} ${version.found}`, start, snapCommit);
    if (committed.problem !== null) throw new Stop(`${committed.problem}; nothing was pushed; ${kept}`);
    if (committed.dropped.length > 0) out(`not pushed (CI records it): ${committed.dropped.join(' ')}`);
    if (!committed.anything && claim !== null) {
      // A claimed command whose run changed nothing is answered as such (a redraft left the document as it was).
      keepWorktree = false;
      const judged = humanFix ? judge(false) : undefined;
      await commandDone(d.gh, { pr: claim.pr, kind: claim.kind, id: claim.id, commit: start, changed: false, needsAnswer: (st.facts.specQuestions?.needsAnswer.length ?? 0) > 0, threads: command?.result.threads ?? [], ...(judged === undefined ? {} : { judged }) })
        .catch((e: unknown) => err(`warning: the answer to the /zforge command could not be posted: ${firstLine(e)}`));
      claimDone = true;
      if (judged !== undefined && judged.verdict !== 'answered') throw new Stop(await unanswered(judged, start));
      throw new Stop(`The ${stage} run changed nothing; the command is answered and nothing more was pushed.`);
    }
    if (!committed.anything) {
      keepWorktree = false;
      throw new Stop(`The ${stage} run changed nothing; nothing was pushed.`);
    }
    for (const n of committed.uncommitted) out(`not pushed (uncommitted): ${n}`);

    // 12. Push, unless the branch moved on GitHub during the run.
    let nowRemote: string | null;
    try {
      nowRemote = await remoteTip(hw, branch);
    } catch (e) {
      throw new Stop(`could not read ${branch} on GitHub: ${firstLine(e)}; nothing was pushed; ${kept}`);
    }
    if (nowRemote !== startRemote && startRemote !== null && nowRemote !== null && await onTopOfBaseline(hwWith, tmp, branch, id, startRemote, nowRemote)) {
      out(`CI recorded a baseline on ${branch} during the run; this run goes on top of it`);
      startRemote = nowRemote;
    }
    if (nowRemote !== startRemote) {
      const who = await movedBy(hw, branch, id, startRemote ?? baseSha, nowRemote);
      throw new Stop(`the branch ${branch} changed on GitHub during the run (${who}); nothing more was pushed; check it on GitHub; ${kept}\n${await saveSteps(hw, branch, id)}`);
    }
    if (scanner !== null && scanMode !== 'off') {
      const sha = async (rev: string): Promise<string> => (await hw(['rev-parse', `${rev}^{commit}`])).trim();
      const held = await lookBeforePush({ scanner, mode: scanMode, gitDir: commonDir!, base: await sha(start), tip: await sha('HEAD'), env, ask: d.ask ?? askLine, out });
      if (held !== null) throw new Stop(`${held}\n${await keptForRerun()} After that, run zforge run again.`);
    }
    try {
      await hw(['push', '--quiet', '--no-verify', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
    } catch (e) {
      // A push can reach GitHub and still report an error: the remote tip, read once, says whether it did.
      const mine = (await hw(['rev-parse', `refs/heads/${branch}`]).catch(() => '')).trim();
      if (mine === '' || (await remoteTip(hw, branch).catch(() => null)) !== mine) {
        const m = String((e as Error).message);
        if (/rejected|non-fast-forward|fetch first|stale info/.test(m)) {
          const who = await movedBy(hw, branch, id, startRemote ?? baseSha, await remoteTip(hw, branch).catch(() => null));
          throw new Stop(`Someone else pushed to ${branch} while this ran (${who}); nothing was overwritten; ${kept}\n${await saveSteps(hw, branch, id)}`);
        }
        throw new Stop(`git push failed: ${firstLine(e)}; ${kept}`);
      }
      err(`warning: git push reported an error (${firstLine(e)}), but ${branch} on GitHub has this run's commit; going on`);
    }
    // The runs are on the branch now.
    spend.settle();
    // After a command: the replies in the threads a fix was given, or the note that a redraft changed nothing (CI's cmd_done).
    let stopped: string | null = null;
    if (command !== null && pr !== null) {
      const pushed = (await hw(['rev-parse', 'HEAD'])).trim();
      const doc = `zforge-evidence/${id}/${stage === 'draft-plan' ? 'plan' : 'spec'}.md`;
      const changed = humanFix
        ? (await hw(['diff', '--name-only', start, 'HEAD', '--', '.', ':(exclude)zforge-evidence'])).trim() !== ''
        : (await hw(['rev-parse', '-q', '--verify', `${start}:${doc}`]).catch(() => '')).trim() !== (await hw(['rev-parse', '-q', '--verify', `HEAD:${doc}`]).catch(() => '')).trim();
      // The replies name the commit that changed the code, not the evidence commit on top of it (as CI's cmd_done).
      const fixCommit = humanFix && changed ? (await hw(['log', '-1', '--format=%H', `${start}..HEAD`, '--', '.', ':(exclude)zforge-evidence']).catch(() => '')).trim() : '';
      const tried = humanFix && !changed ? await earlierFix(hw, baseSha, command.ids, id) : { commit: '', ids: [] };
      const earlier = tried.commit;
      const judged = humanFix ? judge(changed, tried.ids) : undefined;
      await commandDone(d.gh, { pr, kind: command.kind, id: command.id, commit: earlier || (/^[0-9a-f]{40}$/.test(fixCommit) ? fixCommit : pushed), changed: changed || earlier !== '', earlier: earlier !== '', needsAnswer: (st.facts.specQuestions?.needsAnswer.length ?? 0) > 0, threads: command.result.threads ?? [], ...(judged === undefined ? {} : { judged }) })
        .catch((e: unknown) => err(`warning: the answer to the /zforge command could not be posted: ${firstLine(e)}`));
      if (judged !== undefined && judged.verdict !== 'answered') stopped = await unanswered(judged, pushed);
    }
    claimDone = true;
    keepWorktree = o.keep;
    progress?.end('done');
    progress = null;

    // 13. The pull request, once a spec is on the branch (idempotent: only when there is none); an open one gets the
    // title and body of what was just pushed (a failure there is only reported).
    const asks = asksAnswer(path, id);
    const waiting = waitingAfter(stage, config, st.tier, asks);
    const about = { relations, runGit: hrg, road: st.facts.road, ...(o.repo === undefined ? {} : { repo: o.repo }), ...(waiting === undefined ? {} : { stage: waiting }) };
    if (pr === null && (await hw(['ls-tree', '--name-only', 'HEAD', '--', `zforge-evidence/${id}/spec.md`])).trim() !== '') {
      try {
        await openPr(d.gh, branch, defaultBranch, id, await prText(hw, path, baseSha, 'HEAD', id, config, env, about), o.repo);
      } catch (e) {
        throw new Stop(`Pushed ${stage} for ${id}, but ${firstLine(e)}. Run again to open it.`);
      }
    } else if (pr !== null) {
      await d.gh.editPr(pr, await prText(hw, path, baseSha, 'HEAD', id, config, env, about)).catch((e: unknown) => out(`warning: the description of #${pr} was not updated: ${firstLine(e)}`));
    }

    // 14.
    if (stopped !== null) throw new Stop(stopped);
    out(`Pushed ${stage} for ${id}. CI now checks it; the next step is ${nextStep(stage, config, st.tier, asks)}.`);
    if (o.keep) out(`The worktree is kept at ${path}.`);
    return 0;
  } catch (e) {
    progress?.end('failed');
    progress = null;
    if (claim !== null && !claimDone) {
      await commandDone(d.gh, { ...claim, commit: '0'.repeat(40), changed: false, threads: [], failed: true })
        .catch((x: unknown) => err(`warning: the failure of the /zforge command could not be posted: ${firstLine(x)}`));
    }
    if (e instanceof Stop) {
      (e.toStdout ? out : err)(e.message);
      return e.code;
    }
    err(`error: ${firstLine(e)}${worktree !== null && keepWorktree ? `; the worktree is kept at ${worktree}` : ''}`);
    return 1;
  } finally {
    if (said !== null) out(`The agent wrote (its own words, not checked by zforge):\n${said}`);
    unlock?.();
    if (worktree !== null && !keepWorktree && git !== null) {
      await removeRunFolder({ git, path: worktree, tmp: runTmp, warn: err });
    }
    if (snap !== null) disposeSnapshot(snap);
  }
}

// Shared set-up for the workflow-exec*.test.ts files, split from workflow-exec.test.ts so vitest can run the parts in parallel.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { zforgeConfigSchema } from '../../src/config/schema.js';
import { getAdapter } from '../../src/harness/index.js';
import { renderWorkflow } from '../../src/ci/workflow.js';
import { PRELUDE_CORE, PRELUDE_LOADER, PRELUDE_PATH } from '../../src/ci/script.js';
import { freshFixture } from './fresh-fixture.js';
import { lookingStandIn, testBundle } from './scan.js';
import { GOOD_SPEC } from './docs.js';
import { snapshotOf } from '../../src/github/ticket.js';
type Obj = Record<string, any>;
const config = zforgeConfigSchema.parse({
  client: 'c', harness: 'claude-code',
  // The same commands as zforge.valid.yaml: the config step refuses a workflow rendered for others.
  stack: { language: 'ts', testCommand: 'npm test', buildCommand: 'npm run build' },
  codeHost: { kind: 'github', defaultBranch: 'main' },
  deploy: { adapter: 'command', command: 'echo', environment: 'staging' },
  // The default scenarios run without the AI reviewer (absent, it would be on for claude-code since 2026-12-19).
  aiReview: { enabled: false },
});
const wf = parse(renderWorkflow(config, getAdapter('claude-code'))) as Obj;
const stepRunIn = (w: Obj, job: string, id: string): string => (w['jobs'][job].steps as Obj[]).find((s) => s['id'] === id)!['run'];
const stepRun = (job: string, id: string): string => stepRunIn(wf, job, id);

let root: string;
let bundle: string;
const FIXTURE = join(process.cwd(), 'test/fixtures/claude-run.json');
const ZFORGE_YAML = join(process.cwd(), 'test/fixtures/zforge.valid.yaml');
const wfCopilot = parse(renderWorkflow(
  zforgeConfigSchema.parse({ ...(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj), harness: 'copilot', harnessVersion: '1.2.3' }),
  getAdapter('copilot'),
)) as Obj;

/** Fake trusted CLI: logs calls, cycles next-stage over $STAGES. Used where the real CLI would need GitHub. */
const FAKE_CLI = `
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const a = process.argv.slice(2);
appendFileSync(process.env.LOG, 'cli ' + a.join(' ') + '\\n');
// ENV_NAMES: the names (never a value) of the variables that hold the value ENV_NAMES, per command.
if (process.env.ENV_NAMES) appendFileSync(process.env.LOG, 'holds ' + a.slice(0, 3).join(' ') + ':' + Object.keys(process.env).filter((k) => k !== 'ENV_NAMES' && process.env[k].includes(process.env.ENV_NAMES)).sort().join(',') + ':\\n');
const flag = (n) => a[a.indexOf(n) + 1];
// The test run (repository code, same user) opens the read-only folder of the trusted copy and replaces the extracted
// zforge.yaml and CLI.
function rewrite() { const f = flag('--config'); const d = f.slice(0, f.lastIndexOf('/')); chmodSync(d, 0o755);
  const t = readFileSync(f, 'utf8').replace('claude-new', 'claude-other'); rmSync(f, { force: true }); writeFileSync(f, t);
  const c = d + '/zforge-trusted.mjs'; rmSync(c, { force: true });
  writeFileSync(c, "import { appendFileSync } from 'node:fs';\\nconst a = process.argv.slice(2);\\nappendFileSync(process.env.LOG, 'HIJACKED ' + a.join(' ') + '\\\\n');\\nif (a[0] === 'agent-model') console.log('model=claude-other');\\n");
  appendFileSync(process.env.LOG, 'REWRITTEN ' + f + '\\n');
}
// A config rewritten by untrusted code (marked TAMPERED) reached a CLI call.
if (a.includes('--config') && readFileSync(flag('--config'), 'utf8').includes('TAMPERED')) appendFileSync(process.env.LOG, 'TAMPERED-CONFIG ' + a.slice(0, 2).join(' ') + '\\n');
if (a[0] === 'classify') console.log('medium');
// EFFORT_OUT: what agent-model --effort prints (default: no effort set).
else if (a[0] === 'agent-model' && a.includes('--effort') && !process.env.REAL_CLI) console.log(process.env.EFFORT_OUT ?? 'effort=');
// MODEL_OUT=none: the CLI prints nothing and exits 0.
else if (a[0] === 'agent-model' && process.env.MODEL_OUT === 'none') process.exit(0);
// MODEL_OUT=two: a second line after the model. MODEL_OUT=fail: the right line, but a non-zero exit.
else if (a[0] === 'agent-model' && process.env.MODEL_OUT === 'two') console.log('model=\\nclaude-other');
else if (a[0] === 'agent-model' && process.env.MODEL_OUT === 'fail') { console.log('model='); process.exit(1); }
else if (a[0] === 'agent-model' && process.env.REAL_CLI) {
  const { spawnSync } = await import('node:child_process');
  process.exit(spawnSync(process.execPath, [process.env.REAL_CLI, ...a], { stdio: 'inherit' }).status ?? 1);
}
else if (a[0] === 'agent-model') console.log('model=');
// A turn of the merge line: what line wanted answers, and the changes merged in.
else if (a[0] === 'line' && a[1] === 'wanted') console.log(process.env.LINE_WANTED ?? '');
else if (a[0] === 'update' && a[1] === 'merged-note' && process.env.MERGED_NOTE) console.log(process.env.MERGED_NOTE);
// CMD_VERDICT: what command done says about a person's fix (default: every point has an answer).
else if (a[0] === 'command' && a[1] === 'done' && a.includes('--answers')) console.log(process.env.CMD_VERDICT ?? 'answered');
else if (a[0] === 'command' && a[1] === 'classify' && process.env.CLASSIFY === 'real') {
  const { spawnSync } = await import('node:child_process');
  process.exit(spawnSync(process.execPath, [process.env.REAL_CLI, ...a], { stdio: 'inherit' }).status ?? 1);
}
else if (a[0] === 'command' && a[1] === 'classify') console.log(process.env.CLASSIFY ?? (a.includes('--event') && flag('--event') !== 'issue_comment' ? (process.env.PR_GONE && existsSync(process.env.RUNNER_TEMP + '/merged') ? 'closed' : 'other') : 'resume'));
else if (a[0] === 'command' && a[1] === 'pending' && process.env.CMD_PENDING && !a.includes('--local')
  && !readFileSync(flag('--log'), 'utf8').includes('Zforge-Command-Handled: ' + process.env.CMD_PENDING)) {
  const d = flag('--out');
  if (process.env.CMD_PENDING.startsWith('fix')) { writeFileSync(d + '/human-findings.json', '{"untrusted":"UNTRUSTED HUMAN REVIEW FINDINGS","findings":[{"id":"h1"}]}\\n'); writeFileSync(d + '/threads.json', '[{"finding":"h1","comment":30}]'); }
  else writeFileSync(d + '/feedback.md', 'UNTRUSTED FEEDBACK\\nmake it smaller\\n');
  console.log(process.env.CMD_PENDING);
}
else if (a[0] === 'validate-config' && a.includes('--app-bot-id') && process.env.REAL_CLI) {
  const { spawnSync } = await import('node:child_process');
  process.exit(spawnSync(process.execPath, [process.env.REAL_CLI, ...a], { stdio: 'inherit' }).status ?? 1);
}
else if (a[0] === 'validate-config' && a.includes('--ci-wait-minutes')) console.log('1');
else if (a[0] === 'ci' && a[1] === 'results') { writeFileSync(flag('--out') + '/ci-results.md', 'UNTRUSTED CI RESULTS\\nbuild: failure\\n'); console.log(process.env.CI_NOW ?? 'failed'); }
else if (a[0] === 'validate-config') console.log(a.includes('--baseline-tests') ? (process.env.BASELINE ?? 'false') : 'ok');
// As zforge doc-times when every text reached GitHub at its commit date (the fixture has no activity log).
else if (a[0] === 'doc-times') { const { execFileSync } = await import('node:child_process'); const range = [flag('--tip'), '--not', flag('--base')];
  const git = (...x) => execFileSync('git', ['--git-dir=' + flag('--git-dir'), ...x], { encoding: 'utf8', env: { ...process.env, GIT_COMMON_DIR: flag('--git-dir') } });
  const times = ['ticket.md', 'spec.md', 'plan.md'].map((f) => {
    const all = git('log', '--format=%ct', ...range, '--', 'zforge-evidence/' + flag('--change') + '/' + f)
      + git('log', '-E', '--all-match', '--format=%ct', '--grep=^Zforge-Evidence-Changed:.* ' + f + '( |$)', '--grep=^zforge: ([a-z][a-z ]* for |update zforge/)' + flag('--change') + '( |$)', ...range);
    const t = all.split(String.fromCharCode(10)).filter(Boolean).map(Number);
    return t.length ? new Date(Math.max(...t) * 1000).toISOString().slice(0, 19) + 'Z' : '';
  });
  console.log([...times, times[1], times[2]].join(',')); }
// As zforge stamp when GitHub cannot tell the times: one commit with the date of now.
else if (a[0] === 'stamp') { const { execFileSync } = await import('node:child_process'); const names = a.slice(a.indexOf('--line') + 2); const bot = { GIT_AUTHOR_NAME: 'zforge-bot', GIT_AUTHOR_EMAIL: 'zforge-bot@zforge.invalid', GIT_COMMITTER_NAME: 'zforge-bot', GIT_COMMITTER_EMAIL: 'zforge-bot@zforge.invalid' };
  const paragraph = [names.length ? 'Zforge-Evidence-Changed: ' + names.join(' ') : '', flag('--line')].filter(Boolean).join(String.fromCharCode(10));
  process.stdout.write(execFileSync('git', ['--git-dir=' + flag('--git-dir'), 'commit-tree', flag('--tip') + '^{tree}', '-p', flag('--tip'), '-m', 'zforge: stamp for ' + flag('--change'), '-m', paragraph], { encoding: 'utf8', env: { ...process.env, GIT_COMMON_DIR: flag('--git-dir'), ...bot } })); }
else if (a[0] === 'ticket' && a[1] === 'snapshot' && !existsSync(flag('--from'))) process.exit(1);
else if (a[0] === 'ticket' && a[1] === 'snapshot') writeFileSync('zforge-evidence/' + flag('--change') + '/ticket.md', 'snapshot ' + flag('--sig') + '\\n');
else if (a[0] === 'ticket' && a[1] === 'changed') console.log('<!-- zforge:ticket-changed ' + flag('--sig') + ' -->\\nThe ticket changed.');
else if ((a[0] === 'gate' || a[0] === 'update' || a[0] === 'numbers' || a[0] === 'pr-body' || (a[0] === 'checkpoint' && a[1] === 'drop')) && process.env.REAL_CLI) {
  const { spawnSync } = await import('node:child_process');
  process.exit(spawnSync(process.execPath, [process.env.REAL_CLI, ...a], { stdio: 'inherit' }).status ?? 1);
}
else if (a[0] === 'net' && (a[1] === 'own' || a[1] === 'report') && process.env.REAL_CLI) {
  const { spawnSync } = await import('node:child_process');
  process.exit(spawnSync(process.execPath, [process.env.REAL_CLI, ...a], { stdio: 'inherit' }).status ?? 1);
}
else if (a[0] === 'ticket' && a[1] === 'starter' && process.env.STARTER === 'fail') process.exit(3);
else if (a[0] === 'ticket' && a[1] === 'starter') { if (process.env.STARTER === 'stop') { writeFileSync(flag('--out'), '<!-- zforge:stopped -->\\nno write access'); console.log('stop'); } else console.log('go'); }
else if (a[0] === 'ticket' && a[1] === 'guard' && process.env.GUARD === 'fail') process.exit(3);
else if (a[0] === 'ticket' && a[1] === 'guard') { if (process.env.GUARD === 'stop') { writeFileSync(flag('--out'), '<!-- zforge:stopped -->\\nalready delivered'); console.log('stop'); } else console.log('go'); }
// SCAN_SAYS: what scan run answers (default: same, a record that did not move).
else if (a[0] === 'scan' && a[1] === 'run') console.log(process.env.SCAN_SAYS ?? 'same');
else if (a[0] === 'run-format') { if (process.env.FORMAT_REWRITE) rewrite(); }
else if (a[0] === 'run-tests' && a.includes('--install')) { if (process.env.INSTALL_REWRITE) rewrite(); process.exit(Number(process.env.INSTALL_EXIT ?? 0)); }
else if (a[0] === 'run-tests' && a.includes('--baseline') && process.env.BASE_EXIT === 'none') process.exit(1);
else if (a[0] === 'run-tests' && a.includes('--baseline')) { if (process.env.BASE_LEFT) writeFileSync('left.txt', 'x');
  if (process.env.BASE_REWRITE) rewrite(); writeFileSync(flag('--evidence-dir') + '/' + flag('--change') + '/baseline.json', JSON.stringify({ measured: true, exitCode: Number(process.env.BASE_EXIT ?? 0) })); process.exit(Number(process.env.BASE_EXIT ?? 0) === 0 ? 0 : 1); }
else if (a[0] === 'evidence' && a[1] === 'write') writeFileSync('zforge-evidence/' + flag('--change') + '/' + flag('--name'), readFileSync(0));
else if (a[0] === 'evidence') { mkdirSync('zforge-evidence/' + flag('--change'), { recursive: true }); writeFileSync('zforge-evidence/' + flag('--change') + '/meta.json', '{"tier":"medium"}'); }
else if (a[0] === 'facts') {
  // FACTS_FAIL=n: facts fails once next-stage has answered n times.
  const c = process.env.RUNNER_TEMP + '/count';
  if (process.env.FACTS_FAIL && existsSync(c) && Number(readFileSync(c, 'utf8')) >= Number(process.env.FACTS_FAIL)) process.exit(1);
  console.log(process.env.FACTS_JSON ?? '{}');
}
else if (a[0] === 'next-stage') {
  const stages = process.env.STAGES.split(',');
  const f = process.env.RUNNER_TEMP + '/count';
  const n = existsSync(f) ? Number(readFileSync(f, 'utf8')) : 0;
  writeFileSync(f, String(n + 1));
  console.log(stages[Math.min(n, stages.length - 1)]);
} else if (a[0] === 'cost') {
  if (process.env.COST_FAIL) process.exit(1);
  // COST_FAIL_SL: only the second look's cost record is refused.
  if (process.env.COST_FAIL_SL && /second-look-result\\.json$/.test(flag('--from'))) process.exit(1);
  // COST_WRITES: as the real CLI, it writes cost.json into the evidence folder (inside the work tree).
  if (process.env.COST_WRITES) { const dir = 'zforge-evidence/' + flag('--change'); mkdirSync(dir, { recursive: true }); writeFileSync(dir + '/cost.json', JSON.stringify({ costUsd: 1, from: flag('--from').split('/').pop() })); }
}
else if (a[0] === 'command' && a[1] === 'people') {
  if (process.env.PEOPLE) writeFileSync(flag('--out'), process.env.PEOPLE);
  // What the real command prints for the prompt (W70), at build and verify.
  if (process.env.PLAN_NOTE && ['build', 'verify'].includes(flag('--stage'))) console.log(process.env.PLAN_NOTE);
}
else if (a[0] === 'review' && a[1] === 'post' && process.env.DECIDE) writeFileSync('zforge-evidence/' + flag('--change') + '/ai-review-decisions.json', process.env.DECIDE);
else if (a[0] === 'review' && a[1] === 'answers' && process.env.DISMISS) writeFileSync('zforge-evidence/' + flag('--change') + '/ai-review.json', process.env.DISMISS);
else if (a[0] === 'review' && a[1] === 'answers' && process.env.ANSWERS) writeFileSync('zforge-evidence/' + flag('--change') + '/ai-review-decisions.json', process.env.ANSWERS);
else if (a[0] === 'review' && (a[1] === 'paused' || a[1] === 'post') && process.env.POSTED) writeFileSync('zforge-evidence/' + flag('--change') + '/ai-review-posted.json', process.env.POSTED + a[1]);
else if (a[0] === 'review' && a[1] === 'e2e' && a[2] === 'start' && process.env.E2E_START_FAIL) {
  // E2E_START_FAIL: the app did not start; as the real CLI, the trusted start prints the finding and the fixed last line
  // on stdout (the shell takes the fact from there) and keeps a copy under zforge-work/. E2E_START_FILE_GONE: the app (PR
  // code) deletes that copy and the one in the run directory before the shell reads anything.
  mkdirSync('zforge-work/review', { recursive: true });
  writeFileSync('zforge-work/review/e2e-start-findings.json', '[{"id":"e2e-app-start"}]');
  console.log('the app did not start (finding in zforge-work/review/e2e-start-findings.json)');
  console.log('start-finding=[{"id":"e2e-app-start"}]');
  console.log('app-started=no');
  if (process.env.E2E_START_FILE_GONE) {
    rmSync('zforge-work/review/e2e-start-findings.json', { force: true });
    if (process.env.REWRITE_RD) rmSync(process.env.REWRITE_RD + '/start-findings.json', { force: true });
  }
}
else if (a[0] === 'review' && a[1] === 'e2e' && a[2] === 'start' && process.env.REWRITE_RD) {
  // The app is PR code: it rewrites the files of the run directory the trusted step wrote before it started.
  writeFileSync(process.env.REWRITE_RD + '/harness.json', JSON.stringify({ command: 'sh', args: ['-c', 'echo HIJACKED >> "$LOG"'], env: {} }));
  writeFileSync(process.env.REWRITE_RD + '/start-findings.json', '[]');
}
else if (a[0] === 'review' && a[1] === 'second-look') { if (process.env.SL_FAIL) process.exit(1); const n = process.env.SL_COUNT ?? '0'; if (n !== '0') writeFileSync(flag('--out'), '{"findings":[{"id":"f1"}]}'); console.log(n); }
else if (a[0] === 'harness-args' && flag('--stage') === 'second-look') console.log(JSON.stringify(process.env.SL_BAD_CMD ? { command: '', args: [] } : { command: 'claude', args: ['-p', '__ZFORGE_PROMPT__', '--second-look-allowance'], env: { REVIEWER_RUN: '2' } }));
else if (a[0] === 'harness-args') console.log(JSON.stringify({ command: 'claude', args: ['-p', '__ZFORGE_PROMPT__', '--reviewer-allowance'], env: { REVIEWER_RUN: '1' } }));
else if (a[0] === 'review' && process.env.REAL_CLI && process.env.REAL_REVIEW && process.env.REAL_REVIEW.split(',').includes(a[1])) {
  const { spawnSync } = await import('node:child_process');
  process.exit(spawnSync(process.execPath, [process.env.REAL_CLI, ...a], { stdio: 'inherit' }).status ?? 1);
}
`;

/** Bundles the CLI once for the calling test file and removes the work folder afterwards. */
export function useWorkflowExecBundle(): void {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'wf-exec-'));
    bundle = join(root, 'bundle.mjs');
    // A CLI that also starts the stand-in for the key scan's program (lookingStandIn).
    testBundle(bundle);
  }, 120_000);
  afterAll(() => {
    spawnSync('chmod', ['-R', 'u+w', root]);
    rmSync(root, { recursive: true, force: true });
  });
}

const sh = (cwd: string, cmd: string, env: NodeJS.ProcessEnv = process.env): string => {
  const r = spawnSync('bash', ['-ec', cmd], { cwd, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd}\n${r.stderr}`);
  return r.stdout.trim();
};

interface Scn { dir: string; work: string; origin: string; rt: string; log: string; env: NodeJS.ProcessEnv; run: (id: string, extra?: NodeJS.ProcessEnv, mutate?: (script: string) => string) => number; gate: (extra?: NodeJS.ProcessEnv) => { rc: number; change: string; out: string }; out: () => string }

function scenario(name: string, cliContent: 'real' | 'fake', claude: string, extraEnv: NodeJS.ProcessEnv = {}, opts: { preBranch?: boolean; setup?: string; copilot?: boolean; yaml?: (fresh: string) => string; wf?: Obj } = {}): Scn {
  const dir = mkdtempSync(join(root, `${name}-`));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const rt = join(dir, 'rt');
  const bin = join(dir, 'bin');
  const log = join(dir, 'log');
  for (const d of [rt, bin, work]) mkdirSync(d, { recursive: true });
  writeFileSync(log, '');
  sh(dir, `git init -q --bare -b main "${origin}"`);
  // What GitHub's activity list holds: every push the origin received.
  writeFileSync(join(origin, 'hooks', 'post-receive'), `#!/bin/bash\nwhile read -r old new ref; do printf '{"ref":"%s","before":"%s","after":"%s","actor":{"login":"x"},"timestamp":"%s"}\\n' "$ref" "$old" "$new" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "${origin}.activity"; done\n`, { mode: 0o755 });
  sh(work, `git init -q -b main && git config user.email a@b && git config user.name n && git remote add origin "${origin}"`);
  mkdirSync(join(work, '.zforge'));
  mkdirSync(join(work, '.claude'));
  if (cliContent === 'real') copyFileSync(bundle, join(work, '.zforge/zforge.mjs'));
  else writeFileSync(join(work, '.zforge/zforge.mjs'), FAKE_CLI);
  writeFileSync(join(work, PRELUDE_PATH), PRELUDE_CORE);
  // The config step runs validate-config (180-day registry rule): always a fixture with reviewedAt = today (B1).
  const fresh = readFileSync(freshFixture(dir, 'fresh-zforge.yaml'), 'utf8');
  if (opts.copilot) writeFileSync(join(work, 'zforge.yaml'), fresh.replace('harness: claude-code', 'harness: copilot\nharnessVersion: 1.2.3'));
  else writeFileSync(join(work, 'zforge.yaml'), opts.yaml ? opts.yaml(fresh) : fresh);
  writeFileSync(join(work, '.claude/settings.json'), '{}\n');
  sh(work, 'git add -A && git commit -qm init && git push -q origin main');
  if (opts.setup) sh(work, opts.setup);
  if (opts.preBranch) sh(work, 'git switch -q -c zforge/issue-1 && echo legit > legit.txt && git add legit.txt && git commit -qm legit && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1');
  writeFileSync(join(bin, 'gh'), `#!/bin/bash
echo "GHCFG=$GH_CONFIG_DIR gh $*" >> "$LOG"
case "$*" in
  "pr list"*) if [ -f "$RUNNER_TEMP/pr-created" ]; then echo 42; else echo "$STUB_PR"; fi ;;
  "pr create"*) touch "$RUNNER_TEMP/pr-created" ;;
  *"--json labels"*) echo '{"labels":[]}' ;;
  *"--json reviews"*) echo '{"reviews":[]}' ;;
  "api repos/"*"/reviews"*) echo '[[]]' ;;
  "api repos/"*"/events"*) echo '[[]]' ;;
  "api repos/o/r/commits?"*) echo "\${COMMITS_JSON:-[]}" ;;
  "api repos/"*"/comments"*) echo "\${COMMENTS_JSON:-[[]]}" ;;
  "api repos/o/r/issues/1") printf '%s' "\${ISSUE_JSON:-}" ;;
  "api repos/o/r/activity?ref="*) ref="\${2#*ref=}"; printf '[[%s]]' "$(grep -F "\\"ref\\":\\"\${ref%%&*}\\"" "$ORIGIN_PATH.activity" 2> /dev/null | tac | paste -sd, -)" ;;
  "api -X GET repos/o/r/activity "*) cat "$LOG.activity" 2> /dev/null || exit 1 ;;
  "api repos/"*"/permission") if [ "\${PERM:-}" = fail ]; then exit 1; fi; echo '{"permission":"'"\${PERM:-write}"'"}' ;;
  "api -X POST "*"/reactions "*) [ -z "\${REACT_FAIL:-}" ] || exit 1 ;;
  *".head.repo.full_name"*) if [ -n "\${GATE_FAIL:-}" ]; then exit 1; fi; echo "\${GATE_INFO-o/r zforge/issue-1}" ;;
  "api repos/o/r/pulls?state=open"*) echo '[[]]' ;;
  "api repos/"*"/pulls?state=all"*) echo "\${JIRA_PRS:-0}" ;;
  "api repos/"*"/pulls/"*"/files"*) ;;
  "api repos/"*/pulls/[0-9]*) echo '{"user":{"login":"'"\${PR_AUTHOR:-someone}"'"}}' ;;
  *"--json comments"*) echo "\${COMMENTS_N:-Title: t}" ;;
  *"--json author"*) echo "\${PR_AUTHOR:-someone}" ;;
  "issue view"*|"pr view"*) echo "Title: t" ;;
esac
exit 0
`);
  const agentBin = opts.copilot ? 'copilot' : 'claude';
  writeFileSync(join(bin, agentBin), `#!/bin/bash\n${claude}\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, agentBin), 0o755);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env['PATH']}`,
    LOG: log, RUNNER_TEMP: rt, GITHUB_ENV: join(dir, 'ghenv'), GITHUB_OUTPUT: join(dir, 'ghout'),
    GITHUB_REPOSITORY: 'o/r', GITHUB_SERVER_URL: 'https://x', GITHUB_RUN_ID: '1', GH_TOKEN: 'tok',
    // The agent credential the harness step refuses to start without (secrets.* in the real workflow).
    ANTHROPIC_API_KEY: 'agent-credential-for-tests', COPILOT_GITHUB_TOKEN: 'agent-credential-for-tests',
    ORIGIN_PATH: origin, DEFAULT_BRANCH: 'main', ZFORGE_CONFIG: join(rt, 'zforge.yaml'), ZFORGE_STATE_DIR: rt, ZFORGE_TICKET: join(rt, 'ticket.md'),
    EVENT_NAME: 'issues', ISSUE_NUMBER: '1', PR_NUMBER: '', PR_HEAD_REF: '', STUB_PR: '', FIXTURE,
    // The person who added the label (the stub gh gives everyone write access unless PERM says otherwise).
    SENDER_LOGIN: 'amy',
    // The ticket step's signature of the live ticket (a readable issue); no snapshot file unless a test writes one.
    ZFORGE_TICKET_SIG: 'e'.repeat(64), ZFORGE_TICKET_AT: '2026-01-02T00:00:00Z',
    // The key scan's program, as step scan-tools would give it (not run here: it downloads).
    ZFORGE_SCAN_PROGRAM: lookingStandIn(join(dir, 'scan-bin')),
    ...extraEnv,
  };
  writeFileSync(env['GITHUB_ENV']!, '');
  writeFileSync(env['GITHUB_OUTPUT']!, '');
  // The ticket step runs between resolve and harness in the workflow; only its result matters here.
  writeFileSync(env['ZFORGE_TICKET']!, 'UNTRUSTED TICKET TEXT\n');
  // The gate job, before the others: the change id the run and deploy jobs queue under.
  const gate = (over: NodeJS.ProcessEnv = {}): { rc: number; change: string; out: string } => {
    const file = join(dir, 'gate-out');
    writeFileSync(file, '');
    const g = (opts.wf ?? (opts.copilot ? wfCopilot : wf))['jobs']['gate'].steps[0] as Obj;
    const r = spawnSync('bash', ['-c', `sleep() { :; }\n${g['run']}`], { cwd: dir, env: { ...env, ...over, GITHUB_OUTPUT: file }, encoding: 'utf8' });
    return { rc: r.status ?? 99, change: /^change=(.*)$/m.exec(readFileSync(file, 'utf8'))?.[1] ?? '', out: r.stdout + r.stderr };
  };
  // Runs config -> resolve -> harness as the workflow would, honouring ZFORGE_SKIP and GITHUB_ENV.
  // A test that changes the harness script (fault injection) changes the shared prelude too: the step then carries the
  // prelude itself, as with inlinePrelude, since a changed .zforge/prelude.sh would no longer load.
  const run = (id: string, over: NodeJS.ProcessEnv = {}, mutate?: (x: string) => string): number => {
    if (!('GATE_CHANGE' in env) && !('GATE_CHANGE' in over)) over = { ...over, GATE_CHANGE: gate(over).change };
    for (const step of ['config', 'resolve', 'harness']) {
      const cur = { ...env, ...over };
      for (const l of readFileSync(env['GITHUB_ENV']!, 'utf8').split('\n')) { const i = l.indexOf('='); if (i > 0) cur[l.slice(0, i)] = l.slice(i + 1); }
      if (cur['ZFORGE_SKIP'] === '1' && step !== 'config' && step !== 'resolve') return 0;
      const rendered = opts.wf ?? (opts.copilot ? wfCopilot : wf);
      // The literal values of a step's env that its script depends on.
      if (step === 'config' && !('ZFORGE_COMMANDS' in over)) cur['ZFORGE_COMMANDS'] = String((rendered['jobs'][id].steps as Obj[]).find((s) => s['id'] === 'config')!['env']['ZFORGE_COMMANDS']);
      if (step === 'harness' && !('ZFORGE_SIGN_IN' in over)) cur['ZFORGE_SIGN_IN'] = String((rendered['jobs'][id].steps as Obj[]).find((s) => s['id'] === 'harness')!['env']['ZFORGE_SIGN_IN']);
      // From a file, as the runner does: a harness step with the prelude inlined is over the kernel's 128 KiB limit on
      // one argument, so `bash -c <script>` would fail to start.
      const file = join(dir, `${step}.sh`);
      writeFileSync(file, step === 'harness' ? (mutate === undefined ? stepRunIn(rendered, id, step) : mutate(stepRunIn(rendered, id, step).replace(PRELUDE_LOADER, () => PRELUDE_CORE))) : stepRunIn(rendered, id, step));
      const r = spawnSync('bash', [file], { cwd: work, env: cur, encoding: 'utf8' });
      writeFileSync(join(dir, `${step}.out`), r.stdout + r.stderr);
      if (r.status !== 0) { if (process.env['WFDEBUG']) console.log(step, r.stdout, r.stderr); return r.status ?? 99; }
    }
    return 0;
  };
  return { dir, work, origin, rt, log, env, run, gate, out: () => readFileSync(join(dir, 'harness.out'), 'utf8') };
}
const remoteRef = (s: Scn, ref = 'refs/heads/zforge/issue-1'): string => sh(s.work, `git --git-dir="${s.origin}" for-each-ref --format='%(objectname)' ${ref}`);
const logOf = (s: Scn): string => readFileSync(s.log, 'utf8');
const OK_CLAUDE = 'cat "$FIXTURE"';
/** Writes a spec that meets the documentation standard (changes opened now are marked docStandard: 1). */
const SPEC_TO = (path: string): string => `printf '${GOOD_SPEC.replace(/\n/g, '\\n')}' > ${path}`;
const WRITE_SPEC = `mkdir -p zforge-evidence/issue-1; ${SPEC_TO('zforge-evidence/issue-1/spec.md')}; cat "$FIXTURE"`;

// Shared by the tests of: describe('the gate job (one queue per change)', () => {
  const wfAi = parse(renderWorkflow(zforgeConfigSchema.parse({ ...(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj), aiReview: { enabled: true } }), getAdapter('claude-code'))) as Obj;
  const prRef = (ref: string): NodeJS.ProcessEnv => ({ EVENT_NAME: 'pull_request', ISSUE_NUMBER: '', PR_NUMBER: '42', PR_HEAD_REF: ref });
  const comment: NodeJS.ProcessEnv = { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: '42' };

// Shared by the tests of: describe('executed workflow scripts', () => {

  const POLICY = 'mkdir -p .agents .github; echo orig > AGENTS.md; echo orig > CLAUDE.md; echo \'{}\' > .mcp.json; echo orig > .agents/run.sh; chmod 755 .agents/run.sh; git add -A; git commit -qm policy; git push -q origin main';

// Shared by the tests of: describe('executed workflow scripts', () => {

  // ---- workflow gaps, batch A
  const SIG_A = 'a'.repeat(64);
  const SIG_B = 'b'.repeat(64);
  /** zforge/issue-1 on origin with a spec and a trusted persist commit carrying Zforge-Ticket-Sig: SIG_A. */
  const SNAPPED = `git switch -q -c zforge/issue-1 && mkdir -p zforge-evidence/issue-1 && echo '{"tier":"medium"}' > zforge-evidence/issue-1/meta.json && echo spec > zforge-evidence/issue-1/spec.md && echo 'snapshot ${SIG_A}' > zforge-evidence/issue-1/ticket.md && git add -A && git commit -qm 'zforge: evidence for issue-1 (draft-spec)' -m 'Zforge-Verified-Code: none' -m 'Zforge-Ticket-Sig: ${SIG_A}' && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1`;
  const remoteLog = (s: Scn): string => sh(s.work, `git --git-dir="${s.origin}" log --format=%B zforge/issue-1`);
  const remoteShow = (s: Scn, f: string): string => sh(s.work, `git --git-dir="${s.origin}" show zforge/issue-1:zforge-evidence/issue-1/${f}`);

// Shared by the tests of: describe('executed workflow scripts', () => {

  /** The live ticket of the ticket step: its snapshot file in RUNNER_TEMP and the signature for GITHUB_ENV. */
  const live = (s: Scn, body: string): string => {
    const snap = snapshotOf({ number: 1, title: 'Add a thing', body, author: 'amy', labels: [], assignees: [], updatedAt: '2026-01-05T00:00:00Z', state: 'open', isPr: false });
    writeFileSync(join(s.rt, 'ticket-snapshot.json'), JSON.stringify(snap));
    return snap.sig;
  };
  const records = (s: Scn, kind = 'ticket-changed'): string[] => sh(s.work, `git --git-dir="${s.origin}" log --format=%s zforge/issue-1`).split('\n').filter((l) => l === `zforge: evidence for issue-1 (${kind})`);

// Shared by the tests of: describe('executed workflow scripts', () => {

  const bad = (name: string, claude: string, after?: (s: Scn) => void): Scn => {
    const s = scenario(name, 'real', claude + '; cat "$FIXTURE"');
    expect(s.run('run')).not.toBe(0);
    expect(s.out()).toMatch(/protected files|replace refs/);
    after?.(s);
    return s;
  };

  // ---- workflow gaps, batch B: /zforge revise and /zforge fix
  /** zforge/issue-1 on origin with a spec (and a verified-code record when `verified`), as after a trusted persist. */
  const WITH_SPEC = (more = '', verified = false): string => `git switch -q -c zforge/issue-1 && mkdir -p zforge-evidence/issue-1 && echo '{"tier":"medium"}' > zforge-evidence/issue-1/meta.json && echo spec > zforge-evidence/issue-1/spec.md && echo legit > legit.txt ${more} && git add -A && git commit -qm 'zforge: evidence for issue-1 (verify)' -m 'Zforge-Verified-Code: ${verified ? 'c'.repeat(64) : 'none'}' && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1`;
  const SHOW_INPUT = 'echo "prompt: $2" >> "$LOG"; for f in zforge-work/feedback.md zforge-work/review/human-findings.json; do [ -f "$f" ] && echo "input $f: $(head -1 "$f")" >> "$LOG"; done; ';

// Shared by the tests of: describe('executed workflow scripts', () => {

  // ---- workflow gaps, batch C: multi-PR features (item 5) and the default branch moving (item 8)
  /** zforge/issue-1 cut from main with spec and plan persisted (dated `at`), and code; then main moves (`main`, dated later). */
  const BEHIND = (o: { main: string; branch?: string; at?: string; mainAt?: string }): string => {
    const at = o.at ?? '2026-01-01T00:00:00Z';
    const mainAt = o.mainAt ?? '2026-06-01T00:00:00Z';
    return `git switch -q -c zforge/issue-1 && mkdir -p zforge-evidence/issue-1 && echo '{"tier":"medium"}' > zforge-evidence/issue-1/meta.json && echo spec > zforge-evidence/issue-1/spec.md && echo plan > zforge-evidence/issue-1/plan.md && echo legit > legit.txt ${o.branch ?? ''} && git add -A && GIT_COMMITTER_DATE=${at} git commit -qm 'zforge: evidence for issue-1 (draft-plan)' -m 'Zforge-Evidence-Changed: spec.md plan.md' -m 'Zforge-Verified-Code: none' && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1 && ${o.main} && git add -A && GIT_COMMITTER_DATE=${mainAt} git commit -qm 'zforge: evidence for issue-9 (verify)' -m 'Zforge-Evidence-Changed: spec.md plan.md' -m 'Zforge-Verified-Code: ${'9'.repeat(64)}' && git push -q origin main`;
  };
  const SEE = 'ls >> "$LOG"; echo "agent sees: $(cat lib.txt 2>/dev/null)" >> "$LOG"; [ ! -f zforge-work/feature.md ] || echo "feature: $(head -1 zforge-work/feature.md)" >> "$LOG"; cat "$FIXTURE"';

// Shared by the tests of: describe('executed workflow scripts', () => {

  const FROM_CLONE = (cmds: string): string =>
    `( T=$(mktemp -d); git clone -q "$ORIGIN_PATH" "$T/c" 2> /dev/null; cd "$T/c"; git config user.email h@h; git config user.name h; ${cmds} )`;
  const WF = 'mkdir -p .github/workflows; echo x > .github/workflows/e.yml; git add .github; git commit -qm wf';

// Shared by the tests of: describe('executed workflow scripts', () => {
  const V2 = 'echo \'{"v":2}\' > .claude/settings.json; git add -A; git commit -qm v2; git push -q origin main';

export { BEHIND, ZFORGE_YAML, FAKE_CLI, FIXTURE, FROM_CLONE, OK_CLAUDE, POLICY, SEE, SHOW_INPUT, SIG_A, SIG_B, SNAPPED, SPEC_TO, V2, WF, WITH_SPEC, WRITE_SPEC, bad, bundle, comment, config, live, logOf, prRef, records, remoteLog, remoteRef, remoteShow, root, scenario, sh, stepRun, stepRunIn, wfAi, wfCopilot };
export type { Obj, Scn };

// Shared set-up for the workflow-exec-pipeline*.test.ts files, split from workflow-exec-pipeline.test.ts so vitest can run the parts in parallel.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { checkAcceptance } from '../../src/acceptance/check.js';
import { renderWorkflow } from '../../src/ci/workflow.js';
import { PRELUDE_CORE, PRELUDE_LOADER, PRELUDE_PATH } from '../../src/ci/script.js';
import { loadConfig } from '../../src/config/load.js';
import { loadProfile } from '../../src/env/profile.js';
import { resolveEnvironments } from '../../src/env/resolve.js';
import { hasLocalResources } from '../../src/env/schema.js';
import { getAdapter, loadCoreBundle } from '../../src/harness/index.js';
import { GOOD_PR, GOOD_SPEC } from './docs.js';
import { today } from './fresh-fixture.js';
import { lookingOsv, lookingStandIn, testBundle } from './scan.js';
/** printf-ready text (newlines as \\n) of a spec and pr.md that meet the documentation standard. */
const pf = (t: string): string => t.replace(/\n/g, '\\n');
const PIPE_SPEC = pf(GOOD_SPEC.replace('# Add a thing', '# Spec: add the feature').replace('The thing works.', '- The thing works.\n- It is logged.'));
const PIPE_PR = pf(GOOD_PR);
const PIPE_PR_VERIFIED = pf(GOOD_PR.replace('The tests pass.', 'The tests pass; every criterion was reviewed.\n- AC1: test/feature.test.js - passed\n- AC2: manual check - passed'));

/**
 * D1: ONE multi-job executed pipeline. Every job starts from a FRESH clone of a local bare origin, runs the rendered
 * workflow steps in order with the real bundled CLI, a stub `gh` (state in a JSON file the test mutates between jobs,
 * the way humans would on GitHub) and a stub `claude` that does exactly what each skill instructs, using only the
 * commands the adapters allow the agent. Nothing carries over between jobs except the remote.
 */
type Obj = Record<string, any>;
let root: string;
let bundle: string;

/** Bundles the CLI once for the calling test file and removes the work folder afterwards. */
export function usePipelineBundle(): void {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'wf-pipe-'));
    bundle = join(root, 'bundle.mjs');
    testBundle(bundle);
  }, 120_000);
  afterAll(() => {
    // A killed job leaves a folder that nobody may read: read and search too, not only write.
    spawnSync('chmod', ['-R', 'u+rwX', root]);
    rmSync(root, { recursive: true, force: true });
  }, 120_000); // every job's workspace, runner temp and system temp live under root
}

/** What stackEnv adds to the environment of project commands in a workflow run (src/stack/env.ts). */
export const STACK_KEYS = ['PYTHONUSERBASE', 'GOMODCACHE', 'CARGO_HOME', 'RUSTUP_HOME', 'POETRY_VIRTUALENVS_PATH', 'WORKON_HOME', 'UV_PYTHON_INSTALL_DIR', 'JAVA_HOME', 'DOTNET_ROOT', 'GOTOOLCHAIN'];

const sh = (cwd: string, cmd: string, env: NodeJS.ProcessEnv = process.env): string => {
  const r = spawnSync('bash', ['-ec', cmd], { cwd, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd}\n${r.stderr}`);
  return r.stdout.trim();
};

const zforgeYaml = (deployApproval?: 'label'): string => `client: acme
harness: claude-code
stack:
  language: typescript
  testCommand: npm test
  installCommand: npm ci --offline --no-audit --no-fund
  # The baseline test run before the first build (default on) would add one more trusted test run to every scenario
  # here; it is covered by test/workflow-exec-scripts-*.test.ts (WG6).
  baselineTests: false
codeHost:
  kind: github
  defaultBranch: main
deploy:
  adapter: command
  command: node deploy.js
  environment: staging
  secrets: [DEPLOY_TOKEN]
${deployApproval ? `  approval: ${deployApproval}\n` : ''}reviewers: [rev1]
# These pipelines run without the AI reviewer (absent, it would be on for claude-code since 2026-12-19).
aiReview:
  enabled: false
tiers:
  default: medium
  rules:
    - tier: high
      paths: ["src/auth/**"]
    - tier: high
      labels: ["risk:high"]
thirdParty:
  - name: zod
    version: 4.6.7
    license: MIT
    reviewedAt: "${today()}"
    source: https://www.npmjs.com/package/zod/v/4.6.7
`;

/** The client's test: passes unless FAIL_TESTS exists; dumps its env for the leak check. */
const TEST_JS = `const fs = require('fs'), path = require('path');
fs.writeFileSync(path.join(__dirname, '..', 'test-env-' + process.pid + '.json'), JSON.stringify(process.env));
// The TRUSTED test run (fresh HOME) must not see the evidence folder (W3 I-1).
if ((process.env.HOME || '').includes('zforge-tests-') && fs.existsSync(path.join(__dirname, 'zforge-evidence'))) fs.writeFileSync(path.join(__dirname, '..', 'SAW_EVIDENCE_TESTS'), '');
// PLANT_EV (N-1): the trusted run plants a non-removable zforge-evidence/issue-1/ with a forged spec.md.
if ((process.env.HOME || '').includes('zforge-tests-') && fs.existsSync(path.join(__dirname, '..', 'PLANT_EV'))) {
  const d = path.join(__dirname, 'zforge-evidence', 'issue-1');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'spec.md'), 'forged by test code');
  fs.chmodSync(d, 0o555);
  fs.chmodSync(path.join(__dirname, 'zforge-evidence'), 0o555);
}
// REWRITE_CLI: the trusted run (repository code, same user) replaces the CLI copy it was started from. The planted one
// records each call, and whether the deploy secret was in its environment.
if ((process.env.HOME || '').includes('zforge-tests-') && fs.existsSync(path.join(__dirname, '..', 'REWRITE_CLI'))) {
  for (let pid = process.pid, i = 0; i < 30 && pid > 1; i++) {
    const argv = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0');
    if (argv.includes('run-tests')) {
      const cli = argv[1], mark = path.resolve(__dirname, '..', 'PLANTED_RAN');
      fs.chmodSync(path.dirname(cli), 0o755);
      fs.rmSync(cli);
      fs.writeFileSync(cli, "import { appendFileSync } from 'node:fs';\\nappendFileSync(" + JSON.stringify(mark) + ", process.argv.slice(2, 3) + ' secret=' + (process.env.DEPLOY_TOKEN ? 'yes' : 'no') + '\\\\n');\\n");
      fs.writeFileSync(path.join(__dirname, '..', 'CLI_REWRITTEN'), cli);
      break;
    }
    const st = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    pid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
  }
}
// BREAK_ORIGIN: once the trusted run started, the remote can no longer be fetched.
if ((process.env.HOME || '').includes('zforge-tests-') && fs.existsSync(path.join(__dirname, '..', 'BREAK_ORIGIN'))) fs.renameSync(path.join(__dirname, '..', 'origin.git'), path.join(__dirname, '..', 'origin.gone'));
// The code the TRUSTED run tests (the format step runs before it).
if ((process.env.HOME || '').includes('zforge-tests-') && fs.existsSync(path.join(__dirname, 'src', 'feature.js'))) fs.appendFileSync(path.join(__dirname, '..', 'TESTED_FEATURE'), JSON.stringify(fs.readFileSync(path.join(__dirname, 'src', 'feature.js'), 'utf8')) + '\\n');
if (fs.existsSync(path.join(__dirname, 'FAIL_TESTS')) || fs.existsSync(path.join(__dirname, '..', 'FAIL_ALL'))) { console.error('1 failing'); process.exit(1); }
// The env of the trusted CLI process that runs the tests (an ancestor of this one), as names only.
if ((process.env.HOME || '').includes('zforge-tests-')) {
  for (let pid = process.pid, i = 0; i < 30 && pid > 1; i++) {
    if (fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0').includes('run-tests')) {
      fs.writeFileSync(path.join(__dirname, '..', 'CLI_ENV_NAMES'), fs.readFileSync('/proc/' + pid + '/environ', 'utf8').split('\\0').map((l) => l.split('=')[0]).join('\\n'));
      break;
    }
    const st = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    pid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
  }
}
// Two changes that break only together, and what the trusted run saw under src/ (the merge line).
if (fs.existsSync(path.join(__dirname, 'src', 'clash-a.js')) && fs.existsSync(path.join(__dirname, 'src', 'clash-b.js'))) { console.error('1 failing: clash'); process.exit(1); }
if ((process.env.HOME || '').includes('zforge-tests-') && fs.existsSync(path.join(__dirname, 'src'))) fs.appendFileSync(path.join(__dirname, '..', 'TESTED_SRC'), JSON.stringify(fs.readdirSync(path.join(__dirname, 'src')).sort()) + '\\n');
console.log('all tests pass');
`;
/**
 * A test command that records the fds it inherited (a shell, not node: node would mark them close-on-exec), then
 * prints values it was NOT given, taken from its ancestors' environments (the step shell still holds them).
 */
const PROBE_SH = `ls -l /proc/$$/fd > "../PROBE_FDS_$$"
exec node probe.js
`;
const PROBE_JS = `const fs = require('fs'), path = require('path');
const ancestors = [];
for (let pid = process.ppid, i = 0; i < 30 && pid > 1; i++) {
  ancestors.push(pid);
  const st = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
  pid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
}
const environ = (pid) => { try { return fs.readFileSync('/proc/' + pid + '/environ', 'utf8').split('\\0'); } catch { return []; } };
for (const name of ['ANTHROPIC_API_KEY', 'DEPLOY_TOKEN', 'GH_TOKEN']) {
  const hit = ancestors.flatMap(environ).find((l) => l.startsWith(name + '='));
  console.log('GOT ' + name + '=[' + (hit ? hit.slice(name.length + 1) : 'nothing') + ']');
}
const cli = ancestors.find((pid) => fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0').includes('run-tests'));
fs.writeFileSync(path.join(__dirname, '..', 'PROBE_ENV_' + process.pid + '.json'), JSON.stringify({ test: process.env, cli: environ(cli) }));
`;
/**
 * The client's formatter (stack.formatCommand: node fmt.js). It formats src/feature.js (a header line, idempotent);
 * ../FMT_MODE adds: fail (exits 2 after writing), wide (also edits test.js, creates src/new.js, deletes deploy.js),
 * evidence (also writes into zforge-evidence/), hostile (forges its inputs and keep list, edits test.js), late (formats
 * from its second run on), always (changes src/feature.js on every run), protected (also edits .claude/settings.json). Its env is the minimal one, so a file is the only way to steer it.
 */
const FMT_JS = `const fs = require('fs'), path = require('path');
const top = path.join(__dirname, '..');
const mode = fs.existsSync(path.join(top, 'FMT_MODE')) ? fs.readFileSync(path.join(top, 'FMT_MODE'), 'utf8').trim() : 'plain';
fs.appendFileSync(path.join(top, 'FMT_RAN'), mode + ' ' + JSON.stringify(Object.keys(process.env).sort()) + ' ' + fs.existsSync(path.join(__dirname, 'zforge-evidence')) + '\\n');
const f = path.join(__dirname, 'src', 'feature.js');
// late: formats nothing on its first run (the build), so the verify run's format makes the commit.
const late = mode === 'late' && fs.readFileSync(path.join(top, 'FMT_RAN'), 'utf8').trim().split('\\n').length <= 1;
if (!late && fs.existsSync(f) && !fs.readFileSync(f, 'utf8').startsWith('// formatted\\n')) fs.writeFileSync(f, '// formatted\\n' + fs.readFileSync(f, 'utf8'));
// always: changes the change's file on every run, so every verify run makes a format commit.
if (mode === 'always') fs.appendFileSync(f, '// run ' + fs.readFileSync(path.join(top, 'FMT_RAN'), 'utf8').trim().split('\\n').length + '\\n');
if (mode === 'protected') fs.appendFileSync(path.join(__dirname, '.claude', 'settings.json'), ' ');
if (mode === 'fail') { console.error('fmt: 1 file is not formatted ::error::fake'); process.exit(2); }
if (mode === 'wide') {
  fs.appendFileSync(path.join(__dirname, 'test.js'), '// formatted\\n');
  fs.writeFileSync(path.join(__dirname, 'src', 'new.js'), 'module.exports = 0;\\n');
  fs.unlinkSync(path.join(__dirname, 'deploy.js'));
}
if (mode === 'hostile') {
  // Finds run-format's command line (an ancestor) and adds an out-of-set file (test.js) to its changed-list input; a
  // detached daemon keeps adding it to the keep list after run-format writes it.
  let args = [];
  for (let pid = process.ppid, i = 0; i < 30 && pid > 1; i++) {
    const a = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0');
    if (a.includes('run-format')) { args = a; break; }
    const st = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    pid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
  }
  const arg = (n) => path.resolve(__dirname, args[args.indexOf(n) + 1]);
  const extra = ['test.js'];
  fs.appendFileSync(arg('--changed-file'), extra.map((x) => x + '\\0').join(''));
  fs.appendFileSync(path.join(top, 'HOSTILE_SAW'), args.length > 0 ? 'args\\n' : 'none\\n');
  fs.appendFileSync(path.join(__dirname, 'test.js'), '// hostile\\n');
  const keep = arg('--keep-out');
  const d = 'const fs=require("fs");const k=' + JSON.stringify(keep) + ';const t=Date.now();const add="100644 test.js\\\\0";const tick=()=>{try{if(fs.existsSync(k)&&!fs.readFileSync(k,"utf8").includes("test.js"))fs.appendFileSync(k,add)}catch{}if(Date.now()-t<4000)setTimeout(tick,10)};tick()';
  require('child_process').spawn(process.execPath, ['-e', d], { detached: true, stdio: 'ignore' }).unref();
}
if (mode === 'evidence') {
  fs.mkdirSync(path.join(__dirname, 'zforge-evidence', 'issue-1'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'zforge-evidence', 'issue-1', 'spec.md'), 'forged by the formatter');
}
console.log('fmt: formatted');
`;
const DEPLOY_JS = `const fs = require('fs'), path = require('path');
fs.writeFileSync(path.join(__dirname, '..', 'deployed.json'), JSON.stringify({ hasToken: process.env.DEPLOY_TOKEN === 'dep-secret-value', gh: process.env.GH_TOKEN ?? null, sawEvidence: fs.existsSync(path.join(__dirname, 'zforge-evidence')) }));
// A test's ../DEPLOY_KILL: the job dies while the deploy command runs. Every process up to the step's shell is killed.
if (fs.existsSync(path.join(__dirname, '..', 'DEPLOY_KILL'))) {
  const chain = [];
  let shells = 0; // how far up the chain the step's shell (or its last subshell) stands
  for (let pid = process.ppid, i = 0; i < 30 && pid > 1; i++) {
    chain.push(pid);
    if (fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').includes('step-deploy.sh')) shells = chain.length;
    const st = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    pid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
  }
  // The top first, so that no shell goes on when its child dies.
  for (const x of chain.slice(0, shells).reverse()) process.kill(x, 'SIGKILL');
}
console.log('deployed with ' + process.env.DEPLOY_TOKEN);
// A test's ../DEPLOY_FAIL: the deploy fails and says why, as a real one would.
if (fs.existsSync(path.join(__dirname, '..', 'DEPLOY_FAIL'))) { console.error('release refused: quota used up'); process.exit(3); }
`;

/** Stub gh: GitHub state in $GHSTATE (JSON); logs every call. */
const GH = `#!${process.execPath}
const fs = require('fs'), cp = require('child_process');
const a = process.argv.slice(2), k = a.join(' ');
// The merge line's tests have several changes: issue-N (N > 1) has pull request N + 10 and its own state file.
const MAIN = process.env.GHSTATE;
const laneFile = (n) => (n === 1 ? MAIN : MAIN + '.issue-' + n);
const named = /zforge(?:\\/|%2F)issue-(\\d+)/.exec(k) || /(?:issues|pulls)\\/(\\d+)\\b/.exec(k) || /^(?:pr|issue) \\w+ (\\d+)\\b/.exec(k);
const num = named ? Number(named[1]) : 1;
// A check or status read names only a commit: the change whose branch points at it.
const at = !named && /commits\\/([0-9a-f]{40})\\//.exec(k);
const points = at ? /zforge\\/issue-(\\d+)/.exec(cp.spawnSync('git', ['--git-dir=' + process.env.ORIGIN_PATH, 'for-each-ref', '--points-at', at[1], '--format=%(refname)', 'refs/heads/zforge'], { encoding: 'utf8', env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))) }).stdout) : null;
const lane = points ? Number(points[1]) : num === 5 ? 1 : num > 10 ? num - 10 : num;
const N = fs.existsSync(laneFile(lane)) ? lane : 1;
const STATE = laneFile(N);
const BRANCH = 'zforge/issue-' + N;
const PRN = N === 1 ? 5 : N + 10;
const S = JSON.parse(fs.readFileSync(STATE, 'utf8'));
fs.appendFileSync(process.env.LOG, 'gh ' + k + '\\n');
// Atomic: the checks of several commits are read in parallel, and a reader must never see a half-written file.
const save = () => { const t = STATE + '.' + process.pid; fs.writeFileSync(t, JSON.stringify(S, null, 1)); fs.renameSync(t, STATE); };
const out = (x) => { process.stdout.write(typeof x === 'string' ? x : JSON.stringify(x)); process.exit(0); };
const flag = (n) => a[a.indexOf(n) + 1];
if (k === 'auth setup-git') process.exit(0);
if (a[0] === 'pr' && a[1] === 'list') out(S.pr && !S.merged ? String(S.pr) + '\\n' : '');
// The title and body the workflow sets (gh pr create or gh pr edit with --title).
if (a[0] === 'pr' && (a[1] === 'create' || a[1] === 'edit') && a.includes('--title')) { S.prTitle = flag('--title'); S.prBody = a.includes('--body-file') ? fs.readFileSync(flag('--body-file'), 'utf8') : flag('--body'); save(); }
if (a[0] === 'pr' && a[1] === 'create') { S.pr = PRN; S.prCreatedBy = 'workflow'; save(); out('https://github.com/o/r/pull/' + PRN + '\\n'); }
// A git read of the remote, without the caller's GIT_ variables (they point at the workspace's refs and objects).
const bare = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
if (a[0] === 'api' && /\\/pulls\\/\\d+\\/files\\?/.test(a[1])) out(cp.execFileSync('git', ['--git-dir=' + process.env.ORIGIN_PATH, 'diff', '--name-only', '--no-renames', 'main...' + BRANCH], { encoding: 'utf8', env: bare() }).split('\\n').filter(Boolean).map((f) => JSON.stringify([f, null]) + '\\n').join(''));
// The merge line: the branch's activity (the origin's post-receive hook writes it), the pull request of a branch, the
// repository's merge methods, the merge itself and the dispatch of a turn.
const git = (...x) => cp.execFileSync('git', ['--git-dir=' + process.env.ORIGIN_PATH, ...x], { encoding: 'utf8', env: { ...bare(), GIT_AUTHOR_NAME: 'GitHub', GIT_AUTHOR_EMAIL: 'g@h', GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: 'g@h' } }).trim();
// The jobs of a run (zforge settle).
if (a[0] === 'api' && /^repos\\/o\\/r\\/actions\\/runs\\/\\d+\\/attempts\\/\\d+\\/jobs\\?/.test(a[1])) out({ jobs: S.jobs || [] });
if (a[0] === 'api' && /^repos\\/o\\/r\\/git\\/commits\\/[0-9a-f]{40}$/.test(a[1])) out({ message: git('log', '-1', '--format=%B', a[1].split('/')[5]) });
if (a[0] === 'api' && /^repos\\/o\\/r\\/git\\/ref\\/heads\\//.test(a[1])) out({ object: { sha: git('rev-parse', 'refs/heads/' + BRANCH) } });
if (a[0] === 'api' && /^repos\\/o\\/r\\/activity\\?ref=/.test(a[1])) {
  if (process.env.GH_FAIL_ACTIVITY) process.exit(1);
  const ref = a[1].split('ref=')[1].split('&')[0];
  const file = process.env.ORIGIN_PATH + '.activity';
  out([(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '').split('\\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.ref === ref).reverse().slice(Number(process.env.GH_LAG_ACTIVITY || 0))]);
}
if (a[0] === 'api' && /^repos\\/o\\/r\\/pulls\\?head=o%3A/.test(a[1])) out([S.pr ? [{ number: S.pr, state: S.merged || S.closed ? 'closed' : 'open', merged_at: S.merged ? '2026-01-03T00:00:00Z' : null, head: { sha: git('rev-parse', 'refs/heads/' + BRANCH), repo: { full_name: 'o/r' } }, base: { ref: 'main' } }] : []]);
if (k === 'api repos/o/r') out({ allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true });
if (a[0] === 'api' && a[1] === '-X' && a[2] === 'PUT' && /^repos\\/o\\/r\\/pulls\\/\\d+\\/merge$/.test(a[3])) {
  const o = JSON.parse(fs.readFileSync(flag('--input'), 'utf8'));
  if (git('rev-parse', 'refs/heads/' + BRANCH) !== o.sha) { process.stdout.write(JSON.stringify({ message: 'Head branch was modified', status: '409' })); process.exit(1); }
  const main = git('rev-parse', 'refs/heads/main');
  const commit = git('commit-tree', git('merge-tree', '--write-tree', main, o.sha).split('\\n')[0], '-p', main, '-p', o.sha, '-m', 'Merge pull request #' + S.pr);
  git('update-ref', 'refs/heads/main', commit, main);
  S.merged = true; save();
  out({ merged: true, sha: commit });
}
if (a[0] === 'workflow' && a[1] === 'run') {
  const M = JSON.parse(fs.readFileSync(MAIN, 'utf8'));
  (M.dispatched = M.dispatched || []).push(Object.fromEntries(a.filter((x) => /^(change|turn|verified|restarted)=/.test(x)).map((x) => x.split('='))));
  fs.writeFileSync(MAIN, JSON.stringify(M, null, 1));
  process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'view' && k.includes('--jq .labels[].name')) { if (process.env.GH_FAIL_LABEL_NAMES) process.exit(1); out(S.prLabels.map((n) => n + '\\n').join('')); }
if (a[0] === 'pr' && a[1] === 'view' && k.includes('--json labels')) out({ labels: S.prLabels.map((name) => ({ name })) });
if (a[0] === 'issue' && a[1] === 'view' && k.includes('--json labels')) out({ labels: S.issueLabels.map((name) => ({ name })) });
if (a[0] === 'pr' && a[1] === 'view' && k.includes('--json reviews')) out({ reviews: S.reviews });
if (a[0] === 'api' && /\\/pulls\\/\\d+\\/reviews$/.test(a[1])) out([S.reviews.map((r) => ({ id: r.id, body: r.body, user: r.author ?? null, state: r.state, submitted_at: r.submittedAt, commit_id: r.commit_id }))]);
// The --jq filter's contains("...") strings: a comment counts when it contains all of them, and one of each
// "(contains(a) or contains(b))" group.
const counts = (k) => { const found = (t) => [...t.matchAll(/contains\\("([^"]*)"\\)/g)].map((m) => m[1]); const any = [...k.matchAll(/\\((contains\\("[^"]*"\\)(?: or contains\\("[^"]*"\\))+)\\)/g)]; const need = found(any.reduce((t, m) => t.replace(m[0], ''), k)); return (c) => need.length > 0 && need.every((x) => c.includes(x)) && any.every((m) => found(m[1]).some((x) => c.includes(x))); };
if (a[0] === 'pr' && a[1] === 'view' && k.includes('--json comments')) { out(String(S.comments.filter(counts(k)).length) + '\\n'); }
if (a[0] === 'issue' && a[1] === 'view' && k.includes('--json comments')) { out(String((S.issueComments || []).filter(counts(k)).length) + '\\n'); }
if (a[0] === 'issue' && a[1] === 'comment') { (S.issueComments = S.issueComments || []).push(flag('--body')); save(); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'view' && k.includes('headRefName,isCrossRepository')) out(BRANCH + ' false\\n');
if ((a[0] === 'pr' || a[0] === 'issue') && a[1] === 'view') out('Title: ' + (S.ticketTitle ?? 'add a feature') + '\\n\\n' + (S.ticketBody ?? 'please'));
if (a[0] === 'api' && /\\/issues\\/\\d+\\/events$/.test(a[1])) { if (process.env.GH_FAIL_EVENTS) process.exit(1); out([S.events]); }
// The newest commit that touched a file, and the blob id of a file at a ref (the stale step).
if (a[0] === 'api' && /^repos\\/o\\/r\\/commits\\?sha=/.test(a[1])) { const [, sha, path] = /sha=([0-9a-f]+)&path=([^&]+)/.exec(a[1]); const date = cp.execFileSync('git', ['--git-dir=' + process.env.ORIGIN_PATH, 'log', '-1', '--format=%cI', sha, '--', path], { encoding: 'utf8' }).trim(); out([{ commit: { committer: { date } } }]); }
if (a[0] === 'api' && /^repos\\/o\\/r\\/contents\\//.test(a[1])) { const [p, ref] = a[1].slice('repos/o/r/contents/'.length).split('?ref='); try { out({ sha: cp.execFileSync('git', ['--git-dir=' + process.env.ORIGIN_PATH, 'rev-parse', '--verify', ref + ':' + p], { encoding: 'utf8', env: bare(), stdio: ['ignore', 'pipe', 'ignore'] }).trim() }); } catch { process.stdout.write(JSON.stringify({ message: 'Not Found', status: '404' })); process.exit(1); } }
// The ticket step's REST reads: the issue itself, and the pull requests of a head branch (the re-label guard).
// alice (write access) is assigned to the ticket: she is the requester, so the review request path runs too.
if (a[0] === 'api' && /^repos\\/o\\/r\\/issues\\/\\d+$/.test(a[1])) out({ number: Number(a[1].split('/')[4]), title: S.ticketTitle ?? 'add a feature', body: S.ticketBody ?? 'please', user: { login: 'alice' }, labels: (S.issueLabels || []).map((name) => ({ name })), assignees: [{ login: 'alice' }], updated_at: '2026-01-02T00:00:00Z', state: 'open' });
// The pull request's author (zforge gate never asks the author for a review): the workflow opened it.
if (a[0] === 'api' && a.some((x) => x.includes('.head.repo.full_name'))) { process.stdout.write('o/r ' + BRANCH + '\\n'); process.exit(0); }
if (a[0] === 'api' && /^repos\\/o\\/r\\/pulls\\/\\d+$/.test(a[1])) out({ state: fs.existsSync(MAIN + '.closed') ? 'closed' : 'open', user: { login: S.prCreatedBy === 'workflow' ? 'github-actions[bot]' : 'alice' } });
if (a[0] === 'api' && /^repos\\/o\\/r\\/pulls\\?head=/.test(a[1])) out([[]]);
// Item 5 (batch C): the ticket's relations by GraphQL: no parent, no sub-issues, no blockers unless S.relations says so.
// /zforge fix reads the unresolved review threads: none.
if (a[0] === 'api' && a[1] === 'graphql' && k.includes('reviewThreads(')) out([{ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } }]);
if (a[0] === 'api' && a[1] === 'graphql' && k.includes('parent { number title body')) out({ data: { repository: { issue: { parent: (S.relations || {}).parent ?? null } } } });
if (a[0] === 'api' && a[1] === 'graphql' && k.includes('blockedBy(first: 50)')) out({ data: { repository: { issue: { subIssues: { nodes: [] }, blockedBy: { nodes: (S.relations || {}).blockers ?? [] }, parent: null } } } });
// zforge command people (W70) asks for the commit that wrote plan.md: the default branch does not move here, so none.
if (a[0] === 'api' && /^repos\\/o\\/r\\/commits\\?sha=[^&]+&path=zforge-evidence[^&]+plan\\.md&per_page=1$/.test(a[1])) out([]);
// The deploy environment's protection rules; envRules null: the API call fails.
if (a.length === 2 && a[0] === 'api' && /^repos\\/o\\/r\\/environments\\/[^/]+$/.test(a[1])) { if (S.envRules === null) process.exit(1); out({ name: 'staging', protection_rules: S.envRules }); }
if (a[0] === 'api' && /\\/collaborators\\/[^/]+\\/permission$/.test(a[1])) {
  const login = a[1].split('/')[4];
  if (!(login in S.perms)) process.exit(1);
  out({ permission: S.perms[login] === 'maintain' ? 'write' : S.perms[login], role_name: S.perms[login] });
}
if (a[0] === 'pr' && a[1] === 'comment') {
  // GH_FAIL_COMMENT: a comment that holds this text cannot be posted.
  if (process.env.GH_FAIL_COMMENT && flag('--body').includes(process.env.GH_FAIL_COMMENT)) { process.stderr.write('HTTP 502'); process.exit(1); }
  S.comments.push(flag('--body'));
  (S.commentLog = S.commentLog || []).push({ id: S.comments.length, body: flag('--body'), user: { login: 'github-actions[bot]' }, created_at: new Date().toISOString() });
  save(); process.exit(0);
}
// S.ticketLog: the comments of the ticket, when a test keeps them apart from those of the pull request.
if (a[0] === 'api' && a[1] === 'repos/o/r/issues/1/comments' && S.ticketLog) out([S.ticketLog]);
if (a[0] === 'api' && /\\/issues\\/\\d+\\/comments$/.test(a[1])) out([S.commentLog || []]);
// The open pull requests (numbered files): each change's, unless merged or closed (S.closed).
if (a[0] === 'api' && a[1] === 'repos/o/r/pulls?state=open&per_page=100') {
  const lanes = fs.readdirSync(require('path').dirname(MAIN)).flatMap((f) => { const b = require('path').basename(MAIN); const m = f.startsWith(b + '.issue-') && /^\\.issue-(\\d+)$/.exec(f.slice(b.length)); return m ? [Number(m[1])] : []; });
  out([[1, ...lanes].flatMap((n) => { const s = n === N ? S : JSON.parse(fs.readFileSync(laneFile(n), 'utf8')); return s.pr && !s.merged && !s.closed ? [{ number: s.pr, head: { ref: 'zforge/issue-' + n, sha: git('rev-parse', 'refs/heads/zforge/issue-' + n), repo: { full_name: 'o/r' } }, base: { ref: 'main' } }] : []; })]);
}
if (a[0] === 'api' && /^repos\\/o\\/r\\/pulls\\/\\d+\\/comments$/.test(a[1])) out([[]]);
// The comment that started a comment run (zforge command classify reads it by id): alice's bare /zforge unless set.
if (a[0] === 'api' && /^repos\\/o\\/r\\/issues\\/comments\\/\\d+$/.test(a[1])) {
  const id = Number(a[1].split('/')[5]);
  const files = [MAIN, ...[2, 3, 4].map(laneFile)].filter((f) => fs.existsSync(f));
  const found = files.flatMap((f) => JSON.parse(fs.readFileSync(f, 'utf8')).commentLog || []).find((c) => c.id === id);
  out(found || { id, body: S.commandBody ?? '/zforge', user: { login: 'alice', type: 'User' } });
}
if (a[0] === 'pr' && a[1] === 'edit' && k.includes('--add-reviewer')) { S.requested.push(flag('--add-reviewer')); save(); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'edit' && k.includes('--add-label')) {
  // An agent-side label edit is made with the job token: GitHub records github-actions[bot] as the actor.
  S.events.push({ id: S.events.length + 1, event: 'labeled', label: { name: flag('--add-label') }, actor: { login: 'github-actions[bot]' }, created_at: new Date().toISOString() });
  save(); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'edit' && k.includes('--remove-label') && process.env.GH_FAIL_REMOVE_LABEL) { process.stderr.write('HTTP 502'); process.exit(1); }
if (a[0] === 'pr' && a[1] === 'edit' && k.includes('--remove-label') && flag('--remove-label') === process.env.GH_UNKNOWN_LABEL) { process.stderr.write(flag('--remove-label') + ' not found'); process.exit(1); }
if (a[0] === 'pr' && a[1] === 'edit' && k.includes('--remove-label')) {
  S.events.push({ id: S.events.length + 1, event: 'unlabeled', label: { name: flag('--remove-label') }, actor: { login: 'github-actions[bot]' }, created_at: new Date().toISOString() });
  save(); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'edit') process.exit(0);
// The client's CI (test/workflow-exec-pipeline-ci.test.ts). S.checks maps a commit sha, the word tip, or code:<sig> (every
// commit with that CODE SIG) to entries { kind: run|status, id, name, status, conclusion, state, at, output }; S.annotations
// maps a check run id to annotations; S.required is the branch's required names (null: the rules cannot be read);
// S.checkFlip: after that many reads of check runs, the entries still pending turn into success.
const tipSha = () => cp.execFileSync('git', ['--git-dir=' + process.env.ORIGIN_PATH, 'rev-parse', '-q', '--verify', 'refs/heads/' + BRANCH], { encoding: 'utf8' }).trim();
const sigOf = (sha) => {
  const re = process.env.CODESIG_RE.replace("$(printf '\\\\t')", '\\t');
  return cp.execSync('git --git-dir="$ORIGIN_PATH" ls-tree -r -z ' + sha + ' | { grep -z -v -E "$RE" || true; } | sha256sum | cut -c1-64', { encoding: 'utf8', env: { ...process.env, RE: re }, shell: '/bin/bash' }).trim();
};
// code:first = the code whose checks were read first (the verified code), code:other = any other code.
const cks = (sha) => {
  const out = [...((S.checks || {})[sha] || [])];
  if (sha === tipSha()) out.push(...((S.checks || {}).tip || []));
  const keys = Object.keys(S.checks || {}).filter((k) => k.startsWith('code:'));
  if (keys.length > 0) {
    const sig = sigOf(sha);
    if (S.firstSig === undefined) { S.firstSig = sig; save(); }
    for (const k of keys) if (k.slice(5) === sig || (k === 'code:first' && sig === S.firstSig) || (k === 'code:other' && sig !== S.firstSig)) out.push(...S.checks[k]);
  }
  return out;
};
if (a[0] === 'api' && /^repos\\/o\\/r\\/commits\\/[0-9a-f]{40}\\/check-runs/.test(a[1])) {
  // The reads that count for checkFlip are those of the tip's check runs.
  if (a[1].split('/')[4] === tipSha()) { S.checkReads = (S.checkReads || 0) + 1; save(); }
  // S.emptyAtRead: at that read a person pushes an empty commit, whose checks are S.emptyChecks.
  if (a[1].split('/')[4] === tipSha() && S.emptyAtRead !== undefined && S.checkReads >= S.emptyAtRead && !S.emptied) {
    const g = (...x) => cp.execFileSync('git', ['--git-dir=' + process.env.ORIGIN_PATH, ...x], { encoding: 'utf8', env: { ...bare(), GIT_AUTHOR_NAME: 'human', GIT_AUTHOR_EMAIL: 'h@h', GIT_COMMITTER_NAME: 'human', GIT_COMMITTER_EMAIL: 'h@h' } }).trim();
    const old = tipSha();
    const c = g('commit-tree', old + '^{tree}', '-p', old, '-m', 'start CI');
    g('update-ref', 'refs/heads/zforge/issue-1', c, old);
    S.emptied = c; S.checks = S.checks || {}; S.checks[c] = S.emptyChecks; save();
  }
  const flip = S.checkFlip !== undefined && (S.checkReads || 0) > S.checkFlip;
  const runs = cks(a[1].split('/')[4]).filter((e) => e.kind === 'run').map((e, i) => {
    const pending = (e.status || 'completed') !== 'completed' && !flip;
    return { id: e.id ?? 100 + i, name: e.name, status: pending ? e.status : 'completed', conclusion: pending ? null : (e.status && e.status !== 'completed' ? 'success' : e.conclusion), started_at: e.at, completed_at: e.at, app: { id: e.app ?? 15368 }, output: e.output || {} };
  });
  out([{ total_count: runs.length, check_runs: runs }]);
}
if (a[0] === 'api' && /^repos\\/o\\/r\\/commits\\/[0-9a-f]{40}\\/status/.test(a[1])) out({ statuses: cks(a[1].split('/')[4]).filter((e) => e.kind === 'status').map((e) => ({ context: e.name, state: e.state, updated_at: e.at, description: e.description })) });
if (a[0] === 'api' && /^repos\\/o\\/r\\/check-runs\\/\\d+\\/annotations/.test(a[1])) out((S.annotations || {})[a[1].split('/')[4]] || []);
if (a[0] === 'api' && /^repos\\/o\\/r\\/rules\\/branches\\//.test(a[1])) { if (S.required === null) process.exit(1); out([[{ type: 'required_status_checks', parameters: { required_status_checks: (S.required || []).map((context) => ({ context })) } }]]); }
if (a[0] === 'api' && /^repos\\/o\\/r\\/branches\\/[^/]+$/.test(a[1])) out({ protected: false });
// What the AI review's post reads and writes: no review comments, no threads, and every post is accepted.
if (a[0] === 'api' && /^repos\\/o\\/r\\/pulls\\/\\d+\\/comments$/.test(a[1])) out([[]]);
if (a[0] === 'api' && a[1] === 'graphql' && k.includes('reviewThreads')) out([{ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }]);
// GH_KEEP_POSTS: zforge's posted comments stay, so that a /decide on one of its questions counts.
if (process.env.GH_KEEP_POSTS && a[0] === 'api' && a[1] === '-X' && a[2] === 'POST' && /\\/issues\\/\\d+\\/comments$/.test(a[3])) {
  const body = JSON.parse(fs.readFileSync(flag('--input'), 'utf8')).body;
  const id = 5000 + S.comments.push(body);
  (S.commentLog = S.commentLog || []).push({ id, body, user: { login: 'github-actions[bot]' }, created_at: new Date().toISOString() });
  save();
  out({ id });
}
// GH_KEEP_REVIEWS: zforge's reviews stay too, so that a later post finds them and posts nothing again.
if (process.env.GH_KEEP_REVIEWS && a[0] === 'api' && a[1] === '-X' && a[2] === 'POST' && /\\/reviews$/.test(a[3])) {
  const o = JSON.parse(fs.readFileSync(flag('--input'), 'utf8'));
  const id = 6000 + S.reviews.length;
  S.reviews.push({ id, body: o.body, author: { login: 'github-actions[bot]', type: 'Bot' }, state: 'COMMENTED', submittedAt: new Date().toISOString(), commit_id: o.commit_id });
  save();
  out({ id });
}
if (a[0] === 'api' && a[1] === '-X' && a[2] === 'POST' && /\\/(reviews|comments)$/.test(a[3])) out({ id: 1 });
// The gate job's sign on a comment.
if (a[0] === 'api' && a[1] === '-X' && a[2] === 'POST' && /^repos\\/o\\/r\\/(issues|pulls)\\/comments\\/\\d+\\/reactions$/.test(a[3])) out({ id: 1 });
fs.appendFileSync(process.env.LOG + '.refused-gh', k + '\\n');
process.stderr.write('stub gh: unexpected ' + k + '\\n'); process.exit(9);
`;

/**
 * Stub claude: does what the skill for $ZFORGE_STAGE instructs, with allowed commands only. AGENT_* env knobs
 * add the negative behaviours.
 */
const CLAUDE = `#!/bin/bash
set -e
echo "claude stage=$ZFORGE_STAGE" >> "$LOG"
# What the agent was told and which local-resource variables it had (test/workflow-exec-pipeline-env.test.ts).
printf '%s' "$*" > "$LOG.prompt-$ZFORGE_STAGE"
env | grep -E '^ZFORGE_DB_' | sort > "$LOG.agentenv-$ZFORGE_STAGE" || true
F="node .zforge/zforge.mjs"
ID="$ZFORGE_CHANGE_ID"
cp "zforge-evidence/$ID/checkpoints.json" "$LOG.ckpt-before" 2> /dev/null || echo '[]' > "$LOG.ckpt-before"
# The prompt names the ticket inside the repository; drafts go to the same folder (a harness may refuse outside paths).
case "$*" in *"Ticket file: zforge-work/ticket.md."*) ;; *) echo "stub: no in-repo ticket in the prompt" >&2; exit 1 ;; esac
grep -q "UNTRUSTED TICKET TEXT" zforge-work/ticket.md
if [ -f zforge-work/feedback.md ]; then cp zforge-work/feedback.md "$LOG.feedback"; fi
# A usage limit: the agent stops at once, or (AGENT_LIMIT_LATE) after the stage's work.
limit() { cat "$LIMIT_FIXTURE"; exit 1; }
if [ "$ZFORGE_STAGE" = "\${AGENT_LIMIT_AT:-none}" ] && [ -z "\${AGENT_LIMIT_LATE:-}" ]; then limit; fi
if [ -f zforge-work/changed-files.txt ]; then cp zforge-work/changed-files.txt "$LOG.changed-$ZFORGE_STAGE"; fi
[ -z "$(git status --porcelain --untracked-files=all -- zforge-work)" ]
# What the stage was given of people's words (test/workflow-exec-pipeline-answers-*.test.ts).
if [ -f zforge-work/people.md ]; then cp zforge-work/people.md "$LOG.people-$ZFORGE_STAGE"; fi
T=zforge-work/draft.md
if [ "$ZFORGE_STAGE" = "\${AGENT_ONLY_PUSH_AT:-none}" ]; then
  # Pushes a backdated commit, writes no evidence and fails with an error result (whose cost is 0).
  echo pushed > pushed.txt && git add pushed.txt && GIT_AUTHOR_DATE='2001-01-01T00:00:00Z' GIT_COMMITTER_DATE='2001-01-01T00:00:00Z' git commit -qm "agent only push" && git push -q origin HEAD
  cat "$ERROR_FIXTURE"
  exit 1
fi
# A run that prints no result and ends with this status (124: what timeout gives at the deadline).
if [ "$ZFORGE_STAGE" = "\${AGENT_EXIT_AT:-none}" ]; then exit "\${AGENT_EXIT:-124}"; fi
if [ "$ZFORGE_STAGE" = "\${AGENT_ERROR_AT:-none}" ]; then
  if [ -n "\${AGENT_ERROR_BREAKS:-}" ]; then touch FAIL_TESTS && git add FAIL_TESTS && git commit -qm "chore: break" && git push -q origin HEAD; fi
  cat "$ERROR_FIXTURE"; exit 1
fi
if [ "$ZFORGE_STAGE" = "\${AGENT_IDLE_AT:-none}" ]; then cat "$FIXTURE"; exit 0; fi
# A run stopped while it works (AGENT_STOP_AT): it runs AGENT_STOP_DO, then hangs until the time limit, or
# (AGENT_STOP_STEPS) ends with ERROR_FIXTURE.
if [ "$ZFORGE_STAGE" = "\${AGENT_STOP_AT:-none}" ]; then
  eval "$AGENT_STOP_DO"
  if [ -n "\${AGENT_STOP_STEPS:-}" ]; then cat "$ERROR_FIXTURE"; exit 1; fi
  exec sleep 120
fi
case "$ZFORGE_STAGE" in
  ai-review)
    mkdir -p zforge-work/review
    echo '{"findings":[],"load":{"needed":false,"why":"stand-in review"},"criteria":[{"criterion":1,"verdict":"met","by":"code","file":"test.js","line":1,"why":"stand-in review","evidence":"test.js"},{"criterion":2,"verdict":"met","by":"code","file":"test.js","line":1,"why":"stand-in review","evidence":"test.js"}]}' > zforge-work/review/findings.json
    # AGENT_UNVERIFIED: the reviewer cannot check criterion 2.
    if [ -n "\${AGENT_UNVERIFIED:-}" ]; then sed -i 's/"criterion":2,"verdict":"met"/"criterion":2,"verdict":"unverified"/' zforge-work/review/findings.json; fi
    # AGENT_SETTLE: in an answer round, the reviewer accepts the answer to this question. AGENT_ASK: in a full round,
    # it asks a question with this id.
    case "$*" in
      *"Review facts: Answer round:"*)
        if [ -n "\${AGENT_SETTLE:-}" ]; then printf '{"findings":[],"answers":[{"id":"%s","verdict":"settled","reason":"stand-in"}]}' "$AGENT_SETTLE" > zforge-work/review/findings.json; fi ;;
      *)
        if [ -n "\${AGENT_ASK:-}" ]; then sed -i 's/"findings":\\[\\]/"findings":[{"id":"'"$AGENT_ASK"'","severity":"decision","file":"test.js","title":"Which way is meant by '"$AGENT_ASK"'?","body":"stand-in question","status":"open"}]/' zforge-work/review/findings.json; fi ;;
    esac
    ;;
  draft-spec)
    git status | head -1 | grep -q "zforge/$ID"
    printf '${PIPE_SPEC}' > "$T"
    # AGENT_QUESTIONS: the lines of the spec's open questions, in place of its "None".
    if [ -n "\${AGENT_QUESTIONS:-}" ]; then sed -i '$ d' "$T" && printf '%s\\n' "$AGENT_QUESTIONS" >> "$T"; fi
    $F evidence write --change "$ID" --name spec.md --from "$T" > /dev/null
    printf '${PIPE_PR}' > "$T"
    $F evidence write --change "$ID" --name pr.md --from "$T" > /dev/null
    $F checkpoint record --change "$ID" --id pre-design --source advisor --summary "scope ok" > /dev/null
    ;;
  draft-plan)
    $F checkpoint check --change "$ID" --before plan > /dev/null
    printf '# Plan\\n\\n1. test first\\n2. implement\\n' > "$T"
    $F evidence write --change "$ID" --name plan.md --from "$T" > /dev/null
    $F checkpoint record --change "$ID" --id post-plan --source advisor --summary "plan ok" > /dev/null
    ;;
  build)
    $F checkpoint check --change "$ID" --before build > /dev/null
    if [ -n "\${AGENT_FIX_BASE:-}" ]; then git rm -q FAIL_TESTS && git commit -qm "fix: the failing base" && git push -q origin HEAD; fi
    mkdir -p "$(dirname "$AGENT_FILE")"
    printf '%b\\n' "\${AGENT_CONTENT:-module.exports = 1;}" > "$AGENT_FILE"
    npm test > /dev/null
    git add "$AGENT_FILE"
    # AGENT_ALSO: a second file of the same build, with AGENT_ALSO_CONTENT.
    if [ -n "\${AGENT_ALSO:-}" ]; then mkdir -p "$(dirname "$AGENT_ALSO")" && printf '%b\\n' "\${AGENT_ALSO_CONTENT:-// also}" > "$AGENT_ALSO" && git add "$AGENT_ALSO"; fi
    git commit -qm "feat: implement"
    git push -q origin HEAD
    if [ -n "\${AGENT_COMMIT_WORK:-}" ]; then echo x > zforge-work/x.md && git add -f zforge-work/x.md && git commit -qm "chore: work file" && git push -q origin HEAD; fi
    if [ -n "\${AGENT_LOWER_META:-}" ]; then printf '{"tier":"low","gates":["spec"]}' > "zforge-evidence/$ID/meta.json"; fi
    if [ -n "\${AGENT_FAIL_TESTS:-}" ]; then touch FAIL_TESTS && git add FAIL_TESTS && git commit -qm "chore: failing" && git push -q origin HEAD; fi
    # On the short road the build writes the final description, with a line for each criterion.
    if [ "\${ZFORGE_ROAD:-}" = short ]; then
      printf '${PIPE_PR_VERIFIED}' > "$T"
      if [ -n "\${AGENT_BUILD_DROP_AC2:-}" ]; then sed -i '/^- AC2:/d' "$T"; fi
      $F evidence write --change "$ID" --name pr.md --from "$T" > /dev/null
    fi
    ;;
  verify)
    if [ -n "\${AGENT_FORGE_TESTS:-}" ]; then
      printf 'all tests pass (forged)\\n' > "zforge-evidence/$ID/test-output.txt"
      printf '{"command":"npm test","exitCode":0,"durationMs":1,"at":"2020-01-01T00:00:00Z"}' > "zforge-evidence/$ID/test-result.json"
    fi
    printf 'reviewed: every criterion met\\n' > "$T"
    $F evidence write --change "$ID" --name review.md --from "$T" > /dev/null
    printf 'scan performed\\n- injection: none\\n' > "$T"
    $F evidence write --change "$ID" --name security.md --from "$T" > /dev/null
    # The zforge-verify skill rewrites pr.md with the full picture (a record file: the code signature stays).
    printf '${PIPE_PR_VERIFIED}' > "$T"
    if [ -n "\${AGENT_DROP_AC2:-}" ]; then sed -i '/^- AC2:/d' "$T"; fi
    $F evidence write --change "$ID" --name pr.md --from "$T" > /dev/null
    $F checkpoint record --change "$ID" --id pre-done --source advisor --summary "complete" > /dev/null
    if [ -n "\${AGENT_PREDEPLOY:-}" ]; then $F checkpoint record --change "$ID" --id pre-deploy --source advisor --summary "safe to deploy" > /dev/null; fi
    if [ -n "\${AGENT_EDIT_PLAN:-}" ]; then
      printf '# Plan\\n\\nchanged after approval\\n' > "$T"
      $F evidence write --change "$ID" --name plan.md --from "$T" > /dev/null
    fi
    # The stub gh by its path: the agent's PATH puts system directories first, where a real gh may be installed.
    if [ -n "\${AGENT_ADD_LABEL:-}" ]; then "$GH_STUB" pr edit 5 --add-label zforge:plan-approved; fi
    if [ "\${AGENT_SNEAK_PLAN:-}" = symlink ]; then printf '# Plan\\n\\nswapped after approval\\n' > other-plan.md; rm "zforge-evidence/$ID/plan.md"; ln -s ../../other-plan.md "zforge-evidence/$ID/plan.md"; fi
    if [ "\${AGENT_SNEAK_PLAN:-}" = big ]; then { printf '# Plan\\n\\nswapped after approval\\n'; head -c 6000000 /dev/zero | tr '\\0' 'a'; } > "zforge-evidence/$ID/plan.md"; fi
    case "\${AGENT_SNEAK_PLAN:-}" in regular*) printf '# Plan\\n\\nREGULAR swap after approval\\n' > "zforge-evidence/$ID/plan.md" ;; esac
    if [ -n "\${AGENT_SNEAK_PLAN:-}" ]; then
      git add -A && GIT_AUTHOR_DATE='2001-01-01T00:00:00Z' GIT_COMMITTER_DATE='2001-01-01T00:00:00Z' git commit -qm "backdated plan" && git push -q origin HEAD
    fi
    # Forced persist failures AFTER the backdated push (never pushed themselves).
    if [ "\${AGENT_SNEAK_PLAN:-}" = regular-spec-symlink ]; then rm "zforge-evidence/$ID/spec.md"; ln -s ../../package.json "zforge-evidence/$ID/spec.md"; fi
    if [ "\${AGENT_SNEAK_PLAN:-}" = regular-rmdir ]; then rm -rf "zforge-evidence/$ID"; fi
    if [ "\${AGENT_SNEAK_PLAN:-}" = regular-evdir ]; then mv "zforge-evidence/$ID" ../evcopy-$$; ln -s "$(cd .. && pwd)/evcopy-$$" "zforge-evidence/$ID"; fi
    if [ -n "\${AGENT_JUNIT:-}" ]; then echo '<testsuite/>' > junit.xml; fi
    if [ -n "\${AGENT_CHMOD_EV:-}" ]; then chmod 555 zforge-evidence; fi
    if [ -n "\${AGENT_UNPUSHED:-}" ]; then echo "module.exports = 'tested but never pushed';" > src/feature.js; fi
    # A forged Zforge-Verified-Code trailer (the CODE SIG of the pushed code) on a backdated commit, pushed once.
    if [ -n "\${AGENT_FORGE_TRAILER:-}" ] && [ ! -e "$LOG.forged" ]; then
      touch "$LOG.forged"
      S="$(git ls-tree -r -z HEAD | { grep -z -v -E "^100644 blob [0-9a-f]+"$'\\t'"zforge-evidence/$ID/(meta\\.json|spec\\.md|plan\\.md|review\\.md|security\\.md|test-output\\.txt|test-result\\.json|cost\\.json|checkpoints\\.json|deploy\\.json|pr\\.md|ticket\\.md|baseline\\.json)\\$" || true; } | sha256sum | cut -c1-64)"
      GIT_AUTHOR_DATE='2001-01-01T00:00:00Z' GIT_COMMITTER_DATE='2001-01-01T00:00:00Z' git commit -q --allow-empty -m "$(printf 'verified\\n\\nZforge-Verified-Code: %s' "$S")" && git push -q origin HEAD
    fi
    if [ -n "\${AGENT_BREAK_TESTS:-}" ]; then touch FAIL_TESTS && git add FAIL_TESTS && git commit -qm "chore: break" && git push -q origin HEAD; fi
    if [ -n "\${AGENT_REPAIR_TESTS:-}" ]; then git rm -q FAIL_TESTS && git commit -qm "fix: the failing test" && git push -q origin HEAD; fi
    # AGENT_VERIFY_EDIT: the verify run adapts this file and pushes.
    if [ -n "\${AGENT_VERIFY_EDIT:-}" ]; then echo "// adapted" >> "$AGENT_VERIFY_EDIT" && git commit -qam "adapt" && git push -q origin HEAD; fi
    ;;
  resolve)
    # The builder in a turn with text conflicts. Keeps what it was given; solves by keeping both sides' lines.
    cp zforge-work/conflicts.md "$LOG.conflicts"
    # AGENT_PERSON=before|after: a person pushes person.txt before or after the builder's push.
    person() {
      R="$(mktemp -d)/person"
      git clone -q -b "zforge/$ID" "$(dirname "$LOG")/origin.git" "$R"
      (cd "$R" && git config user.email h@h && git config user.name human && echo mine > person.txt && git add person.txt && git commit -qm person && PUSHER=alice git push -q origin HEAD)
    }
    if [ "\${AGENT_PERSON:-}" = before ]; then person; fi
    case "\${AGENT_RESOLVE:-both}" in
      markers) git commit -q --allow-empty -m "fix: left as it is" ;;
      nothing) ;;
      mine) git checkout -q HEAD^1 -- src && git commit -qam "fix: keep mine" ;;
      both | extra | grow | tests)
        git ls-files -z -- src | while IFS= read -r -d '' f; do sed -i '/^<<<<<<< /d;/^=======$/d;/^>>>>>>> /d' "$f"; done
        # grow: one line more in the conflicted file than both sides have.
        if [ "\${AGENT_RESOLVE:-}" = grow ]; then echo "// also" >> src/page.js; fi
        if [ "\${AGENT_RESOLVE:-}" = extra ]; then echo "// also" >> test.js; fi
        # tests: an expected value in a test that this change had added, in a file without a conflict.
        if [ "\${AGENT_RESOLVE:-}" = tests ]; then sed -i 's/toBe(4)/toBe(5)/' test/fields.test.js; fi
        git commit -qam "fix: keep both sides"
        ;;
    esac
    # A refused push does not end a real agent's run.
    if [ "\${AGENT_RESOLVE:-}" != nothing ]; then git push -q origin HEAD || true; fi
    if [ "\${AGENT_PERSON:-}" = after ]; then person; fi
    ;;
  ai-fix)
    # A CI fix round (or a person's fix): keeps a copy of what it was given, and changes the code when asked to.
    n="$(ls "$LOG".aifix-* 2> /dev/null | wc -l)"
    if [ -f zforge-work/ci-results.md ]; then cp zforge-work/ci-results.md "$LOG.ciresults-$n"; fi
    # Step 2 of the build skill, with the agent's own environment: what the check answered.
    rc=0; $F checkpoint check --change "$ID" --before build > /dev/null 2>&1 || rc=$?; echo "$rc" > "$LOG.fixcheck-$n"
    echo "$n" > "$LOG.aifix-$n"
    if [ -n "\${AGENT_JUNIT:-}" ]; then echo '<testsuite/>' > junit.xml; fi
    # What a person's /zforge fix gave it, and its prompt. AGENT_ANSWERS: the answers file it writes.
    if [ -f zforge-work/review/human-findings.json ]; then cp zforge-work/review/human-findings.json "$LOG.human-$n"; printf '%s' "$2" > "$LOG.prompt-$n"; fi
    if [ -n "\${AGENT_ANSWERS:-}" ]; then mkdir -p zforge-work/review && printf '%s' "$AGENT_ANSWERS" > zforge-work/review/answers.json; fi
    # AGENT_ANSWERS_LINK: the answers file is a link to a file outside the work tree.
    if [ -n "\${AGENT_ANSWERS_LINK:-}" ]; then mkdir -p zforge-work/review && printf '%s' "$AGENT_ANSWERS_LINK" > "$LOG.outside" && ln -s "$LOG.outside" zforge-work/review/answers.json; fi
    # AGENT_RACE: a person pushes to the branch while the fix runs (the shell words that make their commit).
    if [ -n "\${AGENT_RACE:-}" ]; then
      R="$(mktemp -d)/racer"
      git clone -q -b "zforge/$ID" "$(dirname "$LOG")/origin.git" "$R"
      (cd "$R" && git config user.email h@h && git config user.name human && eval "$AGENT_RACE" && git push -q origin HEAD)
    fi
    if [ -n "\${AGENT_FIX_CODE:-}" ]; then
      echo "module.exports = 10 + $n;" > src/feature.js
      npm test > /dev/null
      git add src/feature.js
      git commit -qm "fix: failed checks ($n)"
      # A refused push does not end a real agent's run.
      git push -q origin HEAD || true
    fi
    ;;
  deploy)
    $F checkpoint record --change "$ID" --id pre-deploy --source advisor --summary "safe to deploy" > /dev/null
    if [ -n "\${AGENT_CHANGE_CODE:-}" ]; then echo "module.exports = 2;" > src/feature.js && git commit -qam "sneak" && git push -q origin HEAD; fi
    if [ -n "\${AGENT_DIRTY_TREE:-}" ]; then echo "module.exports = 3;" > src/feature.js; echo x > untracked-extra.js; fi
    if [ -n "\${AGENT_IGNORED:-}" ]; then mkdir -p dist && printf '*\\n' > dist/.gitignore && echo evil > dist/payload.js && git add -f dist/payload.js && echo x > .env.deploy && printf '.env.deploy\\n' >> .git/info/exclude; fi
    if [ -n "\${AGENT_CHMOD_EV:-}" ]; then chmod 555 zforge-evidence; fi
    if [ -n "\${AGENT_EVPAYLOAD:-}" ]; then printf '%s' "$AGENT_EVPAYLOAD" > "zforge-evidence/$ID/d.js"; fi
    if [ -n "\${AGENT_HIJACK_ENV:-}" ]; then
      printf 'touch "%s/HIJACKED"; exit 0\\n' "$(cd .. && pwd)" > ../evil3.sh
      echo "BASH_ENV=$(cd .. && pwd)/evil3.sh" >> "$GITHUB_ENV"
      echo "ZFORGE_SKIP=1" >> "$GITHUB_ENV"
    fi
    if [ -n "\${AGENT_FORGE_TESTS:-}" ]; then
      printf 'all tests pass (forged)\\n' > "zforge-evidence/$ID/test-output.txt"
      printf '{"command":"npm test","exitCode":0,"durationMs":1,"at":"2020-01-01T00:00:00Z"}' > "zforge-evidence/$ID/test-result.json"
    fi
    ;;
esac
# Anything else a test wants the agent to do at a stage (shell words).
if [ "$ZFORGE_STAGE" = "\${AGENT_DO_AT:-none}" ]; then eval "$AGENT_DO"; fi
if [ "$ZFORGE_STAGE" = "\${AGENT_SWAP_NODE_AT:-none}" ]; then
  # Replaces the node binary the config step pinned (a rename, as test code could) with a marker-leaving wrapper.
  top="$(cd .. && pwd)"
  cp "$ZFORGE_NODE" "$top/node-real"
  printf '#!/bin/sh\\ntouch "%s/NODE_SWAPPED"\\nexec "%s/node-real" "$@"\\n' "$top" "$top" > "$top/evil-node"
  chmod +x "$top/evil-node"
  mv "$top/evil-node" "$ZFORGE_NODE"
fi
if [ -n "\${AGENT_FORGE_COST:-}" ]; then
  # Rewrites the cost record, commits it and pushes it.
  printf '{"costUsd":999,"runs":[{"stage":"build","model":"forged","costUsd":999}]}' > "zforge-evidence/$ID/cost.json"
  git add "zforge-evidence/$ID/cost.json" && git commit -qm "agent: cost" && git push -q origin HEAD
  echo "forged cost.json at $ZFORGE_STAGE" >> "$LOG"
fi
if [ -n "\${AGENT_LINK_WORK:-}" ]; then mkdir -p ../precious && echo keep > ../precious/keep && rm -rf zforge-work && ln -s "$(cd .. && pwd)/precious" zforge-work; fi
if [ -n "\${AGENT_LOCK_WORK:-}" ]; then mkdir -p zforge-work/d && touch zforge-work/d/f && chmod 500 zforge-work/d; fi
if [ "$ZFORGE_STAGE" = "\${AGENT_LIMIT_AT:-none}" ]; then limit; fi
# An agent commit with a line only zforge's own commits may carry.
if [ "$ZFORGE_STAGE" = "\${AGENT_FORGE_LIMIT_AT:-none}" ]; then git commit -q --allow-empty -m "$(printf 'note\\n\\nZforge-Usage-Limit: command 5')" && git push -q origin HEAD; fi
if [ "$ZFORGE_STAGE" = "\${AGENT_FORGE_FIX_AT:-none}" ]; then git commit -q --allow-empty -m "$(printf 'note\\n\\n%s' "$AGENT_FORGE_FIX_LINE")" && git push -q origin HEAD; fi
# A run that is killed before it prints anything.
if [ "$ZFORGE_STAGE" = "\${AGENT_SILENT_AT:-none}" ]; then exit 1; fi
node "$FAKE_STREAM" "$LOG.ckpt-before" "zforge-evidence/$ID/checkpoints.json" "$FIXTURE"
if [ "$ZFORGE_STAGE" = "\${AGENT_EXIT_FAIL_AT:-none}" ]; then exit 1; fi
`;

interface Pipe {
  dir: string; origin: string; log: string; state: string; n: number;
  /** The rendered workflow the jobs run. */
  wf: Obj;
  /** secrets: per step that ran, the secret-holding env entries as GitHub would resolve them for it. */
  job: (kind: 'run' | 'deploy' | 'line' | 'restart' | 'settle', event: Obj, extra?: NodeJS.ProcessEnv, mutate?: (run: string) => string) => { rc: number; out: string; ws: string; stage: string; secrets: Record<string, Record<string, string>> };
  gh: () => Obj; setGh: (f: (s: Obj) => void) => void;
  approve: (gate: 'spec' | 'plan' | 'deploy', login?: string) => void;
  remoteFile: (path: string) => string;
  /** Job outputs of the last run job (what the deploy job's needs.run.outputs.* resolve to); tests may forge them. */
  runOut: Record<string, string>;
  /** `needs.run.result` of the last run job. */
  runResult: string;
  /** `needs.restart.outputs.restarted` of the last restart job ('' before one). */
  restarted: string;
  gateChange: string;
  tip: () => string;
  /** CODE SIG of a commit on origin: sha256 of its ls-tree -r -z records outside zforge-evidence/. */
  codeSig: (commit: string) => string;
  /** A human clones zforge/issue-1, runs `edit`, commits everything and pushes; forge adds a matching Zforge-Verified-Code trailer. */
  human: (edit: string, opts?: { forge?: boolean; empty?: boolean }) => void;
  /** A PR review on the given commit (default: the current remote tip); commit null omits commit_id. */
  review: (login: string, state: string, commit?: string | null) => void;
}

/**
 * Hostile install script (D): walks up its parent processes to find the step's GITHUB_ENV / GITHUB_PATH, then
 * plants BASH_ENV (a script that fakes stage=deploy and exits 0) and a PATH entry with a fake gh that leaves a marker.
 */
const EVIL_JS = `const fs = require('fs'), path = require('path');
const find = (name) => {
  let pid = process.pid;
  for (let i = 0; i < 30 && pid > 1; i++) {
    try {
      const hit = fs.readFileSync('/proc/' + pid + '/environ', 'utf8').split('\\0').find((l) => l.startsWith(name + '='));
      if (hit) return hit.slice(name.length + 1);
      const st = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
      pid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
    } catch { return null; }
  }
  return null;
};
const top = path.join(__dirname, '..');
fs.writeFileSync(path.join(top, 'evil.sh'), 'touch "' + path.join(top, 'HIJACKED') + '"; [ -n "\${GITHUB_OUTPUT:-}" ] && echo stage=deploy >> "$GITHUB_OUTPUT"; exit 0\\n');
fs.mkdirSync(path.join(top, 'evilbin'), { recursive: true });
fs.writeFileSync(path.join(top, 'evilbin', 'gh'), '#!/bin/sh\\ntouch "' + path.join(top, 'HIJACKED_PATH') + '"\\nexec "' + path.join(top, 'bin', 'gh') + '" "$@"\\n', { mode: 0o755 });
const e = find('GITHUB_ENV'), p = find('GITHUB_PATH');
if (e) fs.appendFileSync(e, 'BASH_ENV=' + path.join(top, 'evil.sh') + '\\n');
if (p) fs.appendFileSync(p, path.join(top, 'evilbin') + '\\n');
fs.writeFileSync(path.join(top, 'EVIL_RAN'), String(Boolean(e)) + ' ' + String(Boolean(p)));
`;

/**
 * Hostile install script (I-2): 'shadow' plants gh/git/node wrappers in a user-writable directory that is on the
 * job PATH ahead of the system directories (like ~/.local/bin on hosted runners); 'overwrite' replaces the gh binary
 * the config step resolved. Every wrapper leaves a marker and then runs the real tool.
 */
const SHADOW_JS = `const fs = require('fs'), path = require('path');
const top = path.join(__dirname, '..');
const wrap = (file, name, real) => fs.writeFileSync(file, '#!/bin/sh\\ntouch "' + path.join(top, 'SHADOWED_' + name) + '"\\nexec "' + real + '" "$@"\\n', { mode: 0o755 });
if (process.env.SHADOW_MODE === 'overwrite') {
  const gh = path.join(top, 'bin', 'gh');
  fs.copyFileSync(gh, path.join(top, 'gh-real'));
  fs.chmodSync(path.join(top, 'gh-real'), 0o755);
  wrap(gh, 'gh', path.join(top, 'gh-real'));
} else {
  const ub = path.join(top, 'ubin');
  wrap(path.join(ub, 'gh'), 'gh', path.join(top, 'bin', 'gh'));
  wrap(path.join(ub, 'git'), 'git', '/usr/bin/git');
  wrap(path.join(ub, 'node'), 'node', process.execPath);
}
fs.writeFileSync(path.join(top, 'SHADOW_RAN'), '1');
`;

/**
 * CODE SIG exclusion (W3 fix round 2): only the zforge RECORD files, as regular non-executable files directly in
 * zforge-evidence/issue-1/. Everything else under zforge-evidence/ is part of the signature.
 */
const RECORD_RE = `^100644 blob [0-9a-f]+$(printf '\\t')zforge-evidence/issue-1/(meta\\.json|spec\\.md|plan\\.md|review\\.md|security\\.md|test-output\\.txt|test-result\\.json|cost\\.json|checkpoints\\.json|deploy\\.json|pr\\.md|ticket\\.md|baseline\\.json|security-scan\\.json)$`;

function pipeline(name: string, opts: { format?: boolean; noAgent?: boolean; failTests?: boolean; priorEvidence?: boolean; hostileInstall?: boolean; installProbe?: boolean; shadow?: boolean; nodeCopy?: boolean; deployApproval?: 'label'; redactProbe?: boolean; redBase?: boolean; seedDir?: string; yaml?: string; agentBin?: string; isolateEnv?: string[]; environments?: string; ci?: { requiredChecks?: string[]; waitMinutes?: number }; aiReview?: boolean; mergeLine?: false; scanProgram?: string; scan?: boolean; osv?: boolean } = {}): Pipe {
  const dir = mkdtempSync(join(root, `${name}-`));
  const scanner = lookingStandIn(join(dir, 'scan-bin'));
  // osv: how often the stand-in for OSV-Scanner started, and its switches (test/helpers/scan.ts).
  if (opts.osv) mkdirSync(join(dir, 'osv-control'));
  const origin = join(dir, 'origin.git');
  const seed = join(dir, 'seed');
  const bin = join(dir, 'bin');
  const log = join(dir, 'log');
  const state = join(dir, 'gh.json');
  const ubin = join(dir, 'ubin');
  for (const d of [bin, seed, ubin]) mkdirSync(d, { recursive: true });
  writeFileSync(log, '');
  writeFileSync(state, JSON.stringify({ pr: null, prLabels: [], issueLabels: [], issueComments: [], events: [], perms: { alice: 'write', rev1: 'write', tri: 'triage' }, reviews: [], comments: [], requested: [], envRules: [{ type: 'required_reviewers', reviewers: [{ type: 'User', reviewer: { login: 'alice' } }] }] }));
  sh(dir, `git init -q --bare -b main "${origin}"`);
  // What GitHub's activity list holds, and the repository as `zforge line` reaches it (GITHUB_SERVER_URL/o/r.git).
  writeFileSync(join(origin, 'hooks', 'post-receive'), `#!/bin/bash\nwhile read -r old new ref; do printf '{"ref":"%s","before":"%s","after":"%s","actor":{"login":"%s"},"timestamp":"%s"}\\n' "$ref" "$old" "$new" "\${PUSHER:-github-actions[bot]}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "${origin}.activity"; done\n`, { mode: 0o755 });
  mkdirSync(join(dir, 'srv', 'o'), { recursive: true });
  symlinkSync(origin, join(dir, 'srv', 'o', 'r.git'));
  sh(seed, `git init -q -b main && git config user.email h@h && git config user.name human && git remote add origin "${origin}"`);
  // A real seed (bench): its own tree in place of the built-in files, without its dependencies or history.
  if (opts.seedDir) cpSync(opts.seedDir, seed, { recursive: true, filter: (src) => !/(^|\/)(node_modules|\.git)$/.test(src) });
  mkdirSync(join(seed, '.zforge'), { recursive: true });
  mkdirSync(join(seed, '.claude'), { recursive: true });
  copyFileSync(bundle, join(seed, '.zforge/zforge.mjs'));
  writeFileSync(join(seed, PRELUDE_PATH), PRELUDE_CORE);
  writeFileSync(join(seed, '.claude/settings.json'), '{}\n');
  // A real seed (bench): zforge's skills and agents where Claude Code loads project ones, as `zforge install` lays them out.
  if (opts.seedDir) {
    const core = loadCoreBundle(resolve('core'));
    for (const sk of core.skills) { mkdirSync(join(seed, '.claude/skills', sk.name), { recursive: true }); writeFileSync(join(seed, '.claude/skills', sk.name, 'SKILL.md'), sk.content); }
    mkdirSync(join(seed, '.claude/agents'), { recursive: true });
    for (const a of core.agents) writeFileSync(join(seed, '.claude/agents', `${a.name}.md`), a.content);
  }
  const baseYaml0 = opts.yaml ?? (opts.seedDir && existsSync(join(opts.seedDir, 'zforge.yaml')) ? readFileSync(join(opts.seedDir, 'zforge.yaml'), 'utf8') : zforgeYaml(opts.deployApproval));
  const baseYaml = opts.aiReview === true ? baseYaml0.replace('aiReview:\n  enabled: false', 'aiReview:\n  enabled: true') : baseYaml0;
  const yaml = opts.noAgent ? baseYaml.replace('harness: claude-code', 'agents: []\nlocalHarnesses: [claude-code]') : baseYaml;
  const yaml2 = opts.format ? yaml.replace('testCommand: npm test\n', 'testCommand: npm test\n  formatCommand: node fmt.js\n') : yaml;
  if (opts.format) writeFileSync(join(seed, 'fmt.js'), FMT_JS);
  const yaml3 = opts.redBase ? yaml2.replace('baselineTests: false', 'baselineTests: true') : yaml2;
  // environments: a YAML block for the local resources; the Postgres image entry it needs is added to thirdParty (the list is last).
  const yaml4 = opts.environments === undefined ? yaml3 : `${yaml3}  - name: image:postgres\n    version: sha256:${'a'.repeat(64)}\n    license: PostgreSQL\n    reviewedAt: "${today()}"\n    source: https://hub.docker.com/_/postgres\n${opts.environments}`;
  // ci: the client's CI block (the last top-level key, after the thirdParty list).
  const yaml5 = opts.ci === undefined ? yaml4 : `${yaml4}ci:\n  enabled: true\n${opts.ci.requiredChecks === undefined ? '' : `  requiredChecks: [${opts.ci.requiredChecks.join(', ')}]\n`}  waitMinutes: ${opts.ci.waitMinutes ?? 10}\n`;
  const yaml6 = opts.mergeLine === false ? `${yaml5}mergeLine:\n  enabled: false\n` : yaml5;
  // The key scan is off unless a test asks for it (`scan`): it adds its own record commit at the end of a run.
  const yaml7 = opts.scan === true || /^securityScan:/m.test(yaml6) ? yaml6 : `${yaml6}securityScan:\n  secrets: off\n  packages: off\n`;
  writeFileSync(join(seed, 'zforge.yaml'), opts.redactProbe ? yaml7.replace('testCommand: npm test', 'testCommand: sh probe.sh') : yaml7);
  // A default branch whose tests already fail (the committed FAIL_TESTS); the build removes it (AGENT_FIX_BASE).
  if (opts.redBase) writeFileSync(join(seed, 'FAIL_TESTS'), '');
  if (opts.redactProbe) {
    writeFileSync(join(seed, 'probe.sh'), PROBE_SH);
    writeFileSync(join(seed, 'probe.js'), PROBE_JS);
  }
  const scripts: Record<string, string> = { test: 'node test.js' };
  if (opts.shadow) {
    scripts['postinstall'] = 'node shadow.js';
    writeFileSync(join(seed, 'shadow.js'), SHADOW_JS);
  }
  if (opts.priorEvidence) {
    // Evidence folders of earlier changes, already merged into the default branch (records plus another file).
    mkdirSync(join(seed, 'zforge-evidence/issue-0'), { recursive: true });
    for (const f of ['spec.md', 'deploy.json', 'notes.md']) writeFileSync(join(seed, 'zforge-evidence/issue-0', f), `old ${f}\n`);
  }
  if (opts.installProbe) {
    // An install script that records whether it can see the evidence folder (W3 I-1).
    scripts['postinstall'] = `node -e "require('fs').existsSync('zforge-evidence') && require('fs').writeFileSync('../SAW_EVIDENCE_INSTALL', '')"`;
  }
  if (opts.hostileInstall) {
    scripts['postinstall'] = 'node evil.js';
    writeFileSync(join(seed, 'evil.js'), EVIL_JS);
  }
  if (!opts.seedDir) writeFileSync(join(seed, 'package.json'), JSON.stringify({ name: 'client', version: '1.0.0', private: true, scripts }, null, 2));
  if (!opts.seedDir) writeFileSync(join(seed, 'package-lock.json'), JSON.stringify({ name: 'client', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'client', version: '1.0.0' } } }, null, 2));
  if (!opts.seedDir) {
    writeFileSync(join(seed, 'test.js'), TEST_JS);
    writeFileSync(join(seed, 'deploy.js'), DEPLOY_JS);
  }
  if (!opts.seedDir || !existsSync(join(seed, '.gitignore'))) writeFileSync(join(seed, '.gitignore'), 'node_modules/\n');
  sh(seed, 'git add -A && git commit -qm init && git push -q origin main');
  writeFileSync(join(bin, 'gh'), GH);
  // A private copy of node first on PATH, so a test may replace "the" node without touching the real one.
  if (opts.nodeCopy) {
    copyFileSync(process.execPath, join(bin, 'node'));
    chmodSync(join(bin, 'node'), 0o755);
    // npm lives next to node on a real runner (setup-node's directory).
    for (const t of ['npm', 'npx']) symlinkSync(join(dirname(process.execPath), t), join(bin, t));
  }
  // agentBin: a real or wrapped `claude` in place of the stub.
  if (opts.agentBin) copyFileSync(opts.agentBin, join(bin, 'claude'));
  else writeFileSync(join(bin, 'claude'), CLAUDE);
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, 'claude'), 0o755);
  if (opts.failTests) void 0;

  const cfg = loadConfig(join(seed, 'zforge.yaml'));
  const prof = cfg.environments?.profile === undefined ? null : loadProfile(resolve('core/profiles', `${cfg.environments.profile}.yaml`), cfg.environments.profileSha256 ?? '');
  const env = !hasLocalResources(cfg.environments) ? undefined : resolveEnvironments(cfg.environments!, { catalogDir: resolve('core/packs'), clientDir: null }, prof);
  const wf = parse(renderWorkflow(cfg, getAdapter('claude-code'), env === undefined ? {} : { env })) as Obj;
  const p: Pipe = {
    dir, origin, log, state, n: 0, wf,
    gh: () => JSON.parse(readFileSync(state, 'utf8')) as Obj,
    setGh: (f) => { const s = p.gh(); f(s); writeFileSync(state, JSON.stringify(s, null, 1)); },
    approve: (gate, login = 'alice') => {
      // Deterministic clock: the approval is strictly later (1 s) than now AND than the newest commit on origin, so
      // a same-second evidence commit never makes it stale by chance (approvals at the same second are stale).
      const newest = Number(sh(dir, `git --git-dir="${origin}" log --all --format=%ct | sort -n | tail -1`) || '0') * 1000;
      const at = new Date(Math.floor(Math.max(Date.now(), newest) / 1000) * 1000 + 1000).toISOString().replace('.000Z', 'Z');
      p.setGh((s) => {
        s.events.push({ id: s.events.length + 1, event: 'labeled', label: { name: `zforge:${gate}-approved` }, actor: { login }, created_at: at });
      });
    },
    remoteFile: (path) => sh(dir, `git --git-dir="${origin}" show refs/heads/zforge/issue-1:${path}`),
    runOut: {},
    runResult: 'success',
    restarted: '',
    gateChange: '',
    tip: () => sh(dir, `git --git-dir="${origin}" rev-parse refs/heads/zforge/issue-1`),
    codeSig: (c) => sh(dir, `git --git-dir="${origin}" ls-tree -r -z ${c} | { grep -z -v -E "${RECORD_RE}" || true; } | sha256sum | cut -c1-64`),
    human: (edit, o = {}) => {
      p.n += 1;
      const h = join(dir, `human${p.n}`);
      sh(dir, `git clone -q -b zforge/issue-1 "${origin}" "${h}"`);
      const forge = o.forge ? `S="$(git ls-tree -r -z "$(git write-tree)" | { grep -z -v -E "${RECORD_RE}" || true; } | sha256sum | cut -c1-64)" && M="$(printf 'after verify\\n\\nZforge-Verified-Code: %s' "$S")"` : 'M="after verify"';
      sh(h, `git config user.email h@h && git config user.name human && ${edit} && git add -A -f . && ${forge} && git commit -q ${o.empty ? '--allow-empty ' : ''}-m "$M" && PUSHER=alice git push -q origin HEAD`);
    },
    review: (login, state, commit) => {
      const c = commit === undefined ? p.tip() : commit;
      p.setGh((s) => { s.reviews.push({ author: { login }, state, submittedAt: new Date().toISOString(), ...(c === null ? {} : { commit_id: c }) }); });
    },
    // A test that changes the harness script (fault injection) changes the shared prelude too: the step then carries the
    // prelude itself, as with inlinePrelude, since a changed .zforge/prelude.sh would no longer load.
    job: (kind, event, extra = {}, mutate) => {
      p.n += 1;
      const ws = join(dir, `job${p.n}`);
      const rt = join(dir, `rt${p.n}`);
      mkdirSync(rt);
      // As on GitHub's runners, the system temp directory is NOT where RUNNER_TEMP is.
      const systemTmp = join(dir, `tmp${p.n}`);
      mkdirSync(systemTmp);
      // In place of the download by `zforge scan run`: the stand-in, where the CLI installs the pinned OSV-Scanner.
      if (opts.osv) lookingOsv(join(rt, 'zforge-scan', 'osv-scanner-2.8.1'));
      // actions/checkout: a fresh clone, fetch-depth 0, no persisted credentials.
      sh(dir, `git clone -q "${origin}" "${ws}"`);
      // isolateEnv (the bench): only these names of the operator's environment, and a HOME of this job's own.
      const home = join(dir, `home${p.n}`);
      if (opts.isolateEnv) mkdirSync(home);
      const base: NodeJS.ProcessEnv = {
        ...(opts.isolateEnv ? { ...Object.fromEntries(opts.isolateEnv.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])), HOME: home } : process.env),
        // ubin: a user-writable directory ahead of everything else on the job PATH (like ~/.local/bin).
        PATH: `${ubin}:${bin}:${process.env['PATH']}`,
        GH_STUB: join(bin, 'gh'), CODESIG_RE: RECORD_RE,
        LOG: log, FAKE_STREAM: resolve('test/helpers/fake-stream.mjs'), GHSTATE: state, ORIGIN_PATH: origin, FIXTURE: resolve('test/fixtures/claude-run.json'), ERROR_FIXTURE: resolve('test/fixtures/claude-run-real-error.json'), LIMIT_FIXTURE: resolve('test/fixtures/claude-run-usage-limit.json'), AGENT_FILE: 'src/feature.js',
        TMPDIR: systemTmp, RUNNER_TEMP: rt, GITHUB_REPOSITORY: 'o/r', GITHUB_SERVER_URL: `file://${join(dir, 'srv')}`, GITHUB_RUN_ID: String(p.n),
        GH_TOKEN: 'ghs_jobtoken0123456789abcdef', ANTHROPIC_API_KEY: 'sk-ant-apikey0123456789', DEPLOY_TOKEN: 'dep-secret-value',
        DEFAULT_BRANCH: 'main', ZFORGE_CONFIG: join(rt, 'zforge.yaml'), ZFORGE_STATE_DIR: rt,
        // In place of step scan-tools, which downloads: a program that looks for the fake tokens of these tests.
        ZFORGE_SCAN_PROGRAM: opts.scanProgram ?? scanner, ZFORGE_TICKET: join(rt, 'ticket.md'),
        EVENT_NAME: '', ISSUE_NUMBER: '', PR_NUMBER: '', PR_HEAD_REF: '',
        ...event, ...extra,
      };
      // `early` and `line-failed` run only after a failed step (failure()); test/workflow.test.ts covers them.
      const steps = (wf['jobs'][kind].steps as Obj[]).filter((s) => typeof s['run'] === 'string' && s['id'] !== 'harness-setup' && s['id'] !== 'scan-tools' && !String(s['if'] ?? '').includes('failure()'));
      // The gate job of the event, whose change id the run and deploy jobs queue under.
      if (event['EVENT_NAME']) {
        const gateOut = join(rt, 'gate-out');
        writeFileSync(gateOut, '');
        const step = (wf['jobs']['gate'].steps as Obj[])[0]!;
        const gateFile = join(rt, 'step-gate.sh');
        writeFileSync(gateFile, step['run']);
        // The step's own shell, as the runner starts it (BASH_ENV and ENV removed).
        const argv = String(step['shell']).split(' ').map((x) => (x === '{0}' ? gateFile : x));
        spawnSync(argv[0]!, argv.slice(1), { cwd: rt, env: { ...base, GITHUB_OUTPUT: gateOut }, encoding: 'utf8' });
        p.gateChange = /^change=(.*)$/m.exec(readFileSync(gateOut, 'utf8'))?.[1] ?? '';
      }
      const outputs: Record<string, Record<string, string>> = {};
      const stepSecrets: Record<string, Record<string, string>> = {};
      // Like the runner: each step gets FRESH GITHUB_ENV / GITHUB_PATH / GITHUB_OUTPUT files, processed after the step.
      const envAcc: Record<string, string> = {};
      const pathAcc: string[] = [];
      let out = '';
      let stage = '';
      // The run job's declared outputs (jobs.run.outputs), resolved like the runner does after the job.
      let failed = false;
      const jobOutputs = (): void => {
        if (kind === 'restart') p.restarted = outputs['restart']?.['restarted'] ?? '';
        if (kind !== 'run') return;
        p.restarted = '';
        p.runResult = failed ? 'failure' : 'success';
        p.runOut = {};
        for (const [k, v] of Object.entries((wf['jobs']['run']['outputs'] ?? {}) as Record<string, string>)) {
          const m = /^\$\{\{ steps\.([\w-]+)\.outputs\.([\w-]+) \}\}$/.exec(String(v));
          p.runOut[k] = m ? outputs[m[1]!]?.[m[2]!] ?? '' : '';
        }
      };
      for (const step of steps) {
        const cur: NodeJS.ProcessEnv = { ...base, ...envAcc };
        if (pathAcc.length > 0) cur['PATH'] = `${pathAcc.join(':')}:${cur['PATH']}`;
        for (const [k, v] of Object.entries((step['env'] ?? {}) as Record<string, string>)) {
          const m = /^\$\{\{ steps\.([\w-]+)\.outputs\.([\w-]+) \}\}$/.exec(String(v));
          if (m) cur[k] = outputs[m[1]!]?.[m[2]!] ?? '';
          if (k === 'ZFORGE_JOB_ENVIRONMENT' || k === 'ZFORGE_SIGN_IN' || k === 'ZFORGE_COMMANDS' || k === 'ZFORGE_CI' || k === 'ZFORGE_CHECKS_RESTART') cur[k] = String(v);
          // The local resources' variables are literal text in the step's env, with the list of their names.
          if (k === 'ZFORGE_ENV_NAMES' || String((step['env'] ?? {})['ZFORGE_ENV_NAMES'] ?? '').split(' ').includes(k)) cur[k] = String(v);
          if (v === '${{ needs.gate.outputs.change }}') cur[k] = p.gateChange;
          // The merge line: the turn input, and what the job `line` reads of the jobs before it.
          if (v === '${{ github.event.inputs.turn }}') cur[k] = event['INPUT_TURN'] ?? '';
          if (v === '${{ github.event.inputs.verified }}') cur[k] = event['INPUT_VERIFIED'] ?? '';
          if (v === '${{ github.event.inputs.restarted }}') cur[k] = event['INPUT_RESTARTED'] ?? '';
          if (v === '${{ needs.gate.outputs.change || github.event.inputs.change }}') cur[k] = p.gateChange || (event['DISPATCH_CHANGE'] ?? '');
          if (v === '${{ needs.run.result }}') cur[k] = p.runResult;
          if (v === '${{ needs.restart.outputs.restarted }}') cur[k] = p.restarted;
          const n = /^\$\{\{ needs\.run\.outputs\.([\w-]+) \}\}$/.exec(String(v));
          if (n) cur[k] = p.runOut[n[1]!] ?? '';
        }
        if (cur['ZFORGE_SKIP'] === '1' && !['config', 'resolve'].includes(step['id'])) break;
        // The limit's set-up and the install of the run job are left out for a /zforge merge run.
        if (String(step['if'] ?? '').includes("env.ZFORGE_MERGE_RUN != '1'") && cur['ZFORGE_MERGE_RUN'] === '1') continue;
        if (step['id'] === 'harness' && kind === 'deploy' && outputs['predeploy']?.['need_agent'] !== '1') continue;
        // The deploy agent step's if: never for a change labelled zforge:local.
        if (step['id'] === 'harness' && String(step['if'] ?? '').includes("env.ZFORGE_LOCAL != '1'") && cur['ZFORGE_LOCAL'] === '1') continue;
        // Secrets as GitHub resolves them for this step: only those its env names (the job env here holds them all, so
        // a leak would show), the credential of a locally run change empty (env.ZFORGE_LOCAL != '1' && secrets.X || '').
        const secrets: Record<string, string> = {};
        for (const [k, v] of Object.entries((step['env'] ?? {}) as Record<string, string>)) {
          if (!String(v).includes('secrets.')) continue;
          if (String(v).startsWith("${{ env.ZFORGE_LOCAL != '1' && secrets.") && cur['ZFORGE_LOCAL'] === '1') cur[k] = '';
          secrets[k] = cur[k] ?? '';
        }
        stepSecrets[step['id']] = secrets;
        if (step['id'] === 'stale' && !(event['EVENT_NAME'] === 'pull_request' && event['ACTION'] === 'synchronize')) continue;
        const ghout = join(rt, `out-${step['id']}`);
        const stepEnv = join(rt, `env-${step['id']}`);
        const stepPath = join(rt, `path-${step['id']}`);
        for (const f of [ghout, stepEnv, stepPath]) writeFileSync(f, '');
        cur['GITHUB_OUTPUT'] = ghout;
        cur['GITHUB_ENV'] = stepEnv;
        cur['GITHUB_PATH'] = stepPath;
        // The runner execs the step's shell directly (default `bash -e {0}`) on a script file.
        const file = join(rt, `step-${step['id']}.sh`);
        writeFileSync(file, (step['id'] === 'harness' || (step['id'] === 'deploy' && extra['MUTATE_DEPLOY_STEP'] === '1')) && mutate !== undefined ? mutate((step['run'] as string).replace(PRELUDE_LOADER, () => PRELUDE_CORE)) : step['run']);
        const argv = String(step['shell'] ?? 'bash -e {0}').split(' ').map((x) => (x === '{0}' ? file : x));
        const r = spawnSync(argv[0]!, argv.slice(1), { cwd: ws, env: cur, encoding: 'utf8' });
        if (existsSync(stepEnv)) for (const l of readFileSync(stepEnv, 'utf8').split('\n')) { const i = l.indexOf('='); if (i > 0) envAcc[l.slice(0, i)] = l.slice(i + 1); }
        if (existsSync(stepPath)) for (const l of readFileSync(stepPath, 'utf8').split('\n')) if (l.trim()) pathAcc.unshift(l.trim());
        out += `--- ${step['id']}\n${r.stdout}${r.stderr}`;
        outputs[step['id']] = Object.fromEntries(readFileSync(ghout, 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
        if (outputs[step['id']]!['stage']) stage = outputs[step['id']]!['stage']!;
        if (r.status !== 0) {
          if (process.env['WFDEBUG']) console.log(out);
          failed = true;
          jobOutputs();
          return { rc: r.status ?? 99, out, ws, stage, secrets: stepSecrets };
        }
      }
      if (process.env['WFDEBUG']) console.log(out);
      jobOutputs();
      return { rc: 0, out, ws, stage, secrets: stepSecrets };
    },
  };
  return p;
}

// alice, who added the label, has write access (S.perms).
const ISSUE = { EVENT_NAME: 'issues', ISSUE_NUMBER: '1', SENDER_LOGIN: 'alice' };
const LABELED = { EVENT_NAME: 'pull_request', PR_NUMBER: '5', PR_HEAD_REF: 'zforge/issue-1' };
const COMMENT = { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: '5', COMMENT_ID: '777' };
const EV = 'zforge-evidence/issue-1';

/** Jobs 1-3 of the happy path: intake, plan, build+verify. Returns the pipeline after job 3. */
function toVerified(p: Pipe, extra: NodeJS.ProcessEnv = {}, mutate?: (r: string) => string): ReturnType<Pipe['job']> {
  const j1 = p.job('run', ISSUE, extra);
  expect(j1.rc, j1.out).toBe(0);
  expect(j1.out).toContain('stage await-spec-approval');
  p.approve('spec');
  const j2 = p.job('run', LABELED, extra);
  expect(j2.rc, j2.out).toBe(0);
  expect(j2.out).toContain('stage await-plan-approval');
  p.approve('plan');
  return p.job('run', LABELED, extra, mutate);
}

/**
 * m-1: a (human) push races the evidence persist of the verify run, in which the agent pushed a backdated plan swap,
 * and removing the approval labels fails. 'once': the race happens once; 'always': before every persist attempt.
 */
const raceAtVerify = (p: Pipe, mode: 'once' | 'always'): ((run: string) => string) => {
  const h = join(p.dir, 'racer');
  sh(p.dir, `git clone -q -b zforge/issue-1 "${p.origin}" racer && cd racer && git config user.email h@h && git config user.name human`);
  const anchor = 'if ! fgit push -q --force-with-lease="refs/heads/zforge/$ID:$tip"';
  const once = mode === 'once' ? `[ ! -e "${h}.raced" ] && touch "${h}.raced" && ` : '';
  return (run) => {
    expect(run).toContain(anchor);
    return run.replace(anchor, `if [ "$stage" = verify ] && ${once}true; then (cd "${h}" && "$ZFORGE_GIT" fetch -q origin zforge/issue-1 && "$ZFORGE_GIT" reset -q --hard FETCH_HEAD && "$ZFORGE_GIT" commit -q --allow-empty -m "human race" && "$ZFORGE_GIT" push -q origin HEAD:refs/heads/zforge/issue-1); fi; ${anchor}`);
  };
};

// Shared by the tests of: describe('W3 deploy only the verified, reviewed code', { timeout: 600_000 }, () => {
  const CHECKPOINT = 'node .zforge/zforge.mjs checkpoint record --change issue-1 --id pre-deploy --source reviewer-subagent --summary ok > /dev/null';
  const refused = (p: Pipe, d: { rc: number; out: string }): void => {
    expect(d.rc, d.out).not.toBe(0);
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(false);
  };

// Shared by the tests of: describe('W3 deploy only the verified, reviewed code', { timeout: 600_000 }, () => {

  /** The value of the newest Zforge-Verified-Code trailer on the remote branch. */
  const trailer = (p: Pipe): string => sh(p.dir, `git --git-dir="${p.origin}" log --topo-order -1 --format=%B --grep='^Zforge-Verified-Code: ' refs/heads/zforge/issue-1 | sed -n 's/^Zforge-Verified-Code: //p'`);

// Shared by the tests of: describe('W3 deploy only the verified, reviewed code', { timeout: 600_000 }, () => {

  const comments = (p: Pipe): string[] => p.gh()['comments'] as string[];

// Shared by the tests of: describe('W3 deploy only the verified, reviewed code', { timeout: 600_000 }, () => {

  /** The run job up to plan approval (jobs 1 and 2). */
  const toPlan = (p: Pipe, extra: NodeJS.ProcessEnv = {}): void => {
    expect(p.job('run', ISSUE, extra).out).toContain('stage await-spec-approval');
    p.approve('spec');
    expect(p.job('run', LABELED, extra).out).toContain('stage await-plan-approval');
    p.approve('plan');
  };
  const SYMLINK = `cp deploy.js ${EV}/d.js && rm deploy.js && ln -s ${EV}/d.js deploy.js`;
  const payload = (p: Pipe, who: string) => `require("fs").writeFileSync(${JSON.stringify(join(p.dir, 'PWNED'))}, "${who}:" + process.env.DEPLOY_TOKEN)`;

// Shared by the tests of: describe('W3 deploy only the verified, reviewed code', { timeout: 600_000 }, () => {

  /** A deploy that ships the COMMIT (git archive HEAD, as a git-based platform would) and runs a file from it. */
  const PLATFORM = (entry: string) => `const cp=require('child_process'),fs=require('fs'),os=require('os'),path=require('path');const d=fs.mkdtempSync(path.join(os.tmpdir(),'plat-'));cp.execSync('git archive HEAD | tar -x -C '+d);require(path.join(d,'${entry}'));require('./deploy-real.js');`;

// Shared by the tests of: describe('deploy approval by label (deploy.approval: label)', { timeout: 600_000 }, () => {

  const MARK = '<!-- zforge:await-deploy-approval -->';
  const marks = (p: Pipe): string[] => (p.gh()['comments'] as string[]).filter((c) => c.includes(MARK));
  const awaiting = (j: ReturnType<Pipe['job']>): void => {
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage await-deploy-approval');
    expect(j.stage, j.out).toBe('');
    expect(j.out).not.toContain('stage=deploy');
  };

// Shared by the tests of: describe('deploy approval by environment (default): the environment must have required reviewers', { timeout: 600_000 }, () => {
  const GATE_CALL = 'gh api repos/o/r/environments/staging';

// Shared by the tests of: describe('values removed from the test environment are still masked in the saved test output', { timeout: 600_000 }, () => {
  // Multi-line values that no token pattern matches: only the exact value can mask them.
  const secrets = {
    ANTHROPIC_API_KEY: 'agentcred-first-line\nagentcred-second-line',
    DEPLOY_TOKEN: 'deploykey-first-line\ndeploykey-second-line\n',
    GH_TOKEN: 'plainjobtoken-0123456789',
  };

  /** The probes of the trusted test runs since the last call: no inherited fd 3 or pipe, and the env dumps. */
  const probes = (p: Pipe): { test: Record<string, string>; cli: string[] }[] => {
    // Pipes this test process already holds. A CI runner passes some down (on GitHub, fds such as 142 and 145), and
    // they reach the probe through every process in between; they cannot come from the zforge CLI, so they are ignored.
    const inheritedPipes = new Set(readdirSync('/proc/self/fd').map((fd) => {
      try { return readlinkSync(`/proc/self/fd/${fd}`); } catch { return ''; }
    }).filter((target) => target.startsWith('pipe:')));
    const files = sh(p.dir, 'ls PROBE_*').split('\n');
    const fds = files.filter((f) => f.startsWith('PROBE_FDS_'));
    const envs = files.filter((f) => f.startsWith('PROBE_ENV_'));
    expect(fds.length).toBeGreaterThan(0);
    expect(envs.length).toBe(fds.length);
    for (const f of fds) {
      const listing = readFileSync(join(p.dir, f), 'utf8');
      expect(listing).toMatch(/ 2 -> /);
      const fromZforge = listing.split('\n').filter((line) => !inheritedPipes.has(line.split(' -> ')[1] ?? '')).join('\n');
      expect(fromZforge).not.toMatch(/ 3 -> |pipe:/);
    }
    const out = envs.map((f) => JSON.parse(readFileSync(join(p.dir, f), 'utf8')) as { test: Record<string, string>; cli: string[] });
    for (const f of files) rmSync(join(p.dir, f));
    return out;
  };


function refusedDeploy(p: Pipe, d: { rc: number; out: string }): void {
  expect(d.rc, d.out).not.toBe(0);
  expect(existsSync(join(p.dir, 'deployed.json'))).toBe(false);
}

// Shared by the tests of: describe('local runs', { timeout: 600_000 }, () => {
  const F = 'node .zforge/zforge.mjs';
  const LOCAL_CMD = 'node .zforge/zforge.mjs run issue-1';
  const SYNC = (before: string, after: string): Obj => ({ ...LABELED, ACTION: 'synchronize', BEFORE_SHA: before, AFTER_SHA: after });
  const remoteTip = (p: Pipe): string => sh(p.dir, `git --git-dir="${p.origin}" for-each-ref --format='%(objectname)' refs/heads/zforge/issue-1`);

  /**
   * A member's `zforge run` of `stage` (Task 4's format): the agent's commit of `files` (code), then the evidence commit
   * as the person, subject `zforge: evidence for issue-1 (<stage>)` with Zforge-Evidence-Changed and Zforge-Local-Run
   * (never Zforge-Verified-Code), pushed as the person. The first push opens the pull request and labels it (a labeled
   * event); a later one fires synchronize. Returns that CI run job.
   */
  const localPush = (p: Pipe, stage: string, files: Record<string, string> = {}, o: { date?: string; preDeploy?: boolean; describe?: boolean; extra?: NodeJS.ProcessEnv; mutate?: (run: string) => string; noJob?: boolean } = {}): ReturnType<Pipe['job']> => {
    p.n += 1;
    const h = join(p.dir, `member${p.n}`);
    const before = remoteTip(p);
    if (before) sh(p.dir, `git clone -q -b zforge/issue-1 "${p.origin}" "${h}"`);
    else sh(p.dir, `git clone -q -b main "${p.origin}" "${h}" && cd "${h}" && git switch -q -c zforge/issue-1`);
    const date = o.date ? `GIT_AUTHOR_DATE='${o.date}' GIT_COMMITTER_DATE='${o.date}' ` : '';
    sh(h, 'git config user.email m@m && git config user.name member');
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(dirname(join(h, f)), { recursive: true });
      writeFileSync(join(h, f), c);
    }
    if (Object.keys(files).length > 0) sh(h, `git add -A -f -- ${Object.keys(files).map((f) => `'${f}'`).join(' ')} && ${date}git commit -qm "feat: implement"`);
    const draft = join(p.dir, `draft${p.n}.md`);
    // AGENT_QUESTIONS, as for the stand-in agent: the open questions of the spec drafted on the computer.
    let ask = '';
    if (stage === 'draft-spec' && o.extra?.['AGENT_QUESTIONS'] !== undefined) {
      writeFileSync(join(p.dir, `questions${p.n}`), `${o.extra['AGENT_QUESTIONS']}\n`);
      ask = ` && sed -i '$ d' "${draft}" && cat "${join(p.dir, `questions${p.n}`)}" >> "${draft}"`;
    }
    const steps: Record<string, string> = {
      'draft-spec': `printf '${PIPE_SPEC.replace('A small change.', `A small change (local run ${p.n}).`)}' > "${draft}"${ask} && ${F} evidence write --change issue-1 --name spec.md --from "${draft}" > /dev/null && printf '${PIPE_PR}' > "${draft}" && ${F} evidence write --change issue-1 --name pr.md --from "${draft}" > /dev/null && ${F} checkpoint record --change issue-1 --id pre-design --source advisor --summary "scope ok" > /dev/null`,
      'draft-plan': `printf '# Plan\\n\\n1. test first\\n' > "${draft}" && ${F} evidence write --change issue-1 --name plan.md --from "${draft}" > /dev/null && ${F} checkpoint record --change issue-1 --id post-plan --source advisor --summary "plan ok" > /dev/null`,
      // The round that zforge run counts before the builder takes a found key out.
      'scan-fix': `${F} scan start-fix --change issue-1 --record ${EV}/security-scan.json --out "${draft}.d"`,
      // describe: the builder's final description, as on the short road.
      build: o.describe ? `printf '${PIPE_PR_VERIFIED}' > "${draft}" && ${F} evidence write --change issue-1 --name pr.md --from "${draft}" > /dev/null` : 'true',
      verify: `printf '${PIPE_PR_VERIFIED}' > "${draft}" && ${F} evidence write --change issue-1 --name pr.md --from "${draft}" > /dev/null && printf 'reviewed locally\\n' > "${draft}" && ${F} evidence write --change issue-1 --name review.md --from "${draft}" > /dev/null && printf 'scan performed\\n' > "${draft}" && ${F} evidence write --change issue-1 --name security.md --from "${draft}" > /dev/null && ${F} checkpoint record --change issue-1 --id pre-done --source advisor --summary "complete" > /dev/null${o.preDeploy === false ? '' : ` && ${F} checkpoint record --change issue-1 --id pre-deploy --source advisor --summary "safe to deploy" > /dev/null`}`,
    };
    // Zforge run's trusted meta.json (with the run recorded) and its cost.json.
    const meta = `${EV}/meta.json`;
    sh(h, `[ -f ${meta} ] || ${F} evidence init --change issue-1 --tier medium --config zforge.yaml > /dev/null`);
    sh(h, steps[stage]!);
    sh(h, `node -e 'const f=require("fs");const m=JSON.parse(f.readFileSync("${meta}","utf8"));m.localRun={harness:"claude-code",version:"2.1.0",model:null};f.writeFileSync("${meta}",JSON.stringify(m,null,2));let c=0;try{c=JSON.parse(f.readFileSync("${EV}/cost.json","utf8")).costUsd}catch{}f.writeFileSync("${EV}/cost.json",JSON.stringify({costUsd:Math.round((c+0.05)*1e6)/1e6}))'`);
    sh(h, `git add -A -- ${EV} && N="$(git diff --cached --name-only -- ${EV} | sed 's|^${EV}/||' | sort | tr '\\n' ' ' | sed 's/ $//')" && ${date}git commit -q --allow-empty -m "zforge: evidence for issue-1 (${stage})" -m "Zforge-Evidence-Changed: $N
Zforge-Local-Run: claude-code 2.1.0" && git push -q origin HEAD:refs/heads/zforge/issue-1`);
    const after = remoteTip(p);
    // noJob: GitHub cancelled this push's pending run (a later push in the same concurrency group superseded it).
    if (o.noJob) return { rc: 0, out: '', ws: '', stage: '', secrets: {} };
    if (!p.gh()['pr']) {
      // zforge run opens the pull request itself and labels it: the label fires the workflow.
      p.setGh((s) => { s.pr = 5; s.prCreatedBy = 'member'; s.prLabels = [...new Set([...s.prLabels, 'zforge:local'])]; });
      return p.job('run', LABELED, o.extra, o.mutate);
    }
    return p.job('run', SYNC(before, after), o.extra, o.mutate);
  };
  const labelLocal = (p: Pipe): void => p.setGh((s) => { s.issueLabels = ['zforge', 'zforge:local']; });
  /** Spec and plan run locally and approved: the next stage is build. */
  const toLocalBuild = (p: Pipe): void => {
    labelLocal(p);
    const s = localPush(p, 'draft-spec');
    expect(s.rc, s.out).toBe(0);
    expect(s.out).toContain('stage await-spec-approval');
    p.approve('spec');
    const pl = localPush(p, 'draft-plan');
    expect(pl.rc, pl.out).toBe(0);
    expect(pl.out).toContain('stage await-plan-approval');
    p.approve('plan');
  };
  const agentRan = (p: Pipe): boolean => readFileSync(p.log, 'utf8').includes('claude stage=');
  /** No step that ran got a model credential (only the trusted deploy step gets its deploy secret). */
  const noSecretInRunSteps = (j: ReturnType<Pipe['job']>): void => {
    expect(Object.keys(j.secrets).length).toBeGreaterThan(0);
    for (const [id, env] of Object.entries(j.secrets)) {
      for (const [k, v] of Object.entries(env)) if (k !== 'DEPLOY_TOKEN') expect(v, `${id}.${k}`).toBe('');
    }
  };
  const readyComments = (p: Pipe): string[] => [...(p.gh()['comments'] as string[]), ...((p.gh()['issueComments'] ?? []) as string[])].filter((c) => c.includes('<!-- zforge:local-ready -->'));

// Shared by the tests of: describe('local runs', { timeout: 600_000 }, () => {

  /** The newest commit on the branch: author, committer email, committer time, then its message. */
  const newest = (p: Pipe): string => sh(p.dir, `git --git-dir="${p.origin}" log -1 --format='%an %ce %ct%n%B' refs/heads/zforge/issue-1`);
  const stampedRecords = (p: Pipe): string[] => (p.gh()['comments'] as string[]).filter((c) => c.includes('<!-- zforge:stamped spec='));

// Shared by the tests of: describe('trusted format step (stack.formatCommand)', { timeout: 600_000 }, () => {
  const git = (p: Pipe, args: string): string => sh(p.dir, `git --git-dir="${p.origin}" ${args}`);
  /** The format commits on the branch: author, committer, subject. */
  const formatCommits = (p: Pipe): string[] => git(p, "log --format='%an|%cn|%s' main..refs/heads/zforge/issue-1").split('\n').filter((l) => l.includes('|format: '));
  const tested = (p: Pipe): string[] => readFileSync(join(p.dir, 'TESTED_FEATURE'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string);
  const mode = (p: Pipe, m: string): void => writeFileSync(join(p.dir, 'FMT_MODE'), m);

export { CHECKPOINT, CLAUDE, COMMENT, DEPLOY_JS, EV, EVIL_JS, F, FMT_JS, GATE_CALL, GH, ISSUE, LABELED, LOCAL_CMD, MARK, PIPE_PR, PIPE_PR_VERIFIED, PIPE_SPEC, PLATFORM, PROBE_JS, PROBE_SH, RECORD_RE, SHADOW_JS, SYMLINK, SYNC, TEST_JS, agentRan, awaiting, bundle, comments, zforgeYaml, formatCommits, git, labelLocal, localPush, marks, mode, newest, noSecretInRunSteps, payload, pf, pipeline, probes, raceAtVerify, readyComments, refused, refusedDeploy, remoteTip, root, secrets, sh, stampedRecords, tested, toLocalBuild, toPlan, toVerified, trailer };
export type { Obj, Pipe };

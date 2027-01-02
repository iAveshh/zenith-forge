/** Lint and type checks in `zforge run`: the fix round and the wait for CI. No check runs on the member's computer. */
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LabelEvent, LocalGithubClient } from '../src/github/client.js';
import { gitRunner, nextStep, pendingLocalRun, runLocal, SKILLS, WAITS_ON } from '../src/local/run.js';
import { codeSig } from '../src/local/trusted-facts.js';
import { identityOf } from '../src/github/identity.js';
import { loadConfig } from '../src/config/load.js';
import { freshFixture, withoutAiOff } from './helpers/fresh-fixture.js';

const ID = 'issue-1';
const BR = `zforge/${ID}`;
const EV = `zforge-evidence/${ID}`;

let root: string;
let bundle: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'checks-local-'));
  bundle = join(root, 'bundle.mjs');
  const r = spawnSync(process.execPath, ['scripts/bundle.mjs', bundle], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`bundle failed: ${r.stderr}`);
}, 120_000);
afterAll(() => rmSync(root, { recursive: true, force: true }), 120_000);

const gitEnv = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'member', GIT_AUTHOR_EMAIL: 'member@example.com', GIT_COMMITTER_NAME: 'member', GIT_COMMITTER_EMAIL: 'member@example.com',
};

function sh(cwd: string, cmd: string, env: NodeJS.ProcessEnv = { ...process.env, ...gitEnv }): string {
  const r = spawnSync('bash', ['-ec', cmd], { cwd, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd}\n${r.stderr}`);
  return r.stdout.trim();
}

/** The stub claude: `--version` prints $CLAUDE_VERSION; a run touches $RAN, then runs `body` in the worktree. */
const claudeStub = (body: string): string => `#!/bin/bash
if [ "$1" = "--version" ]; then echo "\${CLAUDE_VERSION:-2.1.319} (Claude Code)"; exit 0; fi
if [ "$1" = "--help" ]; then printf '%s\\n' "\${CLAUDE_HELP:-  --setting-sources <sources>  Setting sources
  --strict-mcp-config  Only MCP servers from --mcp-config}"; exit 0; fi
touch "$RAN"
printf '%s\\n' "$@" > "$DIR/args"
ck="zforge-evidence/$ZFORGE_CHANGE_ID/checkpoints.json"
cp "$ck" "$DIR/ckpt-before" 2> /dev/null || echo '[]' > "$DIR/ckpt-before"
echo '{"type":"result","subtype":"success","is_error":false,"result":"ok","num_turns":1,"total_cost_usd":0.25}' > "$DIR/result.json"
${body}
node "${resolve('test/helpers/fake-stream.mjs')}" "$DIR/ckpt-before" "$ck" "$DIR/result.json"
`;

interface Scn {
  dir: string;
  work: string;
  origin: string;
  tmp: string;
  env: NodeJS.ProcessEnv;
  ran: () => boolean;
  remoteFile: (ref: string, path: string) => string | null;
  remoteTip: (ref: string) => string | null;
  lastCommitMessage: (ref: string) => string;
  ghCalls: () => string[];
  worktrees: () => string[];
}

function scenario(name: string, claudeBody: string, opts: { yaml?: (y: string) => string } = {}): Scn {
  const dir = mkdtempSync(join(root, `${name}-`));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const bin = join(dir, 'bin');
  const tmp = join(dir, 'tmp');
  for (const d of [work, bin, tmp]) mkdirSync(d, { recursive: true });
  sh(dir, `git init -q --bare -b main "${origin}"`);
  // What GitHub's activity list holds.
  activityFile = `${origin}.activity`;
  writeFileSync(join(origin, 'hooks', 'post-receive'), `#!/bin/bash\nwhile read -r old new ref; do printf '{"ref":"%s","before":"%s","after":"%s","at":"%s"}\\n' "$ref" "$old" "$new" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "${activityFile}"; done\n`, { mode: 0o755 });
  sh(work, `git init -q -b main && git remote add origin "${origin}"`);
  mkdirSync(join(work, '.zforge'));
  mkdirSync(join(work, '.claude'));
  copyFileSync(bundle, join(work, '.zforge/zforge.mjs'));
  const yaml = readFileSync(freshFixture(dir, 'fresh.yaml'), 'utf8') + 'localHarnesses: [claude-code]\n';
  writeFileSync(join(work, 'zforge.yaml'), opts.yaml ? opts.yaml(yaml) : yaml);
  writeFileSync(join(work, '.claude/settings.json'), '{}\n');
  writeFileSync(join(work, 'app.txt'), 'app\n');
  sh(work, 'git add -A && git commit -qm init && git push -q origin main');
  writeFileSync(join(dir, 'ghlog'), '');
  writeFileSync(join(bin, 'gh'), `#!/bin/bash
echo "gh $*" >> "$DIR/ghlog"
case "$*" in
  "pr list"*) echo '[]' ;;
  "pr create"*) a=("$@"); for i in "\${!a[@]}"; do [ "\${a[$i]}" = --body-file ] && cat -- "\${a[$((i + 1))]}" > "$DIR/pr-body"; done; echo "https://github.com/o/r/pull/7" ;;
  "issue view 1 --repo o/r --json title,body,author") echo '{"title":"Add a thing","body":"Please add it.","author":{"login":"alice"}}' ;;
  "api repos/o/r") echo '{"default_branch":"main"}' ;;
  "api repos/o/r/issues/1") echo '{"number":1,"title":"Add a thing","body":"Please add it.","user":{"login":"alice"},"labels":[],"assignees":[],"updated_at":"2026-01-02T00:00:00Z","state":"open"}' ;;
  "api repos/o/r/issues/1/comments --paginate --slurp") echo '[[]]' ;;
  *"--json labels"*) echo '{"labels":[]}' ;;
  "issue edit"*) ;;
  *) echo "unexpected gh call" >&2; exit 1 ;;
esac
`);
  writeFileSync(join(bin, 'claude'), claudeStub(claudeBody));
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, 'claude'), 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env, ...gitEnv, PATH: `${bin}:${process.env['PATH']}`, XDG_STATE_HOME: join(dir, 'state'), DIR: dir, RAN: join(dir, 'ran'), TMPDIR: tmp };
  delete env['GH_TOKEN'];
  delete env['GITHUB_TOKEN'];
  delete env['ANTHROPIC_API_KEY'];
  const g = (args: string): string => sh(dir, `git --git-dir="${origin}" ${args}`);
  return {
    dir, work, origin, tmp, env,
    ran: () => existsSync(join(dir, 'ran')),
    remoteFile: (ref, path) => {
      try {
        return g(`show "${ref}:${path}"`);
      } catch {
        return null;
      }
    },
    remoteTip: (ref) => {
      try {
        return g(`rev-parse --verify -q "refs/heads/${ref}"`) || null;
      } catch {
        return null;
      }
    },
    lastCommitMessage: (ref) => g(`log -1 --format=%B "refs/heads/${ref}"`),
    ghCalls: () => readFileSync(join(dir, 'ghlog'), 'utf8').split('\n').filter(Boolean),
    worktrees: () => readdirSync(tmp).filter((f) => f.startsWith('zforge-run-')),
  };
}

/** The activity log of the last scenario's origin. */
let activityFile = '';
const activity = (branch: string): { actor: null; before: string; after: string; at: string }[] => (existsSync(activityFile) ? readFileSync(activityFile, 'utf8') : '').split('\n').filter(Boolean)
  .map((l) => JSON.parse(l) as { ref: string; before: string; after: string; at: string }).filter((e) => e.ref === `refs/heads/${branch}`).reverse().map(({ before, after, at }) => ({ actor: null, before, after, at }));

/** A GitHub without a network: pull request 7, with the spec and plan approved. */
function fakeGh(bodies: string[] = []): LocalGithubClient {
  const events: LabelEvent[] = ['spec', 'plan'].map((g) => ({ label: `zforge:${g}-approved`, actor: 'alice', action: 'labeled', createdAt: '2099-01-01T00:00:00Z' }));
  return {
    labelEvents: async () => events,
    changedPaths: async () => [],
    defaultBranch: async () => 'main',
    labels: async () => [],
    issueLabels: async () => [],
    permission: async () => 'write',
    permissionStrict: async () => 'write',
    reviews: async () => [],
    comment: async () => {},
    revocations: async () => [],
    zforgeComments: async () => [],
    environmentHasReviewers: async () => false,
    branchActivity: async (b) => activity(b),
    fileSha: async () => '',
    addLabel: async () => {},
    issueText: async () => ({ title: 'Add a thing', body: 'Please add it.', author: 'alice' }),
    issueInfo: async (n) => ({ number: n, title: 'Add a thing', body: 'Please add it.', author: 'alice', labels: [], assignees: [], updatedAt: '2026-01-05T00:00:00Z', state: 'open', isPr: false }),
    issueComments: async () => [],
    pullsByHead: async () => [],
    openPullRequests: async () => [],
    listReviewComments: async () => [],
    listReviewThreads: async () => [],
    reviewBodies: async () => [],
    replyToReviewComment: async () => 1,
    openPr: async () => 7,
    editPr: async (_n, p) => void bodies.push(p.body),
    prForBranch: async () => 7,
  };
}

async function run(s: Scn, bodies: string[] = []): Promise<{ code: number; out: string; err: string; all: string }> {
  let out = '';
  let err = '';
  const code = await runLocal(
    { changeId: ID, keep: false, repo: 'o/r', cwd: s.work, selfPath: join(s.work, '.zforge/zforge.mjs'), env: s.env },
    { gh: fakeGh(bodies), tmpdir: () => s.tmp, out: (l) => (out += l + '\n'), err: (l) => (err += l + '\n'), installScan: async () => ({ ok: false, why: 'no-program', detail: 'none in this test' }) },
  );
  return { code, out, err, all: out + err };
}

const LINT = (y: string): string => y.replace(/^stack:\n/m, 'stack:\n  lintCommand: npm run lint\n');

/** A record as CI writes it, for the code `sig` of the commit `tip`, with one new lint problem. */
const record = (sig: string, tip: string, fixRounds: number, over: object = {}): string => JSON.stringify({
  version: 1, codeSig: sig, tip, base: tip, fixRounds, restarts: 0, readTo: 0, bases: {}, switched: { comments: [], more: 0, rules: [] },
  parts: { lint: { state: 'compared', new: [{ file: 'code.txt', line: 1, level: 'error', message: 'a bad thing', rule: 'no-bad' }], old: 0, command: 'npm run lint', exit: 1, id: 'lint-0123456789ab', repaired: 0 } },
  ...over,
});

/** Commits `file` of the evidence folder as CI does: by zforge, with the record subject `stage`. */
const ciCommit = (file: string, text: string, stage: string): string =>
  `echo '${text}' > ${EV}/${file} && git add ${EV}/${file} && GIT_COMMITTER_NAME=zforge-bot GIT_COMMITTER_EMAIL=zforge-bot@zforge.invalid git commit -qm "zforge: evidence for ${ID} (${stage})"`;

/** A branch with a built change; `rounds`: CI's record of the checks, null for none yet. */
async function builtBranch(s: Scn, rounds: number | null, over: object = {}, verified = false): Promise<void> {
  const meta = JSON.stringify(JSON.stringify({ changeId: ID, tier: 'medium', harness: 'claude-code' }));
  sh(s.work, `git switch -q -c ${BR} && mkdir -p ${EV} && echo ${meta} > ${EV}/meta.json && cd ${EV} && echo '# Spec' > spec.md && echo '# Plan' > plan.md && echo ok > test-output.txt && echo '{"exitCode":0}' > test-result.json && cd ../..
for c in pre-design post-plan; do node .zforge/zforge.mjs checkpoint record --change ${ID} --id $c --source advisor --summary ok > /dev/null; done
echo code > code.txt && git add -A && git commit -qm built`, s.env);
  if (verified) {
    sh(s.work, `cd ${EV} && echo '# Review' > review.md && echo '# Security' > security.md && echo '{"costUsd":0.5}' > cost.json && cd ../.. && node .zforge/zforge.mjs checkpoint record --change ${ID} --id pre-done --source advisor --summary ok > /dev/null && git add -A && git commit -qm evidence`, s.env);
    const code = await codeSig(gitRunner(s.work, s.env), 'HEAD', ID);
    sh(s.work, `git commit -q --allow-empty -m "zforge: evidence for ${ID} (verify)" -m "Zforge-Verified-Code: ${code}"`, s.env);
  }
  if (rounds !== null) {
    const sig = await codeSig(gitRunner(s.work, s.env), 'HEAD', ID);
    sh(s.work, ciCommit('checks.json', record(sig, sh(s.work, 'git rev-parse HEAD'), rounds, over), 'checks'), s.env);
  }
  sh(s.work, `git push -q origin ${BR} && git switch -q main`, s.env);
}

const saved = (s: Scn): { fixRounds: number; fixFrom?: string } => JSON.parse(s.remoteFile(BR, `${EV}/checks.json`)!) as { fixRounds: number; fixFrom?: string };
const FIX = 'echo fixed > code.txt && git commit -qam fix';
const NOTHING_HAPPENS = 'If nothing happens, open the run of the zforge workflow in the Actions tab, or comment /zforge on the pull request, then run again.';
const CI_TURN = `It waits for CI to run the lint and type checks on the newest code. CI runs them after a push; run this command again when it has finished. ${NOTHING_HAPPENS}`;

describe('zforge run: the lint and type fix round', () => {
  it('counts the round on the branch, hands the builder checks.md, pushes the fix, then waits for CI', async () => {
    const s = scenario('fix', `cp zforge-work/checks.md "$DIR/checks-copy" && git show HEAD:${EV}/checks.json > "$DIR/record-before" && ${FIX}`, { yaml: LINT });
    await builtBranch(s, 0);
    const r = await run(s);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('Running checks-fix for issue-1');
    const args = readFileSync(join(s.dir, 'args'), 'utf8');
    expect(args).toContain('Run the zforge-build skill for change issue-1. Stage: ai-fix.');
    expect(args).toContain('Lint and type fix:');
    expect(readFileSync(join(s.dir, 'checks-copy'), 'utf8')).toContain('"a bad thing"');
    // Counted before the agent started, and with no commit noted: CI would take the count's push for the round.
    const before = JSON.parse(readFileSync(join(s.dir, 'record-before'), 'utf8')) as { fixRounds: number; fixFrom?: string };
    expect(before.fixRounds).toBe(1);
    expect(before.fixFrom).toBeUndefined();
    expect(saved(s).fixRounds).toBe(1);
    expect(s.lastCommitMessage(BR)).toMatch(/^zforge: evidence for issue-1 \(checks-fix\)\n/);
    expect(s.remoteFile(BR, 'code.txt')).toContain('fixed');
    rmSync(join(s.dir, 'ran'));
    const again = await run(s);
    expect(again.all).toContain(`issue-1 is at await-checks. ${CI_TURN}`);
    expect(s.ran()).toBe(false);
  }, 60_000);

  it.each([
    ['no record yet', null, CI_TURN],
    ['both rounds spent', 2, 'It waits for a person on the lint and type checks'],
  ] as const)('at await-checks with %s it says what it waits for, and no agent runs', async (_n, rounds, said) => {
    const s = scenario('wait', 'true', { yaml: LINT });
    await builtBranch(s, rounds);
    const r = await run(s);
    expect(r.all).toContain(`issue-1 is at await-checks. ${said}`);
    expect(s.ran()).toBe(false);
  }, 60_000);

  it('at await-checks with checks that did not finish it says that CI goes on, and what to do if not', async () => {
    const s = scenario('unfinished', 'true', { yaml: LINT });
    await builtBranch(s, 0, { unfinished: true });
    const r = await run(s);
    expect(r.all).toContain('issue-1 is at await-checks. It waits for the lint and type checks to finish. CI goes on in a new run; if the pull request has a zforge comment about the checks, comment /zforge. Then run this command again.');
    expect(s.ran()).toBe(false);
  }, 60_000);

  it('the description after a local push keeps the rows of the checks', async () => {
    const s = scenario('rows', FIX, { yaml: LINT });
    await builtBranch(s, 0);
    const bodies: string[] = [];
    expect((await run(s, bodies)).code).toBe(0);
    expect(bodies.at(-1)).toContain('| **Lint** | not checked yet for the newest code. For an earlier version: 1 new, open |');
  }, 60_000);

  it('the local AI reviewer is told of the switched-off rules', async () => {
    const s = scenario('review', 'true', { yaml: (y) => `${LINT(withoutAiOff(y))}aiReview:\n  enabled: true\n` });
    await builtBranch(s, 0, { parts: { lint: { state: 'passed', new: [], old: null, command: 'npm run lint', exit: 0, repaired: 0 } }, switched: { comments: [{ file: 'code.txt', line: 1, text: '@ts-ignore' }], more: 0, rules: [] } }, true);
    const r = await run(s);
    expect(s.ran(), r.all).toBe(true);
    const args = readFileSync(join(s.dir, 'args'), 'utf8');
    expect(args).toContain('Stage: ai-review.');
    expect(args).toContain('this change switched off rules here: code.txt line 1 (@ts-ignore)');
  }, 60_000);

  it('a usage limit gives the round back', async () => {
    const limit = readFileSync(new URL('./fixtures/claude-run-usage-limit.json', import.meta.url), 'utf8').trim();
    const s = scenario('limit', `cat <<'JSON'\n${limit}\nJSON\nexit 1`, { yaml: LINT });
    await builtBranch(s, 0);
    const r = await run(s);
    expect(r.err).toContain('5-hour limit');
    expect(saved(s).fixRounds).toBe(0);
  }, 60_000);

  it('the agent may not change the record of the checks', async () => {
    const s = scenario('forged', `echo '{}' > ${EV}/checks.json && ${FIX} && git commit -qam forged`, { yaml: LINT });
    await builtBranch(s, 0);
    const r = await run(s);
    expect(r.err).toContain(`the agent changed records only CI may write: ${EV}/checks.json`);
    expect(s.remoteFile(BR, 'code.txt')).toContain('code');
  }, 60_000);
});

describe('a record of the checks that CI committed', () => {
  it('does not hide a member\'s run that CI has yet to check', async () => {
    const s = scenario('pending', 'true');
    await builtBranch(s, null);
    sh(s.work, `git switch -q ${BR} && git commit -q --allow-empty -m "zforge: evidence for ${ID} (verify)" -m "Zforge-Local-Run: claude-code 2.1.319" && ${ciCommit('checks.json', '{}', 'checks')}`, s.env);
    const who = identityOf(loadConfig(join(s.work, 'zforge.yaml')));
    expect(await pendingLocalRun(gitRunner(s.work, s.env), 'HEAD', sh(s.work, 'git rev-parse main'), ID, who)).toBe('verify');
  }, 60_000);

  it('does not hide a fix of the security scan that CI has yet to scan', async () => {
    const key = { id: 'leak-abcdef', kind: 'github-pat', title: 'GitHub token', confidence: 'high', commit: '1'.repeat(40), file: 'code.txt', line: 1, inTip: true, state: 'open' };
    const scanned = (tip: string): string => JSON.stringify({ version: 1, scannedTip: tip, base: tip, commits: 1, failed: null, fixRounds: 0, keys: [key], readTo: 0 });
    const s = scenario('scan', FIX);
    await builtBranch(s, null);
    sh(s.work, `git switch -q ${BR}`);
    sh(s.work, `${ciCommit('security-scan.json', scanned(sh(s.work, 'git rev-parse HEAD')), 'scan')} && git push -q origin ${BR} && git switch -q main`, s.env);
    expect((await run(s)).code).toBe(0);
    sh(s.dir, `git clone -q -b ${BR} "${s.origin}" ci && cd ci && git config user.email h@h && git config user.name h && ${ciCommit('checks.json', '{}', 'checks')} && git push -q origin HEAD`);
    expect((await run(s)).all).toContain('Waiting for CI to scan the security fix of issue-1.');
  }, 60_000);
});

describe('the texts of the checks stages in a local run', () => {
  it('names the skill, the wait and the next step', () => {
    expect(SKILLS['checks-fix']).toBe('zforge-build');
    expect(WAITS_ON['checks-fix']).toBe('It waits for the builder to repair the new lint and type problems.');
    expect(WAITS_ON['await-checks']).toBe('It waits for a person on the lint and type checks: the zforge comment on the pull request says why and what to do.');
    expect(nextStep('checks-fix', loadConfig('test/fixtures/zforge.valid.yaml'), 'medium')).toBe('CI checks the change again; run again when it asks');
  });
});

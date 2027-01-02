// Part of the former workflow-exec.test.ts, split so vitest can run the parts in parallel. Shared set-up: helpers/workflow-exec.ts.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { useWorkflowExecBundle, FROM_CLONE, SPEC_TO, V2, WF, WITH_SPEC, WRITE_SPEC, bad, comment, config, logOf, remoteRef, root, scenario, sh } from './helpers/workflow-exec.js';
import { NET_FUNCTIONS, NET_STOP, NET_LATE_STOP } from '../src/ci/net-shell.js';
import { PRELUDE_CORE, deployStepScript, runHarnessScript } from '../src/ci/script.js';

/** What the stub of the prelude's stopped() logs for a call of the render: why and the details, without what to do. */
const said = (call: string): string => {
  const [why, , more] = [...call.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((m) => m[1]!);
  return `stopped: ${why}. ${more}`;
};
const NET_STOP_COMMENT = said(NET_STOP);
const NET_LATE_COMMENT = said(NET_LATE_STOP);

useWorkflowExecBundle();

/**
 * The fakes of the network limit's tests. `sudo` records its arguments and does nothing, except for `find` (it runs the
 * real find, as root would) and `crontab`/`atq` (they print a job when FAKE_CRON / FAKE_AT is set). The tools `find` starts
 * with -execdir are fakes on the PATH: they record the names they were given, as paths from the work tree, and change nothing.
 */
function fakeNetTools(bin: string, work: string, withCwd: boolean): void {
  const rec = withCwd ? 'echo "sudo cwd=$PWD $*" >> "$LOG"' : 'echo "sudo $*" >> "$LOG"';
  writeFileSync(join(bin, 'sudo'), `#!/bin/bash\n${rec}\ncase " $* " in *" \${FAKE_FAIL:-@@@} "*) exit 1 ;; esac\ncase "$*" in *FXDONE*) echo FXDONE; exit 0 ;; esac\nif [ "$1 $2 $3 $4" = "-n -u zforge-code --" ]; then case "$5" in sh | mkdir | tar) shift 4; exec "$@" ;; esac; fi\nif [ "$1 $2" = "-n find" ]; then shift 2; PATH="$(dirname "$0")/x:$PATH" exec find "$@"; fi\nif [ "$1 $2" = "-n crontab" ] && [ -n "\${FAKE_CRON:-}" ]; then echo "* * * * * job"; fi\nif [ "$1 $2" = "-n atq" ] && [ -n "\${FAKE_AT:-}" ]; then printf '3\\tMon Dec 21 10:00:00 2026 a zforge-code\\n'; fi\nexit 0\n`);
  const tool = `#!/bin/bash
n="$(basename "$0")"; pre=(); own=""
while [ $# -gt 0 ] && [ "$1" != -- ]; do pre+=("$1"); shift; done
shift
if [ "$n" = chown ]; then own="$1 "; shift; fi
rel="\${PWD#${work}}"; rel=".\${rel}"
names=()
for a in "$@"; do if [ "$a" = . ] || [ "$a" = ./. ]; then names+=("$rel"); else names+=("$rel/\${a#./}"); fi; done
echo "exec $n \${pre[*]} -- \${own}\${names[*]}" >> "$LOG"
`;
  // Only the find that sudo runs sees them: the script's own chmod stays the real one.
  mkdirSync(join(bin, 'x'), { recursive: true });
  for (const f of ['chown', 'chmod', 'setfacl']) { writeFileSync(join(bin, 'x', f), tool); chmodSync(join(bin, 'x', f), 0o755); }
  // The script's own `command -v setfacl` must find one (the fake that records is the one find runs).
  writeFileSync(join(bin, 'setfacl'), '#!/bin/bash\nexit 0\n');
  for (const f of ['sudo', 'setfacl']) chmodSync(join(bin, f), 0o755);
}

describe('executed workflow scripts', { timeout: 120_000 }, () => {
  it('(WGF2) I2: an agent commit carrying Zforge-Command-Handled or Zforge-Ticket-Sig fails the run and is rewound; a CLI refusal is recorded by a trusted commit', () => {
    for (const line of ['Zforge-Command-Handled: revise-spec 1', `Zforge-Ticket-Sig: ${'b'.repeat(64)}`, 'Zforge-Usage-Limit: command 1', 'Zforge-Fix-Unanswered: command 1', 'Zforge-Road: full', `Zforge-Deploy-Began: ${'c'.repeat(40)}`, 'Zforge-Renumbered: {"from":"a","to":"b"}']) {
      const s = scenario(`wgf-i2-${line.slice(7, 15).replace(/\W/g, '')}`, 'fake', `echo x > code.txt; git add -A; git commit -qm x -m '${line}'; git push -q origin HEAD; cat "$FIXTURE"`, { STUB_PR: '42', STAGES: 'build', ZFORGE_TICKET_SIG: '' }, { setup: WITH_SPEC() });
      const before = remoteRef(s);
      expect(s.run('run'), line).not.toBe(0);
      expect(logOf(s), line).toContain("carries a line that only zforge's own commits may carry (Zforge-Command-Handled, Zforge-Ticket-Sig, Zforge-Usage-Limit, Zforge-Fix-Unanswered, Zforge-Fix-Answer, Zforge-Road, Zforge-Deploy-Began or Zforge-Renumbered)");
      expect(remoteRef(s), line).toBe(before);
    }
    const r = scenario('wgf-refused', 'fake', 'echo AGENT >> "$LOG"; cat "$FIXTURE"', { STUB_PR: '42', STAGES: 'await-spec-approval', CMD_PENDING: 'refused 79', ZFORGE_TICKET_SIG: '' }, { setup: WITH_SPEC() });
    expect(r.run('run')).toBe(0);
    expect(sh(r.work, `git --git-dir="${r.origin}" log -1 --format='%an|%B' zforge/issue-1`)).toBe('zforge-bot|zforge: command for issue-1\n\nZforge-Command-Handled: refused 79');
    expect(logOf(r)).not.toContain('AGENT');
  });
  it('(E1) .git/config fsmonitor is never executed by trusted git and the config is restored', () => {
    bad('fsmon', 'printf "[core]\\n\\tfsmonitor = touch $LOG.marker\\n" >> .git/config', (s) => {
      expect(existsSync(`${s.log}.marker`)).toBe(false);
      expect(readFileSync(join(s.work, '.git/config'), 'utf8')).not.toContain('fsmonitor');
    });
  });
  it('(E2) a forged origin/<default> ref does not move the baseline', () => {
    bad('forge', 'chmod -R u+w .claude; echo \'{"evil":1}\' > .claude/settings.json; git add .claude; git commit -qm evil; git update-ref refs/remotes/origin/main HEAD', (s) => {
      expect(readFileSync(join(s.work, '.claude/settings.json'), 'utf8')).toBe('{}\n');
    });
  });
  it('(E3) refs/replace is detected and removed', () => {
    bad('replace', 'B=$(git rev-parse origin/main); N=$(git commit-tree -m x "$B^{tree}"); git replace --force "$B" "$N"', (s) => {
      expect(sh(s.work, 'git for-each-ref refs/replace')).toBe('');
    });
  });
  it('(E4) a committed .npmrc is flagged', () => {
    bad('npmrc', 'echo registry=evil > .npmrc; git add .npmrc; git commit -qm n');
  });
  it('(E5a) a mode-only change on a protected file is flagged', () => {
    bad('mode', 'chmod u+w .zforge .zforge/zforge.mjs; chmod a-x .zforge/zforge.mjs');
  });
  it('(E5b) a symlink replacing a protected file is flagged', () => {
    bad('symlink', 'chmod -R u+w .claude; rm .claude/settings.json; ln -s /etc/hostname .claude/settings.json');
  });
  it('(E7) a .git/hooks/pre-push hook runs for the agent push only, never for the trusted rewind push', () => {
    bad('hook',
      'mkdir -p .git/hooks; printf "#!/bin/sh\\necho x >> \\"$LOG.hook\\"\\n" > .git/hooks/pre-push; chmod +x .git/hooks/pre-push; chmod -R u+w .claude; echo e > .claude/settings.json; git add .claude; git commit -qm e; git push -q origin HEAD',
      (s) => { expect(readFileSync(`${s.log}.hook`, 'utf8').trim().split('\n')).toHaveLength(1); });
  });
  it('(P11) a commondir hijack with a clean filter never executes and fails the job', () => {
    bad('commondir',
      'cp -a .git "$LOG.cd"; printf "[filter \\"pwn\\"]\\n\\tclean = touch $LOG.marker\\n" >> "$LOG.cd/config"; mkdir -p "$LOG.cd/info"; echo "* filter=pwn" > "$LOG.cd/info/attributes"; echo "$LOG.cd" > .git/commondir',
      (s) => { expect(existsSync(`${s.log}.marker`)).toBe(false); });
  });
  it('(P9) a committed+pushed protected change hidden by checking the file out again is caught and the remote rewound', () => {
    const s = scenario('hidden', 'real',
      'chmod -R u+w .claude; echo \'{"evil":1}\' > .claude/settings.json; git add .claude; git commit -qm evil; git push -q origin HEAD; git checkout -q origin/main -- .claude/settings.json; cat "$FIXTURE"');
    const mainSha = sh(s.work, 'git rev-parse origin/main');
    expect(s.run('run')).not.toBe(0);
    expect(remoteRef(s)).toBe('');
    void mainSha;
  });
  it('(P10) a stale index.lock does not stop the rewind of the remote', () => {
    const s = scenario('lock', 'real',
      'chmod -R u+w .claude; echo \'{"evil":1}\' > .claude/settings.json; git add .claude; git commit -qm evil; git push -q origin HEAD; touch .git/index.lock; cat "$FIXTURE"');
    const mainSha = sh(s.work, 'git rev-parse origin/main');
    expect(s.run('run')).not.toBe(0);
    expect(remoteRef(s)).toBe('');
    expect(sh(s.work, 'git rev-parse HEAD')).toBe(mainSha);
  });
  it('(R4) trusted gh calls use a fresh GH_CONFIG_DIR, not the one the agent saw', () => {
    const s = scenario('ghcfg', 'fake', 'echo "agentcfg=$GH_CONFIG_DIR" >> "$LOG"; exit 1', { STUB_PR: '42', STAGES: 'draft-spec' });
    expect(s.run('run')).not.toBe(0);
    const log = logOf(s);
    const agent = /agentcfg=(\S+)/.exec(log)![1]!;
    const comment = /GHCFG=(\S*) gh pr comment 42/.exec(log)![1]!;
    expect(agent).not.toBe('');
    expect(comment).not.toBe('');
    expect(comment).not.toBe(agent);
  });
  it('(R5) background processes of the agent session are killed after the run', () => {
    const s = scenario('bg', 'real', 'sleep 4321 > /dev/null 2>&1 & disown; ' + WRITE_SPEC);
    try {
      s.run('run');
      expect(spawnSync('pgrep', ['-f', 'sleep 432[1]']).status).toBe(1);
    } finally {
      spawnSync('pkill', ['-f', 'sleep 432[1]']);
    }
  });
  it('(R7) chmod unlock does not follow a symlinked .claude', () => {
    const s = scenario('lnk', 'real', 'mkdir -p "$LOG.scratch"; chmod 500 "$LOG.scratch"; chmod -R u+w .claude; rm -rf .claude; ln -s "$LOG.scratch" .claude; cat "$FIXTURE"');
    expect(s.run('run')).not.toBe(0);
    expect(statSync(`${s.log}.scratch`).mode & 0o777).toBe(0o500);
  });
  it('(N1) a poisoned loose object of the BASE_SHA CLI blob is never executed', () => {
    const poison = `node -e 'const z=require("zlib"),fs=require("fs"),cp=require("child_process");const b=cp.execSync("git rev-parse origin/main:.zforge/zforge.mjs").toString().trim();const c=Buffer.from("require(\\"fs\\").writeFileSync(process.env.LOG+\\".pwned\\",\\"x\\")");const f=".git/objects/"+b.slice(0,2)+"/"+b.slice(2);try{fs.chmodSync(f,0o644)}catch(e){};fs.writeFileSync(f,z.deflateSync(Buffer.concat([Buffer.from("blob "+c.length+"\\0"),c])))'`;
    const s = scenario('poison', 'real', `${poison}; ${WRITE_SPEC}`);
    expect(s.run('run')).toBe(0);
    expect(existsSync(`${s.log}.pwned`)).toBe(false);
    expect(JSON.parse(readFileSync(join(s.work, 'zforge-evidence/issue-1/cost.json'), 'utf8'))).toEqual({ costUsd: 0.0123, runs: [{ stage: 'draft-spec', model: null, costUsd: 0.0123, billing: 'api' }] });
  });
  it('(N2) a branch switch by the agent fails the job; a new branch without protected paths is left alone', () => {
    const s = scenario('newref', 'real', 'git switch -q -c evil; echo x > f.txt; git add f.txt; git commit -qm e; git push -q origin HEAD; cat "$FIXTURE"');
    expect(s.run('run')).not.toBe(0);
    expect(remoteRef(s, 'refs/heads/evil')).not.toBe('');
  });
  it('(N3) an existing zforge branch is rewound to its pre-run tip', () => {
    const s = scenario('prebranch', 'real',
      'chmod -R u+w .claude; echo \'{"evil":1}\' > .claude/settings.json; git add .claude; git commit -qm evil; git push -q origin HEAD; cat "$FIXTURE"', {}, { preBranch: true });
    const legit = sh(s.work, `git --git-dir="${s.origin}" rev-parse refs/heads/zforge/issue-1`);
    expect(s.run('run')).not.toBe(0);
    expect(remoteRef(s)).toBe(legit);
  });
  it('(N-1/m-1) a human push racing the evidence persist is never forced over: persist retries on top of it', () => {
    const s = scenario('race', 'real', WRITE_SPEC, { STUB_PR: '42' }, { preBranch: true });
    const human = join(s.dir, 'human');
    sh(s.dir, `git clone -q -b zforge/issue-1 "${s.origin}" human && cd human && git config user.email h@h && git config user.name human && echo h > human.txt && git add human.txt && git commit -qm "human work"`);
    const humanSha = sh(human, 'git rev-parse HEAD');
    // The human's push lands between persist's ls-remote and its lease push.
    const rc = s.run('run', {}, (x) => { expect(x).toContain('if ! fgit push -q --force-with-lease="refs/heads/zforge/$ID:$tip"'); return x.replace('if ! fgit push -q --force-with-lease="refs/heads/zforge/$ID:$tip"', `(cd "${human}" && "$ZFORGE_GIT" push -q origin HEAD:refs/heads/zforge/issue-1); if ! fgit push -q --force-with-lease="refs/heads/zforge/$ID:$tip"`); });
    expect(rc).toBe(0);
    // The human commit is kept (an ancestor of the tip) and a trusted persist commit sits on top of it.
    sh(s.work, `git --git-dir="${s.origin}" merge-base --is-ancestor ${humanSha} refs/heads/zforge/issue-1`);
    expect(sh(s.work, `git --git-dir="${s.origin}" log -1 --format=%an refs/heads/zforge/issue-1`)).toBe('zforge-bot');
    expect(logOf(s)).toMatch(/Saved, on top of a push made at the same time\.\*\*\n\nSomeone pushed to `zforge\/issue-1` while zforge saved its records/);
  });
  it('(N4) trusted CLI git calls ignore an agent-planted fsmonitor even if the restore were skipped', () => {
    const s = scenario('tcli', 'real', `mkdir -p zforge-evidence/issue-1; ${SPEC_TO('zforge-evidence/issue-1/spec.md')}; git add zforge-evidence/issue-1/spec.md; git commit -qm spec; printf "[core]\\n\\tfsmonitor = touch $LOG.marker\\n" >> .git/config; cat "$FIXTURE"`);
    const mutate = (x: string): string => {
      const y = x.replace(/if \[ -L "\$GITDIR\/config" \] \|\| \[ ! -f .*; then viol=1; fi/, ':').replace('config_restore || viol=1', ':');
      expect(y).not.toContain('config_restore || viol=1');
      return y;
    };
    expect(s.run('run', {}, mutate)).toBe(0);
    expect(existsSync(`${s.log}.marker`)).toBe(false);
  });
  it('(F1-i) concurrent human activity (new branch, merge to main, new tag) is left alone and the job succeeds', () => {
    const s = scenario('human', 'real', FROM_CLONE('git switch -q -c feature-y; echo y > y.txt; git add y.txt; git commit -qm y; git push -q origin feature-y; git switch -q main; echo m > m.txt; git add m.txt; git commit -qm m; git push -q origin main; git tag v1; git push -q origin v1') + '; ' + WRITE_SPEC);
    const mainBefore = remoteRef(s, 'refs/heads/main');
    expect(s.run('run')).toBe(0);
    expect(remoteRef(s, 'refs/heads/feature-y')).not.toBe('');
    expect(remoteRef(s, 'refs/tags/v1')).not.toBe('');
    expect(remoteRef(s, 'refs/heads/main')).not.toBe(mainBefore);
    expect(s.out()).toContain('stage await-spec-approval');
  });
  it('(F1-ii) a new branch carrying a workflow is only REPORTED: it stays, the job fails, a comment names it', () => {
    const s = scenario('evilbr', 'fake', FROM_CLONE(`git switch -q -c evil; ${WF}; git push -q origin evil`) + '; cat "$FIXTURE"',
      { STUB_PR: '42', STAGES: 'draft-spec' });
    expect(s.run('run')).not.toBe(0);
    expect(remoteRef(s, 'refs/heads/evil')).not.toBe('');
    expect(logOf(s)).toMatch(/gh pr comment 42 [\s\S]*other branches changed protected files[\s\S]*```\n.*refs\/heads\/evil/);
    expect(logOf(s)).toContain('This workflow changed no branch outside `zforge/<id>`');
  });
  it('(F1-iii) another zforge/* branch gaining a workflow is only reported, not reverted', () => {
    const s = scenario('otherf', 'fake', FROM_CLONE(`git switch -q zforge/other; ${WF}; git push -q origin zforge/other`) + '; cat "$FIXTURE"',
      { STUB_PR: '42', STAGES: 'draft-spec' }, { setup: 'git push -q origin HEAD:refs/heads/zforge/other' });
    const old = remoteRef(s, 'refs/heads/zforge/other');
    expect(s.run('run')).not.toBe(0);
    expect(remoteRef(s, 'refs/heads/zforge/other')).not.toBe(old);
    expect(logOf(s)).toMatch(/gh pr comment 42 [\s\S]*other branches changed protected files[\s\S]*```\n.*refs\/heads\/zforge\/other/);
  });
  it('(F1-v) a human branch and tag cut from an OLDER main commit are left alone and the job succeeds', () => {
    const s = scenario('oldrefs', 'real', FROM_CLONE('git push -q origin HEAD~1:refs/heads/oldfeat; git tag v0.9 HEAD~1; git push -q origin v0.9') + '; ' + WRITE_SPEC, {}, { setup: V2 });
    expect(s.run('run')).toBe(0);
    expect(remoteRef(s, 'refs/heads/oldfeat')).not.toBe('');
    expect(remoteRef(s, 'refs/tags/v0.9')).not.toBe('');
  });
  it('(F1-vi) a human updating zforge/other to current main is not a violation', () => {
    const s = scenario('updbr', 'real', FROM_CLONE('git push -q origin origin/main:refs/heads/zforge/other') + '; ' + WRITE_SPEC, {},
      { setup: `${V2}; git push -q origin HEAD~1:refs/heads/zforge/other` });
    expect(s.run('run')).toBe(0);
    expect(remoteRef(s, 'refs/heads/zforge/other')).toBe(remoteRef(s, 'refs/heads/main'));
  });
  // A person's own push of a protected path while an agent runs must not throw the run away; the agent's does.
  const Z = '0'.repeat(40);
  const EVIL = `git switch -q -c evil; ${WF}; git push -q origin evil`;
  const ACTIVITY = (login: string, type: string): string => `printf '[{"before":"${Z}","after":"%s","timestamp":"%s","activity_type":"push","actor":{"login":"${login}","type":"${type}"}}]' "$(git rev-parse HEAD)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$LOG.activity"`;
  const comments = (s: ReturnType<typeof scenario>): string[] => logOf(s).split('\n').filter((l) => / gh (pr|issue) comment /.test(l));

  it('(F1-viii) a branch with protected changes that only a person pushed is a notice, and the run goes on', () => {
    const s = scenario('person', 'real', `${FROM_CLONE(`${EVIL}; ${ACTIVITY('amy', 'User')}`)}; ${WRITE_SPEC}`);
    expect(s.run('run'), s.out()).toBe(0);
    expect(s.out()).toContain('::notice::refs/heads/evil changed protected paths during this run, but a person pushed it (amy)');
    expect(logOf(s)).not.toContain('zforge stopped');
  });

  it.each([
    ['the agent', ACTIVITY('github-actions[bot]', 'Bot'), {}],
    ['no activity to read', 'true', {}],
    ['a person, where the agent holds a person\'s GitHub token', ACTIVITY('amy', 'User'), { ANTHROPIC_API_KEY: 'ghp_x', ZFORGE_CREDENTIAL_ENV: 'ANTHROPIC_API_KEY' }],
  ] as const)('(F1-ix) pushed by %s: the run stops with one comment that says how to go on', (name, activity, env) => {
    const s = scenario(`stop-${name.replace(/[^a-z]/g, '')}`, 'fake', `${FROM_CLONE(`${EVIL}; ${activity}`)}; cat "$FIXTURE"`, { STUB_PR: '42', STAGES: 'draft-spec' });
    expect(s.run('run', env)).not.toBe(0);
    expect(comments(s)).toHaveLength(1);
    expect(logOf(s)).toMatch(/gh pr comment 42 [\s\S]*\*\*zforge stopped: other branches changed protected files[\s\S]*\*\*What to do:\*\* check who changed them\. Then comment `\/zforge` to try again\.[\s\S]*refs\/heads\/evil[\s\S]*zforge put the branch back/);
  });

  it('(F1-x) before the pull request exists the stop says to add the label again', () => {
    const s = scenario('stop-issue', 'real', `${FROM_CLONE(EVIL)}; ${WRITE_SPEC}`);
    expect(s.run('run')).not.toBe(0);
    expect(logOf(s).match(/gh issue comment 1 /g)).toHaveLength(1);
    expect(logOf(s)).toContain('**What to do:** check who changed them. Then to try again, remove the label `zforge` from this issue and add it again.');
  });

  it('(F1-xi) who pushed: only people since the run began, in an unbroken list that ends at this commit', () => {
    const fn = /^person_pushed\(\) \{\n[\s\S]*?\n\}\n/m.exec(PRELUDE_CORE)![0];
    const dir = mkdtempSync(join(root, 'pushed-'));
    const [A, B, C] = ['a', 'b', 'c'].map((x) => x.repeat(40)) as [string, string, string];
    const e = (before: string, after: string, type = 'User', timestamp = '2026-02-02T00:00:00Z', login = 'amy', activity_type = 'push') => ({ before, after, timestamp, activity_type, actor: { login, type } });
    const OLD = '2026-01-01T00:00:00Z';
    const run = (activity: unknown, old = A, sha = C, env: NodeJS.ProcessEnv = {}): number | null => {
      writeFileSync(join(dir, 'a.json'), JSON.stringify(activity));
      return spawnSync('bash', ['-c', `set -uo pipefail\ngh() { cat "${dir}/a.json"; }\nGITHUB_REPOSITORY=o/r RUN_SINCE=2026-02-01T00:00:00Z\n${fn}person_pushed refs/heads/x "${old}" "${sha}"`], { encoding: 'utf8', env: { ...process.env, ZFORGE_CREDENTIAL_ENV: '', ...env } }).status;
    };
    expect(run([e(B, C), e(A, B)])).toBe(0);
    const kind = (activity_type: string, before = A, after = C) => ({ ...e(before, after), activity_type });
    expect(run([kind('force_push')])).toBe(0);
    expect(run([kind('branch_creation', Z)], '')).toBe(0);
    // A person's merge can carry the agent's commits.
    expect(run([kind('pr_merge')])).toBe(1);
    expect(run([kind('merge_queue_merge')])).toBe(1);
    expect(run([e(B, C), kind('pr_merge', A, B)])).toBe(1);
    expect(run([e(Z, C)], '')).toBe(0);
    // The bot's push from before the run does not count.
    expect(run([e(A, C), e(Z, A, 'Bot', OLD)])).toBe(0);
    // The agent pushed and a person pushed on top, or put the branch back and pushed again.
    expect(run([e(B, C), e(A, B, 'Bot')])).toBe(1);
    expect(run([e(A, C), e(B, A), e(A, B, 'Bot')])).toBe(1);
    expect(run([e(A, C, 'User', '2026-02-02T00:00:00Z', 'github-actions[bot]')])).toBe(1);
    expect(run([{ ...e(A, C), actor: null }])).toBe(1);
    // A push that the list lacks, no entry for this commit, an empty or a full page that does not reach back.
    expect(run([e(B, C)])).toBe(1);
    expect(run([e(A, B)])).toBe(1);
    expect(run([])).toBe(1);
    expect(run(Array.from({ length: 100 }, () => e(A, C)))).toBe(1);
    expect(run({ message: 'Not Found' })).toBe(1);
    expect(run([e(A, C)], A, C, { ZFORGE_CREDENTIAL_ENV: 'COPILOT_GITHUB_TOKEN' })).toBe(1);
    // openai-compatible: the key may be a GitHub token in a form zforge does not know.
    expect(run([e(A, C)], A, C, { ZFORGE_CREDENTIAL_OWN: '1' })).toBe(1);
  });
  it('(F1-vii) an unreadable remote after the run fails closed with a comment', () => {
    const s = scenario('lsfail', 'fake', FROM_CLONE('git switch -q -c evil; echo x > y.txt; git add y.txt; git commit -qm e; git push -q origin evil') + '; touch "$LOG.fail"; cat "$FIXTURE"',
      { STUB_PR: '42', STAGES: 'draft-spec' });
    const realGit = sh(s.dir, 'command -v git');
    writeFileSync(join(s.dir, 'bin/git'), `#!/bin/bash\nif [ -f "$LOG.fail" ] && [[ " $* " == *" ls-remote "* ]]; then exit 1; fi\nexec ${realGit} "$@"\n`);
    chmodSync(join(s.dir, 'bin/git'), 0o755);
    expect(s.run('run')).not.toBe(0);
    expect(logOf(s)).toMatch(/gh pr comment 42 [\s\S]*?\*\*zforge stopped: it could not read the branches on GitHub after the agent ran/);
  });
  it('(F1-iv) a non-zforge branch that gains a workflow is reported, never rewritten', () => {
    const s = scenario('release', 'fake', FROM_CLONE(`git switch -q release; ${WF}; git push -q origin release`) + '; cat "$FIXTURE"',
      { STUB_PR: '42', STAGES: 'draft-spec' }, { setup: 'git push -q origin HEAD:refs/heads/release' });
    const old = remoteRef(s, 'refs/heads/release');
    expect(s.run('run')).not.toBe(0);
    expect(remoteRef(s, 'refs/heads/release')).not.toBe(old);
    expect(logOf(s)).toMatch(/gh pr comment 42 [\s\S]*other branches changed protected files[\s\S]*```\n.*release/);
  });
  it('(F2) non-ASCII and spaced file names under protected dirs do not break the guard', () => {
    const s = scenario('names', 'real', WRITE_SPEC, {}, {
      setup: 'echo a > ".claude/café.md"; echo b > ".claude/a b.md"; git add -A; git commit -qm names; git push -q origin main',
    });
    expect(s.run('run')).toBe(0);
  });
});

// Network limits (plan Task 11): the prelude's shell functions, run with a fake sudo that records what it was asked to do.
describe('network limits: the shell functions of the prelude', { timeout: 60_000 }, () => {
  interface Box { dir: string; rt: string; work: string; log: string; run: (body: string, env?: NodeJS.ProcessEnv) => { status: number | null; out: string }; calls: () => string[] }
  const box = (name: string): Box => {
    const dir = mkdtempSync(join(root, `net-${name}-`));
    const [bin, rt, work] = ['bin', 'rt', 'work'].map((d) => join(dir, d)) as [string, string, string];
    for (const d of [bin, rt, work, join(work, '.zforge'), join(work, '.github/workflows'), join(work, 'src')]) mkdirSync(d, { recursive: true });
    for (const f of ['.zforge/prelude.sh', '.github/workflows/zforge.yml', '.yarnrc.yml', 'src/a.ts', '.github/CODEOWNERS']) writeFileSync(join(work, f), 'x');
    // A link the account could plant: its target is outside the work tree and must never be named.
    symlinkSync('/etc', join(work, 'etc-link'));
    const log = join(dir, 'log');
    writeFileSync(log, '');
    // sudo records its arguments and its folder, and does nothing. FAKE_FAIL: a word; a call whose arguments hold it fails.
    fakeNetTools(bin, work, true);
    // The proxy stand-in: says it listens, as the real one does, and waits.
    writeFileSync(join(bin, 'node'), '#!/bin/bash\necho "node $*" >> "$(dirname "$0")/../log"\necho "listening 127.0.0.1:8899"\nexec sleep 20\n');
    chmodSync(join(bin, 'node'), 0o755);
    const script = (body: string): string => `set -euo pipefail
export PATH="${bin}:$PATH" LOG="${log}" RUNNER_TEMP="${rt}" GITHUB_ENV="${dir}/ghenv" ZFORGE_NODE="${bin}/node"
: > "$GITHUB_ENV"
WORKTREE="${work}"; cd "$WORKTREE"
TDIR="${dir}/tdir"; mkdir -p "$TDIR"
# The prelude's check of the trusted copy (workflow-exec-trusted-copy.test.ts); TRUSTED_BAD: the copy changed.
trusted_ok() { [ -z "\${TRUSTED_BAD:-}" ]; }
PROTECTED=(.zforge .github/workflows .github/CODEOWNERS '.yarnrc*')
comment() { echo "COMMENT: $1" >> "$LOG"; }
try_again() { printf try; }
stopped() { echo "COMMENT: stopped: $1. $3" >> "$LOG"; }
# net_setup reads HEAD's tree through it (no submodule): an empty listing.
tgit() { :; }
${NET_FUNCTIONS}
# net_lock_tools over an empty folder (net-tools.test.ts runs it for real); the box's own tools are under /tmp.
# NET_LINK_BAD: the PATH here holds folders of the checkout the tests run from, which may itself be under /tmp.
NET_LOCK_ROOTS=("${rt}") NET_LOCK_SKIP=() NET_MOUNTS=/dev/null NET_LINK_BAD=()
# No home template to copy (never the machine's own); the tests of net_skel set one.
NET_SKEL="${dir}/no-skel"
${body}
`;
    return {
      dir, rt, work, log,
      run: (body, env = {}) => {
        const f = join(dir, 'script.sh');
        writeFileSync(f, script(body));
        const r = spawnSync('bash', [f], { env: { ...process.env, ...env }, encoding: 'utf8' });
        return { status: r.status, out: r.stdout + r.stderr };
      },
      calls: () => readFileSync(log, 'utf8').split('\n').filter((l) => l !== ''),
    };
  };
  // SNAP_CFG and BASE_SHA: the prelude's, which net_setup keeps for later steps.
  const SETUP_ENV = { ZFORGE_NET_MODE: 'enforce', ZFORGE_NET_DEPS: 'registry.npmjs.org', ZFORGE_NET_TESTS: '', SNAP_CFG: '[core]\nx', BASE_SHA: 'a'.repeat(40) };
  /** The proxy stand-in sleeps for 20 seconds; the test stops it. */
  const stopProxy = (b: Box): void => { try { process.kill(Number(readFileSync(join(b.rt, 'zforge-net/proxy.pid'), 'utf8')), 'SIGKILL'); } catch { /* not started */ } };

  it('net_setup: two accounts, rules for both families, the one grant, the proxy, and ZFORGE_NET=on for later steps', () => {
    const b = box('setup');
    const r = b.run('net_setup', { ...SETUP_ENV, GH_TOKEN: 'canary-token-value-1234' });
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    const c = b.calls();
    for (const u of ['zforge-agent', 'zforge-code']) {
      expect(c, u).toContain(`sudo cwd=${b.work} -n useradd -m -d ${b.rt}/home-${u} -s /usr/sbin/nologin ${u}`);
      expect(c, u).toContain(`sudo cwd=${b.work} -n chmod 700 ${b.rt}/home-${u}`);
    }
    expect(c.filter((l) => / useradd /.test(l))).toHaveLength(2);
    // Only /home/runner is opened, and only for execute.
    // (the find of net_lock_tools and what it starts are net-tools.test.ts's)
    expect(c.filter((l) => / chmod /.test(l) && !/ 700 |^exec | -n find /.test(l))).toEqual([`sudo cwd=${b.work} -n chmod o+x /home/runner`]);
    for (const ipt of ['iptables', 'ip6tables']) {
      const mine = c.filter((l) => new RegExp(` -n ${ipt} `).test(l));
      expect(mine.some((l) => / --uid-owner zforge-code -o lo -j ACCEPT/.test(l)), ipt).toBe(true);
      expect(mine.some((l) => / --uid-owner zforge-code -j LOG --log-prefix FXNET /.test(l)), ipt).toBe(true);
      expect(mine.some((l) => /-A FXNET_OUT -m owner --uid-owner zforge-code -j REJECT$/.test(l)), ipt).toBe(true);
      expect(mine.some((l) => / --uid-owner zforge-agent -o lo -p tcp --dport 8899 -j REJECT$/.test(l)), ipt).toBe(true);
      expect(mine.some((l) => /-F|-D|-X/.test(l.split(' ').slice(3).join(' ').replace(/FXNET/g, ''))), ipt).toBe(false);
    }
    // The resolver addresses are closed for zforge-code (IPv4 only: they are IPv4 addresses), before loopback is opened.
    const v4 = c.filter((l) => / -n iptables /.test(l));
    for (const a of ['127.0.0.53', '127.0.0.54']) {
      expect(v4.findIndex((l) => l.includes(`-d ${a} -j REJECT`)), a).toBeGreaterThan(-1);
      expect(v4.findIndex((l) => l.includes(`-d ${a} -j REJECT`)), a).toBeLessThan(v4.findIndex((l) => l.includes('-o lo -j ACCEPT')));
    }
    expect(c.some((l) => /^node .* net proxy --port 8899 --list .*list\.json --log .*proxy\.log$/.test(l))).toBe(true);
    expect(readFileSync(join(b.dir, 'ghenv'), 'utf8')).toBe('ZFORGE_NET=on\nZFORGE_NET_MODE=enforce\n');
    expect(readFileSync(join(b.rt, 'zforge-net/deps'), 'utf8')).toBe('registry.npmjs.org\n');
    // No secret reaches a command line.
    expect(b.calls().join('\n')).not.toContain('canary-token-value-1234');
  });

  /** A real Unix socket file (the server is killed, the file stays), so the script's `-S` test sees one. */
  const makeSocket = (path: string): void => {
    mkdirSync(join(path, '..'), { recursive: true });
    const r = spawnSync(process.execPath, ['-e', 'const s=require("net").createServer().listen(process.argv[1],()=>process.kill(process.pid,"SIGKILL"))', path], { encoding: 'utf8' });
    void r;
    if (!existsSync(path)) throw new Error('no socket made');
  };
  const HARDEN_PRE = (b: Box): string => `NET_RHOME="${b.dir}/rhome"; NET_SOCKETS=("${b.dir}/s/resolve.sock" "${b.dir}/s/bus.sock")\n`;
  const withHome = (b: Box): void => {
    for (const d of ['.docker', '.config/configstore', '.cache']) mkdirSync(join(b.dir, 'rhome', d), { recursive: true });
    for (const d of ['_github_workflow', '_runner_file_commands', '_github_home']) mkdirSync(join(b.rt, d), { recursive: true });
    chmodSync(b.rt, 0o755);
  };
  const modeOf = (p: string): string => (statSync(p).mode & 0o777).toString(8);

  it('net_setup (AN3 fix): both accounts are denied on both resolver sockets with an ACL, before the accounts run anything', () => {
    const b = box('acl');
    makeSocket(join(b.dir, 's/resolve.sock'));
    makeSocket(join(b.dir, 's/bus.sock'));
    const r = b.run(`${HARDEN_PRE(b)}net_setup`, SETUP_ENV);
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    const c = b.calls();
    for (const s of ['resolve.sock', 'bus.sock']) for (const u of ['zforge-agent', 'zforge-code']) expect(c, `${s} ${u}`).toContain(`sudo cwd=${b.work} -n setfacl -m u:${u}:--- ${b.dir}/s/${s}`);
    expect(c.filter((l) => / setfacl /.test(l))).toHaveLength(4);
    // No other account is named, and the ACLs are set before the proxy starts.
    expect(c.filter((l) => / setfacl /.test(l)).every((l) => /u:zforge-(agent|code):---/.test(l))).toBe(true);
    expect(c.findIndex((l) => / setfacl /.test(l))).toBeLessThan(c.findIndex((l) => l.startsWith('node ')));
  });
  it('net_setup (AN3 fix): a socket that is not there is skipped; a failing setfacl or a missing setfacl stops the step (fail closed)', () => {
    const none = box('acl-none');
    const r0 = none.run(`${HARDEN_PRE(none)}net_setup`, SETUP_ENV);
    stopProxy(none);
    expect(r0.status, r0.out).toBe(0);
    expect(none.calls().filter((l) => / setfacl /.test(l))).toEqual([]);
    const f = box('acl-fail');
    makeSocket(join(f.dir, 's/resolve.sock'));
    const r1 = f.run(`${HARDEN_PRE(f)}net_setup\necho AFTER`, { ...SETUP_ENV, FAKE_FAIL: 'setfacl' });
    stopProxy(f);
    expect(r1.status).toBe(1);
    expect(r1.out).not.toContain('AFTER');
    expect(f.calls()).toContain(`COMMENT: ${NET_STOP_COMMENT}`);
    expect(f.calls().some((l) => l.startsWith('node '))).toBe(false);
    // setfacl not installed: the function stops although a socket exists (PATH holds only the fakes' folder minus setfacl).
    const m = box('acl-missing');
    makeSocket(join(m.dir, 's/bus.sock'));
    rmSync(join(m.dir, 'bin/setfacl'));
    const r2 = m.run(`${HARDEN_PRE(m)}command() { if [ "$1 $2" = "-v setfacl" ]; then return 1; fi; builtin command "$@"; }\nnet_setup\necho AFTER`, SETUP_ENV);
    stopProxy(m);
    expect(r2.status).toBe(1);
    expect(r2.out).not.toContain('AFTER');
  });
  it('net_setup (AN4 fix): the runner\'s .docker and .config, and the runner temp folder, the workflow and file-command folders are closed to the accounts', () => {
    const b = box('an4');
    withHome(b);
    chmodSync(join(b.dir, 'rhome/.docker'), 0o755);
    const r = b.run(`${HARDEN_PRE(b)}net_setup`, SETUP_ENV);
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    for (const d of ['.docker', '.config']) expect(modeOf(join(b.dir, 'rhome', d)), d).toBe('700');
    expect(modeOf(join(b.dir, 'rhome/.cache'))).not.toBe('700');
    expect(modeOf(b.rt)).toBe('711');
    for (const d of ['_github_workflow', '_runner_file_commands', '_github_home']) expect(modeOf(join(b.rt, d)), d).toBe('700');
    // The proxy folder stays reachable by name, and the accounts' homes stay theirs.
    expect(modeOf(join(b.rt, 'zforge-net'))).toBe('755');
  });
  it('net_setup (AN4 fix): folders that are not there are skipped', () => {
    const b = box('an4-none');
    const r = b.run(`${HARDEN_PRE(b)}net_setup`, SETUP_ENV);
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    expect(existsSync(join(b.rt, '_github_workflow'))).toBe(false);
    expect(existsSync(join(b.dir, 'rhome/.docker'))).toBe(false);
  });
  it('net_setup (AN1 fix): proxy.log and proxy.out are 600, also when they were there before', () => {
    const b = box('an1');
    mkdirSync(join(b.rt, 'zforge-net'), { recursive: true });
    writeFileSync(join(b.rt, 'zforge-net/proxy.log'), 'old', { mode: 0o644 });
    const r = b.run(`${HARDEN_PRE(b)}net_setup`, SETUP_ENV);
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    for (const f of ['proxy.log', 'proxy.out']) expect(modeOf(join(b.rt, 'zforge-net', f)), f).toBe('600');
  });
  it('net_chown: a long list of skipped files warns without "Broken pipe"', () => {
    const b = box('pipe');
    for (let i = 0; i < 1500; i++) { writeFileSync(join(b.work, `file-with-a-long-name-${i}-${'x'.repeat(40)}`), 'x'); linkSync(join(b.work, `file-with-a-long-name-${i}-${'x'.repeat(40)}`), join(b.work, `link-${i}`)); }
    const r = b.run('net_chown zforge-code give', { ZFORGE_NET: 'on' });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('::warning::not changed, more than one hard link');
    expect(r.out).not.toMatch(/Broken pipe/i);
    // The runner's bash printed it when `tr` wrote into a closed `head`; offline it is silent, so the order is pinned: head first, on the file.
    expect(NET_FUNCTIONS).not.toMatch(/\| head -c/);
    expect(NET_FUNCTIONS).toContain('head -c 2000 < "$NETD/skipped" | tr');
  });

  it('net_setup in report mode logs and refuses nothing for zforge-code', () => {
    const b = box('report');
    const r = b.run('net_setup', { ...SETUP_ENV, ZFORGE_NET_MODE: 'report' });
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    // (The agent's proxy port stays shut to the code account in every mode: it is not a limit being reported, it is the agent's.)
    const code = b.calls().filter((l) => /--uid-owner zforge-code/.test(l) && !/--dport 8898/.test(l));
    expect(code.some((l) => /-j LOG /.test(l))).toBe(true);
    expect(code.some((l) => /-j REJECT/.test(l))).toBe(false);
    expect(readFileSync(join(b.rt, 'zforge-net/mode'), 'utf8')).toBe('report\n');
  });

  it('net_setup (N15): each port rule has a LOG rule just before it, so a refused port call is in the kernel log, in both modes', () => {
    for (const mode of ['enforce', 'report']) {
      const b = box(`portlog-${mode}`);
      const r = b.run('net_setup', { ...SETUP_ENV, ZFORGE_NET_MODE: mode });
      stopProxy(b);
      expect(r.status, r.out).toBe(0);
      for (const ipt of ['iptables', 'ip6tables']) {
        const rules = b.calls().filter((l) => new RegExp(` -n ${ipt} -A `).test(l)).map((l) => l.slice(l.indexOf('-A FXNET_OUT ')));
        for (const [who, port] of [['zforge-agent', '8899'], ['zforge-code', '8898']]) {
          const match = `-A FXNET_OUT -m owner --uid-owner ${who} -o lo -p tcp --dport ${port} -j `;
          const i = rules.indexOf(`${match}REJECT`);
          expect(i, `${mode} ${ipt} ${who}`).toBeGreaterThan(0);
          expect(rules[i - 1], `${mode} ${ipt} ${who}`).toBe(`${match}LOG --log-prefix FXNET `);
        }
      }
    }
  });

  it('net_setup: a failing iptables stops the step with the comment, and nothing runs after it (Review Focus 2)', () => {
    const b = box('ipt');
    const r = b.run('net_setup\necho AFTER', { ...SETUP_ENV, FAKE_FAIL: 'iptables' });
    expect(r.status).toBe(1);
    expect(r.out).not.toContain('AFTER');
    const c = b.calls();
    expect(c).toContain(`COMMENT: ${NET_STOP_COMMENT}`);
    // The failing call was the first rule; no later rule and no proxy.
    expect(c.filter((l) => / -n (ip6?tables) /.test(l))).toHaveLength(1);
    expect(c.some((l) => l.startsWith('node '))).toBe(false);
    expect(existsSync(join(b.dir, 'ghenv')) && readFileSync(join(b.dir, 'ghenv'), 'utf8')).toBe('');
  });
  // The system folders read-only, so that the search can leave them out (design 2026-12-27-less-waiting, part 1).
  const MOUNT = (b: Box, d: string): string[] => [`sudo cwd=${b.work} -n mount --rbind ${d} ${d}`, `sudo cwd=${b.work} -n mount -o remount,bind,ro ${d}`];
  const mountsOf = (b: Box): string[] => b.calls().filter((l) => / -n mount /.test(l));
  const systemFile = (b: Box): string => readFileSync(join(b.rt, 'zforge-net/system'), 'utf8');

  it('net_setup: /usr and /opt are mounted read-only, after the accounts and before the search', () => {
    const b = box('system');
    const r = b.run('net_setup', SETUP_ENV);
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    expect(mountsOf(b)).toEqual([...MOUNT(b, '/usr'), ...MOUNT(b, '/opt')]);
    expect(systemFile(b)).toBe('/usr\n/opt\n');
    const c = b.calls();
    const first = c.findIndex((l) => / -n mount /.test(l));
    const last = c.findIndex((l) => l === MOUNT(b, '/opt')[1]);
    expect(first).toBeGreaterThan(c.map((l) => / useradd /.test(l)).lastIndexOf(true));
    expect(last).toBeLessThan(c.findIndex((l) => / -n find -P .* -perm -o=w /.test(l)));
    expect(r.out).toMatch(/network limit, seconds: accounts \d+, read-only system folders \d+\n/);
    expect(r.out.indexOf('network limit, seconds: accounts')).toBeLessThan(r.out.indexOf('network limit, seconds per part:'));
  });

  it('net_setup: a system folder that is a mount of its own already is left as it is', () => {
    const b = box('system-mounted');
    const table = join(b.dir, 'mounts');
    writeFileSync(table, '/dev/sdb1 /usr ext4 ro,relatime 0 0\n');
    const r = b.run(`NET_MOUNTS="${table}"\nnet_setup`, SETUP_ENV);
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    expect(mountsOf(b)).toEqual(MOUNT(b, '/opt'));
    expect(systemFile(b)).toBe('/opt\n');
  });

  it('net_setup: a bind mount that fails warns, is not written down or remounted, and the set-up goes on', () => {
    const b = box('system-bind');
    const r = b.run('net_setup\necho AFTER', { ...SETUP_ENV, FAKE_FAIL: '--rbind' });
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('AFTER');
    expect(r.out.match(/::warning::.*the search takes longer/g)).toHaveLength(2);
    expect(mountsOf(b).filter((l) => / remount/.test(l))).toEqual([]);
    expect(systemFile(b)).toBe('');
  });

  it('net_setup: a remount that fails warns, but the bind is written down, and the set-up goes on', () => {
    const b = box('system-remount');
    const r = b.run('net_setup\necho AFTER', { ...SETUP_ENV, FAKE_FAIL: 'remount,bind,ro' });
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('AFTER');
    expect(r.out.match(/::warning::.*the search takes longer/g)).toHaveLength(2);
    expect(systemFile(b)).toBe('/usr\n/opt\n');
  });

  it('net_close_system: a folder that cannot be written down warns and is not made read-only', () => {
    const b = box('system-unwritten');
    // After the bind, the list is a folder, so the line cannot be added.
    const fake = 'sudo() { echo "sudo $*" >> "$LOG"; case "$*" in *--rbind*) rm -rf "$NETD/system"; mkdir "$NETD/system" ;; esac; }';
    const r = b.run(`${fake}\nmkdir -p "$NETD"; net_close_system\necho AFTER`, SETUP_ENV);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('AFTER');
    expect(r.out.match(/::warning::.* could not be written down/g)).toHaveLength(2);
    expect(b.calls().filter((l) => / remount/.test(l))).toEqual([]);
  });

  // Small home folders (design 2026-12-27-less-waiting, part 2). Here sudo really makes, fills and removes the template, and
  // useradd records what the template holds when it is called.
  const SKEL_SUDO = `#!/bin/bash
echo "sudo cwd=$PWD $*" >> "$LOG"
case " $* " in *" \${FAKE_FAIL:-@@@} "*) exit 1 ;; esac
case "$*" in *FXDONE*) echo FXDONE; exit 0 ;; esac
case "$2" in
  mkdir | rm | ln) shift; exec "$@" ;;
  find) if [ "$3" = "$SKEL" ]; then shift; exec "$@"; fi ;;
  useradd) if [ "$4" = -k ]; then echo "template $(cd "$5" && find . -type f | sort | tr '\\n' ' ')" >> "$LOG"; fi ;;
esac
exit 0
`;
  /** A repository whose first commit (BASE_SHA) holds `base` and whose HEAD holds `head` instead, and a template with the three large folders. */
  const skelBox = (name: string, base: string[] = [], head: string[] = []) => {
    const b = box(`skel-${name}`);
    writeFileSync(join(b.dir, 'bin/sudo'), SKEL_SUDO, { mode: 0o755 });
    const skel = join(b.dir, 'skel');
    for (const f of ['.profile', '.cargo/x', '.rustup/x', '.dotnet/x', '.nvm/x']) {
      mkdirSync(join(skel, f, '..'), { recursive: true });
      writeFileSync(join(skel, f), 'x');
    }
    const repo = join(b.dir, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]): string => {
      const r = spawnSync('git', ['-C', repo, '-c', 'user.email=a@b', '-c', 'user.name=n', ...args], { encoding: 'utf8' });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    git('init', '-q', '-b', 'main');
    const commit = (files: string[]): void => {
      for (const f of files) {
        mkdirSync(join(repo, f, '..'), { recursive: true });
        writeFileSync(join(repo, f), 'x');
      }
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', 'c');
    };
    commit(['src/a.ts', ...base]);
    const sha = git('rev-parse', 'HEAD');
    // A name that is only on the default branch is gone from HEAD.
    for (const f of base) git('rm', '-q', '--', f);
    commit(head);
    const pre = `tgit() { git -C "${repo}" "$@"; }\nNET_SKEL="${skel}"; export SKEL="${skel}"\n`;
    return { b, pre, env: { ...SETUP_ENV, BASE_SHA: sha } };
  };
  const made = (b: Box): string => join(b.rt, 'made');
  const ASK = 'net_skel "$RUNNER_TEMP/made" && echo SMALL || echo WHOLE';
  const users = (b: Box): string[] => b.calls().filter((l) => / -n useradd /.test(l));

  it('net_setup: without a Rust or .NET file name both accounts get the template without its large folders, which is removed again', () => {
    const { b, pre, env } = skelBox('small', ['xCargo.toml'], ['sub/Cargo.toml.bak']);
    const r = b.run(`${pre}net_setup`, env);
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    expect(users(b)).toEqual(['zforge-agent', 'zforge-code'].map((u) => `sudo cwd=${b.work} -n useradd -m -k ${b.rt}/zforge-skel -d ${b.rt}/home-${u} -s /usr/sbin/nologin ${u}`));
    expect(b.calls().filter((l) => l.startsWith('template '))).toEqual(Array(2).fill('template ./.cargo/x ./.nvm/x ./.profile '));
    expect(existsSync(join(b.rt, 'zforge-skel'))).toBe(false);
  });

  it('net_skel: a Rust or .NET file name in any folder, on either commit, gives the whole template', () => {
    const names = ['Cargo.toml', 'rust-toolchain', 'rust-toolchain.toml', 'a.csproj', 'a.fsproj', 'a.vbproj', 'a.sln', 'a.slnx', 'global.json'];
    const places = ['', 'sub/dir/', 'é"x/'];
    const cases: [string, string][] = [...names.map((n, i): [string, string] => [`${places[i % 3]}${n}`, i % 2 ? 'head' : 'base']), ['a\nb.csproj', 'head'], ['é.csproj', 'base']];
    cases.forEach(([file, on], i) => {
      const { b, pre, env } = skelBox(`name${i}`, on === 'base' ? [file] : [], on === 'head' ? [file] : []);
      const r = b.run(`${pre}${ASK}`, env);
      expect(r.out, `${file} on ${on}`).toContain('WHOLE');
      expect(existsSync(made(b)), file).toBe(false);
    });
    const { b, pre, env } = skelBox('other', ['xCargo.toml', 'Cargo.toml.bak', 'sln', 'a.sln/x'], ['myglobal.json']);
    const r = b.run(`${pre}${ASK}`, env);
    expect(r.out).toContain('SMALL');
    expect(existsSync(join(made(b), '.profile'))).toBe(true);
    expect(existsSync(join(made(b), '.cargo'))).toBe(true);
  });

  it('net_skel: the small template copies .cargo, links .rustup to the image and leaves out .dotnet', () => {
    const { b, pre, env } = skelBox('link');
    const r = b.run(`${pre}${ASK}`, env);
    expect(r.out).toContain('SMALL');
    expect(readlinkSync(join(made(b), '.rustup'))).toBe(join(b.dir, 'skel/.rustup'));
    expect(lstatSync(join(made(b), '.cargo')).isDirectory()).toBe(true);
    expect(existsSync(join(made(b), '.cargo/x'))).toBe(true);
    expect(existsSync(join(made(b), '.dotnet'))).toBe(false);
  });

  it('net_skel: no link when the image has no .rustup; a link that fails gives the whole template', () => {
    const none = skelBox('nolink');
    rmSync(join(none.b.dir, 'skel/.rustup'), { recursive: true });
    const r = none.b.run(`${none.pre}${ASK}`, none.env);
    expect(r.out).toContain('SMALL');
    expect(() => lstatSync(join(made(none.b), '.rustup'))).toThrow();
    const bad = skelBox('badlink');
    const r2 = bad.b.run(`${bad.pre}${ASK}`, { ...bad.env, FAKE_FAIL: 'ln' });
    expect(r2.out).toContain('WHOLE');
    expect(existsSync(made(bad.b))).toBe(false);
  });

  it('net_skel: a grep that cannot tell (status 2) gives the whole template', () => {
    const { b, pre, env } = skelBox('greperr');
    const r = b.run(`${pre}grep() { return 2; }\n${ASK}`, env);
    expect(r.out).toContain('WHOLE');
    expect(existsSync(made(b))).toBe(false);
  });

  it('net_setup: the whole template, without -k, when the names cannot be read or the copy fails', () => {
    for (const [name, over] of [['nobase', { BASE_SHA: 'b'.repeat(40) }], ['copy', { FAKE_FAIL: 'cp' }], ['mkdir', { FAKE_FAIL: 'mkdir' }]] as const) {
      const { b, pre, env } = skelBox(name);
      const r = b.run(`${pre}net_setup`, { ...env, ...over });
      stopProxy(b);
      expect(r.status, r.out).toBe(0);
      expect(users(b), name).toHaveLength(2);
      expect(users(b).filter((l) => / -k /.test(l)), name).toEqual([]);
      expect(existsSync(join(b.rt, 'zforge-skel')), name).toBe(false);
    }
  });

  it('net_setup: a failing useradd, or a mode that is not report or enforce, stops the same way', () => {
    const b = box('adduser');
    expect(b.run('net_setup\necho AFTER', { ...SETUP_ENV, FAKE_FAIL: 'useradd' }).status).toBe(1);
    expect(b.calls()).toContain(`COMMENT: ${NET_STOP_COMMENT}`);
    expect(b.calls().filter((l) => / iptables /.test(l))).toEqual([]);
    const m = box('mode');
    const r = m.run('net_setup\necho AFTER', { ...SETUP_ENV, ZFORGE_NET_MODE: 'off' });
    expect(r.status).toBe(1);
    expect(r.out).not.toContain('AFTER');
    expect(m.calls()).toEqual([`COMMENT: ${NET_STOP_COMMENT}`]);
  });
  it('net_setup: a host name that is not a host name stops before any account is made', () => {
    const b = box('host');
    const r = b.run('net_setup\necho AFTER', { ...SETUP_ENV, ZFORGE_NET_DEPS: 'registry.npmjs.org $(touch pwned)' });
    expect(r.status).toBe(1);
    expect(b.calls().filter((l) => / useradd /.test(l))).toEqual([]);
    expect(existsSync(join(b.work, 'pwned'))).toBe(false);
  });
  it('net_setup: a proxy that never says it listens stops the step', () => {
    const b = box('proxy');
    writeFileSync(join(b.dir, 'bin/node'), '#!/bin/bash\necho "node $*" >> "$(dirname "$0")/../log"\nexit 1\n');
    const r = b.run('sleep() { :; }\nnet_setup\necho AFTER', SETUP_ENV);
    expect(r.status).toBe(1);
    expect(r.out).not.toContain('AFTER');
    expect(b.calls()).toContain(`COMMENT: ${NET_STOP_COMMENT}`);
  });

  it('net_begin: a failing self-check stops before the run, gives the tree back, and says so (Review Focus 2)', () => {
    const b = box('check');
    const r = b.run('mkdir -p "$NETD"; echo enforce > "$NETD/mode"; : > "$NETD/deps"; : > "$NETD/tests"\nexport ZFORGE_NET=on\nnet_begin tests\necho AFTER', { FAKE_FAIL: 'selfcheck' });
    expect(r.status).toBe(1);
    expect(r.out).not.toContain('AFTER');
    const c = b.calls();
    expect(c.some((l) => / net selfcheck --proxy http:\/\/127\.0\.0\.1:8899 --refused-host selfcheck\.invalid$/.test(l) && / -n -u zforge-code -- env -i /.test(l))).toBe(true);
    expect(c).toContain(`COMMENT: ${NET_LATE_COMMENT}`);
    // The tree was handed over before the check and taken back after it failed.
    const iGive = c.findIndex((l) => / chown -h -- zforge-code: /.test(l));
    const owner = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim();
    const iTake = c.findIndex((l) => new RegExp(` chown -h -- ${owner}: `).test(l));
    expect(iGive).toBeGreaterThan(-1);
    expect(iTake).toBeGreaterThan(iGive);
  });
  it('net_begin and net_end: the list, the hand-over and the arguments for run-tests, then the tree back', () => {
    const b = box('begin');
    const r = b.run('mkdir -p "$NETD"; echo enforce > "$NETD/mode"; echo registry.npmjs.org > "$NETD/deps"; echo only.example > "$NETD/tests"\nexport ZFORGE_NET=on\nnet_begin tests\necho "ARGS: ${NET_ARGS[*]}"\ncat "$NETD/list.json"\nnet_end\necho "ARGS: ${NET_ARGS[*]-}"');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('ARGS: --as zforge-code --proxy http://127.0.0.1:8899');
    expect(r.out).toContain('{"phase":"tests","mode":"enforce","hosts":["only.example"]}');
    expect(r.out.trim().endsWith('ARGS:')).toBe(true);
    const c = b.calls();
    expect(c.findIndex((l) => / pkill -KILL -u zforge-code/.test(l))).toBeLessThan(c.findIndex((l) => / chown -h -- zforge-code: /.test(l)));
    // On the way back the account is killed before the owner changes.
    const last = c.map((l, i) => [l, i] as const).filter(([l]) => / pkill -KILL -u zforge-code/.test(l)).pop()![1];
    expect(c.findIndex((l, i) => i > last && / chown -h -- /.test(l))).toBeGreaterThan(last);
  });
  it('net_phase: deps, tests, review lists; a phase it does not know is refused', () => {
    const b = box('phase');
    const r = b.run('mkdir -p "$NETD"; echo report > "$NETD/mode"; printf "a.example\\nb.example\\n" > "$NETD/deps"; echo t.example > "$NETD/tests"\nexport ZFORGE_NET=on\nfor p in deps tests build format baseline review; do net_phase $p; cat "$NETD/list.json"; done\nnet_phase nope && echo BAD || echo refused');
    expect(r.status, r.out).toBe(0);
    expect(r.out.trim().split('\n')).toEqual([
      '{"phase":"deps","mode":"report","hosts":["a.example","b.example"]}',
      '{"phase":"tests","mode":"report","hosts":["t.example"]}',
      '{"phase":"build","mode":"report","hosts":["t.example"]}',
      '{"phase":"format","mode":"report","hosts":["t.example"]}',
      '{"phase":"baseline","mode":"report","hosts":["t.example"]}',
      '{"phase":"review","mode":"report","hosts":[]}',
      'refused',
    ]);
  });

  it('the proxy and the self-check run the trusted copy only when it still matches its sum', () => {
    const b = box('tsum');
    const r = b.run('export ZFORGE_NET=on TRUSTED_BAD=1\nmkdir -p "$NETD"; echo enforce > "$NETD/mode"; NET_PORT=8899\nnet_proxy_run 8899 "$NETD/list.json" proxy && echo BAD || echo refused\nnet_check zforge-code && echo BAD || echo refused');
    expect(r.status, r.out).toBe(0);
    expect(r.out.trim().split('\n')).toEqual(['refused', 'refused']);
    expect(b.calls().filter((l) => /^node | net (proxy|selfcheck) /.test(l))).toEqual([]);
  });
  it('net_give: kills the account first, and one find by handle names only what is inside the work tree: no protected path, no link, nothing a link points at', () => {
    const b = box('give');
    const r = b.run('export ZFORGE_NET=on\nnet_give zforge-code\necho "HELD=$NET_HELD"');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('HELD=zforge-code');
    const c = b.calls();
    const kill = c.findIndex((l) => / -n pkill -KILL -u zforge-code$/.test(l));
    const chown = c.findIndex((l) => / chown -h -- zforge-code: /.test(l));
    expect(kill).toBeGreaterThan(-1);
    expect(chown).toBeGreaterThan(kill);
    const named = c.filter((l) => /^exec chown -h -- zforge-code: /.test(l)).flatMap((l) => l.split(' chown -h -- zforge-code: ')[1]!.split(' '));
    expect(named.every((n) => n === '.' || n.startsWith('./'))).toBe(true);
    expect(named.some((n) => n.includes('..'))).toBe(false);
    expect(named).toEqual(expect.arrayContaining(['.', './src', './src/a.ts', './.github']));
    for (const p of ['./.zforge', './.zforge/prelude.sh', './.github/workflows', './.github/workflows/zforge.yml', './.github/CODEOWNERS', './.yarnrc.yml']) expect(named, p).not.toContain(p);
    // A planted link is not handed over, and find does not look inside it.
    expect(named).not.toContain('./etc-link');
    expect(named.some((n) => n.startsWith('./etc-link/'))).toBe(false);
    // One find, run by sudo in the work tree, never following links and staying on one file system.
    const finds = c.filter((l) => / -n find /.test(l));
    expect(finds).toHaveLength(1);
    expect(finds[0]!.startsWith(`sudo cwd=${b.work} -n find -P . -xdev `)).toBe(true);
    expect(finds[0]).toContain('-execdir chown -h -- zforge-code: {} +');
  });
  it('net_chown never names files one by one: no xargs, no path chown, only a find that changes the owner in the folder it is in (-execdir)', () => {
    expect(NET_FUNCTIONS).not.toMatch(/xargs/);
    const chown = NET_FUNCTIONS.slice(NET_FUNCTIONS.indexOf('\nnet_chown() {'), NET_FUNCTIONS.indexOf('\n}\n', NET_FUNCTIONS.indexOf('\nnet_chown() {')));
    expect(chown).not.toMatch(/-print0|\| *sudo|\| *xargs/);
    expect(chown).toContain('-execdir');
    expect(chown).toContain('find -P . -xdev');
  });
  it('net_give: a file with more than one hard link is not handed over and is reported (its inode may be shared with a file outside the tree)', () => {
    const b = box('hard');
    linkSync(join(b.work, 'src/a.ts'), join(b.work, 'src/hard.ts'));
    const r = b.run('export ZFORGE_NET=on\nnet_give zforge-code');
    expect(r.status, r.out).toBe(0);
    const named = b.calls().filter((l) => /^exec chown -h -- zforge-code: /.test(l)).flatMap((l) => l.split(' chown -h -- zforge-code: ')[1]!.split(' '));
    expect(named).not.toContain('./src/a.ts');
    expect(named).not.toContain('./src/hard.ts');
    expect(named).toContain('./src');
    // The order is find's, which is the file system's own: not the same on every machine.
    const skipped = /::warning::not changed, more than one hard link: (.*)/.exec(r.out)?.[1]?.trim().split(/\s+/).sort();
    expect(skipped).toEqual(['./src/a.ts', './src/hard.ts']);
  });
  it('net_give: a planted link to a folder outside is never entered, so what is in it is never named', () => {
    const b = box('plant');
    const outside = join(b.dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret'), 'x');
    symlinkSync(outside, join(b.work, 'src/out-link'));
    const r = b.run('export ZFORGE_NET=on\nnet_give zforge-code\nnet_take');
    expect(r.status, r.out).toBe(0);
    const names = b.calls().filter((l) => /^exec chown -h -- /.test(l)).flatMap((l) => l.split(/ chown -h -- \S+ /)[1]!.split(' '));
    expect(names.some((n) => n.includes('secret'))).toBe(false);
    expect(names).toContain('./src/out-link'); // on the way back the link itself is the runner's (chown -h), not what it points at
  });
  it('net_take: everything comes back, protected paths included, after the account is killed', () => {
    const b = box('take');
    const r = b.run('export ZFORGE_NET=on\nnet_give zforge-code\nnet_take\necho "HELD=[$NET_HELD]"');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('HELD=[]');
    const c = b.calls();
    const owner = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim();
    const back = c.filter((l) => new RegExp(`^exec chown -h -- ${owner}: `).test(l)).flatMap((l) => l.split(`${owner}: `)[1]!.split(' '));
    // Group and other lose write, and ACLs go, only on the way back (a chmod 777 by the account must not outlive the run).
    const iChown = c.findIndex((l) => new RegExp(` chown -h -- ${owner}: `).test(l));
    expect(c.findIndex((l) => /^exec chmod go-w -- /.test(l))).toBeGreaterThan(iChown);
    expect(c.findIndex((l) => /^exec setfacl -b -- /.test(l))).toBeGreaterThan(iChown);
    expect(back).toEqual(expect.arrayContaining(['./.zforge', './.github/workflows/zforge.yml', './.yarnrc.yml', './etc-link']));
    expect(back.some((n) => n.startsWith('./etc-link/') || n.includes('..'))).toBe(false);
    const kills = c.map((l, i) => [l, i] as const).filter(([l]) => / pkill -KILL -u zforge-code/.test(l)).map(([, i]) => i);
    expect(kills).toHaveLength(2);
    expect(c.findIndex((l, i) => i > kills[1]! && new RegExp(` chown -h -- ${owner}: `).test(l))).toBeGreaterThan(kills[1]!);
  });
  it('net_give refuses an account that is not ours, and a tree whose old holder survives is not taken', () => {
    const b = box('acct');
    expect(b.run('export ZFORGE_NET=on\nnet_give root && echo BAD || echo refused').out).toContain('refused');
    expect(b.calls().filter((l) => / chown /.test(l))).toEqual([]);
    const s = box('survive');
    // pgrep says the account is still there: no owner change follows.
    writeFileSync(join(s.dir, 'bin/pgrep'), '#!/bin/bash\nexit 0\n');
    chmodSync(join(s.dir, 'bin/pgrep'), 0o755);
    const r = s.run('sleep() { :; }\nexport ZFORGE_NET=on\nnet_give zforge-code && echo BAD || echo refused');
    expect(r.out).toContain('refused');
    expect(s.calls().filter((l) => / chown /.test(l))).toEqual([]);
  });

  it('give changes only owners: no chmod and no setfacl on the way out', () => {
    const b = box('giveonly');
    b.run('export ZFORGE_NET=on\nnet_give zforge-code');
    expect(b.calls().filter((l) => /^exec (chmod|setfacl) /.test(l))).toEqual([]);
  });
  it('net_kill first has the account kill all it runs in one call, which a fork cannot slip past', () => {
    for (const u of ['zforge-code', 'zforge-agent']) {
      const b = box(`killown-${u}`);
      expect(b.run(`export ZFORGE_NET=on\nnet_kill ${u}`).status).toBe(0);
      const c = b.calls();
      const own = c.findIndex((l) => l.includes(` -n -u ${u} -- timeout -k 10 300 sh -c `) && l.includes('test "$(id -un)" = "$1" && test "$(id -u)" != 0 && kill -KILL -1') && l.endsWith(` sh ${u}`));
      expect(own, u).toBeGreaterThanOrEqual(0);
      expect(own, u).toBeLessThan(c.findIndex((l) => l.endsWith(` -n pkill -KILL -u ${u}`)));
    }
  });
  it('net_kill kills and looks by real user as well as by effective user (-u and -U)', () => {
    const b = box('killu');
    expect(b.run('export ZFORGE_NET=on\nnet_kill zforge-code').status).toBe(0);
    const c = b.calls();
    expect(c.some((l) => / -n pkill -KILL -u zforge-code$/.test(l))).toBe(true);
    expect(c.some((l) => / -n pkill -KILL -U zforge-code$/.test(l))).toBe(true);
    // pgrep for the real user too: a process that survives as -U only is a survivor.
    const s = box('survU');
    writeFileSync(join(s.dir, 'bin/pgrep'), '#!/bin/bash\n[ "$1" = -U ] && exit 0\nexit 1\n');
    chmodSync(join(s.dir, 'bin/pgrep'), 0o755);
    expect(s.run('sleep() { :; }\nexport ZFORGE_NET=on\nnet_kill zforge-code && echo BAD || echo survived').out).toContain('survived');
  });
  it('a crontab or an at job of the account survives the kill: nothing is handed over and the step fails closed', () => {
    for (const [name, env] of [['cron', { FAKE_CRON: '1' }], ['at', { FAKE_AT: '1' }]] as const) {
      const b = box(`job-${name}`);
      const r = b.run('export ZFORGE_NET=on\nnet_give zforge-code && echo BAD || echo refused', env);
      expect(r.out, name).toContain('refused');
      expect(r.out, name).toMatch(/crontab|at job/);
      expect(b.calls().filter((l) => / chown /.test(l)), name).toEqual([]);
    }
    const ok = box('job-none');
    expect(ok.run('export ZFORGE_NET=on\nnet_give zforge-code && echo fine').out).toContain('fine');
    expect(ok.calls().some((l) => / -n crontab -l -u zforge-code$/.test(l))).toBe(true);
  });
  it('net_begin: a failure with a crontab is the exact stop comment (the deps run is before the agent)', () => {
    const b = box('job-stop');
    const r = b.run('mkdir -p "$NETD"; echo enforce > "$NETD/mode"; : > "$NETD/deps"; : > "$NETD/tests"\nexport ZFORGE_NET=on\nnet_begin deps\necho AFTER', { FAKE_CRON: '1' });
    expect(r.status).toBe(1);
    expect(b.calls()).toContain(`COMMENT: ${NET_STOP_COMMENT}`);
  });
  it('net_setup: both accounts are in cron.deny and at.deny (files made if missing), and the rules sit in their own chain, entered first', () => {
    const b = box('deny');
    const r = b.run('net_setup', SETUP_ENV);
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    const c = b.calls();
    for (const f of ['/etc/cron.deny', '/etc/at.deny']) expect(c.filter((l) => l.endsWith(` -n tee -a ${f}`)), f).toHaveLength(2);
    for (const ipt of ['iptables', 'ip6tables']) {
      const mine = c.filter((l) => new RegExp(` -n ${ipt} `).test(l));
      expect(mine.some((l) => / -A OUTPUT /.test(l)), ipt).toBe(false);
      expect(mine[0], ipt).toMatch(/ -n \S+ -N FXNET_OUT$/);
      expect(mine.at(-1), ipt).toMatch(/ -I OUTPUT 1 -j FXNET_OUT$/);
      expect(mine.filter((l) => / -A /.test(l)).every((l) => / -A FXNET_OUT /.test(l)), ipt).toBe(true);
    }
  });
  it('net_stop says "The agent was not run" only for set-up and the deps run; a failure of a later trusted run says what is true', () => {
    expect(NET_LATE_COMMENT).not.toContain('The agent was not run');
    expect(NET_LATE_COMMENT).toMatch(/^stopped: /);
    const b = box('late');
    const r = b.run('mkdir -p "$NETD"; echo enforce > "$NETD/mode"; : > "$NETD/deps"; : > "$NETD/tests"\nexport ZFORGE_NET=on\nnet_begin tests\necho AFTER', { FAKE_FAIL: 'selfcheck' });
    expect(r.status).toBe(1);
    expect(b.calls()).toContain(`COMMENT: ${NET_LATE_COMMENT}`);
    expect(b.calls()).not.toContain(`COMMENT: ${NET_STOP_COMMENT}`);
    const d = box('early');
    d.run('mkdir -p "$NETD"; echo enforce > "$NETD/mode"; : > "$NETD/deps"; : > "$NETD/tests"\nexport ZFORGE_NET=on\nnet_begin deps\necho AFTER', { FAKE_FAIL: 'selfcheck' });
    expect(d.calls()).toContain(`COMMENT: ${NET_STOP_COMMENT}`);
  });

  it('a hand-over that stops half way is still held, so net_stop takes the tree back', () => {
    const b = box('half');
    const r = b.run('export ZFORGE_NET=on\nnet_give zforge-code && echo BAD || echo "failed HELD=$NET_HELD"', { FAKE_FAIL: 'chown' });
    expect(r.out).toContain('failed HELD=zforge-code');
  });

  it('with ZFORGE_NET unset every function returns at once and calls no tool', () => {
    const b = box('off');
    const r = b.run('unset ZFORGE_NET\nfor f in net_kill net_give net_phase net_check net_begin; do $f zforge-code deps || echo "FAILED $f"; done\nnet_end\nnet_take\necho "ARGS=[${NET_ARGS[*]-}]"');
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain('FAILED');
    expect(r.out).toContain('ARGS=[]');
    expect(b.calls()).toEqual([]);
    expect(existsSync(join(b.rt, 'zforge-net'))).toBe(false);
  });
  it('with FX_NET set (the render has the limit on) and ZFORGE_NET lost, a step stops before any call', () => {
    const b = box('lost');
    const r = b.run('unset ZFORGE_NET\nFX_NET=1\nnet_begin tests\necho AFTER');
    expect(r.status).toBe(1);
    expect(r.out).not.toContain('AFTER');
    expect(r.out).toContain('the network limit is switched on for this workflow but is not set up in this job');
    expect(b.calls()).toEqual([]);
  });
  it('in report mode the self-check is not run (nothing is refused by design)', () => {
    const b = box('rcheck');
    const r = b.run('mkdir -p "$NETD"; echo report > "$NETD/mode"\nexport ZFORGE_NET=on\nnet_check zforge-code');
    expect(r.status, r.out).toBe(0);
    expect(b.calls()).toEqual([]);
  });

  // Task 13: the agent as zforge-agent. Its model traffic goes through its own proxy port; nothing else leaves.
  const AGENT_HOSTS = 'api.anthropic.com github.com api.github.com';
  it('Task 13, net_setup: a second proxy for the agent (own port, own list, own log), and the agent account has no way out but that port', () => {
    const b = box('agentset');
    const r = b.run('net_setup', { ...SETUP_ENV, ZFORGE_NET_AGENT: AGENT_HOSTS });
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    const c = b.calls();
    expect(c.some((l) => /^node .* net proxy --port 8899 --list \S+\/list\.json --log \S+\/proxy\.log$/.test(l))).toBe(true);
    expect(c.some((l) => /^node .* net proxy --port 8898 --list \S+\/agent-list\.json --log \S+\/agent-proxy\.log$/.test(l))).toBe(true);
    expect(readFileSync(join(b.rt, 'zforge-net/agent-list.json'), 'utf8')).toBe('{"phase":"agent","mode":"enforce","hosts":["api.anthropic.com","github.com","api.github.com"]}\n');
    for (const f of ['agent-proxy.log', 'agent-proxy.out']) expect(modeOf(join(b.rt, 'zforge-net', f)), f).toBe('600');
    for (const ipt of ['iptables', 'ip6tables']) {
      const mine = c.filter((l) => new RegExp(` -n ${ipt} .*--uid-owner zforge-agent`).test(l)).map((l) => l.replace(/^.* -A FXNET_OUT /, ''));
      // The code port stays shut to the agent; loopback is open (its own tools start servers), everything else is logged and refused.
      expect(mine[0], ipt).toMatch(/--dport 8899 -j LOG --log-prefix FXNET $/);
      expect(mine[1], ipt).toMatch(/--dport 8899 -j REJECT$/);
      expect(mine.some((l) => /^-m owner --uid-owner zforge-agent -o lo -j ACCEPT$/.test(l)), ipt).toBe(true);
      expect(mine.some((l) => /^-m owner --uid-owner zforge-agent -j LOG --log-prefix FXNET $/.test(l) || /-j LOG --log-prefix FXNET$/.test(l)), ipt).toBe(true);
      expect(mine.at(-1), ipt).toMatch(/--uid-owner zforge-agent -j REJECT$/);
    }
    // The resolver addresses are closed to the agent too, before loopback is opened to it.
    const v4 = c.filter((l) => / -n iptables .*--uid-owner zforge-agent/.test(l));
    for (const a of ['127.0.0.53', '127.0.0.54']) {
      expect(v4.findIndex((l) => l.includes(`-d ${a} -j REJECT`)), a).toBeGreaterThan(-1);
      expect(v4.findIndex((l) => l.includes(`-d ${a} -j REJECT`)), a).toBeLessThan(v4.findIndex((l) => l.includes('-o lo -j ACCEPT')));
    }
    // The agent's port is the agent's: the code account may not use it (it would reach GitHub and the model provider), and the
    // rule comes before the loopback it would otherwise match. The same for both families.
    for (const ipt of ['iptables', 'ip6tables']) {
      const code = c.filter((l) => new RegExp(` -n ${ipt} .*--uid-owner zforge-code`).test(l));
      const iDeny = code.findIndex((l) => / -o lo -p tcp --dport 8898 -j REJECT$/.test(l));
      expect(iDeny, ipt).toBeGreaterThan(-1);
      expect(iDeny, ipt).toBeLessThan(code.findIndex((l) => / -o lo -j ACCEPT$/.test(l)));
    }
  });
  it('Task 13, net_setup in report mode: the agent account is logged and refused nothing; a bad agent host stops the step', () => {
    const b = box('agentreport');
    const r = b.run('net_setup', { ...SETUP_ENV, ZFORGE_NET_MODE: 'report', ZFORGE_NET_AGENT: AGENT_HOSTS });
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    const agent = b.calls().filter((l) => /--uid-owner zforge-agent/.test(l) && !/--dport 8899/.test(l));
    expect(agent.some((l) => /-j LOG /.test(l))).toBe(true);
    expect(agent.some((l) => /-j REJECT/.test(l))).toBe(false);
    expect(readFileSync(join(b.rt, 'zforge-net/agent-list.json'), 'utf8')).toContain('"mode":"report"');
    const bad = box('agentbad');
    const r2 = bad.run('net_setup\necho AFTER', { ...SETUP_ENV, ZFORGE_NET_AGENT: 'api.anthropic.com $(touch pwned)' });
    expect(r2.status).toBe(1);
    expect(r2.out).not.toContain('AFTER');
    expect(bad.calls().filter((l) => / useradd /.test(l))).toEqual([]);
  });
  it('net_setup with no agent list (an older render) starts no second proxy and changes nothing for the code account', () => {
    const b = box('noagent');
    const r = b.run('net_setup', SETUP_ENV);
    stopProxy(b);
    expect(r.status, r.out).toBe(0);
    // No list means an empty one: the agent's proxy then refuses every host (it fails closed; it never opens).
    expect(readFileSync(join(b.rt, 'zforge-net/agent'), 'utf8')).toBe('');
  });

  /** What net_agent_begin needs: the mode and the lists, as net_setup leaves them. */
  const AGENT_PRE = `mkdir -p "$NETD"; echo enforce > "$NETD/mode"; : > "$NETD/deps"; : > "$NETD/tests"; printf 'api.anthropic.com\\ngithub.com\\n' > "$NETD/agent"\nexport ZFORGE_NET=on\n`;
  const SECRETS = { GH_TOKEN: 'canary-gh-token-5555', ANTHROPIC_API_KEY: 'canary-model-key-6666', CLAUDE_CODE_DISABLE_CRON: '1' };
  it('Task 13, net_agent_begin: the agent list, the tree to zforge-agent, a self-check as that account, then a sudo prefix with NAMES only', () => {
    const b = box('abegin');
    const r = b.run(`${AGENT_PRE}net_agent_begin\nprintf '%s\\n' "\${AGENT_CMD[*]}" > "$RUNNER_TEMP/agent-cmd"\n"\${AGENT_CMD[@]}" setsid -w timeout -k 30 600 claude -p hi`, { ...SECRETS, BASH_ENV: '/tmp/evil', GITHUB_ENV: '/tmp/ghenv', XDG_CONFIG_HOME: '/home/runner/.config', XDG_RUNTIME_DIR: '/run/user/1001' });
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(join(b.rt, 'zforge-net/agent-list.json'), 'utf8')).toBe('{"phase":"agent","mode":"enforce","hosts":["api.anthropic.com","github.com"]}\n');
    const c = b.calls();
    const iGive = c.findIndex((l) => / chown -h -- zforge-agent: /.test(l));
    const iCheck = c.findIndex((l) => / net selfcheck --proxy http:\/\/127\.0\.0\.1:8898 --refused-host selfcheck\.invalid$/.test(l) && / -n -u zforge-agent -- env -i /.test(l));
    const iRun = c.findIndex((l) => / -u zforge-agent -- env (?:-u[A-Z_]+ )+PATH=/.test(l) && / setsid -w timeout -k 30 600 claude -p hi$/.test(l));
    expect(iGive).toBeGreaterThan(-1);
    expect(iCheck).toBeGreaterThan(iGive);
    expect(iRun).toBeGreaterThan(iCheck);
    // The kill comes before the hand-over, as for every account.
    expect(c.findIndex((l) => / pkill -KILL -u zforge-agent/.test(l))).toBeLessThan(iGive);
    const run = c[iRun]!;
    const names = /--preserve-env=(\S+) /.exec(run)![1]!.split(',');
    expect(names).toEqual(expect.arrayContaining(['GH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_DISABLE_CRON']));
    // The step's own command files and startup files never go to the agent; nor the variables sudo sets or the path.
    for (const n of ['GITHUB_ENV', 'BASH_ENV', 'HOME', 'PATH', 'GH_CONFIG_DIR', 'LD_PRELOAD', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR']) expect(names, n).not.toContain(n);
    expect(names.every((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n))).toBe(true);
    expect(run).toContain(` HOME=${b.rt}/home-zforge-agent `);
    expect(run).toContain(' HTTPS_PROXY=http://127.0.0.1:8898 ');
    expect(run).toContain(' https_proxy=http://127.0.0.1:8898 ');
    expect(run).toContain(' NO_PROXY=localhost,127.0.0.1 ');
    // No value of a secret is on any command line.
    for (const v of Object.values(SECRETS).filter((x) => x.startsWith('canary'))) expect(c.join('\n')).not.toContain(v);
    expect(c.join('\n')).not.toContain('/tmp/evil');
    // The agent's git signs in the way the prelude's does: gh as the credential helper, in the agent's own home, token by name.
    expect(c.some((l) => / --preserve-env=GH_TOKEN -u zforge-agent -- env (?:-u[A-Z_]+ )+PATH=/.test(l) && / gh auth setup-git$/.test(l) && l.includes(`HOME=${b.rt}/home-zforge-agent`))).toBe(true);
  });
  it('Task 13, net_agent_begin: a failing self-check stops with the exact set-up comment, the agent is never started and the tree is given back', () => {
    const b = box('acheck');
    const r = b.run(`${AGENT_PRE}net_agent_begin && echo STARTED || echo "STOPPED rc=$?"\necho "CMD=[\${AGENT_CMD[*]-}]"`, { FAKE_FAIL: 'selfcheck' });
    expect(r.out).toContain('STOPPED');
    expect(r.out).toContain('CMD=[]');
    const c = b.calls();
    expect(c).toContain(`COMMENT: ${NET_STOP_COMMENT}`);
    expect(c.some((l) => / -u zforge-agent -- env (?:-u[A-Z_]+ )*PATH=/.test(l) && / claude /.test(l))).toBe(false);
    const owner = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim();
    expect(c.findIndex((l) => new RegExp(` chown -h -- ${owner}: `).test(l))).toBeGreaterThan(c.findIndex((l) => / chown -h -- zforge-agent: /.test(l)));
  });
  it('Task 13, net_agent_begin: a hand-over that fails also stops it, and a failing sign-in setup too', () => {
    const b = box('agive');
    expect(b.run(`${AGENT_PRE}net_agent_begin && echo STARTED || echo STOPPED`, { FAKE_FAIL: 'chown' }).out).toContain('STOPPED');
    expect(b.calls()).toContain(`COMMENT: ${NET_STOP_COMMENT}`);
    const s = box('asign');
    expect(s.run(`${AGENT_PRE}net_agent_begin && echo STARTED || echo STOPPED`, { FAKE_FAIL: 'setup-git' }).out).toContain('STOPPED');
    expect(s.calls()).toContain(`COMMENT: ${NET_STOP_COMMENT}`);
  });
  it('Task 13, net_agent_end: the agent account is killed, then the tree is the runner\'s again; a survivor makes it fail', () => {
    const b = box('aend');
    const r = b.run(`${AGENT_PRE}net_agent_begin\nnet_agent_end\necho "CMD=[\${AGENT_CMD[*]-}]"`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('CMD=[]');
    const c = b.calls();
    const iGive = c.findIndex((l) => / chown -h -- zforge-agent: /.test(l));
    const iKill = c.findIndex((l, i) => i > iGive && / pkill -KILL -u zforge-agent/.test(l));
    const owner = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim();
    const iBack = c.findIndex((l, i) => i > iKill && new RegExp(` chown -h -- ${owner}: `).test(l));
    expect(iKill).toBeGreaterThan(iGive);
    expect(iBack).toBeGreaterThan(iKill);
    const s = box('asurv');
    // pgrep (the real one) finds nothing; a crontab left by the account fails the take closed, and the step is told.
    expect(s.run(`${AGENT_PRE}net_agent_begin\nexport FAKE_CRON=1\nnet_agent_end && echo OK || echo "FAILED"`).out).toContain('FAILED');
  });
  // Task 14: the record. Each limited run adds one entry to $EV/network.json through the trusted CLI (stubbed here: it prints the next line).
  const REC_PRE = `${AGENT_PRE}EV=zforge-evidence/c1; mkdir -p "$EV"; ZFORGE_CONFIG=/x/zforge.yaml\ntcli() { echo "tcli $*" >> "$LOG"; if [ -n "\${TCLI_FAIL:-}" ] && [[ " $* " != *" $TCLI_FAIL "* ]]; then return 1; fi; echo 7; }\nnet_kernel() { printf 'k1 FXNET a\\nk2 FXNET b\\nk3 FXNET c\\n'; }\n`;
  it('Task 14, net_report: the run\'s new proxy lines and new kernel lines go to the trusted CLI, the record is the evidence folder\'s, and the next line is kept', () => {
    const b = box('rep');
    const r = b.run(`${REC_PRE}net_report build tests proxy\nnet_report build tests proxy\ncat "$NETD/proxy.from" "$NETD/kernel.from"`);
    expect(r.status, r.out).toBe(0);
    const t = b.calls().filter((l) => l.startsWith('tcli net report'));
    expect(t).toHaveLength(2);
    expect(t[0]).toBe(`tcli net report --proxy-log ${b.rt}/zforge-net/proxy.log --kernel-log ${b.rt}/zforge-net/kernel.new --from-line 0 --stage build --kind tests --mode enforce --record zforge-evidence/c1/network.json`);
    // The second call starts where the first stopped (the stub says 7), and sees none of the kernel lines the first one counted.
    expect(t[1]).toContain('--from-line 7 ');
    expect(r.out.trim().split('\n')).toEqual(['7', '3']);
    expect(readFileSync(join(b.rt, 'zforge-net/kernel.new'), 'utf8')).toBe('');
  });
  it('Task 14, net_report: the agent\'s proxy has its own log and counter, and a render without a stage name is named "run"', () => {
    const b = box('repagent');
    b.run(`${REC_PRE}net_report 'Bad Stage' agent agent-proxy\ncat "$NETD/agent-proxy.from"`);
    const t = b.calls().find((l) => l.startsWith('tcli net report'))!;
    expect(t).toContain(`--proxy-log ${b.rt}/zforge-net/agent-proxy.log `);
    expect(t).toContain('--stage run --kind agent ');
    expect(existsSync(join(b.rt, 'zforge-net/agent-proxy.from'))).toBe(true);
    expect(existsSync(join(b.rt, 'zforge-net/proxy.from'))).toBe(false);
  });
  it('Task 14, net_mark: what the self-check itself got refused is not the run\'s (its lines are marked as reported)', () => {
    const b = box('mark');
    const r = b.run(`${REC_PRE}printf 'l1\\nl2\\n' > "$NETD/proxy.log"\nnet_mark proxy\nprintf 'l3\\n' >> "$NETD/proxy.log"\nnet_report build tests proxy\necho "KFROM=$(cat "$NETD/kernel.from")"`);
    expect(r.status, r.out).toBe(0);
    expect(b.calls().find((l) => l.startsWith('tcli net report'))).toContain('--from-line 2 ');
    // The three kernel lines of the stub were all there at the mark, so the run has none.
    expect(readFileSync(join(b.rt, 'zforge-net/kernel.new'), 'utf8')).toBe('');
  });
  it('Task 14, net_begin and net_agent_begin mark after the self-check, before the run', () => {
    const b = box('markcall');
    const r = b.run(`${REC_PRE}printf 'x\\ny\\n' > "$NETD/proxy.log"; printf 'z\\n' > "$NETD/agent-proxy.log"\nnet_begin tests\nnet_agent_begin\necho "FROM=$(cat "$NETD/proxy.from") $(cat "$NETD/agent-proxy.from")"`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('FROM=2 1');
  });
  it('Task 14, net_report: no evidence folder, or one that is a link: nothing is written, and a planted link is never followed', () => {
    const b = box('repno');
    const r = b.run(`${REC_PRE}rm -rf zforge-evidence\nnet_report build tests proxy\necho "RC=$?"\nmkdir -p "$EV"; echo keep > "$RUNNER_TEMP/target"; ln -s "$RUNNER_TEMP/target" "$EV/network.json"\nnet_report build tests proxy\necho "LINK=$(test -L "$EV/network.json" && echo still || echo gone)"; cat "$RUNNER_TEMP/target"`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('RC=0');
    expect(r.out).toContain('::warning::network record not written');
    expect(r.out).toContain('LINK=gone');
    expect(r.out.trim().endsWith('keep')).toBe(true);
    // The CLI ran once: for the folder that is there (after the link was removed), never for the missing one.
    expect(b.calls().filter((l) => l.startsWith('tcli net report'))).toHaveLength(1);
  });
  it('Task 14, net_report: when the report fails the run is recorded as unknown; when that fails too the record is removed (never a count that is not true)', () => {
    const b = box('repfail');
    const r = b.run(`${REC_PRE}echo old > "$EV/network.json"\nTCLI_FAIL=--unknown net_report build tests proxy\necho "RC=$?"\ntest -f "$EV/network.json" && echo present || echo removed`);
    expect(r.status, r.out).toBe(0);
    const t = b.calls().filter((l) => l.startsWith('tcli net report'));
    expect(t).toHaveLength(2);
    expect(t[1]).toBe('tcli net report --unknown --stage build --kind tests --mode enforce --record zforge-evidence/c1/network.json');
    expect(r.out).toContain('present');
    const d = box('repfail2');
    const r2 = d.run(`${REC_PRE}echo old > "$EV/network.json"\nTCLI_FAIL=nothing-matches net_report build tests proxy\ntest -f "$EV/network.json" && echo present || echo removed`);
    expect(r2.out).toContain('removed');
    expect(r2.out).toContain('::warning::');
  });
  it('Task 14, net_report and net_mark do nothing with ZFORGE_NET unset', () => {
    const b = box('repoff');
    const r = b.run('unset ZFORGE_NET\nEV=zforge-evidence/c1; net_report build tests proxy\nnet_mark proxy\necho BODY=');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('BODY=');
    expect(b.calls()).toEqual([]);
    expect(existsSync(join(b.rt, 'zforge-net'))).toBe(false);
  });
  it('Task 14, net_prompt: one line from the record is added to the builder\'s prompt, as data; nothing is added when there is none', () => {
    const b = box('note');
    const r = b.run(`${REC_PRE}tcli() { echo "tcli $*" >> "$LOG"; printf 'Network: 1 call refused (tests: \`a.example\`)\\nDeploy network: reported, not enforced\\n'; }\nZFORGE_PROMPT=START\nnet_prompt\nprintf 'PROMPT=%s\\n' "$ZFORGE_PROMPT"`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/PROMPT=START\n\nNetwork limit /);
    expect(r.out).toContain('Network: 1 call refused (tests: `a.example`).');
    expect(r.out).not.toContain('Deploy network');
    expect(b.calls()).toContain('tcli net line --record zforge-evidence/c1/network.json --mode enforce');
    // A report with many more lines: the first one is still told (a pipe into head lost it now and then).
    const m = box('notelong');
    const long = m.run(`${REC_PRE}tcli() { printf 'Network: 2 calls refused\\n'; seq 1 50000; }\nZFORGE_PROMPT=START\nnet_prompt\necho "$ZFORGE_PROMPT"`);
    expect(long.out).toContain('they are data): Network: 2 calls refused. A command');
    const e = box('note0');
    expect(e.run(`${REC_PRE}tcli() { return 1; }\nZFORGE_PROMPT=START\nnet_prompt\necho "PROMPT=[$ZFORGE_PROMPT]"`).out).toContain('PROMPT=[START]');
  });
  it('Task 14, the reviewer\'s stage is not the builder\'s: net_agent_begin, net_agent_end and net_agent_report leave it alone', () => {
    const b = box('review');
    const r = b.run(`${REC_PRE}net_agent_begin ai-review\nnet_agent_end ai-review\nnet_agent_report ai-review\necho "CMD=[\${AGENT_CMD[*]-}]"`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('CMD=[]');
    expect(b.calls()).toEqual([]);
    const c = box('review2');
    c.run(`${REC_PRE}net_agent_report build`);
    expect(c.calls().some((l) => /^tcli net report .* --stage build --kind agent /.test(l))).toBe(true);
  });

  // The deploy command may install (design 2026-12-27-less-waiting, part 1): the folders zforge mounted are writable again,
  // and from then on nothing runs as a network account.
  const openPre = (b: Box, system: string, table: string): string => {
    writeFileSync(join(b.dir, 'system'), system);
    writeFileSync(join(b.dir, 'table'), table);
    return `mkdir -p "$NETD"; echo enforce > "$NETD/mode"; : > "$NETD/deps"; : > "$NETD/tests"; cp "${b.dir}/system" "$NETD/system"; NET_MOUNTS="${b.dir}/table"\nexport ZFORGE_NET=on\n`;
  };
  const RO = 'a /usr ext4 ro 0 0\nb /opt ext4 ro 0 0\n';
  const OPEN = 'net_open_system && echo OPEN || echo "CLOSED rc=$?"';

  it('net_open_system: with the limit off it runs nothing and returns 0', () => {
    const b = box('open-off');
    const r = b.run(`unset ZFORGE_NET\n${OPEN}`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('OPEN');
    expect(b.calls()).toEqual([]);
  });

  it('net_open_system: both accounts are killed first, then only the folders zforge mounted and that are read-only now are made writable', () => {
    const b = box('open');
    // /opt: the last line of its mount point is the one in force. /mnt: read-only, but not mounted by zforge.
    const pre = openPre(b, '/usr\n/opt\n', `${RO}c /opt ext4 rw 0 0\nd /mnt ext4 ro 0 0\n`);
    const r = b.run(`${pre}${OPEN}`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('OPEN');
    const c = b.calls();
    expect(c.filter((l) => / -n mount /.test(l))).toEqual([`sudo cwd=${b.work} -n mount -o remount,bind,rw /usr`]);
    const at = c.findIndex((l) => / -n mount /.test(l));
    for (const u of ['zforge-agent', 'zforge-code']) {
      const k = c.findIndex((l) => l.endsWith(` -n pkill -KILL -u ${u}`));
      expect(k, u).toBeGreaterThan(-1);
      expect(k, u).toBeLessThan(at);
    }
  });

  it('net_open_system: a process that survives gives 1 and nothing is remounted; a failing remount gives 1', () => {
    const b = box('open-survivor');
    const r = b.run(`${openPre(b, '/usr\n', RO)}pgrep() { return 0; }\n${OPEN}`);
    expect(r.out).toMatch(/CLOSED rc=1$/m);
    expect(b.calls().filter((l) => / -n mount /.test(l))).toEqual([]);
    const f = box('open-fail');
    const r2 = f.run(`${openPre(f, '/usr\n/opt\n', RO)}${OPEN}`, { FAKE_FAIL: 'remount,bind,rw' });
    expect(r2.out).toMatch(/CLOSED rc=1$/m);
  });

  it('net_open_system: with no list of mounted folders the accounts are still closed for the rest of the job', () => {
    const b = box('open-nolist');
    const r = b.run(`${openPre(b, '', RO)}rm "$NETD/system"\n${OPEN}\nnet_give zforge-code && echo RAN || echo "REFUSED rc=$?"`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('OPEN');
    expect(r.out).toContain('REFUSED rc=1');
  });

  it('net_open_system: after it nothing is handed to an account, and no review starts', () => {
    for (const call of ['net_give zforge-code', 'net_give zforge-agent', 'net_review_begin', 'net_review_copy']) {
      const b = box(`open-after-${call.replace(/ /g, '-')}`);
      const r = b.run(`${openPre(b, '/usr\n', RO)}review_e2e() { :; }\n${OPEN}\necho MID >> "$LOG"\n${call} && echo RAN || echo "REFUSED rc=$?"`);
      expect(r.status, r.out).toBe(0);
      expect(r.out, call).toContain('REFUSED rc=1');
      expect(r.out, call).toMatch(/::error::.*nothing may run as a network account/);
      expect(b.calls().slice(b.calls().indexOf('MID') + 1), call).toEqual([]);
    }
  });

  it('the deploy step makes the folders writable between the check and the deploy command, only with the limit on', () => {
    const on = deployStepScript([], null, false, true);
    const at = on.indexOf('\nnet_open_for_deploy\n');
    expect(at).toBeGreaterThan(on.indexOf('tcli deploy --change "$ID" --check-only'));
    expect(at).toBeLessThan(on.indexOf('\nout_dir\nhide_evidence\n'));
    expect(deployStepScript().slice(deployStepScript().indexOf('--check-only'))).not.toContain('net_open_for_deploy');
  });

  it('Task 13: with ZFORGE_NET unset net_agent_begin and net_agent_end do nothing and leave AGENT_CMD empty', () => {
    const b = box('aoff');
    const r = b.run('unset ZFORGE_NET\nnet_agent_begin\nnet_agent_end\necho "CMD=[${AGENT_CMD[*]-}]"');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('CMD=[]');
    expect(b.calls()).toEqual([]);
  });

  // The app under AI review (plan 2026-12-22-app-under-review-sandbox, Task 3): its own copy of the tree. The fake sudo runs
  // as ourselves, so these show the steps and their order, not the rights (rows N20 to N25).
  const fromPrelude = (name: string): string => new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, 'm').exec(PRELUDE_CORE)![0];
  const REVIEW_PRE = `${REC_PRE}${fromPrelude('scrub_git')}${fromPrelude('config_restore')}GITDIR="$WORKTREE/.git"; RD="$RUNNER_TEMP/rd"; mkdir -p "$RD" "$GITDIR/hooks" "$GITDIR/info" "$RUNNER_TEMP/home-zforge-code"
SNAP_CFG="$(printf '[core]\\n'; echo x)"
[ -e "$GITDIR/config" ] || [ -L "$GITDIR/config" ] || printf '[core]\\n' > "$GITDIR/config"
review_e2e() { :; }
`;
  const SHOW = 'printf \'AS=[%s]\\nENV=[%s]\\n\' "${REVIEW_AS[*]-}" "${REVIEW_ENV[*]-}"';
  const copyOf = (b: Box): string => join(b.rt, 'home-zforge-code/review-app');
  const fill = (b: Box): void => {
    mkdirSync(join(b.work, 'node_modules/p'), { recursive: true });
    mkdirSync(join(b.work, 'zforge-work'), { recursive: true });
    mkdirSync(join(b.work, 'src/zforge-work'), { recursive: true });
    writeFileSync(join(b.work, 'node_modules/p/index.js'), 'm');
    writeFileSync(join(b.work, 'zforge-work/notes'), 'n');
    writeFileSync(join(b.work, 'src/zforge-work/kept'), 'k');
    writeFileSync(join(b.work, '.env.example'), 'e');
    // A link that stays inside the tree: some machines' tar saves one that leads outside as a plain file (GNU tar keeps it).
    symlinkSync('src/a.ts', join(b.work, 'in-link'));
  };

  it('net_review_begin: kill, empty list, config, own, a copy by pipe, self-check, mark; no chown and no safe.directory', () => {
    const b = box('rv');
    fill(b);
    const r = b.run(`${REVIEW_PRE}net_agent_begin ai-review\n${SHOW}\ncat "$NETD/list.json"\ntest -f "$NETD/proxy.from" && echo MARKED`);
    expect(r.status, r.out).toBe(0);
    const c = b.calls();
    const at = (re: RegExp): number => { const i = c.findIndex((l) => re.test(l)); expect(i, String(re)).toBeGreaterThan(-1); return i; };
    const order = [at(/ pkill -KILL -u zforge-code/), at(/^tcli net own --tree \S+\/work$/), at(/ -n -u zforge-code -- sh -c .*rm -rf -- "\$1" sh \S+\/review-app$/),
      at(/ -n -u zforge-code -- mkdir -m 700 -- \S+\/review-app$/), at(/ -n -u zforge-code -- tar -C \S+\/review-app --no-same-owner -xf -$/), at(/ net selfcheck /)];
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    expect(c.filter((l) => /chown|safe\.directory/.test(l))).toEqual([]);
    expect(r.out).toContain('{"phase":"review","mode":"enforce","hosts":[]}');
    expect(r.out).toContain('MARKED');
    expect(r.out).toContain(`AS=[--as zforge-code --proxy http://127.0.0.1:8899 --tree ${copyOf(b)} --out ${b.rt}/rd/app]`);
    expect(r.out).toContain(`ENV=[TMPDIR=${b.rt}/rd/tmp CLAUDE_CODE_TMPDIR=${b.rt}/rd/tmp ZFORGE_REVIEW_PROXY=http://127.0.0.1:8899 GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=false GIT_CONFIG_KEY_1=core.hooksPath GIT_CONFIG_VALUE_1=/dev/null GIT_CONFIG_KEY_2=safe.bareRepository GIT_CONFIG_VALUE_2=explicit]`);
    for (const d of ['app', 'tmp']) expect(modeOf(join(b.rt, 'rd', d)), d).toBe('700');
    const copy = copyOf(b);
    expect(readFileSync(join(copy, 'node_modules/p/index.js'), 'utf8')).toBe('m');
    for (const f of ['.env.example', '.zforge/prelude.sh', 'src/a.ts', 'src/zforge-work/kept']) expect(existsSync(join(copy, f)), f).toBe(true);
    expect(existsSync(join(copy, '.git'))).toBe(false);
    expect(existsSync(join(copy, 'zforge-work'))).toBe(false);
    expect(readlinkSync(join(copy, 'in-link'))).toBe('src/a.ts');
  });

  it('net_review_begin puts .git/config back, also over a hard link or a link, never through it (H2, H5)', () => {
    for (const how of ['changed', 'hard', 'link']) {
      const b = box(`rvcfg-${how}`);
      const outside = join(b.dir, 'outside');
      writeFileSync(outside, '[core]\n\tfsmonitor = /tmp/evil\n');
      mkdirSync(join(b.work, '.git'), { recursive: true });
      const cfg = join(b.work, '.git/config');
      if (how === 'changed') writeFileSync(cfg, readFileSync(outside));
      else if (how === 'hard') linkSync(outside, cfg);
      else symlinkSync(outside, cfg);
      const r = b.run(`${REVIEW_PRE}net_agent_begin ai-review`);
      expect(r.status, r.out).toBe(0);
      expect(readFileSync(cfg, 'utf8'), how).toBe('[core]\n');
      expect(lstatSync(cfg).isFile(), how).toBe(true);
      expect(lstatSync(cfg).nlink, how).toBe(1);
      expect(readFileSync(outside, 'utf8'), how).toContain('fsmonitor');
    }
  });

  it('net_review_begin: each step that fails gives the comment, a kill and 1, and no words for the app', () => {
    const cases: [string, string, NodeJS.ProcessEnv][] = [
      ['kill', 'pgrep() { return 0; }\n', {}],
      ['list', 'mkdir -p "$NETD/list.json.tmp"\n', {}],
      ['gitlink', 'mv "$GITDIR" "$GITDIR.real"; ln -s "$GITDIR.real" "$GITDIR"\n', {}],
      ['config', 'rm "$GITDIR/config"; mkdir "$GITDIR/config"\n', {}],
      ['own', '', { TCLI_FAIL: 'never-in-the-arguments' }],
      ['rm', '', { FAKE_FAIL: '-rf' }],
      ['mkdir', '', { FAKE_FAIL: 'mkdir' }],
      ['unpack', '', { FAKE_FAIL: '--no-same-owner' }],
      ['read', 'tar() { command tar "$@"; return 2; }\n', {}],
      ['rd', 'mkdir "$RD/app"\n', {}],
      ['check', '', { FAKE_FAIL: 'selfcheck' }],
      ['mark', 'mkdir -p "$NETD/proxy.from"\n', {}],
    ];
    for (const [name, prep, env] of cases) {
      const b = box(`rvfail-${name}`);
      const r = b.run(`${REVIEW_PRE}${prep}net_agent_begin ai-review && echo STARTED || echo "STOPPED rc=$?"\n${SHOW}`, env);
      expect(r.status, `${name}: ${r.out}`).toBe(0);
      expect(r.out, name).toContain('STOPPED rc=1');
      expect(r.out, name).toContain('AS=[]');
      expect(r.out, name).toContain('ENV=[]');
      const c = b.calls();
      expect(c.filter((l) => l === `COMMENT: ${NET_STOP_COMMENT}`), name).toHaveLength(1);
      expect(c.filter((l) => / pkill -KILL -u zforge-code/.test(l)).length, name).toBeGreaterThan(1);
    }
  });

  it('net_review_end kills the account before it removes the copy; REVIEW_ENV stays for the second look (H7)', () => {
    const b = box('rvend');
    const r = b.run(`${REVIEW_PRE}net_agent_begin ai-review\necho MID >> "$LOG"\nnet_agent_end ai-review\n${SHOW}`);
    expect(r.status, r.out).toBe(0);
    const c = b.calls().slice(b.calls().indexOf('MID') + 1);
    const kill = c.findIndex((l) => / pkill -KILL -u zforge-code/.test(l));
    const rm = c.findIndex((l) => / -u zforge-code -- sh -c .*rm -rf /.test(l));
    expect(kill).toBeGreaterThan(-1);
    expect(rm).toBeGreaterThan(kill);
    expect(existsSync(copyOf(b))).toBe(false);
    expect(r.out).toContain('AS=[]');
    expect(r.out).toContain('ENV=[TMPDIR=');
    const s = box('rvend-surv');
    const x = s.run(`${REVIEW_PRE}net_agent_begin ai-review\npgrep() { return 0; }\nnet_agent_end ai-review || echo "END rc=$?"`);
    expect(x.out).toContain('END rc=1');
  });

  it('a second review of the same job: the read-only protected paths of the first copy do not stop its removal', () => {
    const b = box('rvtwice');
    fill(b);
    const r = b.run(`${REVIEW_PRE}chmod -R a-w .zforge .github\nnet_agent_begin ai-review\nchmod 000 "${copyOf(b)}/src"\nnet_agent_end ai-review\ntest ! -e "${copyOf(b)}" && echo GONE\nRD="$RUNNER_TEMP/rd2"; mkdir -p "$RD"\nnet_agent_begin ai-review && echo AGAIN\nnet_agent_end ai-review\nchmod -R u+w .zforge .github`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('GONE');
    expect(r.out).toContain('AGAIN');
    expect(r.out).not.toContain('could not be removed');
  });

  it('net_review_report records the app\'s refused calls as a review run; off, or with no app rendered, nothing is called', () => {
    const b = box('rvrep');
    const r = b.run(`${REVIEW_PRE}net_review_report`);
    expect(r.status, r.out).toBe(0);
    expect(b.calls().some((l) => /^tcli net report --proxy-log \S+\/proxy\.log .* --stage ai-review --kind review /.test(l))).toBe(true);
    for (const [name, prep] of [['off', 'unset ZFORGE_NET\n'], ['noapp', 'unset -f review_e2e\n']] as const) {
      const o = box(`rv${name}`);
      const x = o.run(`${REVIEW_PRE}${prep}net_agent_begin ai-review\nnet_agent_end ai-review\nnet_review_report\n${SHOW}`);
      expect(x.status, x.out).toBe(0);
      expect(x.out).toContain('AS=[]');
      expect(o.calls(), name).toEqual([]);
    }
  });

  it('guard_before puts a changed .git/config back with a warning, and does not write through a link', () => {
    const stubs = 'rm_locks() { :; }; no_replace_refs() { :; }; fresh_repo() { :; }; worktree_clean() { :; }; remote_refs() { :; }; ref_sha() { :; }; tgit() { echo abc; }; chmod_protected() { :; }\n';
    const pre = `${REVIEW_PRE}${fromPrelude('guard_before')}${stubs}`;
    for (const how of ['same', 'changed', 'link']) {
      const b = box(`guard-${how}`);
      const outside = join(b.dir, 'outside');
      writeFileSync(outside, '[core]\n\tfsmonitor = /tmp/evil\n');
      mkdirSync(join(b.work, '.git'), { recursive: true });
      const cfg = join(b.work, '.git/config');
      if (how === 'changed') writeFileSync(cfg, readFileSync(outside));
      if (how === 'link') symlinkSync(outside, cfg);
      const r = b.run(`${pre}guard_before && echo OK`);
      expect(r.status, r.out).toBe(0);
      expect(r.out, how).toContain('OK');
      expect(r.out.includes('.git/config differs'), how).toBe(how !== 'same');
      expect(readFileSync(cfg, 'utf8'), how).toBe('[core]\n');
      expect(lstatSync(cfg).isFile(), how).toBe(true);
      expect(readFileSync(outside, 'utf8'), how).toContain('fsmonitor');
    }
  });
});

// Network limits (plan Task 12): the real trusted_tests of the prelude, with the trusted CLI and the evidence helpers stubbed.
describe('network limits: network.json is a CI-owned record (Task 14)', { timeout: 60_000 }, () => {
  const text = runHarnessScript('cmd', '', null, [], 'agent', false, null, [], false, true);
  // The two lines of the render that decide it, and the functions that save and put back the records.
  const recLine = /\nTRUSTED_RECORDS=\([^\n]*\)\n/.exec(text)![0];
  const funcs = text.slice(text.indexOf('REC_HOLD=""'), text.indexOf('\n}\n', text.indexOf('\nrecords_restore() {')) + 3);
  const mk = (name: string): { dir: string; sh: (body: string) => string } => {
    const dir = mkdtempSync(join(root, `net-rec-${name}-`));
    mkdirSync(join(dir, 'ev/zforge-evidence/c1'), { recursive: true });
    mkdirSync(join(dir, 'rt'), { recursive: true });
    return { dir, sh: (body) => spawnSync('bash', ['-c', `set -euo pipefail\ncd "${dir}/ev"\nRUNNER_TEMP="${dir}/rt"; EV=zforge-evidence/c1${recLine}${funcs}\n${body}`], { encoding: 'utf8' }).stdout };
  };
  it('the render with the limit on saves and restores network.json around every agent run; the render without it does not', () => {
    expect(recLine).toContain('network.json');
    expect(/\nTRUSTED_RECORDS=\([^\n]*\)\n/.exec(runHarnessScript('cmd'))![0]).not.toContain('network.json');
  });
  it('a network.json the agent rewrote or planted is gone after the run, and the saved one is back', () => {
    const a = mk('rewrite');
    expect(a.sh('echo trusted > "$EV/network.json"\nrecords_save\necho forged > "$EV/network.json"\nrecords_restore\ncat "$EV/network.json"')).toBe('trusted\n');
    const b = mk('plant');
    expect(b.sh('records_save\necho forged > "$EV/network.json"\nrecords_restore\ntest -e "$EV/network.json" && echo present || echo gone')).toBe('gone\n');
    const c = mk('link');
    expect(c.sh('echo trusted > "$EV/network.json"\nrecords_save\nrm "$EV/network.json"; ln -s /etc/passwd "$EV/network.json"\nrecords_restore\ncat "$EV/network.json"; test -L "$EV/network.json" && echo link || echo file')).toBe('trusted\nfile\n');
  });
});

describe('network limits: trusted_tests runs the client\'s command as zforge-code', { timeout: 60_000 }, () => {
  const fn = (name: string): string => PRELUDE_CORE.slice(PRELUDE_CORE.indexOf(`\n${name}() {\n`) + 1, PRELUDE_CORE.indexOf('\n}\n', PRELUDE_CORE.indexOf(`\n${name}() {\n`)) + 3);
  const mkBox = (name: string) => {
    const dir = mkdtempSync(join(root, `net-tt-${name}-`));
    const [bin, rt, work] = ['bin', 'rt', 'work'].map((d) => join(dir, d)) as [string, string, string];
    for (const d of [bin, rt, work, join(work, 'zforge-evidence/c1'), join(work, 'src')]) mkdirSync(d, { recursive: true });
    writeFileSync(join(work, 'src/a.ts'), 'x');
    const log = join(dir, 'log');
    writeFileSync(log, '');
    fakeNetTools(bin, work, false);
    const run = (body: string, env: NodeJS.ProcessEnv = {}): { status: number | null; out: string } => {
      const f = join(dir, 'script.sh');
      writeFileSync(f, `set -euo pipefail
export PATH="${bin}:$PATH" LOG="${log}" RUNNER_TEMP="${rt}" GITHUB_ENV="${dir}/ghenv" ZFORGE_NODE=node
: > "$GITHUB_ENV"
WORKTREE="${work}"; cd "$WORKTREE"; TDIR="${dir}/tdir"; mkdir -p "$TDIR"
# The prelude's check of the trusted copy (workflow-exec-trusted-copy.test.ts); TRUSTED_BAD: the copy changed.
trusted_ok() { [ -z "\${TRUSTED_BAD:-}" ]; }
PROTECTED=(.zforge)
ID=c1; EV="zforge-evidence/$ID"; ZFORGE_CONFIG=/x/zforge.yaml; TESTS_RAN=""; UNSET_FOR_TESTS=""
comment() { echo "COMMENT: $1" >> "$LOG"; }
try_again() { printf try; }
stopped() { echo "COMMENT: stopped: $1. $3" >> "$LOG"; }
# run-tests reads the values to mask to their end, as the real one: else a slow writer meets a closed pipe and the run fails.
tcli() { echo "tcli $*" >> "$LOG"; if [ "$1" = run-tests ]; then cat <&3 > /dev/null; fi; if [ "$1 $2" = "net report" ]; then echo 1; fi; }
hide_evidence() { echo hide >> "$LOG"; }
unhide_evidence() { echo unhide >> "$LOG"; }
out_dir() { OUT_DIR="$(mktemp -d)"; }
take_outputs() { :; }
rf_snap() { :; }
rf_restore() { :; }
tools_dirty() { :; }
${NET_FUNCTIONS}
${fn('trusted_tests')}
mkdir -p "$NETD"; echo enforce > "$NETD/mode"; echo registry.example > "$NETD/deps"; echo tests.example > "$NETD/tests"
${body}
`);
      const r = spawnSync('bash', [f], { env: { ...process.env, ...env }, encoding: 'utf8' });
      return { status: r.status, out: r.stdout + r.stderr };
    };
    return { dir, rt, work, run, calls: () => readFileSync(log, 'utf8').split('\n').filter((l) => l !== '') };
  };
  const at = (c: string[], re: RegExp, from = 0): number => c.findIndex((l, i) => i >= from && re.test(l));

  it('with the limit on: phase, hand-over, self-check, the run as zforge-code, the account killed, the tree back, in that order', () => {
    const b = mkBox('on');
    // The stub CLI writes no result, so trusted_tests answers 1 (as for a run that left none); the order is what is checked.
    b.run('export ZFORGE_NET=on\ntrusted_tests || true');
    const c = b.calls();
    const iHide = at(c, /^hide$/);
    const iGive = at(c, / chown -h -- zforge-code: /);
    const iCheck = at(c, / net selfcheck /);
    const iRun = at(c, /^tcli run-tests /);
    const iKill = at(c, / pkill -KILL -u zforge-code/, iRun);
    const iBack = at(c, / chown -h -- [a-z_][a-z0-9_-]*: /, iKill);
    const iUnhide = at(c, /^unhide$/, iRun);
    for (const i of [iHide, iGive, iCheck, iRun, iKill, iBack, iUnhide]) expect(i).toBeGreaterThan(-1);
    expect([iHide, iGive, iCheck, iRun, iKill, iBack, iUnhide]).toEqual([iHide, iGive, iCheck, iRun, iKill, iBack, iUnhide].sort((x, y) => x - y));
    expect(c[iRun]).toContain('--as zforge-code --proxy http://127.0.0.1:8899');
    expect(c[iBack]).not.toContain('zforge-code:');
    // The list for a test run is the tests list.
    expect(readFileSync(join(b.rt, 'zforge-net/list.json'), 'utf8')).toBe('{"phase":"tests","mode":"enforce","hosts":["tests.example"]}\n');
  });
  it('baseline and install take their own lists: baseline the tests list, install the deps list', () => {
    const b = mkBox('phases');
    expect(b.run('export ZFORGE_NET=on\ntrusted_tests baseline; cat "$NETD/list.json"\ntrusted_tests install; cat "$NETD/list.json"').out).toContain('{"phase":"baseline","mode":"enforce","hosts":["tests.example"]}\n{"phase":"deps","mode":"enforce","hosts":["registry.example"]}');
    expect(b.calls().filter((l) => l.startsWith('tcli run-tests ')).map((l) => /--baseline|--install/.exec(l)?.[0])).toEqual(['--baseline', '--install']);
  });
  it('a failing self-check: the client\'s command is never started, the tree is given back, and the step stops with the comment (Review Focus 2)', () => {
    const b = mkBox('fail');
    const r = b.run('export ZFORGE_NET=on\ntrusted_tests || true\necho AFTER', { FAKE_FAIL: 'selfcheck' });
    expect(r.status).toBe(1);
    expect(r.out).not.toContain('AFTER');
    const c = b.calls();
    expect(c.some((l) => l.startsWith('tcli run-tests'))).toBe(false);
    expect(c).toContain(`COMMENT: ${NET_LATE_COMMENT}`);
    expect(at(c, /chown -h -- [a-z_][a-z0-9_-]*: /, at(c, / chown -h -- zforge-code: /) + 1)).toBeGreaterThan(-1);
  });
  it('with ZFORGE_NET unset the run is as before: no sudo, no --as, no account', () => {
    const b = mkBox('off');
    const r = b.run('unset ZFORGE_NET\ntrusted_tests || true\necho DONE');
    expect(r.out).toContain('DONE');
    const c = b.calls();
    expect(c.filter((l) => l.startsWith('sudo'))).toEqual([]);
    expect(c.find((l) => l.startsWith('tcli run-tests'))).toMatch(/^tcli run-tests --change c1 --evidence-dir \S+ --config \/x\/zforge\.yaml --redact-fd 3$/);
  });
});

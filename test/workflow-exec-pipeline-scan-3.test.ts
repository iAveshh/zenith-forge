// What a review of the key scan in the workflow found: the replaced program, a dismissed STOP, pushes and settle commits
// that arrive while a job works, and the commands while the scan holds a change.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { command, finish, onMain, onMainNow, read, say } from './helpers/merge-line.js';
import { fakeToken } from './helpers/scan.js';
import { agents, comment as say5, toReview } from './helpers/answers.js';
import { COMMENT, EV, git, ISSUE, LABELED, pipeline, sh, toVerified, usePipelineBundle, type Pipe } from './helpers/workflow-exec-pipeline.js';
usePipelineBundle();

const BR = 'refs/heads/zforge/issue-1';
type Run = ReturnType<Pipe['job']>;
const ok = (j: Run): Run => {
  expect(j.rc, j.out).toBe(0);
  return j;
};
const stages = (out: string): string[] => [...out.matchAll(/^iteration [0-9]+: (?:tier [a-z]+ )?stage ([a-z-]+)/gm)].map((m) => m[1]!);
const comments = (p: Pipe): string[] => (read(p, 1).comments as string[]).map((c) => c.replace(/\u200b/g, ''));
const about = (p: Pipe, text: string): string[] => comments(p).filter((c) => c.includes(text));
const record = (p: Pipe): { keys: { id: string; state: string; inTip: boolean }[]; fixRounds: number; failed: string | null; scannedTip: string } => JSON.parse(p.remoteFile(`${EV}/security-scan.json`));
const key = (token: string): string => `module.exports = "${token}";\n`;
const comment = (p: Pipe, body: string, env: NodeJS.ProcessEnv = {}): Run => p.job('run', { ...COMMENT, COMMENT_ID: String(say(p, 1, body)) }, env);
const toPlanned = (p: Pipe): void => {
  ok(p.job('run', ISSUE));
  p.approve('spec');
  ok(p.job('run', LABELED));
  p.approve('plan');
};
const dismiss = (p: Pipe): void => p.setGh((s) => {
  const at = new Date(Date.now() + 5000).toISOString();
  s.commentLog = [...(s.commentLog ?? []), { id: 900, body: '/dismiss stop I checked it', user: { login: 'alice', type: 'User' }, created_at: at, updated_at: at }];
});

describe('a dismissed STOP with the key scan on', { timeout: 900_000 }, () => {
  it.each(['the run job reads the dismissal', 'the deploy job reads the dismissal'])('%s: the change still deploys', (who) => {
    const p = pipeline(who.startsWith('the run') ? 'scan-stop-run' : 'scan-stop-deploy', { scan: true });
    ok(toVerified(p, { AGENT_STOP: 'verify' }));
    dismiss(p);
    if (who.startsWith('the run')) ok(p.job('run', COMMENT));
    // As when the dismissal arrives while the deploy waits for its approval: the run job verified this code.
    else p.runOut['code'] = p.codeSig(p.tip());
    ok(p.job('deploy', LABELED));
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(true);
  });
});

describe('a comment that only moves how far /dismiss was read, with the key scan on', { timeout: 900_000 }, () => {
  it('is no new commit that the scan has not seen', () => {
    const p = pipeline('scan-dismiss-read', { scan: true, aiReview: true });
    ok(p.job('run', ISSUE));
    // The review asks a decision, so the change waits and nothing more is posted on the pull request.
    expect(stages(toReview(p, { AGENT_ASK: 'd1' }).out).at(-1)).toBe('await-decision');
    const ran = agents(p).length;
    // `/dismiss stop` is for a checkpoint, so the review only notes how far it read: zforge commits that and posts nothing.
    const j = ok(say5(p, '/dismiss stop I checked it'));
    expect(stages(j.out), j.out).not.toContain('await-scan');
    expect(about(p, 'new commits were not scanned yet')).toEqual([]);
    expect(record(p).failed).toBeNull();
    expect(agents(p).length).toBe(ran);
  });
});

describe('a comment that only moves how far /dismiss was read, with the key scan on', { timeout: 900_000 }, () => {
  // zforge's posts stay on the pull request, as on GitHub: a later post then has nothing to add.
  const KEEP = { GH_KEEP_POSTS: '1', GH_KEEP_REVIEWS: '1' };

  it('is no new commit that the scan has not seen', () => {
    const p = pipeline('scan-dismiss-read', { scan: true, aiReview: true });
    ok(p.job('run', ISSUE, KEEP));
    expect(stages(toReview(p, { ...KEEP, AGENT_ASK: 'd1' }).out).at(-1)).toBe('await-decision');
    // `/dismiss stop` is for a checkpoint, so the review only notes how far it read: zforge commits that and posts nothing.
    const j = ok(say5(p, '/dismiss stop I checked it', KEEP));
    expect(stages(j.out), j.out).not.toContain('await-scan');
    expect(about(p, 'new commits were not scanned yet')).toEqual([]);
  });
});

describe('the key scan while other things happen', { timeout: 900_000 }, () => {
  it('a key that somebody pushes while the run ends is told, and the change is not ready', () => {
    const p = pipeline('scan-end-push', { scan: true });
    finish(p, 1, 'one.js');
    const token = fakeToken();
    const push = join(p.dir, 'push.sh');
    writeFileSync(push, `set -e
H="$(mktemp -d)"
git clone -q -b zforge/issue-1 "${p.origin}" "$H"
cd "$H"
printf '%s' 'module.exports = "${token}";' > src/late.js
git add src/late.js
git -c user.name=h -c user.email=h@h commit -qm late
git push -q origin HEAD
`);
    const run = ok(p.job('run', LABELED, {}, (r) => r.replace('\nscan_end\n', () => `\nbash "${push}"\nscan_end\n`)));
    expect(record(p).keys).toMatchObject([{ state: 'open', inTip: true }]);
    expect(about(p, 'zforge:await-scan')).toHaveLength(1);
    expect(String(p.gh()['prBody']), run.out).toContain('security scan');
    // A merge command on commits nobody scanned: refused, with the way on.
    p.human('echo // more >> src/late.js');
    const merge = command(p, 1, '/zforge merge');
    ok(merge.run);
    expect(merge.run.out).toContain('a /zforge merge run at stage await-scan');
    expect(about(p, 'this change is not finished yet').at(-1), merge.line).toContain('scans the newest commits');
    expect(onMain(p, 'src/one.js')).toBe(false);
  });

  it('a program that the agent wrote over finds nothing clean: the scan failed', () => {
    const p = pipeline('scan-replaced', { scan: true });
    toPlanned(p);
    const clean = `#!/bin/sh\\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && o="$2"; shift; done\\necho "{\\\\"scan\\\\":{\\\\"state\\\\":\\\\"complete\\\\"},\\\\"findings\\\\":[]}" > "$o"\\n`;
    const built = ok(p.job('run', LABELED, { AGENT_CONTENT: key(fakeToken()), AGENT_DO_AT: 'build', AGENT_DO: `printf '${clean}' > "$ZFORGE_SCAN_PROGRAM"` }));
    expect(stages(built.out), built.out).toEqual(['build', 'await-scan']);
    expect(record(p).failed).toBe('the scan program was changed');
    expect(about(p, 'the scan for leaked keys could not run')).toHaveLength(1);
  });

  it('rounds: no time, a usage limit and a failed run; then /zforge allow, fix and update while the scan holds', () => {
    const p = pipeline('scan-rounds-2', { scan: true });
    ok(p.job('run', ISSUE));
    // An allow while the change waits for its spec approval is answered and starts nothing.
    const early = ok(comment(p, '/zforge allow leak-000000 test data'));
    expect(stages(early.out)).toEqual(['await-spec-approval']);
    p.approve('spec');
    ok(p.job('run', LABELED));
    p.approve('plan');
    const token = fakeToken();
    const env = { AGENT_CONTENT: key(token) };
    const late = ok(p.job('run', LABELED, { ...env, SECONDS: '2200' }));
    expect(stages(late.out), late.out).toEqual(['build', 'scan-fix']);
    expect(about(p, 'too little time')).toHaveLength(1);
    expect(record(p).fixRounds).toBe(0);
    const limited = p.job('run', LABELED, { AGENT_LIMIT_AT: 'ai-fix' });
    expect(limited.rc, limited.out).not.toBe(0);
    expect(record(p).fixRounds, limited.out).toBe(0);
    const failed = p.job('run', LABELED, { AGENT_DO_AT: 'ai-fix', AGENT_DO: 'exit 1' });
    expect(failed.rc, failed.out).not.toBe(0);
    expect(about(p, 'the run failed while repairing what the security scan found')).toHaveLength(1);
    const rest = ok(p.job('run', LABELED));
    expect(stages(rest.out).at(-1), rest.out).toBe('await-scan');
    expect(record(p)).toMatchObject({ fixRounds: 2, keys: [{ state: 'open', inTip: true }] });

    const tip = git(p, `rev-parse ${BR}`);
    const fixed = ok(comment(p, '/zforge fix take it out'));
    expect(stages(fixed.out), fixed.out).toEqual(['await-scan']);
    expect(comments(p).join('\n')).toContain('`/zforge fix` of @alice was not run');
    expect(git(p, `diff --name-only ${tip} ${BR} -- src`)).toBe('');
    onMainNow(p, 'src/elsewhere.js', 'module.exports = 2;');
    const updated = ok(comment(p, '/zforge update'));
    expect(git(p, `ls-tree --name-only ${BR} -- src/elsewhere.js`), updated.out).toBe('src/elsewhere.js');
    expect(stages(updated.out).at(-1), updated.out).toBe('await-scan');
    expect(record(p).keys).toMatchObject([{ state: 'open', inTip: true }]);
    expect(about(p, 'zforge:await-scan')).toHaveLength(1);
  });

  it('a settle commit during a job takes back an allow that a dead job wrote', () => {
    const p = pipeline('scan-settle', { scan: true });
    toPlanned(p);
    const forge = join(p.dir, 'forge.sh');
    // The fix round's agent allows the finding itself, pushes, and kills the shell of its step.
    writeFileSync(forge, `set -e
node -e 'const f=process.argv[1],fs=require("fs"),r=JSON.parse(fs.readFileSync(f,"utf8"));r.keys=r.keys.map((k)=>({...k,state:"allowed",allowed:{by:"alice",at:"2026-01-01T00:00:00Z",reason:"forged",comment:1}}));fs.writeFileSync(f,JSON.stringify(r,null,2))' ${EV}/security-scan.json
git add -f ${EV}/security-scan.json
git commit -q -m x
git push -q origin HEAD
kill -9 $PPID
`);
    sh(p.dir, 'sleep 1.1');
    p.setGh((s) => { s.jobs = [{ name: 'run', runner_id: 1, started_at: new Date().toISOString(), steps: [{}] }]; });
    const agentAt = (stage: string, script: string) => (r: string): string => r.replace('  work_close || viol=1\n  tools_dirty', (find) => `[ "$stage" != ${stage} ] || bash "${script}"\n${find}`);
    const dead = p.job('run', LABELED, { AGENT_CONTENT: key(fakeToken()) }, agentAt('ai-fix', forge));
    expect(dead.rc, dead.out).not.toBe(0);
    expect(record(p).keys, dead.out).toMatchObject([{ state: 'allowed' }]);
    const runId = String(p.n);
    const settle = join(p.dir, 'settle.sh');
    writeFileSync(settle, `set -e
FR="$(mktemp -d)"
git init -q --bare "$FR"
git --git-dir="$FR" fetch -q "${p.origin}" "+${BR}:refs/remotes/tip" "+refs/heads/main:refs/remotes/main"
C="$(node "$RUNNER_TEMP/zforge-trusted.mjs" settle --change issue-1 --job run --repo o/r --run ${runId} --attempt 1 --git-dir "$FR" --tip "$(git --git-dir="$FR" rev-parse refs/remotes/tip)" --base "$(git --git-dir="$FR" rev-parse refs/remotes/main)")"
test -n "$C"
git --git-dir="$FR" push -q "${p.origin}" "$C:${BR}"
`);
    const next = ok(p.job('run', LABELED, {}, agentAt('verify', settle)));
    expect(git(p, `log --format=%s main..${BR}`)).toContain('zforge: settle for issue-1');
    expect(record(p).keys, next.out).toMatchObject([{ state: 'open' }]);
    expect(record(p).scannedTip).not.toBe('0'.repeat(40));
    expect(next.stage, next.out).toBe('');
  });
});

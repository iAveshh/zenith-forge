// An advisor or reviewer answer counts only when zforge saw it in the run, and a STOP holds (W3, W4).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bodies, branchOf, command, dispatched, finish, git, ok, onMain, say as sayOn, turn } from './helpers/merge-line.js';
import { runHarnessScript } from '../src/ci/script.js';
import { COMMENT, EV, ISSUE, LABELED, comments, pipeline, toVerified, trailer, usePipelineBundle, zforgeYaml, type Obj, type Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

const records = (p: Pipe): Obj[] => JSON.parse(p.remoteFile(`${EV}/checkpoints.json`)) as Obj[];
const about = (p: Pipe, text: string): string[] => comments(p).filter((c) => c.includes(text));
const agentRuns = (p: Pipe): number => readFileSync(p.log, 'utf8').split('\n').filter((l) => l.startsWith('claude stage=')).length;
const READY = 'the deploy job runs next';
/** The description of a change a STOP holds: it asks for nothing but what gets past the STOP. */
const stopped = (p: Pipe, out: string): void => {
  const body = String(p.gh()['prBody']);
  expect(body, out.slice(-3000)).toContain('**zforge stopped: a reviewer said STOP.**\n\n> [!WARNING]\n> **What to do:**');
  expect(body).toContain('`/dismiss stop <reason>`');
  for (const not of ['**Your turn', 'zforge is working', 'deploy comes next']) expect(body).not.toContain(not);
};
const say = (p: Pipe, body: string, login: string, type = 'User'): void => p.setGh((s) => {
  s.commentLog = s.commentLog ?? [];
  const at = new Date(Date.now() + 5000).toISOString();
  s.commentLog.push({ id: 900 + s.commentLog.length, body, user: { login, type }, created_at: at, updated_at: at });
});

describe('a checkpoint record without an answer (W3)', { timeout: 600_000 }, () => {
  it('at verify: the work is kept, one comment says so, and /zforge verifies and asks again', () => {
    const p = pipeline('ck-false');
    const j = toVerified(p, { AGENT_NO_ANSWER: 'verify' });
    expect(j.rc, j.out).toBe(0);
    expect(j.stage, j.out).toBe('');
    expect(records(p).find((r) => r['id'] === 'pre-done')?.['unconfirmed']).toBe('zforge saw no answer');
    expect(trailer(p)).toBe('none');
    expect(p.remoteFile(`${EV}/review.md`)).toContain('every criterion met');
    expect(about(p, 'zforge saw no answer')).toHaveLength(1);
    expect(about(p, READY)).toHaveLength(0);
    expect(String(p.gh()['prBody'])).toContain('**Your turn: comment `/zforge` to run verify again.**');
    expect(String(p.gh()['prBody'])).not.toContain('zforge is working');
    const again = p.job('run', COMMENT);
    expect(again.rc, again.out).toBe(0);
    expect(again.stage, again.out).toBe('deploy');
    expect(trailer(p)).toMatch(/^[0-9a-f]{64}$/);
    expect(about(p, 'zforge saw no answer')).toHaveLength(1);
  });
});

describe('a STOP at the turn in the merge line', { timeout: 900_000 }, () => {
  it('the verify agent is told the results on disk are old, and /dismiss stop and /zforge go on to the merge', () => {
    const p = pipeline('ck-turn');
    finish(p, 1, 'one.js');
    finish(p, 2, 'two.js');
    expect(readFileSync(`${p.log}.prompt-build`, 'utf8')).not.toContain('are from before this run');
    ok(command(p, 1, '/zforge merge').run);
    command(p, 2, '/zforge merge');
    expect(dispatched(p).map((d) => d.change)).toEqual(['issue-2']);
    const t = turn(p, { AGENT_STOP: 'verify' });
    ok(t.run);
    const prompt = readFileSync(`${p.log}.prompt-verify`, 'utf8');
    expect(prompt).toContain('changes of other tickets were merged in');
    expect(prompt).toContain('are from before this run');
    expect(onMain(p, 'src/two.js')).toBe(false);
    expect(bodies(p, 2, 'The migration drops the accounts table.'), t.run.out.slice(-3000)).toHaveLength(1);
    sayOn(p, 2, '/dismiss stop the results are written after the review');
    const go = command(p, 2, '/zforge');
    ok(go.run);
    // Deployed before its turn, so it is finished; a STOP that still held would end the run before that (stage 'stopped').
    expect(go.run.out).toContain('tier medium stage done');
    const kept = JSON.parse(git(p, `show ${branchOf(2)}:zforge-evidence/issue-2/checkpoints.json`)) as Obj[];
    expect(kept.find((r) => r['verdict'] === 'stop')?.['overruled']?.['login']).toBe('alice');
    const merge = command(p, 2, '/zforge merge');
    ok(merge.run);
    expect(merge.line, merge.run.out.slice(-3000)).toContain('issue-2: merged');
    expect(onMain(p, 'src/two.js')).toBe(true);
  });
});

describe('a reviewer STOP holds (W4)', { timeout: 600_000 }, () => {
  it('at verify: no deploy and no "ready" comment, the reason is posted once, and a person with write access overrules it', () => {
    const p = pipeline('ck-stop');
    const j = toVerified(p, { AGENT_STOP: 'verify' });
    expect(j.rc, j.out).toBe(0);
    expect(j.stage, j.out).toBe('');
    expect(records(p).filter((r) => r['verdict'] === 'stop')).toHaveLength(1);
    expect(trailer(p)).toMatch(/^[0-9a-f]{64}$/);
    expect(about(p, 'The migration drops the accounts table.')).toHaveLength(1);
    expect(about(p, READY)).toHaveLength(0);
    stopped(p, j.out);
    const ran = agentRuns(p);
    say(p, '/dismiss stop I checked it', 'tri');
    say(p, '/dismiss stop looks fine to me', 'github-actions[bot]', 'Bot');
    const still = p.job('run', COMMENT);
    expect(still.rc, still.out).toBe(0);
    expect(still.stage, still.out).toBe('');
    stopped(p, still.out);
    expect(agentRuns(p), still.out + readFileSync(p.log, 'utf8').split('\n').filter((l) => l.startsWith('claude stage=')).join(' | ')).toBe(ran);
    expect(about(p, 'The migration drops the accounts table.')).toHaveLength(1);
    say(p, '/dismiss stop the table is empty in every environment', 'alice');
    const go = p.job('run', COMMENT);
    expect(go.rc, go.out).toBe(0);
    expect(go.stage, go.out).toBe('deploy');
    expect(records(p).find((r) => r['verdict'] === 'stop')?.['overruled']?.['login']).toBe('alice');
  });

  it('new code ends it', () => {
    const p = pipeline('ck-newcode');
    expect(toVerified(p, { AGENT_STOP: 'verify' }).stage).toBe('');
    p.human('echo "module.exports = 7;" > src/feature.js');
    const j = p.job('run', COMMENT);
    expect(j.rc, j.out).toBe(0);
    expect(j.stage, j.out).toBe('deploy');
  });

  it('the merge line does not merge a stopped change', () => {
    const p = pipeline('ck-line', { yaml: `${zforgeYaml()}gates:\n  medium: [spec, plan]\n` });
    const j = toVerified(p, { AGENT_STOP: 'verify' });
    expect(j.rc, j.out).toBe(0);
    const merge = command(p, 1, '/zforge merge');
    expect(merge.run.rc, merge.run.out).toBe(0);
    expect(merge.line).not.toContain('issue-1: merged');
    stopped(p, merge.run.out);
    expect(onMain(p, 'src/feature.js')).toBe(false);
    expect(about(p, 'The migration drops the accounts table.')).toHaveLength(1);
  });

  it('in the deploy job: nothing is deployed', () => {
    const p = pipeline('ck-deploystop');
    expect(toVerified(p).stage).toBe('deploy');
    const d = p.job('deploy', LABELED, { AGENT_STOP: 'deploy' });
    expect(d.rc, d.out).not.toBe(0);
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(false);
    expect(about(p, 'The migration drops the accounts table.')).toHaveLength(1);
    stopped(p, d.out);
  });

  it('a false record in the deploy job deploys nothing', () => {
    const p = pipeline('ck-deployfalse');
    expect(toVerified(p).stage).toBe('deploy');
    const d = p.job('deploy', LABELED, { AGENT_NO_ANSWER: 'deploy' });
    expect(d.rc, d.out).not.toBe(0);
    expect(existsSync(join(p.dir, 'deployed.json'))).toBe(false);
    expect(about(p, 'zforge saw no answer')).toHaveLength(1);
  });

  it('at draft-spec: the spec is kept and the next run asks', () => {
    const p = pipeline('ck-spec');
    const j = p.job('run', ISSUE, { AGENT_NO_ANSWER: 'draft-spec' });
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage await-spec-approval');
    expect(records(p).find((r) => r['id'] === 'pre-design')?.['unconfirmed']).toBe('zforge saw no answer');
    expect(about(p, 'zforge saw no answer')).toHaveLength(1);
  });
});

/** The description's last word, in one place: whatever path a run took, it never invites past a STOP. */
describe('the state a run leaves in the description', { timeout: 600_000 }, () => {
  const state = (p: Pipe): string => String(p.gh()['prBody']);
  const invites = (body: string): void => {
    for (const not of ['**Your turn', 'deploy comes next', 'a reviewer said STOP']) expect(body).not.toContain(not);
  };

  it('a STOP holds at await-deploy-approval in a /zforge merge run', () => {
    const p = pipeline('ck-desc-label', { yaml: zforgeYaml('label') });
    const j = toVerified(p, { AGENT_STOP: 'verify' });
    ok(j);
    const merge = command(p, 1, '/zforge merge');
    ok(merge.run);
    expect(merge.run.out).toContain('at stage await-deploy-approval');
    stopped(p, merge.run.out);
  });

  it('a STOP holds at await-review in a /zforge merge run', () => {
    const p = pipeline('ck-desc-review');
    p.setGh((s) => { s.issueLabels = ['risk:high']; });
    ok(toVerified(p, { AGENT_STOP: 'verify' }));
    const merge = command(p, 1, '/zforge merge');
    ok(merge.run);
    expect(merge.run.out).toContain('at stage await-review');
    stopped(p, merge.run.out);
  });

  it('STOP records that cannot be checked: no state is named, the check runs once, one comment', () => {
    const p = pipeline('ck-desc-unread');
    ok(toVerified(p, { AGENT_STOP: 'verify' }));
    const merge = command(p, 1, '/zforge', { mutate: (r) => {
      const out = r.replace('  tcli checkpoint stops --change "$ID" --code "${TIP_CODE:-unknown}" --before', '  false --before');
      expect(out).not.toBe(r);
      return out;
    } });
    ok(merge.run);
    invites(state(p));
    expect(state(p)).toContain('says where this change stands.');
    expect(about(p, 'STOP records of zforge/issue-1 could not be checked')).toHaveLength(1);
  });

  it('closed or merged after the last agent run: left alone', () => {
    const p = pipeline('ck-desc-gone');
    const j = toVerified(p, {}, (r) => r.replace('  if [ "$STAGE" = draft-spec ] && [ -z "$PR" ]; then open_pr', '  [ "$STAGE" != verify ] || touch "$RUNNER_TEMP/mm"\n  if [ "$STAGE" = draft-spec ] && [ -z "$PR" ]; then open_pr')
      .replaceAll('pr_gone() {', 'pr_gone() { [ ! -e "$RUNNER_TEMP/mm" ] || return 0;'));
    ok(j);
    expect(state(p)).toContain('zforge is working');
  });

  it('a merge while the deploy waited: the description is left alone and "Deployed" asks for nothing', () => {
    const p = pipeline('ck-desc-merged');
    expect(toVerified(p).stage).toBe('deploy');
    const before = state(p);
    const n = comments(p).length;
    // Merged while the deploy ran: from here the stand-in GitHub reads the pull request as closed; pr_gone asks it for real.
    ok(p.job('deploy', LABELED, { GITHUB_JOB: 'deploy', MUTATE_DEPLOY_STEP: '1' }, (r) => r.replaceAll('GONE=""\n', 'touch "$GHSTATE.closed"\nGONE=""\n')));
    expect(state(p)).toBe(before);
    const said = comments(p).slice(n);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('**Deployed.**');
    for (const not of ['merge this change', 'Before you merge', 'Your turn', 'Nothing was deployed']) expect(said[0]).not.toContain(not);
  });
});

describe('pr_state and a failed STOP check, as shell', () => {
  const script = runHarnessScript('cmd', '', null, [], 'local');
  const fn = (name: string): string => new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, 'm').exec(script)![0];
  const sh = (body: string): string => execFileSync('bash', ['-euo', 'pipefail', '-c', body], { encoding: 'utf8' });
  const decide = (stage: string, stop: string, gone = 1): string => sh(`PR_QUIET="" PR_AT="" PR_STAGE=${stage}
pr_gone() { return ${gone}; }
ckpt_blocked() { ${stop}; }
${fn('pr_state')}pr_state; printf '%s|%s' "$PR_STAGE" "$PR_QUIET"`);

  it('a STOP replaces every state that invites an approval or a merge, and no other', () => {
    for (const st of ['await-review', 'await-deploy-approval', 'deploy', 'done']) {
      expect(decide(st, 'PR_AT=stopped-by-reviewer')).toBe('stopped-by-reviewer|');
      expect(decide(st, 'PR_AT=none')).toBe('none|');
      expect(decide(st, 'return 1')).toBe(`${st}|`);
      expect(decide(st, 'return 1', 0)).toBe(`${st}|1`);
    }
    for (const st of ['await-ci', 'await-spec-approval', 'none']) expect(decide(st, 'PR_AT=stopped-by-reviewer')).toBe(`${st}|`);
  });

  it('a check that failed is not run again', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ck-once-'));
    expect(sh(`cd ${dir}; EV=. RUNNER_TEMP=${dir} ID=i ZFORGE_CONFIG=c PR= PR_AT="" RUN_URL=u; echo '"stop"' > checkpoints.json
tcli() { echo run >> runs; return 1; }
comment() { echo comment >> said; }
stopped() { comment x; }
${fn('ckpt_blocked')}ckpt_blocked done; PR_AT=""; ckpt_blocked done; echo "$PR_AT $(wc -l < runs) $(wc -l < said)"`)).toBe('none 1 1\n');
  });
});

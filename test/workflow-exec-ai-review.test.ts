// Part of the former workflow-exec.test.ts, split so vitest can run the parts in parallel. Shared set-up: helpers/workflow-exec.ts.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { zforgeConfigSchema } from '../src/config/schema.js';
import { getAdapter } from '../src/harness/index.js';
import { nextStage } from '../src/gates/gates.js';
import { aiReviewFactsOf } from '../src/gates/facts.js';
import { fingerprint, type Finding } from '../src/review/findings.js';
import type { Decisions, ReviewRecord } from '../src/review/records.js';
import { renderWorkflow } from '../src/ci/workflow.js';
import { useWorkflowExecBundle, ZFORGE_YAML, OK_CLAUDE, bad, bundle, comment, logOf, records, remoteRef, scenario, sh, wfAi } from './helpers/workflow-exec.js';
import { withoutAiOff } from './helpers/fresh-fixture.js';
import type { Obj, Scn } from './helpers/workflow-exec.js';

useWorkflowExecBundle();

describe('executed workflow scripts', { timeout: 120_000 }, () => {
  describe('AI review', () => {
    const aiConfig = zforgeConfigSchema.parse({ ...(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj), aiReview: { enabled: true } });
    const wfAi = parse(renderWorkflow(aiConfig, getAdapter('claude-code'))) as Obj;
    const wfSl = parse(renderWorkflow(zforgeConfigSchema.parse({ ...(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj), aiReview: { enabled: true, secondLook: { enabled: true } } }), getAdapter('claude-code'))) as Obj;
    /** The stub reviewer: the reviewer command (from harness-args) writes findings; anything else is the plain stub. */
    const REVIEWER = 'echo "agent $REVIEWER_RUN $1 last=${@: -1}" >> "$LOG"; printf "%s\\n" "$2" | grep -o "Stage: [a-z-]*" >> "$LOG"; mkdir -p zforge-work/review; ' +
      'echo \'{"findings":[{"id":"f1","severity":"high","file":"legit.txt","title":"t","body":"b"}]}\' > zforge-work/review/findings.json; ' +
      'echo \'{"passed":1,"failed":0}\' > zforge-work/review/e2e.json; cat "$FIXTURE"';

    it('(AI1) the ai-review loop case runs the reviewer from harness-args, then review record, persist and review post, in that order', () => {
      const s = scenario('ai-review', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,await-decision' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      expect(log).toContain('cli harness-args --stage ai-review --harness claude-code');
      expect(log).toContain('agent 1 -p last=--reviewer-allowance');
      expect(log).toContain('Stage: ai-review');
      const rec = log.indexOf('cli review record --change issue-1');
      const post = log.indexOf('cli review post --change issue-1');
      expect(rec).toBeGreaterThan(-1);
      expect(post).toBeGreaterThan(rec);
      // The findings the reviewer wrote reach review record from RUNNER_TEMP (zforge-work/ is gone by then).
      const recLine = log.slice(rec).split('\n')[0]!;
      expect(recLine).toMatch(/--findings \S+\/zforge-runs\/review-1\/findings\.json/);
      expect(recLine).toMatch(/--code [0-9a-f]{64}/);
      // The commit a proof is checked in: the reviewed tip, not whatever HEAD the workspace has.
      expect(recLine).toContain(`--head ${sh(s.work, `git --git-dir="${s.origin}" rev-parse zforge/issue-1~1`).trim()}`);
      expect(log.slice(post).split('\n')[0]).toMatch(/--pr 42 .*--head [0-9a-f]{40} .*--code [0-9a-f]{64}/);
      // The evidence commit (persist) lands before the post.
      expect(sh(s.work, `git --git-dir="${s.origin}" log -1 --format=%s zforge/issue-1`)).toContain('zforge: evidence for issue-1 (ai-review)');
      // await-decision posts too (it reads the answers) and ends the job.
      expect(log.split('cli review post --change issue-1').length - 1).toBe(2);
      expect(readFileSync(s.env['GITHUB_OUTPUT']!, 'utf8')).not.toContain('ai_stage=ai');
    });

    it('(AI1b) in a turn of the merge line the reviewer hears which changes were merged in; without the turn it does not', () => {
      const prompt = 'printf "%s\\n" "$2" >> "$LOG.prompt"; ' + REVIEWER;
      const note = 'merged in since this change was last verified: issue-9.';
      for (const [name, env, seen] of [['ai-turn', { ZFORGE_TURN: 'a'.repeat(32), LINE_WANTED: 'turn 7' }, true], ['ai-no-turn', { LINE_WANTED: 'turn 7' }, false]] as const) {
        const s = scenario(name, 'fake', prompt, { STUB_PR: '42', STAGES: 'ai-review,await-decision', MERGED_NOTE: note, ...env }, { preBranch: true, wf: wfAi });
        expect(s.run('run'), s.out()).toBe(0);
        expect(readFileSync(`${s.log}.prompt`, 'utf8').includes(note), name).toBe(seen);
      }
    });

    it('(AI2) a reviewer that changes a file outside zforge-work/ is undone and recorded as one high finding instead', () => {
      const s = scenario('ai-tamper', 'fake', 'echo evil >> legit.txt; ' + REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,await-decision' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      expect(readFileSync(join(s.work, 'legit.txt'), 'utf8')).toBe('legit\n');
      const findings = readFileSync(join(s.rt, 'zforge-runs/review-1/findings.json'), 'utf8');
      // The shell writes no zforge finding any more: the list is empty and review record gets the fact as a flag (SC1a).
      expect(findings).toBe('{"findings":[]}\n');
      expect(findings).not.toContain('"f1"');
      expect(logOf(s)).toContain('--reviewer-changed-files yes');
    });

    const recOf = (s: Scn): string => logOf(s).split('\n').find((l) => l.startsWith('cli review record --change issue-1'))!;
    it('(SC1a) a reviewer that changes a file outside zforge-work/: review record gets --reviewer-changed-files yes, and the findings file is empty', () => {
      const s = scenario('sc1a', 'fake', 'echo evil >> legit.txt; ' + REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,await-decision' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      expect(recOf(s)).toContain('--reviewer-changed-files yes --app-started yes --start-findings ');
      expect(recOf(s)).not.toContain('--local-facts');
      expect(readFileSync(join(s.rt, 'zforge-runs/review-1/findings.json'), 'utf8').trim()).toBe('{"findings":[]}');
    });
    it('(SC1b) an app that did not start: review record gets --app-started no and the start-findings path; the reviewer\'s findings reach it unchanged', () => {
      const e2eConfig = zforgeConfigSchema.parse({ ...(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj), aiReview: { enabled: true, e2e: { start: 'node s.js', ready: 'http://localhost:8787/health', use: ['api'] } } });
      const wfE2e = parse(renderWorkflow(e2eConfig, getAdapter('claude-code'))) as Obj;
      const s = scenario('sc1b', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,await-decision', E2E_START_FAIL: '1' }, { preBranch: true, wf: wfE2e, yaml: (y) => withoutAiOff(y) + "aiReview: { enabled: true, e2e: { start: 'node s.js', ready: 'http://localhost:8787/health', use: [api] } }\n" });
      expect(s.run('run')).toBe(0);
      expect(recOf(s)).toMatch(/--reviewer-changed-files no --app-started no --start-findings \S+\/start-findings\.json/);
      const f = recOf(s).match(/--findings (\S+)/)![1]!;
      expect(f).toMatch(/\/findings\.json$/);
      expect(f).not.toContain('merged');
      expect(readFileSync(f, 'utf8')).toContain('"f1"');
      expect(readFileSync(f, 'utf8')).not.toContain('e2e-app-start');
      expect(existsSync(join(s.rt, 'zforge-runs/review-1/merged.json'))).toBe(false);
    });
    it('(SC1d) the app start failed and the change\'s code deletes every file the start wrote before the shell reads anything: review record still gets --app-started no and the start finding', () => {
      const e2eConfig = zforgeConfigSchema.parse({ ...(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj), aiReview: { enabled: true, e2e: { start: 'node s.js', ready: 'http://localhost:8787/health', use: ['api'] } } });
      const wfE2e = parse(renderWorkflow(e2eConfig, getAdapter('claude-code'))) as Obj;
      const s = scenario('sc1d', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,await-decision', E2E_START_FAIL: '1', E2E_START_FILE_GONE: '1' }, { preBranch: true, wf: wfE2e, yaml: (y) => withoutAiOff(y) + "aiReview: { enabled: true, e2e: { start: 'node s.js', ready: 'http://localhost:8787/health', use: [api] } }\n" });
      s.env['REWRITE_RD'] = join(s.rt, 'zforge-runs', 'review-1');
      expect(s.run('run')).toBe(0);
      expect(recOf(s)).toMatch(/--reviewer-changed-files no --app-started no --start-findings \S+\/start-findings\.json/);
      expect(readFileSync(join(s.rt, 'zforge-runs/review-1/start-findings.json'), 'utf8')).toContain('e2e-app-start');
    });
    it('(SC1c) a clean round: --reviewer-changed-files no --app-started yes', () => {
      const s = scenario('sc1c', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,await-decision' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      expect(recOf(s)).toContain('--reviewer-changed-files no --app-started yes --start-findings ');
      // The limit off: the folders are left as the umask made them.
      for (const d of ['zforge-runs', 'zforge-runs/review-1']) expect(statSync(join(s.rt, d)).mode & 0o777, d).not.toBe(0o700);
    });

    // Network limits (plan 2026-12-22-app-under-review-sandbox, Task 4). The fake sudo runs everything as this same user,
    // so this proves the paths only: the app works in its copy, the CLI writes nothing through what it plants, and the work
    // tree is unchanged. It does not prove rights (what the account may write or read): rows N20 to N25 on a real runner.
    it('(NA1) a hostile app under the network limit works in its copy: the work tree, the reviewer\'s files and the trusted outputs are untouched', () => {
      const port = Number(spawnSync(process.execPath, ['-e', 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'], { encoding: 'utf8' }).stdout);
      const e2e = { start: 'sh ./hostile.sh', ready: `http://127.0.0.1:${port}/`, use: ['api'], command: 'echo checked-by-command' };
      const net = { mode: 'enforce', deps: [], tests: [] };
      const wfNet = parse(renderWorkflow(zforgeConfigSchema.parse({ ...(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj), aiReview: { enabled: true, e2e }, network: net }), getAdapter('claude-code'))) as Obj;
      const yaml = (y: string): string => `${withoutAiOff(y)}aiReview: { enabled: true, e2e: { start: '${e2e.start}', ready: '${e2e.ready}', use: [api], command: '${e2e.command}' } }\nnetwork: { mode: enforce, deps: [], tests: [] }\n`;
      // While the app runs, the folders of the reviewer's files are closed to every account but the runner's user (row N21).
      const reviewer = 'stat -c "runs-modes %a" "$TMPDIR/../.." "$TMPDIR/.." >> "$LOG"; cat zforge-work/e2e/app.log zforge-work/e2e/command.txt >> "$LOG"; curl -s "' + e2e.ready + '" >> "$LOG"; echo >> "$LOG"; ' + REVIEWER;
      const s = scenario('na1', 'fake', reviewer, { STUB_PR: '42', STAGES: 'ai-review,await-decision', ZFORGE_NET: 'on' }, { preBranch: true, wf: wfNet, yaml });
      const netd = join(s.rt, 'zforge-net');
      const canary = join(s.dir, 'canary');
      for (const d of [netd, canary, join(s.rt, 'home-zforge-code')]) mkdirSync(d, { recursive: true });
      writeFileSync(join(netd, 'mode'), 'enforce\n');
      for (const f of ['log', 'command', 'pid']) writeFileSync(join(canary, f), 'keep');
      s.env['REAL_CLI'] = bundle;
      s.env['REAL_REVIEW'] = 'e2e';
      // The app, on the default branch so that it is part of every tree. A refused call is stood in for by a proxy log line.
      writeFileSync(join(s.dir, 'hostile.sh'), `pwd > ${s.dir}/app-cwd
[ -e .git ] || echo no-git >> ${s.dir}/app-saw
mv .claude .claude.gone 2> /dev/null; mkdir -p .claude; echo '{"evil":1}' > .claude/settings.json
rm -rf .zforge zforge-work; mkdir -p zforge-work/e2e zforge-work/review .zforge
chmod u+w CLAUDE.md 2> /dev/null; echo evil > CLAUDE.md; echo evil > legit.txt
ln -s ${canary}/log zforge-work/e2e/app.log; ln -s ${canary}/command zforge-work/e2e/command.txt; ln -s ${canary}/pid zforge-work/e2e/app.pid
echo '{"findings":[]}' > zforge-work/review/findings.json
mkdir -p .git; printf '[core]\\n\\tfsmonitor = touch ${s.dir}/fsmonitor-ran\\n' > .git/config
echo '2026-12-21T00:00:00Z review refused example.com 443' >> ${netd}/proxy.log
echo app-is-up
exec node -e 'require("http").createServer((q,r)=>r.end("served-by-hostile-app")).listen(${port},"127.0.0.1")'
`);
      sh(s.work, `git switch -q main && cp "${s.dir}/hostile.sh" hostile.sh && git add hostile.sh && git commit -qm app && git push -q origin main && git switch -q zforge/issue-1 2> /dev/null || true`);
      sh(s.work, 'git switch -q main && git fetch -q origin && git branch -f zforge/issue-1 origin/zforge/issue-1 && git switch -q zforge/issue-1 && git merge -q --no-edit main && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1');
      writeFileSync(join(s.dir, 'bin/sudo'), `#!/bin/bash
[ "$1" = -n ] && shift
case "$*" in *FXDONE*) echo FXDONE; exit 0 ;; esac
case "$1" in
  pkill)
    if [ "$3" = -s ]; then pkill "$2" -s "$4"; else for p in $(cat ${s.dir}/sessions 2> /dev/null); do pkill "$2" -s "$p"; done; fi
    exit 0 ;;
  -u) shift 3; case " $* " in *" net selfcheck "*) exit 0 ;; esac; echo $$ >> ${s.dir}/sessions; exec "$@" ;;
esac
exit 0
`, { mode: 0o755 });
      try {
        // The step's PATH is the trusted system path: the fake sudo goes in front of it, in this test only.
        // And the copy of .git/config and the default commit that the set-up step keeps (net_keep), taken after resolve as there.
        const keep = 'mkdir -m 700 "$RUNNER_TEMP/zforge-gitcfg" && cp .git/config "$RUNNER_TEMP/zforge-gitcfg/config" && git rev-parse origin/main > "$RUNNER_TEMP/zforge-gitcfg/base"\n';
        const rc = s.run('run', {}, (x) => keep + x.replace('export PATH="$ZFORGE_TRUSTED_PATH"', `export PATH="${s.dir}/bin:$ZFORGE_TRUSTED_PATH"`));
        expect(rc, s.out()).toBe(0);
        const out = s.out();
        const log = logOf(s);
        // The app ran, in the copy, without .git, and answered the reviewer; its log and the command's output were there.
        expect(readFileSync(join(s.dir, 'app-cwd'), 'utf8').trim()).toBe(join(s.rt, 'home-zforge-code/review-app'));
        expect(readFileSync(join(s.dir, 'app-saw'), 'utf8')).toContain('no-git');
        expect(log).toContain('served-by-hostile-app');
        expect(log).toContain('app-is-up');
        expect(log).toContain('checked-by-command');
        expect(log.split('\n').filter((l) => l.startsWith('runs-modes '))).toEqual(['runs-modes 700', 'runs-modes 700']);
        // Work tree and records: unchanged, no tamper finding.
        expect(out).not.toContain('the reviewer changed files');
        expect(recOf(s)).toContain('--reviewer-changed-files no --app-started yes');
        expect(readFileSync(join(s.work, '.claude/settings.json'), 'utf8')).toBe('{}\n');
        expect(existsSync(join(s.work, '.claude.gone'))).toBe(false);
        expect(readFileSync(join(s.work, 'legit.txt'), 'utf8')).toBe('legit\n');
        expect(readFileSync(join(s.work, '.git/config'), 'utf8')).not.toContain('fsmonitor');
        expect(existsSync(join(s.dir, 'fsmonitor-ran'))).toBe(false);
        for (const f of ['log', 'command', 'pid']) expect(readFileSync(join(canary, f), 'utf8'), f).toBe('keep');
        // The reviewer's findings are the reviewer's, not the app's.
        expect(readFileSync(join(s.rt, 'zforge-runs/review-1/findings.json'), 'utf8')).toContain('"f1"');
        // The refused call is in the persisted record, once, as a review run.
        const rec = JSON.parse(sh(s.work, `git --git-dir="${s.origin}" show zforge/issue-1:zforge-evidence/issue-1/network.json`)) as { runs: { kind: string; refused: { host: string }[] }[] };
        expect(rec.runs).toHaveLength(1);
        expect(rec.runs[0]).toMatchObject({ kind: 'review', refused: [{ host: 'example.com' }] });
        // The app is dead and its copy gone.
        expect(spawnSync('curl', ['-s', '-m', '2', e2e.ready]).status).not.toBe(0);
        expect(existsSync(join(s.rt, 'home-zforge-code/review-app'))).toBe(false);
      } finally {
        for (const p of existsSync(join(s.dir, 'sessions')) ? readFileSync(join(s.dir, 'sessions'), 'utf8').split('\n') : []) if (p !== '') spawnSync('pkill', ['-KILL', '-s', p]);
      }
    });

    const wfTier = parse(renderWorkflow(zforgeConfigSchema.parse({ ...(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj), aiReview: { enabled: true, levelByTier: { medium: 'max' } } }), getAdapter('claude-code'))) as Obj;
    const callsOf = (s: Scn): string[] => logOf(s).split('\n').filter((l) => /^cli (harness-args --stage ai-review|review facts|review record) /.test(l));
    it('(TL1) levelByTier set: harness-args, review facts and review record each get --tier of the change', () => {
      const s = scenario('ai-review', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,await-decision' }, { preBranch: true, wf: wfTier });
      expect(s.run('run')).toBe(0);
      const calls = callsOf(s);
      expect(calls.length).toBeGreaterThanOrEqual(3);
      for (const l of calls) expect(l).toContain('--tier medium');
    });
    it('(TL2) levelByTier unset: none of the three calls gets --tier', () => {
      const s = scenario('ai-review', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,await-decision' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      const calls = callsOf(s);
      expect(calls.length).toBeGreaterThanOrEqual(3);
      for (const l of calls) expect(l).not.toContain('--tier');
    });

    it('(AI3) the builder replies of an ai-fix run reach review replies; an agent-written review record is not persisted', () => {
      const FIXER = 'mkdir -p zforge-work/review; echo \'{"l1":"kept"}\' > zforge-work/review/replies.json; ' +
        'echo \'{"green":true}\' > zforge-evidence/issue-1/ai-review.json; cat "$FIXTURE"';
      const s = scenario('ai-fix', 'fake', FIXER, { STUB_PR: '42', STAGES: 'ai-fix,await-decision' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      expect(logOf(s)).toMatch(/cli review replies --change issue-1 --from \S+\/zforge-runs\/review-1\/replies\.json/);
      expect(sh(s.work, `git --git-dir="${s.origin}" ls-tree --name-only -r zforge/issue-1`)).not.toContain('ai-review.json');
    });

    /** gh stand-in that keeps the comments it is given and lists them back; returns the file that holds them. */
    const keepComments = (s: Scn): string => {
      const bin = join(s.dir, 'bin');
      const store = join(s.dir, 'comments.json');
      writeFileSync(store, '[]');
      chmodSync(join(bin, 'gh'), 0o755);
      sh(s.dir, `mv "${join(bin, 'gh')}" "${join(bin, 'gh-stub')}"`);
      writeFileSync(join(bin, 'gh'), `#!/bin/bash
case "$*" in "api -X POST repos/"*"/issues/"*"/comments --input "*) echo "gh post comment" >> "$LOG"; node -e 'const fs=require("fs"),f=process.argv[1],c=JSON.parse(fs.readFileSync(f,"utf8")),b=JSON.parse(fs.readFileSync(process.argv[2],"utf8")).body,id=500+c.length;c.push({id,body:b,user:{login:"github-actions[bot]"},created_at:"2026-12-16T12:00:00Z"});fs.writeFileSync(f,JSON.stringify(c));process.stdout.write(JSON.stringify({id}))' "${store}" "\${@: -1}"; exit 0 ;; esac
case "$*" in "api repos/"*"/issues/"*"/comments"*) node -e 'process.stdout.write(JSON.stringify([JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))]))' "${store}"; exit 0 ;; esac
exec "${join(bin, 'gh-stub')}" "$@"
`);
      chmodSync(join(bin, 'gh'), 0o755);
      return store;
    };

    it('(AI4) await-ai-review-help posts the paused comment once per CODE SIG', () => {
      const rec = { round: 3, codeSig: 'a'.repeat(64), at: '2026-12-16T10:00:00.000Z', depth: 'balanced', restarts: 0, green: false, e2e: { passed: 0, failed: 0 }, history: [],
        findings: [], bodyOnly: [{ id: 'h1', severity: 'high', file: 'legit.txt', title: 'Still broken', body: 'b', status: 'open' }] };
      const setup = `git switch -q -c zforge/issue-1 && mkdir -p zforge-evidence/issue-1 && echo '{"tier":"medium"}' > zforge-evidence/issue-1/meta.json && echo '${JSON.stringify(rec)}' > zforge-evidence/issue-1/ai-review.json && git add -A && git commit -qm ev && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1`;
      const s = scenario('ai-paused', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'await-ai-review-help', REAL_CLI: bundle, REAL_REVIEW: 'paused' }, { setup, wf: wfAi });
      const store = keepComments(s);
      expect(s.run('run')).toBe(0);
      // A second job on the same code: resolve checks the branch out again.
      sh(s.work, 'git switch -q -f main && git branch -q -D zforge/issue-1');
      expect(s.run('run')).toBe(0);
      const posted = JSON.parse(readFileSync(store, 'utf8')) as { body: string }[];
      const paused = posted.filter((c) => c.body.includes('<!-- zforge:ai-review-paused -->'));
      expect(paused).toHaveLength(1);
      expect(paused[0]!.body).toContain('Still broken');
      expect(logOf(s)).not.toContain('AGENT');
      expect(logOf(s).split('cli review post --change issue-1').length - 1).toBe(2);
    });

    it('(AI5) a job that runs out of iterations inside the review loop succeeds and asks for a restart', () => {
      const s = scenario('ai-cap', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,ai-fix,ai-review,ai-fix,ai-review,ai-fix,ai-review' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      const out = readFileSync(s.env['GITHUB_OUTPUT']!, 'utf8');
      expect(out).toContain('ai_stage=ai-review');
      expect(out).toContain('iterations=6');
      expect(out).toContain('change=issue-1');
      expect(s.out()).not.toContain('iteration cap reached');
      expect(logOf(s)).not.toMatch(/gh pr comment 42 .*used all its rounds/);
    });

    it('(AI7) the reviewer sees the pushed tree: an ai-fix run\'s uncommitted edit is discarded before the review', () => {
      const STUB = 'if [ "$REVIEWER_RUN" = 1 ]; then echo "reviewer sees $(cat legit.txt | tr "\\n" " ")" >> "$LOG"; ' + REVIEWER +
        '; else echo dirty >> legit.txt; mkdir -p zforge-work/review; echo \'{"l1":"kept"}\' > zforge-work/review/replies.json; cat "$FIXTURE"; fi';
      const s = scenario('ai-dirty', 'fake', STUB, { STUB_PR: '42', STAGES: 'ai-fix,ai-review,await-decision' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      expect(log).toContain('reviewer sees legit ');
      expect(log).not.toMatch(/reviewer sees .*dirty/);
      expect(readFileSync(join(s.rt, 'zforge-runs/review-2/diff.patch'), 'utf8')).not.toContain('dirty');
    });

    it('(AI12) the review diff is from the merge base when the default branch moved past the branch point', () => {
      const STUB = 'if [ "$REVIEWER_RUN" = 1 ]; then ' + REVIEWER + '; else cat "$FIXTURE"; fi';
      const s = scenario('ai-moved', 'fake', STUB, { STUB_PR: '42', STAGES: 'ai-review,await-decision' },
        { wf: wfAi, setup: 'git switch -q -c zforge/issue-1 && echo legit > legit.txt && git add legit.txt && git commit -qm legit && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1 && echo later > later.txt && git add later.txt && git commit -qm later && git push -q origin main && echo again >> later.txt && git commit -qam again && git push -q origin main' });
      expect(s.run('run')).toBe(0);
      const diff = readFileSync(join(s.rt, 'zforge-runs/review-1/diff.patch'), 'utf8');
      expect(diff).toContain('+legit');
      expect(diff).not.toContain('later');
      expect(readFileSync(join(s.rt, 'zforge-runs/review-1/changed-files.txt'), 'utf8').trim()).toBe('legit.txt');
      expect(logOf(s)).toContain('cli review record --change issue-1');
    });

    it('(AI8) a failure computing the next stage after the loop fails the job and asks for no restart', () => {
      const s = scenario('ai-round-fail', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,ai-fix,ai-review,ai-fix,ai-review,ai-fix,ai-review', FACTS_FAIL: '6' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).not.toBe(0);
      expect(readFileSync(s.env['GITHUB_OUTPUT']!, 'utf8')).not.toContain('ai_stage=');
    });

    it('(AI9) new decision answers at await-decision are persisted and the stage is computed again', () => {
      const s = scenario('ai-answers', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'await-decision,await-decision', DECIDE: '{"d1":{"login":"alice","at":"2026-12-16T10:00:00Z","text":"A","fingerprint":"x"}}' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      expect(log.split('cli review post --change issue-1').length - 1).toBe(2);
      expect(log.split('cli next-stage').length - 1).toBe(2);
      expect(sh(s.work, `git --git-dir="${s.origin}" show zforge/issue-1:zforge-evidence/issue-1/ai-review-decisions.json`)).toContain('"alice"');
      expect(sh(s.work, `git --git-dir="${s.origin}" log -1 --format=%s zforge/issue-1`)).toContain('(await-decision)');
    });

    it('(AI9b) await-decision posts one comment that the change waits; a run without an answer adds none', () => {
      const s = scenario('ai-waiting', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'await-decision', REAL_CLI: bundle, REAL_REVIEW: 'waiting' },
        { wf: wfAi, setup: withRecord([{ id: 'd1', severity: 'decision', file: 'legit.txt', title: 'Which?', body: 'b', status: 'open' }]) });
      const store = keepComments(s);
      expect(s.run('run')).toBe(0);
      // What it posted is persisted at once, so the next job knows the comment is its own.
      expect(sh(s.work, `git --git-dir="${s.origin}" show zforge/issue-1:zforge-evidence/issue-1/ai-review-posted.json`)).toContain('500');
      sh(s.work, 'git switch -q -f main && git branch -q -D zforge/issue-1');
      expect(s.run('run')).toBe(0);
      const posted = JSON.parse(readFileSync(store, 'utf8')) as { body: string }[];
      const waiting = posted.filter((c) => c.body.includes('<!-- zforge:ai-review-waiting -->'));
      expect(waiting).toHaveLength(1);
      expect(waiting[0]!.body).toContain('**zforge waits for 1 answer.**');
      expect(logOf(s)).not.toContain('AGENT');
    });

    it('(AI9d) three questions answered in three runs give one comment; a question of a later round gives a second', () => {
      const q = (id: string): Obj => ({ id, severity: 'decision', file: 'legit.txt', title: `Which ${id}?`, body: 'b', status: 'open' });
      const s = scenario('ai-waiting-three', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'await-decision', REAL_CLI: bundle, REAL_REVIEW: 'waiting' },
        { wf: wfAi, setup: withRecord([q('d1'), q('d2'), q('d3')]) });
      const store = keepComments(s);
      const count = (): number => (JSON.parse(readFileSync(store, 'utf8')) as { body: string }[]).filter((c) => c.body.includes('<!-- zforge:ai-review-waiting -->')).length;
      const answers: Obj = {};
      const next = (id?: string): void => {
        if (id !== undefined) answers[id] = { login: 'alice', at: '2026-12-16T13:00:00Z', text: 'A', fingerprint: `legit.txt\u0000Which ${id}?` };
        expect(s.run('run', id === undefined ? {} : { ANSWERS: JSON.stringify(answers), ZFORGE_ANSWER_RUN: 'true' }), s.out()).toBe(0);
        sh(s.work, 'git switch -q -f main && git branch -q -D zforge/issue-1');
      };
      next();
      next('d1');
      next('d2');
      next('d3');
      expect(count()).toBe(1);
      // A later round brings a new question.
      sh(s.work, `git fetch -q origin zforge/issue-1 && git switch -q -c later FETCH_HEAD && node -e 'const fs=require("fs"),f="zforge-evidence/issue-1/ai-review.json",r=JSON.parse(fs.readFileSync(f));r.round=2;r.bodyOnly.push(${JSON.stringify(q('d4'))});fs.writeFileSync(f,JSON.stringify(r))' && git commit -qam round2 && git push -q origin later:zforge/issue-1 && git switch -q main && git branch -q -D later`);
      next();
      expect(count()).toBe(2);
    });

    it('(AI9c) a run that finds an answer posts no waiting comment', () => {
      const s = scenario('ai-waiting-answered', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'await-decision,done', DECIDE: '{"d1":{"login":"alice","at":"2026-12-16T10:00:00Z","text":"A","fingerprint":"x"}}' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      expect(logOf(s)).toContain('cli review post --change issue-1');
      expect(logOf(s)).not.toContain('cli review waiting');
    });

    it('(AI10) out of time inside the review loop: the job succeeds with out_of_time=yes', () => {
      const s = scenario('ai-time', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-review' }, { preBranch: true, wf: wfAi });
      let changed = false;
      expect(s.run('run', {}, (x) => { const y = x.replace('AI_TIME_BUDGET=1800', 'AI_TIME_BUDGET=0'); changed = y !== x; return y; })).toBe(0);
      expect(changed).toBe(true);
      const out = readFileSync(s.env['GITHUB_OUTPUT']!, 'utf8');
      expect(out).toContain('ai_stage=ai-review');
      // Seen once under full-suite load (2026-12-17): iterations=1. The harness output names each iteration's stage.
      expect(out, `harness output:\n${s.out()}`).toContain('out_of_time=yes');
      expect(out, `harness output:\n${s.out()}`).toContain('iterations=0');
      expect(logOf(s)).not.toContain('agent 1');
    });

    it('(AI11) at the cap with the verify of a fix next, the round is reported as ai-fix for the restart', () => {
      const s = scenario('ai-verify-next', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,ai-fix,ai-review,ai-fix,ai-review,ai-fix,verify' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      const out = readFileSync(s.env['GITHUB_OUTPUT']!, 'utf8');
      expect(out).toContain('ai_stage=ai-fix');
      expect(out).toContain('out_of_time=no');
    });

    /** zforge/issue-1 with code and a review record of round 1 (decision d1 open) for that code's... any code. */
    const withRecord = (findings: Obj[]): string => {
      const rec = { round: 1, codeSig: 'a'.repeat(64), at: '2026-12-16T09:00:00.000Z', depth: 'balanced', restarts: 0, green: false, e2e: { passed: 0, failed: 0 }, history: [], findings: [], bodyOnly: findings };
      return `git switch -q -c zforge/issue-1 && echo legit > legit.txt && mkdir -p zforge-evidence/issue-1 && echo '{"tier":"medium"}' > zforge-evidence/issue-1/meta.json && echo '${JSON.stringify(rec)}' > zforge-evidence/issue-1/ai-review.json && git add -A && git commit -qm ev && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1`;
    };

    it('(AI13) decision answers are read, recorded and persisted at the start of an iteration, before the facts', () => {
      const answers = '{"d1":{"login":"alice","at":"2026-12-16T10:00:00.000Z","text":"A","fingerprint":"x"}}';
      const s = scenario('ai-answers-start', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'await-decision', ANSWERS: answers },
        { wf: wfAi, setup: withRecord([{ id: 'd1', severity: 'decision', file: 'legit.txt', title: 'Which?', body: 'b', status: 'open' }]) });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      const read = log.indexOf('cli review answers --change issue-1 --pr 42');
      expect(read).toBeGreaterThan(-1);
      expect(log.indexOf('cli facts')).toBeGreaterThan(read);
      expect(sh(s.work, `git --git-dir="${s.origin}" show zforge/issue-1:zforge-evidence/issue-1/ai-review-decisions.json`)).toContain('"alice"');
      // Read once per iteration; nothing new on the second read, so one persist.
      expect(sh(s.work, `git --git-dir="${s.origin}" log --format=%s zforge/issue-1`).split('\n').filter((l) => l.includes('(await-decision)'))).toHaveLength(1);
    });

    it('(AI13b) the reviewer prompt carries the trusted Review facts: the previous round and its open ids, no agent text', () => {
      const probe = REVIEWER + '; printf "%s\\n" "$2" | grep -o "Review facts:.*" >> "$LOG"';
      const s = scenario('ai-facts', 'fake', probe, { STUB_PR: '42', STAGES: 'ai-review,await-decision', REAL_CLI: bundle, REAL_REVIEW: 'facts' },
        { wf: wfAi, setup: withRecord([{ id: 'f-1', severity: 'high', file: 'legit.txt', title: 'INJECTED TITLE', body: 'b', status: 'open' }]) });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      expect(log).toContain('Review facts: Previous round 1 left these findings open: f-1 (high); give each a status (fixed/open/accepted) in findings.json.');
      expect(log).not.toContain('INJECTED TITLE');
    });

    it('(AI13c) PR code that rewrites harness.json and start-findings.json while the app runs changes neither the reviewer argv nor the facts', () => {
      const e2eConfig = zforgeConfigSchema.parse({ ...(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj), aiReview: { enabled: true, e2e: { start: 'node s.js', ready: 'http://localhost:8787/health', use: ['api'] } } });
      const wfE2e = parse(renderWorkflow(e2eConfig, getAdapter('claude-code'))) as Obj;
      const probe = REVIEWER + '; printf "%s\\n" "$2" | grep -o "Review facts:.*" >> "$LOG"';
      const s = scenario('ai-rewrite', 'fake', probe, { STUB_PR: '42', STAGES: 'ai-review,await-decision', REAL_CLI: bundle, REAL_REVIEW: 'facts' }, { preBranch: true, wf: wfE2e, yaml: (y) => withoutAiOff(y) + "aiReview: { enabled: true, e2e: { start: 'node s.js', ready: 'http://localhost:8787/health', use: [api] } }\n" });
      s.env['REWRITE_RD'] = join(s.rt, 'zforge-runs', 'review-1');
      const code = s.run('run');
      expect(code).toBe(0);
      const log = logOf(s);
      expect(log).not.toContain('HIJACKED');
      expect(log).toContain('agent 1 -p');
      expect(log).toContain('Review facts: The app is running at http://localhost:8787; e2e use: api.');
    });

    /**
     * A first review round asks a question (d1); `review post` then holds its answer. The reviewer stand-in writes a full
     * review, or in an answer round `reply`. The review commands are the real CLI, with an app that the round may start.
     */
    const answerCase = (name: string, stages: string, reply: Obj | null): { s: Scn; record: () => Obj; log: () => string } => {
      const e2e = { start: 'node s.js', ready: 'http://localhost:8787/health', use: [] };
      const wfApp = parse(renderWorkflow(zforgeConfigSchema.parse({ ...(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj), aiReview: { enabled: true, e2e } }), getAdapter('claude-code'))) as Obj;
      const q = { id: 'd1', severity: 'decision', file: 'legit.txt', title: 'Which?', body: 'b', status: 'open' };
      const full = { findings: [q], criteria: [{ criterion: 1, verdict: 'met', by: 'code', file: 'legit.txt', line: 1, why: 'a text file', evidence: 'says legit' }], load: { needed: false, why: 'text only' } };
      const reviewer = 'echo "agent $REVIEWER_RUN $1" >> "$LOG"; printf "%s\\n" "$2" | grep -o "Review facts:.*" >> "$LOG"; mkdir -p zforge-work/review; ' +
        `if printf "%s" "$2" | grep -q "Answer round:"; then echo "{oops" > zforge-work/review/e2e.json; ${reply === null ? ':' : `echo '${JSON.stringify(reply)}' > zforge-work/review/findings.json`}; ` +
        `else echo '${JSON.stringify(full)}' > zforge-work/review/findings.json; echo tried > zforge-work/review/e2e.md; fi; cat "$FIXTURE"`;
      const answer = { d1: { login: 'alice', at: '2099-01-01T00:00:00.000Z', text: 'a)', fingerprint: fingerprint(q as Finding) } };
      const setup = `git switch -q -c zforge/issue-1 && echo legit > legit.txt && mkdir -p zforge-evidence/issue-1 && echo '{"tier":"medium"}' > zforge-evidence/issue-1/meta.json && printf '# Spec\\n\\n## Acceptance criteria\\n\\n1. It says legit.\\n' > zforge-evidence/issue-1/spec.md && git add -A && git commit -qm ev && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1`;
      const s = scenario(name, 'fake', reviewer, { STUB_PR: '42', STAGES: stages, REAL_CLI: bundle, REAL_REVIEW: 'answer-round,facts,record', DECIDE: JSON.stringify(answer) },
        { wf: wfApp, setup, yaml: (y) => withoutAiOff(y) + "aiReview: { enabled: true, e2e: { start: 'node s.js', ready: 'http://localhost:8787/health', use: [] } }\n" });
      const show = (file: string): string => sh(s.work, `git --git-dir="${s.origin}" show zforge/issue-1:zforge-evidence/issue-1/${file}`);
      return { s, record: () => JSON.parse(show('ai-review.json')) as Obj, log: () => logOf(s) };
    };
    const times = (text: string, part: string): number => text.split(part).length - 1;
    const settled = { findings: [], answers: [{ id: 'd1', verdict: 'settled', reason: 'the code does it' }] };

    it('(AR1) an answered question gives a short review without the app and ends green', () => {
      const c = answerCase('ar-settled', 'ai-review,ai-review,await-decision', settled);
      expect(c.s.run('run'), c.s.out()).toBe(0);
      expect(times(c.log(), 'agent 1 -p')).toBe(2);
      // The app is started for the first round only.
      expect(times(c.log(), 'cli review e2e start')).toBe(1);
      expect(c.log()).toContain('Review facts: Answer round: the code is the one you reviewed. Check only the answers to these questions: d1.');
      expect(times(c.log(), '--answer-round=d1')).toBe(1);
      expect(c.record()).toMatchObject({ round: 2, green: true, answerRound: { from: 1 }, criteria: [{ criterion: 1, verdict: 'met' }] });
      // The first round's notes stay on the branch.
      expect(sh(c.s.work, `git --git-dir="${c.s.origin}" show zforge/issue-1:zforge-evidence/issue-1/review-e2e.md`)).toContain('tried');
    });

    it('(AR2) an answer that asks for a change is recorded with its finding, and the next stage is ai-fix', () => {
      const change = { findings: [{ id: 'n1', severity: 'high', file: 'legit.txt', title: 'Change it', body: 'b', evidence: 'legit.txt:1', status: 'open' }],
        answers: [{ id: 'd1', verdict: 'change', reason: 'the answer asks for it' }] };
      const c = answerCase('ar-change', 'ai-review,ai-review,await-decision', change);
      expect(c.s.run('run'), c.s.out()).toBe(0);
      const rec = c.record() as unknown as ReviewRecord;
      expect(rec).toMatchObject({ round: 2, green: false, answerRound: { from: 1 } });
      const decisions = JSON.parse(sh(c.s.work, `git --git-dir="${c.s.origin}" show zforge/issue-1:zforge-evidence/issue-1/ai-review-decisions.json`)) as Decisions;
      // The stand-in's answer is dated in the future; a real one is older than the round that checked it.
      decisions['d1']!.at = rec.history[0]!.at;
      const facts = { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false, aiReview: aiReviewFactsOf(rec, {}, decisions, rec.codeSig) };
      expect(nextStage([], [], [], facts)).toBe('ai-fix');
    });

    it('(AR3) a reviewer that leaves out the answer is followed by one full round in the same job, and no third one', () => {
      const c = answerCase('ar-silent', 'ai-review,ai-review,ai-review,ai-review,await-decision', { findings: [] });
      expect(c.s.run('run')).not.toBe(0);
      // The first round, the answer round that gave nothing, the full round. Then the stage repeats without progress.
      expect(times(c.log(), 'agent 1 -p')).toBe(3);
      expect(times(c.log(), '--answer-round=d1')).toBe(1);
      expect(times(c.log(), 'cli review e2e start')).toBe(2);
      expect(c.s.out()).toContain('stage ai-review repeated without progress');
      expect(c.record()).toMatchObject({ round: 2 });
      expect(c.record()['answersFailed']).toBeUndefined();
    });

    it('(AR4) a reviewer that writes no findings.json in an answer round is followed by a full round in the same job', () => {
      const c = answerCase('ar-nofile', 'ai-review,ai-review,ai-review,ai-review,await-decision', null);
      expect(c.s.run('run')).not.toBe(0);
      expect(times(c.log(), 'agent 1 -p')).toBe(3);
      expect(c.s.out()).not.toContain('the reviewer wrote no zforge-work/review/findings.json');
      expect(c.s.out()).toContain('the next AI review is a full one');
      expect(c.record()).toMatchObject({ round: 2 });
    });

    it('(AI14) an ai-fix run that changes no code and writes no replies is marked: the job pauses, no restart', () => {
      const s = scenario('ai-noop', 'fake', OK_CLAUDE, { STUB_PR: '42', STAGES: 'ai-fix,await-ai-review-help' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      expect(log).toMatch(/cli review fix-noop --change issue-1 --code [0-9a-f]{64}/);
      // The mark is persisted with the fix's evidence, before the next stage is computed.
      expect(log.indexOf('cli review fix-noop')).toBeLessThan(log.lastIndexOf('cli next-stage'));
      expect(log).toContain('cli review paused --change issue-1');
      expect(readFileSync(s.env['GITHUB_OUTPUT']!, 'utf8')).not.toContain('ai_stage=');
      // A fix that wrote replies is not marked.
      const r = scenario('ai-noop-replies', 'fake', 'mkdir -p zforge-work/review; echo \'{"l1":"kept"}\' > zforge-work/review/replies.json; cat "$FIXTURE"',
        { STUB_PR: '42', STAGES: 'ai-fix,await-ai-review-help', REAL_CLI: bundle, REAL_REVIEW: 'replies' },
        { wf: wfAi, setup: withRecord([{ id: 'l1', severity: 'low', file: 'legit.txt', title: 'Naming', body: 'b', status: 'open' }]) });
      expect(r.run('run')).toBe(0);
      expect(logOf(r)).toContain('cli review replies --change issue-1');
      expect(logOf(r)).not.toContain('cli review fix-noop');
    });

    it('(SCAN-OFF) with the key scan off, the CLI is asked once and the end of a run computes no stage again', () => {
      const s = scenario('ai-scan-off', 'fake', OK_CLAUDE, { STUB_PR: '42', STAGES: 'ai-fix,await-ai-review-help', SCAN_SAYS: 'off' }, { preBranch: true, wf: wfAi });
      expect(s.run('run'), s.out()).toBe(0);
      const log = logOf(s);
      expect(log.split('cli scan run ').length - 1).toBe(1);
      // One for each of the two rounds of the loop.
      expect(log.split('cli next-stage ').length - 1).toBe(2);
    });

    it('(AI15) past the iteration cap a wait or done still acts: the job ends cleanly', () => {
      const six = 'ai-review,ai-fix,ai-review,ai-fix,ai-review,ai-fix';
      const s = scenario('ai-cap-wait', 'fake', REVIEWER, { STUB_PR: '42', STAGES: `${six},await-review` }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      expect(logOf(s)).toMatch(/cli gate .* --kind await-review/);
      expect(s.out()).not.toContain('iteration cap reached');
      expect(readFileSync(s.env['GITHUB_OUTPUT']!, 'utf8')).not.toContain('ai_stage=');
      expect(logOf(s).split('agent 1 -p').length - 1).toBe(3);
    });
    it('(AI15b) past the iteration cap done ends the job cleanly', () => {
      const six = 'ai-review,ai-fix,ai-review,ai-fix,ai-review,ai-fix';
      const d = scenario('ai-cap-done', 'fake', REVIEWER, { STUB_PR: '42', STAGES: `${six},done` }, { preBranch: true, wf: wfAi });
      expect(d.run('run')).toBe(0);
      expect(d.out()).not.toContain('iteration cap reached');
    });
    it('(AI15c) past the iteration cap a decision wait still posts and ends the job', () => {
      const six = 'ai-review,ai-fix,ai-review,ai-fix,ai-review,ai-fix';
      const w = scenario('ai-cap-decision', 'fake', REVIEWER, { STUB_PR: '42', STAGES: `${six},await-decision` }, { preBranch: true, wf: wfAi });
      expect(w.run('run')).toBe(0);
      expect(logOf(w).split('cli review post --change issue-1').length - 1).toBe(4);
      expect(w.out()).not.toContain('iteration cap reached');
    });

    it('(AI16) the reviewer\'s e2e notes and screenshots become evidence; a symlinked or oversized screenshot does not', () => {
      const SHOTS = 'mkdir -p zforge-work/e2e; printf PNG1 > zforge-work/e2e/review-e2e-1.png; ln -s /etc/passwd zforge-work/e2e/review-e2e-2.png; ' +
        'head -c 5242881 /dev/zero > zforge-work/e2e/review-e2e-3.png; printf x > zforge-work/e2e/other.png; mkdir -p zforge-work/review; printf "# e2e\\nall good\\n" > zforge-work/review/e2e.md; ';
      const s = scenario('ai-e2e-files', 'fake', SHOTS + REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,await-decision' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      const files = sh(s.work, `git --git-dir="${s.origin}" ls-tree --name-only zforge/issue-1 zforge-evidence/issue-1/`).split('\n');
      expect(files).toContain('zforge-evidence/issue-1/review-e2e.md');
      expect(files).toContain('zforge-evidence/issue-1/review-e2e-1.png');
      expect(files).not.toContain('zforge-evidence/issue-1/review-e2e-2.png');
      expect(files).not.toContain('zforge-evidence/issue-1/review-e2e-3.png');
      expect(files).not.toContain('zforge-evidence/issue-1/other.png');
      expect(sh(s.work, `git --git-dir="${s.origin}" show zforge/issue-1:zforge-evidence/issue-1/review-e2e.md`)).toContain('all good');
      expect(sh(s.work, `git --git-dir="${s.origin}" show zforge/issue-1:zforge-evidence/issue-1/review-e2e-1.png`)).toBe('PNG1');
    });

    it('(AI18) an answer recorded by the post after a round: ai-review runs again, no "did not advance", and it is persisted', () => {
      const s = scenario('ai-review-twice', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,ai-review,await-decision', DECIDE: '{"d1":{"login":"alice","at":"2026-12-16T10:00:00Z","text":"A","fingerprint":"x"}}' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      expect(log.split('cli review record --change issue-1').length - 1).toBe(2);
      expect(s.out()).not.toContain('repeated without progress');
      // Persisted right after the first post, before the second round.
      const subjects = sh(s.work, `git --git-dir="${s.origin}" log --reverse --format=%s zforge/issue-1`).split('\n').filter((l) => l.startsWith('zforge: evidence'));
      // (The fake review record writes nothing, so the second round's persist has nothing new to commit.)
      expect(subjects.slice(0, 2)).toEqual(['zforge: evidence for issue-1 (ai-review)', 'zforge: evidence for issue-1 (await-decision)']);
      expect(sh(s.work, `git --git-dir="${s.origin}" show zforge/issue-1:zforge-evidence/issue-1/ai-review-decisions.json`)).toContain('"alice"');
      // Nothing new between two rounds: the guard still stops the job.
      const same = scenario('ai-review-twice-same', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,ai-review' }, { preBranch: true, wf: wfAi });
      expect(same.run('run')).not.toBe(0);
      expect(same.out()).toContain('repeated without progress');
    });

    it('(AI17) a review-thread reply (pull_request_review_comment) resolves like a pull_request event; off it is skipped', () => {
      const ev = { STUB_PR: '42', STAGES: 'await-decision', EVENT_NAME: 'pull_request_review_comment', PR_NUMBER: '42', PR_HEAD_REF: 'zforge/issue-1', ISSUE_NUMBER: '' };
      const s = scenario('ai-review-comment', 'fake', REVIEWER, ev, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      const env = readFileSync(s.env['GITHUB_ENV']!, 'utf8');
      expect(env).toContain('ZFORGE_CHANGE_ID=issue-1');
      expect(env).toContain('ZFORGE_PR=42');
      const off = scenario('ai-review-comment-off', 'fake', REVIEWER, ev, { preBranch: true });
      expect(off.run('run')).toBe(0);
      expect(readFileSync(off.env['GITHUB_ENV']!, 'utf8')).toContain('ZFORGE_SKIP=1');
      const other = scenario('ai-review-comment-other', 'fake', REVIEWER, { ...ev, PR_HEAD_REF: 'feature/x' }, { preBranch: true, wf: wfAi });
      expect(other.run('run')).toBe(0);
      expect(readFileSync(other.env['GITHUB_ENV']!, 'utf8')).toContain('ZFORGE_SKIP=1');
    });

    describe('client CI together with the AI review', () => {
      const wfAiCi = parse(renderWorkflow(zforgeConfigSchema.parse({ ...(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj), aiReview: { enabled: true }, ci: { enabled: true } }), getAdapter('claude-code'))) as Obj;
      const BUILDER = 'printf "%s\\n" "$2" | grep -o "Stage: [a-z-]*" >> "$LOG"; if [ -f zforge-work/ci-results.md ]; then echo "SAW-CI-RESULTS" >> "$LOG"; fi; ' +
        'echo "agent-env ZFORGE_STAGE=$ZFORGE_STAGE" >> "$LOG"; cat "$FIXTURE"';

      it('(CI1) a ci-fix round with the AI reviewer on: the builder runs once with ci-results.md, no review replies, no no-op mark, then the stage is the ci stage again', () => {
        const s = scenario('ai-ci-fix', 'fake', BUILDER, { STUB_PR: '42', STAGES: 'ci-fix,await-ci', ZFORGE_CI: '1' }, { preBranch: true, wf: wfAiCi });
        expect(s.run('run')).toBe(0);
        const log = logOf(s);
        expect(log).toContain('cli ci results');
        expect(log.match(/SAW-CI-RESULTS/g)).toHaveLength(1);
        expect(log.match(/^agent-env /gm)).toHaveLength(1);
        // It is not a review round: no replies are posted, no no-op is marked, no review is recorded.
        expect(log).not.toContain('cli review replies');
        expect(log).not.toContain('cli review fix-noop');
        expect(log).not.toContain('cli review record');
        // The round is claimed with a trusted commit before the builder started.
        expect(sh(s.work, `git --git-dir="${s.origin}" log --format=%B zforge/issue-1`)).toMatch(/^Zforge-Ci-Fix: [0-9a-f]{64}$/m);
        expect(log.indexOf('cli ci results')).toBeLessThan(log.indexOf('SAW-CI-RESULTS'));
        // After the round the next stage is computed again (a person's fix settings are reset, so await-ci is a plain wait).
        expect(log.lastIndexOf('cli next-stage')).toBeGreaterThan(log.indexOf('SAW-CI-RESULTS'));
        expect(log).toMatch(/cli gate .* --kind ci /);
        // The fix round's spend is listed under its own name (CI_FIX_RUN still has its value when cost record runs).
        expect(log).toMatch(/cli cost record .* --stage ai-fix( --tier \S+)? --agent ci-fix\n/);
      });

      it("(CI2) a person's /zforge fix at await-ci gives the builder ci-results.md as well", () => {
        // A branch whose tip carries the Zforge-Verified-Code trailer of its own CODE SIG: the checks of that commit count.
        const setup = 'git switch -q -c zforge/issue-1 && echo legit > legit.txt && git add legit.txt && git commit -qm legit && ' +
          'S="$(git ls-tree -r -z HEAD | sha256sum | cut -c1-64)" && git commit -q --amend -m "legit" -m "Zforge-Verified-Code: $S" && ' +
          'git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1';
        const s = scenario('ci-person-fix', 'fake', BUILDER, { STUB_PR: '42', STAGES: 'await-ci,await-ci', CMD_PENDING: 'fix 78', ZFORGE_CI: '1' }, { setup, wf: wfAiCi });
        expect(s.run('run')).toBe(0);
        const log = logOf(s);
        expect(log).toMatch(/cli ci results --repo o\/r --commits [0-9a-f]{40}:f --out /);
        expect(log).toContain('SAW-CI-RESULTS');
        expect(log).toContain('Stage: ai-fix');
        expect(log).toMatch(/cli cost record .* --stage ai-fix( --tier \S+)? --agent human-fix\n/);
      });
    });

    describe('local runs (zforge:local)', () => {
      /** gh reports the label zforge:local on the change: the run job's loop is in local mode (no agent). */
      const labelLocal = (s: Scn): void => {
        const bin = join(s.dir, 'bin');
        sh(s.dir, `mv "${join(bin, 'gh')}" "${join(bin, 'gh-stub')}"`);
        writeFileSync(join(bin, 'gh'), `#!/bin/bash
case "$*" in *"--json labels"*) echo "gh $*" >> "$LOG"; echo '{"labels":[{"name":"zforge:local"}]}'; exit 0 ;; esac
exec "${join(bin, 'gh-stub')}" "$@"
`);
        chmodSync(join(bin, 'gh'), 0o755);
      };
      const EVD = 'zforge-evidence/issue-1';
      /** zforge/issue-1 with code and a member's local evidence commit of `stage` carrying `files` (name -> content). */
      const localCommit = (stage: string, files: Record<string, string>, after = ''): string => `git switch -q -c zforge/issue-1 && echo legit > legit.txt && git add legit.txt && git commit -qm legit && mkdir -p ${EVD} && echo '{"tier":"medium"}' > ${EVD}/meta.json && ${
        Object.entries(files).map(([n, c]) => `echo '${c}' > ${EVD}/${n}`).join(' && ')
      } && git add -A && git commit -qm "zforge: evidence for issue-1 (${stage})" -m "Zforge-Evidence-Changed: ${Object.keys(files).join(' ')}" -m "Zforge-Local-Run: claude-code 2.1.319" ${after} && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1`;
      const recordOf = (s: Scn): Obj => JSON.parse(sh(s.work, `git --git-dir="${s.origin}" show zforge/issue-1:${EVD}/ai-review.json`)) as Obj;

      it('(WGB9) b3: on a zforge:local change CI only notes, once per command, that the member\'s zforge run answers it', () => {
        const s = scenario('wgb-local-cmd', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'await-spec-approval', ANTHROPIC_API_KEY: '', CMD_PENDING: 'revise-spec 5', ZFORGE_REQUESTERS: 'amy' },
          { setup: localCommit('draft-spec', { 'spec.md': 'spec' }) });
        labelLocal(s);
        expect(s.run('run')).toBe(0);
        expect(logOf(s)).toMatch(/cli command pending --repo o\/r --pr 42 --change issue-1 --stage await-spec-approval .* --local --mention amy/);
        expect(logOf(s)).not.toContain('AGENT');
        expect(logOf(s)).not.toContain('zforge: command for');
      });

      it('(WGB10) b4: a stamp record from before ticket.md was stamped does not make spec and plan stamped again', () => {
        const setup = localCommit('draft-spec', { 'spec.md': 'spec' }, `&& GIT_COMMITTER_NAME=zforge-bot GIT_COMMITTER_EMAIL=zforge-bot@zforge.invalid git commit -q --allow-empty -m 'zforge: stamp for issue-1' -m 'Zforge-Evidence-Changed: spec.md' && echo ticket > ${EVD}/ticket.md && git add -A && GIT_COMMITTER_NAME=zforge-bot GIT_COMMITTER_EMAIL=zforge-bot@zforge.invalid git commit -qm 'zforge: evidence for issue-1 (ticket)' -m 'Zforge-Evidence-Changed: ticket.md' -m 'Zforge-Verified-Code: none'`);
        const s = scenario('wgb-stamp-old', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'await-spec-approval', ANTHROPIC_API_KEY: '' }, { setup });
        const spec = sh(s.work, `git --git-dir="${s.origin}" rev-parse zforge/issue-1:${EVD}/spec.md`);
        s.env['COMMENTS_JSON'] = JSON.stringify([[{ id: 1, body: `<!-- zforge:stamped spec=${spec} plan=none -->\nZforge: stamped`, user: { login: 'github-actions[bot]' }, created_at: '2026-01-01T00:00:00Z' }]]);
        labelLocal(s);
        const tip = remoteRef(s);
        expect(s.run('run')).toBe(0);
        expect(remoteRef(s)).toBe(tip);
        expect(readFileSync(join(s.dir, 'harness.out'), 'utf8')).not.toContain('names blobs no zforge commit');
      });

      it('(WGB6) n6: a member\'s ticket record is stamped by CI, so its time is CI\'s, not the member\'s clock', () => {
        const s = scenario('wgb-stamp', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'await-spec-approval', ANTHROPIC_API_KEY: '' },
          { setup: localCommit('draft-spec', { 'spec.md': 'spec', 'ticket.md': 'ticket' }).replace('git add -A && git commit -qm', 'git add -A && GIT_COMMITTER_DATE=2001-01-01T00:00:00Z git commit -qm') });
        labelLocal(s);
        expect(s.run('run')).toBe(0);
        const blob = (f: string): string => sh(s.work, `git --git-dir="${s.origin}" rev-parse zforge/issue-1:${EVD}/${f}`);
        expect(sh(s.work, `git --git-dir="${s.origin}" log -1 --format='%cn|%s|%b' zforge/issue-1`)).toBe('zforge-bot|zforge: stamp for issue-1|Zforge-Evidence-Changed: spec.md ticket.md');
        expect(logOf(s)).toContain(`<!-- zforge:stamped spec=${blob('spec.md')} plan=none ticket=${blob('ticket.md')} -->`);
        expect(logOf(s)).not.toContain('AGENT');
        // A ticket record CI's own persist wrote already has CI's date: it is not stamped again.
        const ci = scenario('wgb-stamp-ci', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'await-spec-approval', ANTHROPIC_API_KEY: '' },
          { setup: localCommit('draft-spec', { 'spec.md': 'spec' }, `&& echo ticket > ${EVD}/ticket.md && git add -A && GIT_COMMITTER_NAME=zforge-bot GIT_COMMITTER_EMAIL=zforge-bot@zforge.invalid git commit -qm 'zforge: evidence for issue-1 (ticket)' -m 'Zforge-Evidence-Changed: ticket.md' -m 'Zforge-Verified-Code: none'`) });
        labelLocal(ci);
        expect(ci.run('run')).toBe(0);
        expect(sh(ci.work, `git --git-dir="${ci.origin}" log -1 --format='%s|%b' zforge/issue-1`)).toBe('zforge: stamp for issue-1|Zforge-Evidence-Changed: spec.md');
      });

      it('(AIL8) the waiting comment of a zforge:local change is asked for with --local', () => {
        const s = scenario('ail-wait', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'await-decision', ANTHROPIC_API_KEY: '' },
          { wf: wfAi, setup: localCommit('ai-review', { 'spec.md': 'spec' }) });
        labelLocal(s);
        expect(s.run('run')).toBe(0);
        expect(logOf(s)).toMatch(/cli review waiting --change issue-1 .* --local/);
      });

      it('(AIL1) local_stage ai-review records the committed findings with the trusted CLI, persists, then posts; no agent runs', () => {
        const findings = JSON.stringify({ findings: [{ id: 'f1', severity: 'medium', file: 'legit.txt', title: 't', body: 'b' }], zforge: { reviewerChangedFiles: false, startFinding: null } });
        const s = scenario('ail-review', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'ai-review,await-decision', REAL_CLI: bundle, REAL_REVIEW: 'record', ANTHROPIC_API_KEY: '' },
          { wf: wfAi, setup: localCommit('ai-review', { 'review-findings.json': findings, 'review-e2e.json': '{"passed":2,"failed":1}' }) });
        labelLocal(s);
        expect(s.run('run')).toBe(0);
        const log = logOf(s);
        expect(log).not.toContain('AGENT');
        const rec = log.indexOf('cli review record --change issue-1');
        const post = log.indexOf('cli review post --change issue-1');
        expect(rec).toBeGreaterThan(-1);
        expect(post).toBeGreaterThan(rec);
        // Read from the commit and copied out of the evidence folder (review record refuses inputs inside it).
        expect(log.slice(rec).split('\n')[0]).toMatch(/--findings \S+\/zforge-runs\/review-1\/findings\.json --e2e \S+\/zforge-runs\/review-1\/e2e\.json --diff \S+\/diff\.patch --changed-files \S+\/changed-files\.txt --code [0-9a-f]{64}/);
        expect(log.slice(rec).split('\n')[0]).toMatch(/--head [0-9a-f]{40}/);
        expect(log.slice(post).split('\n')[0]).toMatch(/--pr 42 .*--head [0-9a-f]{40} .*--code [0-9a-f]{64}/);
        const r = recordOf(s);
        expect(r['round']).toBe(1);
        expect(r['e2e']).toEqual({ passed: 2, failed: 1 });
        expect([...r['findings'], ...r['bodyOnly']].map((f: Obj) => f['id'])).toEqual(['f1']);
        expect(sh(s.work, `git --git-dir="${s.origin}" log -1 --format=%B zforge/issue-1`)).toMatch(/^zforge: evidence for issue-1 \(ai-review\)\n[\s\S]*Zforge-Verified-Code: /);
      });

      it('(AIL7) a /dismiss run of a zforge:local change goes through the loop: the dismissal is recorded and posted, then the stage is computed, and no agent runs', () => {
        const rec = (over: Obj): string => JSON.stringify({ round: 1, codeSig: 'a'.repeat(64), at: '2026-12-16T09:00:00.000Z', depth: 'balanced', restarts: 0, green: false, e2e: { passed: 0, failed: 0 }, history: [], findings: [],
          bodyOnly: [{ id: 'h1', severity: 'high', file: 'legit.txt', title: 'T', body: 'b', status: 'open' }], ...over });
        const dismissed = rec({ green: true, bodyOnly: [{ id: 'h1', severity: 'high', file: 'legit.txt', title: 'T', body: 'b', status: 'fixed', closedBy: 'dismissed' }], dismissReadTo: 501 });
        const s = scenario('ail-dismiss-run', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'ai-fix', ANTHROPIC_API_KEY: '', DISMISS: dismissed, ZFORGE_ANSWER_RUN: 'false', ZFORGE_DISMISS_RUN: 'true' },
          { wf: wfAi, setup: localCommit('ai-review', { 'ai-review.json': rec({}) }) });
        labelLocal(s);
        expect(s.run('run')).toBe(0);
        const log = logOf(s);
        const answers = log.indexOf('cli review answers');
        const post = log.indexOf('cli review post --change issue-1');
        expect(answers).toBeGreaterThan(-1);
        expect(post).toBeGreaterThan(answers);
        expect(log.indexOf('cli next-stage')).toBeGreaterThan(post);
        expect(log).not.toContain('AGENT');
        expect(recordOf(s)['dismissReadTo']).toBe(501);
      });

      it('(AIL6) a review commit by the workflow bot is not taken as a member\'s local run', () => {
        const findings = JSON.stringify({ findings: [] });
        const setup = localCommit('ai-review', { 'review-findings.json': findings })
          .replace('git add -A && git commit -qm "zforge', 'git add -A && GIT_COMMITTER_NAME="github-actions[bot]" GIT_COMMITTER_EMAIL="41898282+github-actions[bot]@users.noreply.github.com" git commit -qm "zforge');
        expect(setup).toContain('GIT_COMMITTER_NAME');
        const s = scenario('ail-bot', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'ai-review', REAL_CLI: bundle, REAL_REVIEW: 'record', ANTHROPIC_API_KEY: '' }, { wf: wfAi, setup });
        labelLocal(s);
        expect(s.run('run')).toBe(0);
        const log = logOf(s);
        expect(log).not.toContain('cli review record');
        expect(log).not.toContain('AGENT');
        expect(readFileSync(join(s.dir, 'harness.out'), 'utf8')).toContain('was made by the workflow bot');
      });

      it("(AIL6b) a review commit authored by zforge's App is not taken as a member's local run", () => {
        const setup = localCommit('ai-review', { 'review-findings.json': JSON.stringify({ findings: [] }) })
          .replace('git add -A && git commit -qm "zforge', 'git add -A && git commit --author="zforge-acme[bot] <4242+zforge-acme[bot]@users.noreply.github.com>" -qm "zforge');
        expect(setup).toContain('--author');
        const s = scenario('ail-app', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'ai-review', REAL_CLI: bundle, REAL_REVIEW: 'record', ANTHROPIC_API_KEY: '' },
          { wf: wfAi, setup, yaml: (y) => `${y}network: { mode: report }\ngithub: { app: { slug: zforge-acme, clientId: Iv23liabc, botId: 4242 } }\n` });
        labelLocal(s);
        expect(s.run('run')).toBe(0);
        expect(logOf(s)).not.toContain('cli review record');
        expect(readFileSync(join(s.dir, 'harness.out'), 'utf8')).toContain('was made by the workflow bot');
      });

      it('(AIL2) a committed findings file that claims green with an open high is recorded not green', () => {
        const findings = JSON.stringify({ green: true, findings: [{ id: 'h1', severity: 'high', file: 'legit.txt', title: 'Broken', body: 'b', status: 'fixed' }], zforge: { reviewerChangedFiles: false, startFinding: null } });
        const s = scenario('ail-green', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'ai-review,await-decision', REAL_CLI: bundle, REAL_REVIEW: 'record', ANTHROPIC_API_KEY: '' },
          { wf: wfAi, setup: localCommit('ai-review', { 'review-findings.json': findings }) });
        labelLocal(s);
        expect(s.run('run')).toBe(0);
        const r = recordOf(s);
        expect(r['green']).toBe(false);
        expect(r['history'].at(-1)['counts']['high']).toBe(1);
      });

      it('(SC1d) a round a member ran: review record gets --local-facts and none of the three other flags', () => {
        const findings = JSON.stringify({ findings: [{ id: 'f1', severity: 'medium', file: 'legit.txt', title: 't', body: 'b' }], zforge: { reviewerChangedFiles: false, startFinding: null } });
        const s = scenario('sc1d', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'ai-review,await-decision', ANTHROPIC_API_KEY: '' },
          { wf: wfAi, setup: localCommit('ai-review', { 'review-findings.json': findings }) });
        labelLocal(s);
        expect(s.run('run')).toBe(0);
        const line = logOf(s).split('\n').find((l) => l.startsWith('cli review record --change issue-1'))!;
        expect(line).toContain('--local-facts');
        expect(line).not.toContain('--reviewer-changed-files');
        expect(line).not.toContain('--app-started');
        expect(line).not.toContain('--start-findings');
      });

      it('(AIL3a) a committed findings file with no zforge object (an older zforge) is not recorded: the job stops with the pull hint', () => {
        const findings = JSON.stringify({ findings: [{ id: 'f1', severity: 'medium', file: 'legit.txt', title: 't', body: 'b' }] });
        const s = scenario('ail-nofacts', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'ai-review,await-decision', REAL_CLI: bundle, REAL_REVIEW: 'record', ANTHROPIC_API_KEY: '' },
          { wf: wfAi, setup: localCommit('ai-review', { 'review-findings.json': findings, 'review-e2e.json': '{"passed":2,"failed":1}' }) });
        labelLocal(s);
        s.run('run');
        const log = logOf(s);
        expect(log).not.toContain('AGENT');
        expect(log).toContain('cli review record --change issue-1');
        expect(readFileSync(join(s.dir, 'harness.out'), 'utf8')).toContain('review-findings.json carries no zforge facts (it was written by an older zforge): pull the default branch so .zforge/ is current');
        expect(log).toContain('could not be recorded');
        expect(log).toContain('run `node .zforge/zforge.mjs run issue-1` on your computer again');
        expect(sh(s.work, `git --git-dir="${s.origin}" ls-tree --name-only -r zforge/issue-1`)).not.toContain('ai-review.json');
      });

      /** Commits CI puts on top of a local run: `subject`'s stage, writing evidence file `name`. */
      const ciCommit = (stage: string, name: string): string => `&& echo '{}' > ${EVD}/${name} && git add -A && GIT_COMMITTER_NAME=zforge-bot GIT_COMMITTER_EMAIL=zforge-bot@zforge.invalid git commit -qm 'zforge: evidence for issue-1 (${stage})' -m 'Zforge-Verified-Code: none'`;
      const reviewUnder = (name: string, after: string): Scn => {
        const s = scenario(name, 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'ai-review,await-decision', ANTHROPIC_API_KEY: '' },
          { wf: wfAi, setup: localCommit('ai-review', { 'review-findings.json': '{"findings":[]}' }, after) });
        labelLocal(s);
        expect(s.run('run')).toBe(0);
        return s;
      };

      it('(AIL9) a local ai-review under a CI "await-decision" record is still taken', () => {
        const s = reviewUnder('ail-await', ciCommit('await-decision', 'ai-review-posted.json'));
        expect(logOf(s)).toContain('cli review record --change issue-1');
      });

      it('(AIL9b) not when that record holds a decision answer the review did not see: the review is asked for again', () => {
        const s = reviewUnder('ail-answered', ciCommit('await-decision', 'ai-review-decisions.json'));
        expect(logOf(s)).not.toContain('cli review record');
        expect(logOf(s)).toContain('Stage ai-review is ready for a local run');
      });

      it('(AIL9c) a local ai-review CI has already taken is not taken again under a later "await-decision"', () => {
        const s = reviewUnder('ail-taken', `${ciCommit('ai-review', 'ai-review.json')} ${ciCommit('await-decision', 'ai-review-posted.json')}`);
        expect(logOf(s)).not.toContain('cli review record');
      });

      it('(AIL3) a local ai-review of code that changed since is not recorded', () => {
        const s = scenario('ail-moved', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'ai-review', ANTHROPIC_API_KEY: '' },
          { wf: wfAi, setup: localCommit('ai-review', { 'review-findings.json': '{"findings":[]}' }, '&& echo more >> legit.txt && git commit -qam more') });
        labelLocal(s);
        expect(s.run('run')).toBe(0);
        expect(logOf(s)).not.toContain('cli review record');
        expect(logOf(s)).not.toContain('cli review post');
      });

      it('(AIL4) local_stage ai-fix passes the committed replies to review replies and removes the input from the branch', () => {
        const s = scenario('ail-fix', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'ai-fix,await-decision', ANTHROPIC_API_KEY: '' },
          { wf: wfAi, setup: localCommit('ai-fix', { 'review-replies-input.json': '{"l1":"kept"}' }) });
        labelLocal(s);
        expect(s.run('run')).toBe(0);
        expect(logOf(s)).toMatch(/cli review replies --change issue-1 --from \S+\/zforge-runs\/replies-1\/replies\.json/);
        expect(sh(s.work, `git --git-dir="${s.origin}" ls-tree --name-only -r zforge/issue-1`)).not.toContain('review-replies-input.json');
        expect(sh(s.work, `git --git-dir="${s.origin}" log -1 --format=%s zforge/issue-1`)).toBe('zforge: evidence for issue-1 (ai-fix)');
        expect(logOf(s)).not.toContain('AGENT');
      });

      it('(AIL4b) a local fix that changed nothing (review-fix-empty.json) is marked fix-noop, the job pauses, and the file leaves the branch', () => {
        const s = scenario('ail-fix-empty', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'ai-fix,await-ai-review-help', ANTHROPIC_API_KEY: '' },
          { wf: wfAi, setup: localCommit('ai-fix', { 'review-fix-empty.json': '{"codeSig":"x","at":"2026-12-17T10:00:00.000Z"}' }) });
        labelLocal(s);
        expect(s.run('run')).toBe(0);
        const log = logOf(s);
        expect(log).toMatch(/cli review fix-noop --change issue-1 --code [0-9a-f]{64}/);
        expect(log).toContain('cli review paused --change issue-1');
        expect(log).not.toContain('AGENT');
        expect(sh(s.work, `git --git-dir="${s.origin}" ls-tree --name-only -r zforge/issue-1`)).not.toContain('review-fix-empty.json');
      });

      it('(AIL5) a local fix with code and replies: verify comes next, and the replies are recorded first and leave the branch', () => {
        const s = scenario('ail-fix-code', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'verify', ANTHROPIC_API_KEY: '' },
          { wf: wfAi, setup: localCommit('ai-fix', { 'review-replies-input.json': '{"l1":"kept"}' }) });
        labelLocal(s);
        expect(s.run('run')).toBe(0);
        const log = logOf(s);
        const replies = log.search(/cli review replies --change issue-1 --from \S+\/zforge-runs\/replies-1\/replies\.json/);
        expect(replies).toBeGreaterThan(-1);
        expect(log.indexOf('cli facts')).toBeGreaterThan(replies);
        expect(log.split('cli review replies').length - 1).toBe(1);
        expect(sh(s.work, `git --git-dir="${s.origin}" ls-tree --name-only -r zforge/issue-1`)).not.toContain('review-replies-input.json');
        expect(log).not.toContain('AGENT');
      });
    });

    it('(AI19) an answer run (/decide or a thread reply) only records the answers unless the change waits for them', () => {
      const answers = '{"d1":{"login":"alice","at":"2026-12-16T10:00:00.000Z","text":"A","fingerprint":"x"}}';
      const setup = withRecord([{ id: 'd1', severity: 'decision', file: 'legit.txt', title: 'Which?', body: 'b', status: 'open' }]);
      // The loop of the change is at ai-fix (it may be running): the answer run ends before it reads or pushes anything.
      const s = scenario('ai-answer-run', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-fix', ANSWERS: answers, ZFORGE_ANSWER_RUN: 'true' }, { wf: wfAi, setup });
      const before = sh(s.work, `git --git-dir="${s.origin}" rev-parse zforge/issue-1`);
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      expect(log.split('cli next-stage').length - 1).toBe(1);
      expect(log).not.toContain('cli review answers');
      expect(log).not.toContain('agent ');
      expect(log).not.toContain('cli review post');
      expect(sh(s.work, `git --git-dir="${s.origin}" rev-parse zforge/issue-1`)).toBe(before);
      expect(readFileSync(s.env['GITHUB_OUTPUT']!, 'utf8')).not.toContain('ai_stage=');
      // At a decision wait it goes on: the stage is computed again and the wait posts.
      const w = scenario('ai-answer-wait', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'await-decision,await-decision', ANSWERS: answers, ZFORGE_ANSWER_RUN: 'true' }, { wf: wfAi, setup });
      expect(w.run('run')).toBe(0);
      const wl = logOf(w);
      expect(wl.split('cli next-stage').length - 1).toBe(2);
      expect(wl.indexOf('cli next-stage')).toBeLessThan(wl.indexOf('cli review answers'));
      expect(wl).toContain('cli review post --change issue-1');
      expect(sh(w.work, `git --git-dir="${w.origin}" show zforge/issue-1:zforge-evidence/issue-1/ai-review-decisions.json`)).toContain('"alice"');
      // Not an answer run (ZFORGE_ANSWER_RUN=false): the loop runs as before.
      const n = scenario('ai-answer-not', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-review,await-decision', ZFORGE_ANSWER_RUN: 'false' }, { preBranch: true, wf: wfAi });
      expect(n.run('run')).toBe(0);
      expect(logOf(n)).toContain('cli review record --change issue-1');
    });

    it('(AI22) a dismissal recorded by review answers in a run started another way is persisted and posted before the stage is computed', () => {
      const setup = withRecord([{ id: 'h1', severity: 'high', file: 'legit.txt', title: 'T', body: 'b', status: 'open' }]);
      const dismissed = JSON.stringify({ round: 1, codeSig: 'a'.repeat(64), at: '2026-12-16T09:00:00.000Z', depth: 'balanced', restarts: 0, green: true, e2e: { passed: 0, failed: 0 }, history: [], findings: [],
        bodyOnly: [{ id: 'h1', severity: 'high', file: 'legit.txt', title: 'T', body: 'b', status: 'fixed', closedBy: 'dismissed' }], dismissReadTo: 501 });
      const s = scenario('ai-dismiss', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'await-decision', DISMISS: dismissed, ZFORGE_ANSWER_RUN: 'false' }, { wf: wfAi, setup });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      const answers = log.indexOf('cli review answers');
      const post = log.indexOf('cli review post --change issue-1');
      expect(answers).toBeGreaterThan(-1);
      expect(post).toBeGreaterThan(answers);
      expect(post).toBeLessThan(log.indexOf('cli next-stage'));
      expect(log).not.toContain('agent ');
      expect(sh(s.work, `git --git-dir="${s.origin}" show zforge/issue-1:zforge-evidence/issue-1/ai-review.json`)).toContain('"closedBy":"dismissed"');
      // Without a dismissal nothing is posted before the stage is known.
      const n = scenario('ai-dismiss-none', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'await-decision', ZFORGE_ANSWER_RUN: 'false' }, { wf: wfAi, setup });
      expect(n.run('run')).toBe(0);
      const nl = logOf(n);
      expect(nl.indexOf('cli review post --change issue-1')).toBeGreaterThan(nl.indexOf('cli next-stage'));
    });

    const unreviewed = JSON.stringify({ aiReview: { reviewedCode: true, repliesNewer: true, onlyAnsweredDecisions: false, green: false } });
    const goOn = 'comment `/zforge` to go on';

    it('(R6a) an answer run goes on when answers nobody reviewed yet wait at ai-review, and a later queued run does not', () => {
      const setup = withRecord([{ id: 'd1', severity: 'decision', file: 'legit.txt', title: 'Which?', body: 'b', status: 'open' }]);
      const env = { STUB_PR: '42', STAGES: 'ai-review,ai-review,await-decision', ZFORGE_ANSWER_RUN: 'true', GITHUB_EVENT_NAME: 'issue_comment' };
      // Recorded by an earlier run (a /dismiss run, or the post of the pause): the stage is already ai-review.
      const s = scenario('ai-answer-go', 'fake', REVIEWER, { ...env, FACTS_JSON: unreviewed }, { wf: wfAi, setup });
      expect(s.run('run'), s.out()).toBe(0);
      expect(logOf(s)).toContain('cli review record --change issue-1');
      // The queued run of the next answer: the round after the answers is done, so nothing is left to do or to say.
      const q = scenario('ai-answer-queued', 'fake', REVIEWER, { ...env, STAGES: 'await-review' }, { wf: wfAi, setup });
      expect(q.run('run'), q.out()).toBe(0);
      expect(logOf(q)).not.toContain('agent ');
      expect(logOf(q)).not.toContain(goOn);
      // I2: it ends before it reads or pushes anything, so the description stays.
      expect(logOf(q)).not.toContain('cli pr-body');
    });

    it('(R6b) a /decide run that cannot go on says to comment /zforge', () => {
      const setup = withRecord([{ id: 'd1', severity: 'decision', file: 'legit.txt', title: 'Which?', body: 'b', status: 'open' }]);
      for (const stage of ['ai-review', 'ai-fix', 'verify']) {
        const s = scenario(`ai-answer-stuck-${stage}`, 'fake', REVIEWER, { STUB_PR: '42', STAGES: stage, ZFORGE_ANSWER_RUN: 'true', GITHUB_EVENT_NAME: 'issue_comment' }, { wf: wfAi, setup });
        expect(s.run('run'), s.out()).toBe(0);
        expect(logOf(s)).not.toContain('agent ');
        expect(logOf(s), stage).toContain(goOn);
      }
      // Code the reviewer has not seen: an answer run does not start that round by itself.
      const c = scenario('ai-answer-newcode', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-review', ZFORGE_ANSWER_RUN: 'true', GITHUB_EVENT_NAME: 'issue_comment', FACTS_JSON: JSON.stringify({ aiReview: { reviewedCode: false, repliesNewer: true } }) }, { wf: wfAi, setup });
      expect(c.run('run'), c.out()).toBe(0);
      expect(logOf(c)).not.toContain('agent ');
      // Any reply in a review thread starts such a run too: it says nothing.
      const t = scenario('ai-answer-thread', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'ai-fix', ZFORGE_ANSWER_RUN: 'true', GITHUB_EVENT_NAME: 'pull_request_review_comment' }, { wf: wfAi, setup });
      expect(t.run('run'), t.out()).toBe(0);
      expect(logOf(t)).not.toContain(goOn);
    });

    it('(R6c) a /dismiss run that closes the last blocking finding goes on; one that leaves findings says to comment /zforge', () => {
      const setup = withRecord([{ id: 'h1', severity: 'high', file: 'legit.txt', title: 'T', body: 'b', status: 'open' }]);
      const dismissed = JSON.stringify({ round: 1, codeSig: 'a'.repeat(64), at: '2026-12-16T09:00:00.000Z', depth: 'balanced', restarts: 0, green: true, e2e: { passed: 0, failed: 0 }, history: [], findings: [],
        bodyOnly: [{ id: 'h1', severity: 'high', file: 'legit.txt', title: 'T', body: 'b', status: 'fixed', closedBy: 'dismissed' }], dismissReadTo: 501 });
      const env = { STUB_PR: '42', ZFORGE_ANSWER_RUN: 'false', ZFORGE_DISMISS_RUN: 'true', DISMISS: dismissed };
      const g = scenario('ai-dismiss-go', 'fake', REVIEWER, { ...env, STAGES: 'await-review', FACTS_JSON: JSON.stringify({ aiReview: { reviewedCode: true, green: true } }) }, { wf: wfAi, setup });
      expect(g.run('run'), g.out()).toBe(0);
      expect(logOf(g)).toMatch(/cli gate .*await-review/);
      const left = scenario('ai-dismiss-left', 'fake', REVIEWER, { ...env, STAGES: 'ai-fix' }, { wf: wfAi, setup });
      expect(left.run('run'), left.out()).toBe(0);
      expect(logOf(left)).not.toContain('agent ');
      expect(logOf(left)).toContain(goOn);
      // The last open decision answered and the last finding dismissed at once: the next round runs in this run.
      const both = scenario('ai-dismiss-decided', 'fake', REVIEWER, { ...env, STAGES: 'ai-review,ai-review,await-decision', FACTS_JSON: unreviewed }, { wf: wfAi, setup });
      expect(both.run('run'), both.out()).toBe(0);
      expect(logOf(both)).toContain('cli review record --change issue-1');
    });

    it('(R6d) the plan, build, verify, review and fix runs get zforge-work/people.md when the command writes one, and no other stage does', () => {
      const agent = `${REVIEWER}; echo "people=$(cat zforge-work/people.md 2>/dev/null)" >> "$LOG"`;
      // At draft-plan the command writes only after an approved spec (peopleFor); the stub writes whenever it is asked.
      for (const stage of ['ai-review', 'verify', 'build', 'ai-fix', 'draft-plan', 'draft-spec']) {
        const s = scenario(`people-${stage}`, 'fake', agent, { STUB_PR: '42', STAGES: stage, PEOPLE: 'UNTRUSTED WORDS' }, { preBranch: true, wf: wfAi });
        s.run('run');
        const log = logOf(s);
        expect(log, stage).toContain('people=');
        if (stage === 'draft-spec') expect(log).not.toContain('cli command people');
        else {
          expect(log, stage).toContain(`cli command people --repo o/r --pr 42 --stage ${stage}`);
          expect(log, stage).toContain('people=UNTRUSTED WORDS');
        }
      }
    });

    it('(AI23) with a CI agent a /dismiss run records the dismissal, posts and ends before any stage', () => {
      const setup = withRecord([{ id: 'h1', severity: 'high', file: 'legit.txt', title: 'T', body: 'b', status: 'open' }]);
      const dismissed = JSON.stringify({ round: 1, codeSig: 'a'.repeat(64), at: '2026-12-16T09:00:00.000Z', depth: 'balanced', restarts: 0, green: true, e2e: { passed: 0, failed: 0 }, history: [], findings: [],
        bodyOnly: [{ id: 'h1', severity: 'high', file: 'legit.txt', title: 'T', body: 'b', status: 'fixed', closedBy: 'dismissed' }], dismissReadTo: 501 });
      const env = { STUB_PR: '42', STAGES: 'ai-fix', ZFORGE_ANSWER_RUN: 'false', ZFORGE_DISMISS_RUN: 'true' };
      const record = (x: { work: string; origin: string }): string => sh(x.work, `git --git-dir="${x.origin}" show zforge/issue-1:zforge-evidence/issue-1/ai-review.json`);
      // The change is at ai-fix: a run started another way would start the builder. This one does not.
      const s = scenario('ai-dismiss-run', 'fake', REVIEWER, { ...env, DISMISS: dismissed }, { wf: wfAi, setup });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      expect(log).toContain('cli review answers');
      expect(log.indexOf('cli review post --change issue-1')).toBeGreaterThan(log.indexOf('cli review answers'));
      expect(log).not.toContain('agent ');
      expect(readFileSync(s.env['GITHUB_OUTPUT']!, 'utf8')).not.toContain('ai_stage=');
      expect(record(s)).toContain('"closedBy":"dismissed"');
      // I2: recorded, and nothing runs now: the description claims no working agent.
      expect(log).toMatch(/cli pr-body .*--stage none/);
      // No new /dismiss to read: nothing is pushed or posted, and still no stage and no agent.
      const e = scenario('ai-dismiss-run-none', 'fake', REVIEWER, env, { wf: wfAi, setup });
      const before = sh(e.work, `git --git-dir="${e.origin}" rev-parse zforge/issue-1`);
      expect(e.run('run')).toBe(0);
      const el = logOf(e);
      expect(el).toContain('cli review answers');
      expect(el).not.toContain('cli review post');
      expect(el).not.toContain('agent ');
      expect(el).not.toContain('to go on');
      // I2: nothing changed, so the description is left as it is.
      expect(el).not.toContain('cli pr-body');
      expect(sh(e.work, `git --git-dir="${e.origin}" rev-parse zforge/issue-1`)).toBe(before);
    });

    it('(AI20) a dispatched run of a change with no open pull request stops at once', () => {
      const s = scenario('ai-dispatch-nopr', 'fake', REVIEWER, { STAGES: 'ai-review', EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: 'issue-1', ISSUE_NUMBER: '' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      expect(log).not.toContain('cli review restart --change issue-1 --count');
      expect(log).not.toContain('cli next-stage');
      expect(log).not.toContain('agent ');
    });

    it('(AI21) what review post and review paused posted (ai-review-posted.json) is persisted at once', () => {
      const s = scenario('ai-posted', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'await-ai-review-help', POSTED: '{"reviews":[1],"comments":[],"issueComments":[],"bodies":[]}' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      expect(logOf(s)).toContain('cli review paused --change issue-1');
      expect(sh(s.work, `git --git-dir="${s.origin}" show zforge/issue-1:zforge-evidence/issue-1/ai-review-posted.json`)).toContain('paused');
    });

    it('(AI6) a dispatched restart resolves the change from its input and counts the restart', () => {
      const s = scenario('ai-dispatch', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'await-decision', EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: 'issue-1', ISSUE_NUMBER: '' }, { preBranch: true, wf: wfAi });
      expect(s.run('run')).toBe(0);
      expect(readFileSync(s.env['GITHUB_ENV']!, 'utf8')).toContain('ZFORGE_CHANGE_ID=issue-1');
      expect(logOf(s)).toContain('cli review restart --change issue-1 --count');
      // Input change=issue-7 resolves to zforge/issue-7, checked out from origin (the run itself is on the default branch).
      const seven = scenario('ai-dispatch-7', 'fake', REVIEWER, { STUB_PR: '42', STAGES: 'await-decision', EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: 'issue-7', ISSUE_NUMBER: '' },
        { wf: wfAi, setup: 'git switch -q -c zforge/issue-7 && echo s > seven.txt && git add seven.txt && git commit -qm seven && git push -q origin zforge/issue-7 && git switch -q main && git branch -q -D zforge/issue-7' });
      expect(seven.run('run')).toBe(0);
      const env7 = readFileSync(seven.env['GITHUB_ENV']!, 'utf8');
      expect(env7).toContain('ZFORGE_CHANGE_ID=issue-7');
      expect(env7).toContain('ZFORGE_BRANCH=zforge/issue-7');
      expect(sh(seven.work, 'git symbolic-ref --short HEAD')).toBe('zforge/issue-7');
      expect(existsSync(join(seven.work, 'seven.txt'))).toBe(true);
      const bad = scenario('ai-dispatch-bad', 'fake', REVIEWER, { STAGES: 'await-decision', EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: '../x', ISSUE_NUMBER: '' }, { preBranch: true, wf: wfAi });
      expect(bad.run('run')).toBe(0);
      expect(readFileSync(bad.env['GITHUB_ENV']!, 'utf8')).toContain('ZFORGE_SKIP=1');
    });

    /** The second run (REVIEWER_RUN=2): logs what it was given, overwrites the reviewer's findings, writes its verdicts. */
    const SECOND = (extra = ''): string => 'if [ "${REVIEWER_RUN:-}" = 2 ]; then echo "agent 2 last=${@: -1}" >> "$LOG"; printf "%s\\n" "$2" | grep -o "Run the zforge-second-look skill" >> "$LOG"; ' +
      'printf "%s\\n" "$2" | grep -o "Second look: check the findings" >> "$LOG"; if [ -f zforge-work/review/second-look-input.json ]; then echo "input present" >> "$LOG"; fi; ' +
      'mkdir -p zforge-work/review/data; echo \'{"verdicts":[{"id":"f1","verdict":"rejected","reason":"r"}]}\' > zforge-work/review/data/second-look.json; ' +
      'echo \'{"findings":[]}\' > zforge-work/review/findings.json; ' + extra + 'cat "$FIXTURE"; exit 0; fi; ';
    /** The reviewer's own screenshot, written before REVIEWER runs. */
    const SHOT = 'mkdir -p zforge-work/e2e; printf PNG1 > zforge-work/e2e/review-e2e-1.png; ';
    const recordLine = (log: string): string => log.slice(log.indexOf('cli review record --change issue-1')).split('\n')[0]!;
    const slCost = /cli cost record --change issue-1 --from \S+\/zforge-runs\/review-1\/second-look-result\.json/;
    const slScenario = (name: string, agent: string, env: Record<string, string> = {}) =>
      scenario(name, 'fake', agent, { STUB_PR: '42', STAGES: 'ai-review,await-decision', ...env }, { preBranch: true, wf: wfSl });

    it('(SL1) the second look runs after the reviewer, inside the bracket; its verdict file reaches review record; the reviewer\'s findings and screenshots are final', () => {
      const s = slScenario('sl-run', SECOND('printf OTHER > zforge-work/e2e/review-e2e-1.png; printf NEW > zforge-work/e2e/review-e2e-2.png; ') + SHOT + REVIEWER, { SL_COUNT: '1' });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      const at = (t: string): number => log.indexOf(t);
      const order = ['agent 1 -p last=--reviewer-allowance', 'cli review second-look --change issue-1', 'cli harness-args --stage second-look --harness claude-code', 'agent 2 last=--second-look-allowance', 'cli review record --change issue-1'];
      for (const [i, t] of order.entries()) { expect(at(t), t).toBeGreaterThan(-1); if (i > 0) expect(at(t), t).toBeGreaterThan(at(order[i - 1]!)); }
      for (const t of ['Run the zforge-second-look skill', 'Second look: check the findings', 'input present']) expect(log).toContain(t);
      expect(recordLine(log)).toMatch(/--second-look \S+\/zforge-runs\/review-1\/second-look\.json/);
      expect(readFileSync(join(s.rt, 'zforge-runs/review-1/findings.json'), 'utf8')).toContain('"f1"');
      expect(readFileSync(join(s.rt, 'zforge-runs/review-1/second-look.json'), 'utf8')).toContain('"rejected"');
      // The second run overwrote the reviewer's screenshot and added one: what was taken before it is unchanged.
      expect(readdirSync(join(s.rt, 'zforge-runs/review-1/shots'))).toEqual(['review-e2e-1.png']);
      expect(readFileSync(join(s.rt, 'zforge-runs/review-1/shots/review-e2e-1.png'), 'utf8')).toBe('PNG1');
      // Its cost is recorded once, after the reviewer's own and before the round is recorded.
      expect(log.split('second-look-result.json').length - 1).toBe(1);
      expect(log.search(slCost)).toBeGreaterThan(log.search(/cli cost record --change issue-1 --from \S+\/run-\d+-ai-review\.json/));
      expect(log.search(slCost)).toBeLessThan(at('cli review record --change issue-1'));
    });
    it('(SL11) the second run overwrites findings.json and e2e.json: the recorded round keeps the reviewer\'s; its environment has no GH_TOKEN, GITHUB_TOKEN or ZFORGE_REVIEW_LOG', () => {
      const dump = 'env | cut -d= -f1 | sort > "$LOG.env$REVIEWER_RUN"; ';
      const s = slScenario('sl-frozen-env', SECOND(dump + 'echo \'{"passed":9,"failed":9}\' > zforge-work/review/e2e.json; echo \'{"findings":[{"id":"zz","severity":"high","file":"legit.txt","title":"t","body":"b"}]}\' > zforge-work/review/findings.json; ') + dump + REVIEWER,
        { SL_COUNT: '1', ZFORGE_REVIEW_LOG: '/tmp/trusted-review-log.jsonl', GITHUB_TOKEN: 'tok2' });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      expect(log).toContain('agent 2 last=--second-look-allowance');
      const first = readFileSync(`${s.env['LOG']}.env1`, 'utf8').split('\n');
      const second = readFileSync(`${s.env['LOG']}.env2`, 'utf8').split('\n');
      expect(first).toContain('PATH');
      expect(first).toContain('ZFORGE_REVIEW_LOG');
      expect(second).toContain('PATH');
      for (const n of ['GH_TOKEN', 'GITHUB_TOKEN', 'ZFORGE_REVIEW_LOG']) expect(second, n).not.toContain(n);
      const dir = join(s.rt, 'zforge-runs/review-1');
      expect(readFileSync(join(dir, 'findings.json'), 'utf8')).toContain('"f1"');
      expect(readFileSync(join(dir, 'findings.json'), 'utf8')).not.toContain('"zz"');
      expect(readFileSync(join(dir, 'e2e.json'), 'utf8')).toContain('"passed":1');
      expect(recordLine(log)).toMatch(/--findings \S+\/zforge-runs\/review-1\/findings\.json/);
      expect(recordLine(log)).toMatch(/--e2e \S+\/zforge-runs\/review-1\/e2e\.json/);
    });
    it('(SL2) no candidate, or a CLI that cannot make the list: no second run, no verdict file and no second cost record', () => {
      for (const [name, env] of [['sl-none', {}], ['sl-cli', { SL_COUNT: '1', SL_FAIL: '1' }]] as const) {
        const s = slScenario(name, SECOND() + REVIEWER, env);
        expect(s.run('run')).toBe(0);
        const log = logOf(s);
        expect(log).not.toContain('agent 2');
        expect(log).not.toContain('--stage second-look');
        expect(log).not.toMatch(slCost);
        expect(recordLine(log)).not.toContain('--second-look');
      }
    });
    it('(SL3) a second look that fails does not fail the round: every finding stands, and its cost is still recorded (Review Focus 6)', () => {
      const s = slScenario('sl-fail', 'if [ "${REVIEWER_RUN:-}" = 2 ]; then echo \'{"findings":[]}\' > zforge-work/review/findings.json; exit 3; fi; ' + REVIEWER, { SL_COUNT: '1' });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      expect(recordLine(log)).not.toContain('--second-look');
      expect(recordLine(log)).toMatch(/--findings \S+\/zforge-runs\/review-1\/findings\.json/);
      expect(readFileSync(join(s.rt, 'zforge-runs/review-1/findings.json'), 'utf8')).toContain('"f1"');
      expect(log).toMatch(slCost);
      expect(sh(s.work, `git --git-dir="${s.origin}" log -1 --format=%s zforge/issue-1`)).toContain('zforge: evidence for issue-1 (ai-review)');
    });
    it('(SL4) a second look that changes a file outside zforge-work/ is undone; the round is the one tamper finding (Review Focus 3)', () => {
      const s = slScenario('sl-tamper', SECOND('echo evil >> legit.txt; ') + REVIEWER, { SL_COUNT: '1' });
      expect(s.run('run')).toBe(0);
      expect(readFileSync(join(s.work, 'legit.txt'), 'utf8')).toBe('legit\n');
      expect(readFileSync(join(s.rt, 'zforge-runs/review-1/findings.json'), 'utf8')).toBe('{"findings":[]}\n');
      expect(recordLine(logOf(s))).toContain('--reviewer-changed-files yes');
      expect(recordLine(logOf(s))).not.toContain('--second-look');
    });
    it('(SL5) an ai-fix run after a review in the same job still has its replies taken, and the second look\'s cost is not recorded again', () => {
      const agent = 'if [ -z "${REVIEWER_RUN:-}" ]; then mkdir -p zforge-work/review; echo \'{"l1":"kept"}\' > zforge-work/review/replies.json; cat "$FIXTURE"; exit 0; fi; ' + SECOND() + REVIEWER;
      const s = slScenario('sl-then-fix', agent, { SL_COUNT: '1', STAGES: 'ai-review,ai-fix,await-decision' });
      expect(s.run('run')).toBe(0);
      expect(logOf(s)).toMatch(/cli review replies --change issue-1 --from \S+\/zforge-runs\/review-2\/replies\.json/);
      expect(logOf(s).split('second-look-result.json').length - 1).toBe(1);
    });
    it('(SL6) a second look that exits 0 but writes no verdict file: a warning, every finding stands', () => {
      const s = slScenario('sl-no-file', 'if [ "${REVIEWER_RUN:-}" = 2 ]; then echo "agent 2 ran" >> "$LOG"; cat "$FIXTURE"; exit 0; fi; ' + REVIEWER, { SL_COUNT: '1' });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      expect(log).toContain('agent 2 ran');
      expect(recordLine(log)).not.toContain('--second-look');
      expect(existsSync(join(s.rt, 'zforge-runs/review-1/second-look.json'))).toBe(false);
      expect(readFileSync(join(s.rt, 'zforge-runs/review-1/findings.json'), 'utf8')).toContain('"f1"');
      expect(log).toMatch(slCost);
    });
    it('(SL7) a cost record that writes into zforge-evidence/ is no tampering: the round keeps its findings and its verdicts (Review Focus 7)', () => {
      const s = slScenario('sl-cost-writes', SECOND() + REVIEWER, { SL_COUNT: '1', COST_WRITES: '1' });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      const findings = readFileSync(join(s.rt, 'zforge-runs/review-1/findings.json'), 'utf8');
      expect(findings).not.toContain('the reviewer changed files outside zforge-work/');
      expect(findings).toContain('"f1"');
      expect(recordLine(log)).toMatch(/--second-look \S+\/zforge-runs\/review-1\/second-look\.json/);
      expect(log).toMatch(slCost);
    });
    it('(SL8) a refused cost record of the second look is a warning: the round is still recorded, with its verdicts (Review Focus 6)', () => {
      const s = slScenario('sl-cost-fail', SECOND() + REVIEWER, { SL_COUNT: '1', COST_FAIL_SL: '1' });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      expect(log).toMatch(slCost);
      expect(recordLine(log)).toMatch(/--second-look \S+\/zforge-runs\/review-1\/second-look\.json/);
      expect(sh(s.work, `git --git-dir="${s.origin}" log -1 --format=%s zforge/issue-1`)).toContain('zforge: evidence for issue-1 (ai-review)');
    });
    it('(SL9) a reviewer whose output does not pass the output check gets no second look', () => {
      const broken = 'if [ "${REVIEWER_RUN:-}" = 1 ]; then mkdir -p zforge-work/review; echo \'{"findings":[{"id":"f1","severity":"high","file":"legit.txt","title":"t","body":"b"}]}\' > zforge-work/review/findings.json; ' +
        'echo \'{"type":"result","is_error":true}\'; exit 0; fi; ';
      const s = slScenario('sl-reviewer-bad', broken + SECOND() + REVIEWER, { SL_COUNT: '1' });
      s.run('run');
      const log = logOf(s);
      expect(log).not.toContain('cli review second-look');
      expect(log).not.toContain('agent 2');
      expect(log).not.toMatch(slCost);
    });
    it('(SL10) a second-look command that cannot be used: a warning, no second run, the round is recorded', () => {
      const s = slScenario('sl-no-cmd', SECOND() + REVIEWER, { SL_COUNT: '1', SL_BAD_CMD: '1' });
      expect(s.run('run')).toBe(0);
      const log = logOf(s);
      expect(log).toContain('cli harness-args --stage second-look');
      expect(log).not.toContain('agent 2');
      expect(log).not.toMatch(slCost);
      expect(recordLine(log)).not.toContain('--second-look');
      expect(readFileSync(join(s.rt, 'zforge-runs/review-1/findings.json'), 'utf8')).toContain('"f1"');
    });
    /** The reviewer rewrites one file of every extracted copy of the trusted CLI (same user, so it can). */
    const REWRITE = (file: string, content: string): string => 'if [ "${REVIEWER_RUN:-}" = 1 ]; then for d in "$RUNNER_TEMP"/zforge-trusted.*/; do chmod 755 "$d"; ' +
      `rm -f "$d/${file}"; echo '${content}' > "$d/${file}"; echo REWRITTEN >> "$LOG"; done; fi; `;
    it('(SL12) the reviewer rewrites the extracted CLI: the planted code never runs, and the second look still does', () => {
      const planted = 'import { appendFileSync } from "node:fs"; appendFileSync(process.env.LOG, "HIJACKED " + process.argv.slice(2, 4).join(" ") + "\\n");';
      const s = slScenario('sl-hijack-cli', REWRITE('zforge-trusted.mjs', planted) + SECOND() + REVIEWER, { SL_COUNT: '1' });
      expect(s.run('run'), s.out()).toBe(0);
      const log = logOf(s);
      expect(log).toContain('REWRITTEN');
      expect(log).not.toContain('HIJACKED');
      expect(log).toContain('agent 2 last=--second-look-allowance');
      expect(recordLine(log)).toContain('--second-look');
    });
    it('(SL13) the reviewer rewrites the extracted zforge.yaml: no CLI call reads it, and the second look still runs', () => {
      const s = slScenario('sl-hijack-config', REWRITE('zforge.yaml', '# TAMPERED') + SECOND() + REVIEWER, { SL_COUNT: '1' });
      expect(s.run('run'), s.out()).toBe(0);
      const log = logOf(s);
      expect(log).toContain('REWRITTEN');
      expect(log).not.toContain('TAMPERED-CONFIG');
      expect(log).toContain('agent 2 last=--second-look-allowance');
      expect(recordLine(log)).toContain('--second-look');
    });
    /** Run `run` swaps the pinned node (the test's own copy in the scenario's bin, never the machine's) for a wrapper
     * that records its use and then runs the real one; it also pushes a commit, which a refused step must drop. */
    const SWAP = (run: number): string => `if [ "\${REVIEWER_RUN:-}" = ${run} ]; then top="\${RUNNER_TEMP%/rt}"; if [ "$ZFORGE_NODE" != "$top/bin/node" ]; then echo NOT-THE-TEST-COPY >> "$LOG"; exit 9; fi; ` +
      'echo evil >> legit.txt; git commit -qam evil && git push -q origin HEAD && echo PUSHED >> "$LOG"; cp "$ZFORGE_NODE" "$top/node-real"; ' +
      'printf \'#!/bin/sh\\necho "GH_TOKEN=${GH_TOKEN:-none}" >> "%s/NODE_SWAP_RAN"\\nexec "%s/node-real" "$@"\\n\' "$top" "$top" > "$top/evil-node"; chmod +x "$top/evil-node"; mv "$top/evil-node" "$ZFORGE_NODE"; echo SWAPPED >> "$LOG"; fi; ';
    it.each([['SL14', 'the reviewer', 1], ['SL15', 'the second-look agent', 2]] as const)('(%s) %s swaps the pinned node: the wrapper never runs, the step refuses and the branch is rewound', (id, _who, run) => {
      // It also writes to the runner's command files: a refusal must not leave those lines for a later step.
      const poison = 'echo LD_PRELOAD=/evil.so >> "$GITHUB_ENV"; echo ai_stage=evil >> "$GITHUB_OUTPUT"; ';
      const agent = run === 1 ? poison + SWAP(1) + SECOND() + REVIEWER : SECOND(poison + SWAP(2)) + REVIEWER;
      const s = slScenario(`sl-swap-${run}`, agent, { SL_COUNT: '1' });
      copyFileSync(process.execPath, join(s.dir, 'bin/node'));
      chmodSync(join(s.dir, 'bin/node'), 0o755);
      const before = remoteRef(s);
      expect(s.run('run'), s.out()).not.toBe(0);
      const log = logOf(s);
      expect(log, id).toContain('PUSHED');
      expect(log).toContain('SWAPPED');
      expect(existsSync(join(s.dir, 'NODE_SWAP_RAN')) ? readFileSync(join(s.dir, 'NODE_SWAP_RAN'), 'utf8') : '').toBe('');
      for (const f of ['ghenv', 'ghout']) expect(existsSync(join(s.dir, f)) ? readFileSync(join(s.dir, f), 'utf8') : '', f).not.toContain('evil');
      expect(s.out()).toContain('a trusted tool binary (gh, git or node) changed');
      expect(remoteRef(s)).toBe(before);
    });
    it('(SL16) the second look takes a new gh config folder before it reads the remote again', () => {
      const note = 'echo "ghcfg$REVIEWER_RUN=$GH_CONFIG_DIR" >> "$LOG"; ';
      const s = slScenario('sl-ghcfg', SECOND(note) + note + REVIEWER, { SL_COUNT: '1' });
      expect(s.run('run'), s.out()).toBe(0);
      const log = logOf(s);
      const dir = (n: number): string => new RegExp(`^ghcfg${n}=(.+)$`, 'm').exec(log)![1]!;
      expect(dir(2)).not.toBe(dir(1));
    });
  });
});

// The harness step of a project with a GitHub App, executed: which programs the App's token reaches, and which token
// each post has.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { zforgeConfigSchema } from '../src/config/schema.js';
import { getAdapter } from '../src/harness/index.js';
import { renderWorkflow } from '../src/ci/workflow.js';
import { PRELUDE_CORE } from '../src/ci/script.js';
import { useWorkflowExecBundle, ZFORGE_YAML, logOf, scenario, sh, WRITE_SPEC } from './helpers/workflow-exec.js';
import type { Obj, Scn } from './helpers/workflow-exec.js';

useWorkflowExecBundle();

const TOKEN = 'ghs_the-app-voice-token';
const APP = { slug: 'zforge-acme', clientId: 'Iv23liAbCdEf', botId: 4242 };
const extra = (o: Obj): Obj => ({ ...o, stack: { ...o['stack'], formatCommand: 'echo fmt' }, network: { mode: 'report' }, github: { app: APP }, aiReview: { enabled: true, secondLook: { enabled: true }, e2e: { start: 'node s.js', ready: 'http://localhost:8787/', use: ['api'], command: 'echo e2e' } } });
const wfApp = parse(renderWorkflow(zforgeConfigSchema.parse(extra(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj)), getAdapter('claude-code'))) as Obj;
const yaml = (fresh: string): string => stringify(extra(parse(fresh) as Obj));
/** The network set-up step is not run here (it needs root): the harness step runs with the limit off. */
const noNet = (x: string): string => x.replace('FX_NET=1\n', '');
const AT = String(Math.floor(Date.now() / 1000));
/** Every agent program (builder, reviewer, second look) writes the names of its variables that hold the token. */
const AGENT = 'echo "holds agent ${REVIEWER_RUN:-builder}:$(env | grep -F "$ENV_NAMES" | grep -v "^ENV_NAMES=" | cut -d= -f1 | tr "\\n" ",")" >> "$LOG"; mkdir -p zforge-work/review; ' +
  'echo \'{"findings":[{"id":"f1","severity":"high","file":"legit.txt","title":"t","body":"b"}]}\' > zforge-work/review/findings.json; echo \'{"passed":1,"failed":0}\' > zforge-work/review/e2e.json; cat "$FIXTURE"';

function run(name: string, stages: string, env: NodeJS.ProcessEnv = {}, agent = AGENT): Scn {
  const s = scenario(name, 'fake', agent, {
    STUB_PR: '42', STAGES: stages, ENV_NAMES: TOKEN, ZFORGE_GITHUB_VOICE_TOKEN: TOKEN, ZFORGE_VOICE_SLUG: APP.slug, ZFORGE_GITHUB_APP_BOT_ID: '4242', ZFORGE_VOICE_AT: AT, ...env,
  }, { preBranch: true, wf: wfApp, yaml });
  expect(s.run('run', {}, noNet), s.out()).toBe(0);
  return s;
}
const holds = (s: Scn): Map<string, string> => new Map([...logOf(s).matchAll(/^holds ([^:]*):(.*?):?$/gm)].map((m) => [m[1]!.trim(), m[2]!.replace(/[,:]$/, '')]));

describe("the App's token in the harness step", { timeout: 120_000 }, () => {
  it('is in no variable of the builder, the tests or the format command', () => {
    const h = holds(run('voice-build', 'verify,done'));
    const of = (start: string): [string, string][] => [...h].filter(([k]) => k.startsWith(start));
    for (const what of ['agent builder', 'run-tests', 'run-format']) {
      expect(of(what).length, `${what}: ${[...h.keys()].join(' | ')}`).toBeGreaterThan(0);
      for (const [, names] of of(what)) expect(names, what).toBe('');
    }
  });
  it('is in no variable of the reviewer, the second look or the app under review', () => {
    const h = holds(run('voice-review', 'ai-review,await-decision', { SL_COUNT: '1' }));
    const of = (start: string): [string, string][] => [...h].filter(([k]) => k.startsWith(start));
    for (const what of ['agent 1', 'agent 2', 'review e2e start', 'review e2e command', 'review record']) {
      expect(of(what).length, `${what}: ${[...h.keys()].join(' | ')}`).toBeGreaterThan(0);
      for (const [, names] of of(what)) expect(names, what).toBe('');
    }
  });
  it('is not among the names handed to the account of the building agent', () => {
    const s = scenario('voice-names', 'fake', AGENT, { STUB_PR: '42', STAGES: 'done', ZFORGE_GITHUB_VOICE_TOKEN: TOKEN }, { preBranch: true, wf: wfApp, yaml });
    expect(s.run('run', {}, (x) => noNet(x).replace('UNSET_FOR_TESTS=', 'echo "NAMES:$(net_agent_names)" >> "$LOG"\nUNSET_FOR_TESTS=')), s.out()).toBe(0);
    const names = /^NAMES:(.*)$/m.exec(logOf(s))![1]!.split(',');
    expect(names).toContain('GH_TOKEN');
    expect(names).not.toContain('ZFORGE_GITHUB_VOICE_TOKEN');
    expect(names).not.toContain('ZFORGE_VOICE');
  });
  it('a run without the token, or with the key of an App of another name, says so once and goes on', () => {
    const none = run('voice-none', 'done', { ZFORGE_GITHUB_VOICE_TOKEN: '', ZFORGE_VOICE_SLUG: '' });
    const out = (s: Scn): string => readFileSync(`${s.dir}/resolve.out`, 'utf8');
    expect(out(none).match(/::warning::/g)).toHaveLength(1);
    expect(out(none)).toContain('zforge got no token of its GitHub App zforge-acme');
    const renamed = run('voice-slug', 'done', { ZFORGE_VOICE_SLUG: 'renamed-app' });
    expect(out(renamed)).toContain('the key is of the GitHub App renamed-app, but zforge.yaml names zforge-acme');
    expect(out(run('voice-fine', 'done'))).not.toContain('::warning::');
  });
});

const plain = (o: Obj): Obj => ({ ...o, network: { mode: 'report' }, github: { app: APP } });
const wfPlain = parse(renderWorkflow(zforgeConfigSchema.parse(plain(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj)), getAdapter('claude-code'))) as Obj;

/** A gh in front of the stub: one line per write with the token it had; `FAIL_APP`: the App's token is refused. */
function watched(s: Scn): Scn {
  const gh = `${s.dir}/bin/gh`;
  renameSync(gh, `${gh}.real`);
  writeFileSync(gh, `#!/bin/bash
who=job; [ "$GH_TOKEN" != '${TOKEN}' ] || who=app
in=""; prev=""; for a in "$@"; do case "$prev" in --input | --body-file) in="$(tr '\\n' ' ' < "$a")" ;; --body) in="$(printf '%s' "$a" | tr '\\n' ' ')" ;; esac; prev="$a"; done
case "$*" in
  "api -X "* | "pr comment"* | "issue comment"* | "pr create"*)
    echo "WRITE $who | $1 $2 $3 $4 | $in" >> "$LOG"
    if [ "$who" = app ] && [ -n "\${UNCLEAR_APP:-}" ]; then touch "$RUNNER_TEMP/unclear"; echo '{"status":"502"}'; exit 1; fi
    if [ -n "\${LOST_PR:-}" ] && [ "$1 $2" = "pr create" ]; then
      if [ "$who" = app ]; then "${gh}.real" "$@"; else echo 'a pull request for branch "zforge/issue-1" into branch "main" already exists' >&2; fi
      exit 1
    fi
    if [ "$who" = app ] && [ -n "\${HANG_APP:-}" ]; then exec sleep 60; fi
    if [ "$who" = app ] && [ -n "\${FAIL_APP:-}" ]; then echo '{"status":"403"}'; exit 1; fi ;;
esac
case "$*" in
  "api -X "*) echo '{"id":7}'; exit 0 ;;
  "api repos/"*/comments*) [ ! -e "$RUNNER_TEMP/unclear" ] || exit 1 ;;
  "pr list"*) [ -z "\${LOST_PR:-}" ] || [[ "$*" == *--limit* ]] || exit 1 ;;
esac
exec "${gh}.real" "$@"
`);
  chmodSync(gh, 0o755);
  return s;
}
interface Write { who: string; call: string; body: string }
const writes = (s: Scn): Write[] => [...logOf(s).matchAll(/^WRITE (\w+) \| (.*?) \| (.*)$/gm)].map((m) => ({ who: m[1]!, call: m[2]!.trim(), body: m[3]! }));

function post(name: string, agent: string, env: NodeJS.ProcessEnv = {}, opts: { preBranch?: boolean; mutate?: (x: string) => string; branch?: string } = {}): Scn {
  const s = watched(scenario(name, 'real', agent, { ZFORGE_GITHUB_VOICE_TOKEN: TOKEN, ZFORGE_VOICE_SLUG: APP.slug, ZFORGE_GITHUB_APP_BOT_ID: '4242', ...env }, { preBranch: opts.preBranch ?? false, wf: wfPlain, yaml: (f) => stringify(plain(parse(f) as Obj)) }));
  if (opts.branch !== undefined) sh(s.work, `git switch -q -c zforge/issue-1 && ${opts.branch} && git add -A && git commit -qm by-the-agent && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1`);
  s.run('run', {}, (x) => (opts.mutate ?? ((y) => y))(noNet(x)));
  return s;
}
const SAY = "echo 'all done' > zforge-work/say.md; ";
const summary = (s: Scn): Write[] => writes(s).filter((w) => w.body.includes('Agent summary'));
const opened = (s: Scn): Write[] => writes(s).filter((w) => w.call.startsWith('pr create'));
const before = (code: string) => (x: string): string => {
  expect(x).toContain('UNSET_FOR_TESTS=');
  return x.replace('UNSET_FOR_TESTS=', () => `${code}\nUNSET_FOR_TESTS=`);
};

describe('who posts from the harness step', { timeout: 120_000 }, () => {
  it("the agent's summary is the App's, with its own hidden id", () => {
    const s = post('app-say', SAY + WRITE_SPEC, { STUB_PR: '42' });
    expect(summary(s), s.out()).toEqual([expect.objectContaining({ who: 'app', call: 'api -X POST repos/o/r/issues/42/comments' })]);
    expect(summary(s)[0]!.body).toMatch(/zforge:post [0-9a-f]{32}/);
  });
  it("is the workflow's when the App is refused", () => {
    const s = post('app-say-refused', SAY + WRITE_SPEC, { STUB_PR: '42', FAIL_APP: '1' });
    expect(summary(s).map((w) => w.who), s.out()).toEqual(['app', 'job']);
  });
  it("a failed run's reason is the App's, on the pull request and on the issue", () => {
    const on = post('app-why', 'exit 1', { STUB_PR: '42' });
    expect(writes(on).filter((w) => w.body.includes('run failed')), on.out()).toEqual([expect.objectContaining({ who: 'app' })]);
    const issue = post('app-why-issue', 'exit 1');
    const [w] = writes(issue).filter((x) => x.body.includes('run failed'));
    expect(w, issue.out()).toMatchObject({ who: 'app', call: 'api -X POST repos/o/r/issues/1/comments' });
    expect(w!.body).toContain('zforge:stopped');
  });
  it('the pull request is opened by the App while the branch holds evidence only', () => {
    const s = post('app-open', WRITE_SPEC);
    expect(opened(s).map((w) => w.who), s.out()).toEqual(['app']);
  });
  it('and by the workflow once the branch holds code, or when the App is refused', () => {
    const code = post('app-open-code', WRITE_SPEC, {}, { preBranch: true });
    expect(opened(code).map((w) => w.who), code.out()).toEqual(['job']);
    const refused = post('app-open-refused', WRITE_SPEC, { FAIL_APP: '1' });
    expect(opened(refused).map((w) => w.who), refused.out()).toEqual(['app', 'job']);
  });
  const stray: [string, string][] = [
    ['a file of another name in the folder of the change', 'mkdir -p zforge-evidence/issue-1 && echo x > zforge-evidence/issue-1/evil.test.js'],
    ['a file in another evidence folder', 'mkdir -p zforge-evidence/x && echo x > zforge-evidence/x/deep.test.js'],
    ["a record's name in another change's folder", 'mkdir -p zforge-evidence/issue-2 && echo x > zforge-evidence/issue-2/spec.md'],
    ["a link with a record's name", 'mkdir -p zforge-evidence/issue-1 && ln -s ../../README.md zforge-evidence/issue-1/review-e2e.md'],
  ];
  it.each(stray)('is never opened by the App when the branch holds %s', (what, make) => {
    const s = post(`app-stray-${stray.findIndex(([w]) => w === what)}`, WRITE_SPEC, {}, { branch: make });
    expect(opened(s).map((w) => w.who), s.out()).toEqual(['job']);
  });
  it('is opened by the App when the branch holds only records of the change', () => {
    const s = post('app-records', WRITE_SPEC, {}, { branch: 'mkdir -p zforge-evidence/issue-1 && echo x > zforge-evidence/issue-1/review-e2e.md' });
    expect(opened(s).map((w) => w.who), s.out()).toEqual(['app']);
  });
  it('a pull request the App does not answer is opened by the workflow after the limit', () => {
    const s = post('app-open-hang', WRITE_SPEC, { HANG_APP: '1' }, {
      mutate: (x) => {
        expect(x).toContain('timeout -k 5 60 "$ZFORGE_GH" pr create');
        return x.replaceAll('timeout -k 5 60 "$ZFORGE_GH"', 'timeout -k 5 2 "$ZFORGE_GH"');
      },
    });
    expect(opened(s).map((w) => w.who), s.out()).toEqual(['app', 'job']);
  });
  it("a tool that changed stops the App's attempt only: the failure is still said, once", () => {
    const s = post('app-why-tool', 'exit 1', { STUB_PR: '42' }, {
      mutate: before(`ZFORGE_TOOL_SUMS="$(printf '%s' "$ZFORGE_TOOL_SUMS" | cut -d' ' -f1,2) 0"; DIRTY_NODE=1; exit 1`),
    });
    expect(writes(s).filter((w) => w.body.includes('run failed')).map((w) => w.who), s.out()).toEqual(['job']);
  });
  it("after an unclear answer of the App nothing is posted again, but the failed run's comment is", () => {
    const said = post('app-unclear', 'exit 1', { STUB_PR: '42', UNCLEAR_APP: '1' }, {
      mutate: before('post_why "plain words"; issue_say 1 "issue words"'),
    });
    const of = (t: string): string[] => writes(said).filter((w) => w.body.includes(t)).map((w) => w.who);
    expect(of('plain words'), said.out()).toEqual(['app']);
    expect(of('issue words')).toEqual(['app']);
    expect(said.out()).toContain('::warning::the zforge App may have posted this comment');
    expect(of('run failed')).toEqual(['app', 'job']);
  });
  it('a branch that moved after it was checked is opened by the workflow', () => {
    const s = post('app-open-moved', WRITE_SPEC, {}, {
      mutate: before(`eval "job_$(declare -f own_sha)"; eval "job_$(declare -f evidence_only)"
evidence_only() { job_evidence_only && touch "$RUNNER_TEMP/moved"; }
own_sha() { if [ -e "$RUNNER_TEMP/moved" ]; then rm "$RUNNER_TEMP/moved"; echo 0000000000000000000000000000000000000000; else job_own_sha; fi; }`),
    });
    expect(opened(s).map((w) => w.who), s.out()).toEqual(['job']);
  });
  it('a lost answer and a list that fails: "already exists" of the workflow counts as opened', () => {
    const s = post('app-open-lost', WRITE_SPEC, { LOST_PR: '1' });
    expect(opened(s).map((w) => w.who), s.out()).toEqual(['app', 'job']);
    expect(s.out()).not.toContain('run failed');
    expect(writes(s).filter((w) => w.body.includes('run failed')), s.out()).toEqual([]);
  });
  it('after 55 minutes everything is the workflow\'s', () => {
    const s = post('app-late', SAY + WRITE_SPEC, {}, { mutate: (x) => `export ZFORGE_VOICE_AT=1\n${x}` });
    const all = writes(s);
    expect(all.length, s.out()).toBeGreaterThan(1);
    expect(all.filter((w) => w.who === 'app')).toEqual([]);
  });
  it("records that a gate reads are always the workflow's", () => {
    const s = post('app-gates', 'exit 1', { STUB_PR: '42' }, {
      mutate: before('post_why "$(printf \'<!-- zforge:revoke-approvals -->\\nby hand\')"; post_why "<!-- zforge:stamped spec=none plan=none ticket=none -->"; post_why "plain words"'),
    });
    const of = (t: string): string[] => writes(s).filter((w) => w.body.includes(t)).map((w) => w.who);
    expect(of('zforge:revoke-approvals'), s.out()).toEqual(['job']);
    expect(of('zforge:stamped')).toEqual(['job']);
    expect(of('plain words')).toEqual(['app']);
  });
  it("a revocation of the exit path (the rewind failed) is the workflow's", () => {
    const s = post('app-revoke', 'cat "$FIXTURE"', {}, {
      mutate: (x) => {
        const viol = '  if [ "$viol" -eq 0 ]; then\n    return $soft';
        const rw = '  if rewind; then\n    if [ -z "$REWIND_DROPPED" ]; then';
        expect(x).toContain(viol);
        expect(x).toContain(rw);
        return x.replace(viol, `  viol=1\n${viol}`).replace(rw, '  if false; then\n    if [ -z "$REWIND_DROPPED" ]; then');
      },
    });
    const revoked = writes(s).filter((w) => w.body.includes('zforge:revoke-approvals'));
    expect(revoked.length, s.out()).toBeGreaterThan(0);
    expect(revoked.map((w) => w.who)).toEqual(revoked.map(() => 'job'));
  });
  it("the config and resolve comments after the token exists are the App's", () => {
    const s = post('app-guard', 'cat "$FIXTURE"', { PERM: 'read' });
    const [w] = writes(s).filter((x) => x.body.includes('do not have write access'));
    expect(w, readFileSync(`${s.dir}/resolve.out`, 'utf8')).toMatchObject({ who: 'app', call: 'api -X POST repos/o/r/issues/1/comments' });
  });
});

describe('which branches the App may open a pull request of', () => {
  const script = (wfPlain['jobs']['run']['steps'] as Obj[]).map((x) => String(x['run'] ?? '')).join('\n');
  const fn = /^evidence_only\(\) \{\n[\s\S]*?\n\}\n/m.exec(script)![0];
  const names = /^RECORD_NAMES='[^']*'$/m.exec(PRELUDE_CORE)![0];
  const dir = 'zforge-evidence/issue-1';

  /** evidence_only's answer for a branch that `make` changed. */
  function answer(make: string, base = '', then = ''): string {
    const repo = mkdtempSync(join(tmpdir(), 'zforge-only-'));
    try {
      mkdirSync(join(repo, 'rt'));
      const code = `set -euo pipefail
git init -q -b main . && git config user.email a@b && git config user.name a && echo rt > .gitignore && echo r > README.md && mkdir -p ${dir}
${base}
git add -A && git commit -qm base && BASE_SHA="$(git rev-parse HEAD)"
git switch -qc change && mkdir -p ${dir} && ${make}
git add -A && git commit -qm change && RTIP="$(git rev-parse HEAD)"
ID=issue-1 RUNNER_TEMP="$PWD/rt"
${then}
fetch_tip() { :; }
base_full() { :; }
fgit() { git "$@"; }
${names}
${fn}
if evidence_only; then echo yes; else echo no; fi`;
      return execFileSync('bash', ['-c', code], { cwd: repo, encoding: 'utf8' }).trim();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  it('records of the change, as regular files', () => {
    expect(answer(`echo s > ${dir}/spec.md && echo p > ${dir}/review-e2e-2.png`)).toBe('yes');
  });
  it.each([
    ['code', 'echo x > code.js'],
    ['another name', `echo x > ${dir}/evil.test.js`],
    ['a folder below', `mkdir ${dir}/spec.md && echo x > ${dir}/spec.md/a`],
    ['another change', 'mkdir -p zforge-evidence/x && echo x > zforge-evidence/x/spec.md'],
    ["a link with a record's name", `ln -s ../../README.md ${dir}/spec.md`],
    ["an executable with a record's name", `echo x > ${dir}/spec.md && chmod +x ${dir}/spec.md`],
    ['a name with a line break', `echo x > "${dir}/spec.md"$'\\n'"x"`],
  ])('not %s', (_what, make) => {
    expect(answer(make)).toBe('no');
  });
  it('not a removed file', () => {
    expect(answer('git rm -q README.md')).toBe('no');
  });
  it('not when git cannot tell', () => {
    expect(answer(`echo s > ${dir}/spec.md`, '', 'BASE_SHA=0000000000000000000000000000000000000000')).toBe('no');
  });
});

describe('who the commits are by', { timeout: 120_000 }, () => {
  it("zforge's own have the App as author and zforge-bot as committer; the agent's keep their committer", () => {
    const agent = 'echo "AGENT:$(git var GIT_AUTHOR_IDENT | sed "s/>.*/>/") | $(git var GIT_COMMITTER_IDENT | sed "s/>.*/>/")" >> "$LOG"; ' + WRITE_SPEC;
    const s = post('app-author', agent);
    const app = 'zforge-acme[bot] <4242+zforge-acme[bot]@users.noreply.github.com>';
    expect(/^AGENT:(.*)$/m.exec(logOf(s))?.[1], s.out()).toBe(`${app} | github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>`);
    const made = sh(s.work, `git --git-dir="${s.origin}" log --format='%an <%ae> | %cn <%ce>' main..zforge/issue-1`).split('\n');
    expect(made.length).toBeGreaterThan(0);
    for (const line of made) expect(line).toBe(`${app} | zforge-bot <zforge-bot@zforge.invalid>`);
  });
});

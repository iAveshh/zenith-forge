// What the merge line's pipeline tests (test/workflow-exec-pipeline-line-*.test.ts) share: several changes in one stand-in GitHub.
import { readFileSync, writeFileSync } from 'node:fs';
import { expect } from 'vitest';
import { pipeline, sh, type Obj, type Pipe } from './workflow-exec-pipeline.js';

export const prOf = (n: number): number => (n === 1 ? 5 : n + 10);
export const branchOf = (n: number): string => `zforge/issue-${n}`;
export const stateOf = (p: Pipe, n: number): string => (n === 1 ? p.state : `${p.state}.issue-${n}`);
export const read = (p: Pipe, n: number): Obj => JSON.parse(readFileSync(stateOf(p, n), 'utf8')) as Obj;
export const write = (p: Pipe, n: number, f: (s: Obj) => void): void => {
  const s = read(p, n);
  f(s);
  writeFileSync(stateOf(p, n), JSON.stringify(s, null, 1));
};
/** GitHub's times are whole seconds: a push and a comment of the same second cannot be told apart. */
export const tick = (): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
export const git = (p: Pipe, args: string): string => sh(p.dir, `git --git-dir="${p.origin}" ${args}`);
export const main = (p: Pipe): string => git(p, 'rev-parse refs/heads/main');
export const tipOfBranch = (p: Pipe, n: number): string => git(p, `rev-parse refs/heads/${branchOf(n)}`);
export const onMain = (p: Pipe, path: string): boolean => git(p, `ls-tree --name-only main -- ${path}`) !== '';
export const agentRuns = (p: Pipe): number => readFileSync(p.log, 'utf8').split('\n').filter((l) => l.startsWith('claude stage=')).length;
export const bodies = (p: Pipe, n: number, marker: string): string[] => (read(p, n).comments as string[]).filter((c) => c.includes(marker));
export type Dispatch = { change: string; turn: string; verified?: string };
export const dispatched = (p: Pipe): Dispatch[] => (read(p, 1).dispatched ?? []) as Dispatch[];
export const verifyRuns = (p: Pipe): number => readFileSync(p.log, 'utf8').split('\n').filter((l) => l === 'claude stage=verify').length;

export const approve = (p: Pipe, n: number, gate: 'spec' | 'plan'): void => {
  const newest = Number(git(p, 'log --all --format=%ct | sort -n | tail -1') || '0') * 1000;
  const at = new Date(Math.floor(Math.max(Date.now(), newest) / 1000) * 1000 + 1000).toISOString().replace('.000Z', 'Z');
  write(p, n, (s) => { s.events.push({ id: s.events.length + 1, event: 'labeled', label: { name: `zforge:${gate}-approved` }, actor: { login: 'alice' }, created_at: at }); });
};

export const ok = <T extends { rc: number; out: string }>(j: T): T => {
  expect(j.rc, j.out).toBe(0);
  return j;
};

/**
 * Builds change `n` (adds src/<file>, or <file> when it names a folder) to a verified and deployed one; with `deploy:
 * false` it stops before the deploy job.
 */
export function finish(p: Pipe, n: number, file: string, o: { high?: boolean; content?: string; path?: string; deploy?: false; env?: NodeJS.ProcessEnv } = {}): void {
  if (n !== 1) writeFileSync(stateOf(p, n), JSON.stringify({ ...read(p, 1), pr: null, merged: false, prLabels: [], issueLabels: [], events: [], comments: [], commentLog: [], reviews: [], requested: [], issueComments: [], dispatched: [] }));
  if (o.high === true) write(p, n, (s) => { s.issueLabels = ['risk:high']; });
  const env = { AGENT_FILE: o.path ?? (file.includes('/') ? file : `src/${file}`), ...(o.content === undefined ? {} : { AGENT_CONTENT: o.content }), ...o.env };
  const labeled = { EVENT_NAME: 'pull_request', PR_NUMBER: String(prOf(n)), PR_HEAD_REF: branchOf(n) };
  ok(p.job('run', { EVENT_NAME: 'issues', ISSUE_NUMBER: String(n), SENDER_LOGIN: 'alice' }, env));
  approve(p, n, 'spec');
  ok(p.job('run', labeled, env));
  approve(p, n, 'plan');
  let built = ok(p.job('run', labeled, env));
  if (o.high === true) {
    // A high-risk change waits for a review of the verified code before it deploys.
    expect(built.out).toContain('stage await-review');
    write(p, n, (s) => { s.reviews.push({ author: { login: 'rev1' }, state: 'APPROVED', submittedAt: new Date().toISOString(), commit_id: git(p, `rev-parse refs/heads/${branchOf(n)}`) }); });
    built = ok(p.job('run', labeled, env));
  }
  expect(built.stage, built.out).toBe('deploy');
  // Without a merge request on the change, a run causes no further job.
  expect(p.runOut['line'], built.out).toBe('');
  if (o.deploy !== false) ok(p.job('deploy', labeled, env));
}

let commentId = 1000;
export const newCommentId = (): number => commentId++;
/** A person's comment on change `n`'s pull request and the run it starts, with the job `line` when GitHub would run it. */
export function say(p: Pipe, n: number, body: string): number {
  tick();
  const id = newCommentId();
  const at = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  write(p, n, (s) => { (s.commentLog = s.commentLog || []).push({ id, body, user: { login: 'alice', type: 'User' }, created_at: at, updated_at: at }); });
  tick();
  return id;
}
export function command(p: Pipe, n: number, body: string, o: { mutate?: (run: string) => string; between?: () => void } = {}): { run: ReturnType<Pipe['job']>; line: string } {
  const event = { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: String(prOf(n)), COMMENT_ID: String(say(p, n, body)) };
  const run = p.job('run', event, {}, o.mutate);
  o.between?.();
  const line = p.runOut['line'] === '' ? '' : ok(p.job('line', event)).out;
  return { run, line };
}

/** The dispatched run of the newest turn, and its job `line`. */
export function turn(p: Pipe, extra: NodeJS.ProcessEnv = {}, d = dispatched(p).at(-1)!): { run: ReturnType<Pipe['job']>; line: string; change: string } {
  const event = { EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: d.change, INPUT_TURN: d.turn, INPUT_VERIFIED: d.verified ?? '' };
  const run = p.job('run', event, { AGENT_FILE: 'src/unused.js', ...extra });
  return { run, line: ok(p.job('line', event)).out, change: d.change };
}

export const lineState = (p: Pipe): Obj => JSON.parse(git(p, 'cat-file blob refs/zforge/line:line.json')) as Obj;

/** Two changes that add the same file differently; the first is merged, the second has its turn. */
export function conflicting(name: string, contents: [string, string] = ['// one', '// two']): Pipe {
  const p = pipeline(name);
  finish(p, 1, 'page.js', { content: contents[0] });
  finish(p, 2, 'page.js', { content: contents[1] });
  ok(command(p, 1, '/zforge merge').run);
  command(p, 2, '/zforge merge');
  expect(dispatched(p).map((d) => d.change)).toEqual(['issue-2']);
  return p;
}

export const tipOf = (p: Pipe, n: number): string => git(p, `rev-parse refs/heads/${branchOf(n)}`);

export const costStages = (p: Pipe, n: number): string[] => (JSON.parse(git(p, `show ${branchOf(n)}:zforge-evidence/issue-${n}/cost.json`)) as { runs: { stage: string }[] }).runs.map((r) => r.stage);

export const resolveRuns = (p: Pipe): number => readFileSync(p.log, 'utf8').split('\n').filter((l) => l === 'claude stage=resolve').length;

export const limitComments = (p: Pipe, n: number): string[] => bodies(p, n, '<!-- zforge:usage-limit ');

export const clone = (p: Pipe, n: number, dir: string): string => `git clone -q -b ${branchOf(n)} "${p.origin}" ${dir} && cd ${dir} && git config user.email b@b && git config user.name bot`;

/** What a run leaves that dies right after the builder pushed: the marked merge as zforge writes it (markers labelled with the commit ids). */
export const LEFT = 'git fetch -q origin && A="$(git rev-parse HEAD)" && B="$(git rev-parse origin/main)" && T="$(git merge-tree --write-tree "$A" "$B" | head -n 1)" && git reset -q --hard "$(git commit-tree "$T" -p "$A" -p "$B" -m "zforge: merge with conflicts: zforge/issue-$N")" && git push -q origin HEAD';

export const leave = (p: Pipe, n: number, before = 'true'): void => void sh(p.dir, `${clone(p, n, 'left')} && ${before} && N=${n} && ${LEFT}`);

/** A person's commit straight on main that writes `file`. */
export const onMainNow = (p: Pipe, file: string, text: string): void => void sh(p.dir, `rm -rf direct && git clone -q -b main "${p.origin}" direct && cd direct && git config user.email h@h && git config user.name human && mkdir -p "$(dirname ${file})" && echo '${text}' > ${file} && git add ${file} && git commit -qm direct && PUSHER=alice git push -q origin HEAD`);

export const AFTER_VERDICT = '[ "$verdict" != ok ] || return 0';

export const patch = (from: string, to: (from: string) => string) => (run: string): string => {
  expect(run).toContain(from);
  return run.replace(from, () => to(from));
};

export function turnWith(p: Pipe, mutate: (run: string) => string, extra: NodeJS.ProcessEnv): { run: ReturnType<Pipe['job']>; line: string } {
  const d = dispatched(p).at(-1)!;
  const event = { EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: d.change, INPUT_TURN: d.turn };
  const run = p.job('run', event, { AGENT_FILE: 'src/unused.js', ...extra }, mutate);
  return { run, line: ok(p.job('line', event)).out };
}

/** Change 2 has its turn; the run verifies and runs out of time before the AI review: the restart job starts the next. */
export function restarting(name: string): { p: Pipe; d: Dispatch; event: NodeJS.ProcessEnv; verified: number } {
  const p = pipeline(name, { aiReview: true });
  finish(p, 1, 'one.js');
  finish(p, 2, 'two.js');
  ok(command(p, 1, '/zforge merge').run);
  command(p, 2, '/zforge merge');
  const d = dispatched(p).at(-1)!;
  const event = { EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: d.change, INPUT_TURN: d.turn };
  const before = verifyRuns(p);
  const handed = ok(p.job('run', event, {}, (run) => run.replace('AI_TIME_BUDGET=1800', 'AI_TIME_BUDGET=0')));
  expect(p.runOut['ai_stage'], handed.out).toBe('ai-review');
  expect(p.runOut['line']).toBe('turn');
  expect(verifyRuns(p)).toBe(before + 1);
  ok(p.job('restart', event));
  expect(p.restarted).toBe('yes');
  expect(dispatched(p)).toHaveLength(2);
  ok(p.job('line', event));
  expect((lineState(p).turn as Obj).token).toBe(d.turn);
  return { p, d: dispatched(p).at(-1)!, event, verified: before + 1 };
}

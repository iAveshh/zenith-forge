import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lineStepCmd } from '../src/cli/line.js';
import { bareGit, type RunGit } from '../src/git/branch-update.js';
import type { IssueComment } from '../src/github/client.js';
import { signed } from '../src/github/signature.js';
import { byHand, untested, type Closed } from '../src/line/by-hand.js';
import { codeSig } from '../src/local/trusted-facts.js';

const BOT = 'github-actions[bot]';
let dir: string;
let origin: string;
let work: string;
let git: RunGit;
let clock: number;

const env = (): NodeJS.ProcessEnv => {
  // Each commit its own second, as commits of a real change have.
  const at = `${clock += 1} +0000`;
  return { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at };
};
const run = (args: string[], cwd = work): string => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

function commit(files: Record<string, string>, message: string): string {
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(work, p)), { recursive: true });
    writeFileSync(join(work, p), t);
  }
  run(['add', '-A']);
  run(['commit', '-q', '--allow-empty', '-m', message]);
  return run(['rev-parse', 'HEAD']);
}

/** The record that the code of HEAD is verified, as zforge commits it. */
async function verify(): Promise<string> {
  const sig = await codeSig(async (a) => execFileSync('git', a, { cwd: work, env: env(), encoding: 'utf8' }), run(['rev-parse', 'HEAD']), 'issue-1');
  return commit({}, `zforge: verify for issue-1\n\nZforge-Verified-Code: ${sig}`);
}

function moveMain(files: Record<string, string>, message = 'other work'): string {
  run(['switch', '-q', 'main']);
  const c = commit(files, message);
  run(['push', '-q', 'origin', 'main']);
  return c;
}

/** The change's branch with two commits of code; verified unless `verified` is false. */
async function change(verified = true): Promise<void> {
  run(['switch', '-q', '-c', 'zforge/issue-1', 'main']);
  commit({ 'src/one.js': '1\n' }, 'add one');
  commit({ 'src/two.js': '2\n' }, 'add two');
  if (verified) await verify();
  run(['push', '-q', 'origin', 'zforge/issue-1']);
}

type Method = 'merge' | 'squash' | 'rebase';
/** A person merges the branch by hand, and GitHub deletes the branch. */
function mergeByHand(method: Method): { head: string; merge: string } {
  const head = run(['rev-parse', 'zforge/issue-1']);
  run(['switch', '-q', 'main']);
  if (method === 'merge') run(['merge', '-q', '--no-ff', '-m', 'Merge pull request #5', head]);
  else if (method === 'squash') {
    run(['merge', '-q', '--squash', head]);
    run(['commit', '-q', '-m', 'add a feature (#5)']);
  } else {
    run(['switch', '-q', '-c', 'rebasing', head]);
    // As GitHub: commits with no change are left out.
    run(['rebase', '-q', '--no-keep-empty', 'main']);
    run(['switch', '-q', 'main']);
    run(['merge', '-q', '--ff-only', 'rebasing']);
    run(['branch', '-q', '-D', 'rebasing']);
  }
  const merge = run(['rev-parse', 'HEAD']);
  run(['push', '-q', 'origin', 'main']);
  run(['push', '-q', 'origin', '--delete', 'zforge/issue-1']);
  return { head, merge };
}

const comments: IssueComment[] = [];
let readFails = false;
let postFails = false;
const gh = {
  async issueComments(): Promise<IssueComment[]> {
    if (readFails) throw new Error('502');
    return [...comments];
  },
  async comment(_pr: number, body: string): Promise<void> {
    if (postFails) throw new Error('403');
    say(BOT, signed(body));
  },
};
function say(login: string, body: string): void {
  comments.push({ id: comments.length + 1, login, at: '2026-12-30T00:00:00Z', updatedAt: '2026-12-30T00:00:00Z', body });
}
const closed = (at: { head: string; merge: string }, o: Partial<Closed> = {}): Closed => ({ pr: 5, change: 'issue-1', merged: true, ...at, ...o });
const tell = (c: Closed, defaultBranch = 'main'): Promise<string> => byHand({ gh, git, sleep: async () => {} }, { closed: c, defaultBranch });
const mine = (): string[] => comments.filter((c) => c.body.startsWith('<!-- zforge:line-by-hand ')).map((c) => c.body);
const s = (sha: string): string => sha.slice(0, 12);

beforeEach(() => {
  clock = 1_800_000_000;
  comments.length = 0;
  readFails = false;
  postFails = false;
  dir = mkdtempSync(join(tmpdir(), 'zforge-by-hand-'));
  origin = join(dir, 'origin.git');
  work = join(dir, 'work');
  run(['init', '-q', '--bare', '-b', 'main', origin], dir);
  run(['clone', '-q', origin, work], dir);
  run(['switch', '-q', '-c', 'main']);
  commit({ 'README.md': 'a\n' }, 'start');
  run(['push', '-q', 'origin', 'main']);
  const line = join(dir, 'line.git');
  run(['init', '-q', '--bare', line], dir);
  run([`--git-dir=${line}`, 'remote', 'add', 'origin', origin], dir);
  git = bareGit(line);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe.each(['merge', 'squash', 'rebase'] as const)('a merge by hand by %s', (method) => {
  it('names the commits of main that the change was not tested with, oldest first', async () => {
    await change();
    const one = moveMain({ 'src/other.js': 'o\n' });
    moveMain({ 'zforge-evidence/issue-9/spec.md': 'x\n' }, 'only evidence');
    const two = moveMain({ 'src/more.js': 'm\n' });
    const at = mergeByHand(method);

    await tell(closed(at));

    expect(mine()).toHaveLength(1);
    const body = mine()[0]!;
    expect(body.split('\n')[0]).toBe(`<!-- zforge:line-by-hand ${at.merge} -->`);
    expect(body).toContain('**This change was merged without a test together with the newest main.**');
    expect(body).toContain('**Your turn: run the tests of main now.**');
    expect(body).toContain(`It was not tested with these commits of main: ${s(one)}, ${s(two)}.`);
    expect(body).toContain('`/zforge merge` would have tested them together before the merge.');
    const found = await untested(git, { head: at.head, merge: at.merge });
    expect(found).toEqual({ base: two, commits: [one, two] });
  }, 60_000);

  it('says nothing when main had not moved', async () => {
    await change();
    const at = mergeByHand(method);
    expect(await tell(closed(at))).toContain('nothing to say');
    expect(comments).toEqual([]);
  }, 60_000);

  it('says nothing when only evidence had moved', async () => {
    await change();
    moveMain({ 'zforge-evidence/issue-9/spec.md': 'x\n' }, 'only evidence');
    const at = mergeByHand(method);
    expect(await tell(closed(at))).toContain('nothing to say');
    expect(comments).toEqual([]);
  }, 60_000);
});

describe('a rebase merge', () => {
  it('finds main before it, also with a merge of main in the branch and with commits that were dropped', async () => {
    await change(false);
    const early = moveMain({ 'src/early.js': 'e\n' });
    run(['switch', '-q', 'zforge/issue-1']);
    run(['merge', '-q', '--no-ff', '-m', 'zforge: update zforge/issue-1 from main', early]);
    commit({ 'src/three.js': '3\n' }, 'add three');
    commit({ 'src/late.js': 'l\n' }, 'the same change as on main');
    await verify();
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    const late = moveMain({ 'src/late.js': 'l\n' }, 'late');
    const at = mergeByHand('rebase');

    await tell(closed(at));
    expect(await untested(git, { head: at.head, merge: at.merge })).toEqual({ base: late, commits: [late] });
    expect(mine()).toHaveLength(1);
    expect(mine()[0]).toContain(`these commits of main: ${s(late)}.`);
  }, 60_000);

  it('finds main before it also when the replayed commits are not in the order of --topo-order', async () => {
    run(['switch', '-q', '-c', 'zforge/issue-1', 'main']);
    const a = commit({ 'src/a.js': 'a\n' }, 'add a');
    run(['switch', '-q', '-c', 'side']);
    const s1 = commit({ 'src/s1.js': '1\n' }, 'add s1');
    run(['switch', '-q', 'zforge/issue-1']);
    const b = commit({ 'src/b.js': 'b\n' }, 'add b');
    run(['switch', '-q', 'side']);
    const s2 = commit({ 'src/s2.js': '2\n' }, 'add s2');
    run(['switch', '-q', 'zforge/issue-1']);
    run(['merge', '-q', '--no-ff', '-m', 'merge side', 'side']);
    const head = await verify();
    const main = moveMain({ 'src/other.js': 'o\n' });
    // Replayed by date, one line after the other; --topo-order gives one side line as a whole.
    run(['cherry-pick', a, s1, b, s2]);
    const merge = run(['rev-parse', 'HEAD']);
    run(['push', '-q', 'origin', 'main', `${head}:refs/pull/5/head`]);

    expect(await untested(git, { head, merge })).toEqual({ base: main, commits: [main] });
  }, 60_000);

  it('does not take a commit of main with the same subject for one of the change', async () => {
    await change(false);
    // The change's own commit of this subject is dropped by the rebase: main has it already, from another time.
    commit({ 'src/late.js': 'l\n' }, 'late');
    await verify();
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    const same = moveMain({ 'src/late.js': 'l\n' }, 'late');
    const at = mergeByHand('rebase');
    expect(await untested(git, { head: at.head, merge: at.merge })).toEqual({ base: same, commits: [same] });
  }, 60_000);

  it('does not take an older commit of main that looks like one of the change for its own', async () => {
    await change(false);
    const late = commit({ 'src/late.js': 'l\n' }, 'late');
    await verify();
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    // Picked to main and amended: the same author, date and subject. The rebase then drops the change's own.
    run(['switch', '-q', 'main']);
    run(['cherry-pick', late]);
    writeFileSync(join(work, 'src/extra.js'), 'x\n');
    run(['add', '-A']);
    run(['commit', '-q', '--amend', '--no-edit']);
    const picked = run(['rev-parse', 'HEAD']);
    run(['push', '-q', 'origin', 'main']);
    clock += 601;
    const at = mergeByHand('rebase');
    expect(await untested(git, { head: at.head, merge: at.merge })).toEqual({ base: picked, commits: [picked] });
  }, 60_000);
});

describe('a merge commit made the other way round', () => {
  it.each(['the head of the change', 'a commit on top of it'])('finds main before it when its first parent is %s', async (first) => {
    await change();
    const other = moveMain({ 'src/other.js': 'o\n' });
    run(['switch', '-q', 'zforge/issue-1']);
    const head = run(['rev-parse', 'HEAD']);
    if (first === 'a commit on top of it') commit({ 'src/top.js': 't\n' }, 'on top');
    run(['merge', '-q', '--no-ff', '-m', "Merge branch 'main'", 'main']);
    const merge = run(['rev-parse', 'HEAD']);
    run(['push', '-q', 'origin', 'HEAD:main']);
    expect(await untested(git, { head, merge })).toEqual({ base: other, commits: [other] });
    await tell(closed({ head, merge }));
    expect(mine()).toHaveLength(1);
    expect(mine()[0]).toContain(`these commits of main: ${s(other)}.`);
  }, 60_000);
});

describe('what else is said or not', () => {
  const moved = async (verified = true): Promise<{ head: string; merge: string }> => {
    await change(verified);
    moveMain({ 'src/other.js': 'o\n' });
    return mergeByHand('merge');
  };

  it('names 20 commits at most and counts the rest, with the name of the default branch', async () => {
    await change();
    const all = Array.from({ length: 22 }, (_, i) => moveMain({ [`src/m${i}.js`]: 'm\n' }));
    const at = mergeByHand('squash');
    run(['push', '-q', 'origin', 'main:trunk']);
    await tell(closed(at), 'trunk');
    expect(mine()[0]).toContain(`these commits of trunk: ${all.slice(0, 20).map(s).join(', ')} and 2 more.`);
    expect(mine()[0]).toContain('together with the newest trunk.**');
  }, 90_000);

  it('says it once, also when the job is run again', async () => {
    const at = await moved();
    await tell(closed(at));
    expect(await tell(closed(at))).toContain('said before');
    expect(mine()).toHaveLength(1);
  }, 60_000);

  it('a copy of the comment by a person does not count', async () => {
    const at = await moved();
    say('alice', `<!-- zforge:line-by-hand ${at.merge} -->`);
    say('alice', `<!-- zforge:line-merging ${at.head} 7 -->`);
    await tell(closed(at));
    expect(comments).toHaveLength(3);
  }, 60_000);

  it('says nothing about a change that zforge never verified', async () => {
    expect(await tell(closed(await moved(false)))).toContain('nothing to say');
    expect(comments).toEqual([]);
  }, 60_000);

  it('says nothing about a change with a push by a person after the verification', async () => {
    await change();
    commit({ 'src/one.js': 'changed\n' }, 'by hand');
    run(['push', '-q', 'origin', 'zforge/issue-1']);
    moveMain({ 'src/other.js': 'o\n' });
    expect(await tell(closed(mergeByHand('merge')))).toContain('nothing to say');
    expect(comments).toEqual([]);
  }, 60_000);

  it('speaks when a person merged, although zforge had once said it was merging', async () => {
    const at = await moved();
    say(BOT, signed(`<!-- zforge:line-merging ${at.head} 7 -->\n**zforge is merging**`));
    await tell(closed(at));
    expect(mine()).toHaveLength(1);
  }, 60_000);

  it('says nothing after a merge with main unmoved, also with the merging comment there', async () => {
    await change();
    const at = mergeByHand('merge');
    say(BOT, signed(`<!-- zforge:line-merging ${at.head} 7 -->\n**zforge is merging**`));
    expect(await tell(closed(at))).toContain('nothing to say');
    expect(comments).toHaveLength(1);
  }, 60_000);

  it('finds the head under the pull request when git does not fetch a commit by its id', async () => {
    await change();
    moveMain({ 'src/other.js': 'o\n' });
    const head = run(['rev-parse', 'zforge/issue-1']);
    run(['push', '-q', 'origin', `${head}:refs/pull/5/head`]);
    const at = mergeByHand('squash');
    const plain = git;
    git = async (args) => (args.includes('fetch') && /^[0-9a-f]{40}$/.test(args.at(-1)!) ? { stdout: '', code: 128 } : plain(args));
    await tell(closed(at));
    expect(mine()).toHaveLength(1);
  }, 60_000);

  it('says nothing about a pull request that was closed without a merge', async () => {
    const at = await moved();
    expect(await tell(closed(at, { merged: false }))).toContain('nothing to say');
    expect(comments).toEqual([]);
  }, 60_000);

  it('says nothing about a merge into another branch', async () => {
    await change();
    moveMain({ 'src/other.js': 'o\n' });
    run(['push', '-q', 'origin', 'main:release']);
    const head = run(['rev-parse', 'zforge/issue-1']);
    run(['switch', '-q', '-c', 'release', 'main']);
    run(['merge', '-q', '--no-ff', '-m', 'into release', head]);
    const merge = run(['rev-parse', 'HEAD']);
    run(['push', '-q', 'origin', 'release']);
    expect(await tell(closed({ head, merge }))).toContain('nothing to say');
    expect(comments).toEqual([]);
  }, 60_000);

  it('writes nothing and says why when a commit, the comments or the post fails', async () => {
    const at = await moved();
    const gone = 'f'.repeat(40);
    await expect(untested(git, { head: gone, merge: at.merge })).rejects.toThrow();
    expect(await tell(closed({ ...at, head: gone }))).toContain('could not');
    expect(await tell(closed({ ...at, merge: gone }))).toContain('could not');
    readFails = true;
    expect(await tell(closed(at))).toContain('502');
    readFails = false;
    postFails = true;
    expect(await tell(closed(at))).toContain('403');
    expect(comments).toEqual([]);
  }, 90_000);
});

describe('zforge line step for a closed pull request', () => {
  const gh = async (_c: string, args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'comment') {
      say(BOT, args[args.indexOf('--body') + 1]!);
      return { stdout: '', exitCode: 0 };
    }
    if (args[1]?.includes('/comments')) return { stdout: JSON.stringify([comments.map((c) => ({ id: c.id, body: c.body, user: { login: c.login }, created_at: c.at, updated_at: c.updatedAt }))]), exitCode: 0 };
    return { stdout: '', exitCode: 1 };
  };
  const step = async (at: { head: string; merge: string }, base: string): Promise<string> => {
    const out: string[] = [];
    const argv = ['--repo', 'o/r', '--default-branch', 'main', '--git-dir', join(dir, 'line.git'), '--config', 'test/fixtures/zforge.valid.yaml',
      '--closed-merged=true', '--closed-pr=5', '--closed-ref=zforge/issue-1', `--closed-base=${base}`, `--closed-head=${at.head}`, `--closed-merge=${at.merge}`];
    expect(await lineStepCmd(argv, gh, (s) => out.push(s), async () => {})).toBe(0);
    return out.join('');
  };
  const moved = async (): Promise<{ head: string; merge: string }> => {
    await change();
    moveMain({ 'src/other.js': 'o\n' });
    return mergeByHand('merge');
  };

  it('writes nothing about a pull request whose base is not the default branch, and the log says so', async () => {
    const at = await moved();
    expect(await step(at, 'release')).toContain('the closed pull request was not into main; nothing is written about it');
    expect(comments).toEqual([]);
    expect(await step(at, 'main')).toContain('said on the pull request');
    expect(mine()).toHaveLength(1);
  }, 60_000);

  // The stand-in git is a shell script.
  it.skipIf(process.platform === 'win32')('asks again for a fetch that failed once', async () => {
    const at = await moved();
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const failed = join(dir, 'failed');
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'git'), `#!/bin/sh\nfor a; do case "$a" in *:refs/zforge-line/main) [ -e '${failed}' ] || { : > '${failed}'; exit 128; };; esac; done\nexec '${real}' "$@"\n`);
    chmodSync(join(dir, 'bin', 'git'), 0o755);
    const path = process.env['PATH']!;
    process.env['PATH'] = `${join(dir, 'bin')}${delimiter}${path}`;
    try {
      expect(await step(at, 'main')).toContain('said on the pull request');
    } finally {
      process.env['PATH'] = path;
    }
    expect(existsSync(failed)).toBe(true);
    expect(mine()).toHaveLength(1);
  }, 60_000);
});

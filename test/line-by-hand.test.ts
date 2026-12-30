import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
    const found = await untested(git, { head: at.head, merge: at.merge, changeId: 'issue-1' });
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
    expect(await untested(git, { head: at.head, merge: at.merge, changeId: 'issue-1' })).toEqual({ base: late, commits: [late] });
    expect(mine()).toHaveLength(1);
    expect(mine()[0]).toContain(`these commits of main: ${s(late)}.`);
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

  it('says nothing about zforge\'s own merge', async () => {
    const at = await moved();
    say(BOT, signed(`<!-- zforge:line-merging ${at.head} 7 -->\n**zforge is merging**`));
    expect(await tell(closed(at))).toContain('nothing to say');
    expect(comments).toHaveLength(1);
  }, 60_000);

  it('speaks when zforge said it was merging and GitHub then refused, so a person merged', async () => {
    const at = await moved();
    say(BOT, signed(`<!-- zforge:line-merging ${at.head} 7 -->\n**zforge is merging**`));
    say(BOT, signed(`<!-- zforge:line-refused ${at.head} 7 -->\n**not merged**`));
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
    await expect(untested(git, { head: gone, merge: at.merge, changeId: 'issue-1' })).rejects.toThrow();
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

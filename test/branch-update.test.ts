import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  autoOffComment, bareGit, baseLine, markerMerge, mergedChanges, mergedNote, mergedSinceVerified, resolveProblem, unfinishedMerge, unsolved, conflictComment, touchesWorkflows, workflowsComment, measure, mergeCommit, mergeProblem, mergeTreeAvailable, refusedComment, solvable, updatedComment, updateReason, upToDateComment,
} from '../src/git/branch-update.js';
import { PROTECTED_PATHS } from '../src/install/install.js';

let dir: string;
let bare: string;
const env = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' });
const run = (args: string[]): string => execFileSync('git', args, { cwd: dir, env: env(), encoding: 'utf8' }).trim();
function commit(msg: string, files: Record<string, string | null>): string {
  for (const [p, t] of Object.entries(files)) {
    if (t === null) run(['rm', '-q', p]);
    else {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), t);
    }
  }
  run(['add', '-A']);
  run(['commit', '-q', '--allow-empty', '-m', msg]);
  return run(['rev-parse', 'HEAD']);
}
/** The workflow's fresh repository: a bare clone of the work repository. */
const fresh = (): void => {
  rmSync(bare, { recursive: true, force: true });
  execFileSync('git', ['clone', '-q', '--bare', dir, bare], { env: env() });
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bu-'));
  bare = `${dir}-fresh.git`;
  run(['init', '-q', '-b', 'main']);
  commit('base', { 'src/a.ts': 'a\n', 'src/b.ts': 'b\n', 'zforge.yaml': 'x: 1\n' });
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(bare, { recursive: true, force: true });
});

describe('item 8: measure and merge', () => {
  it('git in a fresh repository starts no maintenance of its own: a fetch of the merge line must not race one', async () => {
    fresh();
    const git = bareGit(bare);
    expect((await git(['config', '--get', 'gc.auto'])).stdout.trim()).toBe('0');
    expect((await git(['config', '--get', 'maintenance.auto'])).stdout.trim()).toBe('false');
  });

  it('up to date; behind and clean; the merge commit has both parents, zforge-bot and Zforge-Verified-Code: none', async () => {
    run(['switch', '-q', '-c', 'zforge/issue-1']);
    const tip = commit('change', { 'src/a.ts': 'A\n', 'zforge-evidence/issue-1/spec.md': 's' });
    fresh();
    const git = bareGit(bare, { name: 'zforge-bot', email: 'zforge-bot@zforge.invalid' });
    expect(await mergeTreeAvailable(git)).toBe(true);
    const main0 = run(['rev-parse', 'main']);
    const f0 = await measure(git, tip, main0, PROTECTED_PATHS);
    expect(f0).toMatchObject({ behind: 0, conflicts: [], tree: null, protectedDiffer: false });
    expect(baseLine(f0, 'main')).toBe('Base: up to date with main');
    expect(updateReason(f0, 'build', true)).toBeNull();
    run(['switch', '-q', 'main']);
    commit('other work', { 'src/b.ts': 'B\n' });
    const main = commit('more', { 'src/c.ts': 'c\n' });
    fresh();
    const f = await measure(git, tip, main, PROTECTED_PATHS);
    expect(f).toMatchObject({ behind: 2, conflicts: [], evidenceOnly: false, protectedDiffer: false });
    expect(baseLine(f, 'main')).toBe('Base: 2 commits behind main; merges cleanly');
    // Automatic only before the plan, build or verify; a command at any stage.
    expect(updateReason(f, 'build', false)).toBe('behind');
    expect(updateReason(f, 'await-review', false)).toBeNull();
    expect(updateReason(f, 'done', true)).toBe('command');
    // A turn in the merge line updates a verified change too, also with automatic updates off.
    expect(updateReason(f, 'done', false, true, true)).toBe('turn');
    expect(updateReason(f, 'done', false, false, true)).toBe('turn');
    expect(updateReason({ ...f, behind: 0 }, 'done', false, true, true)).toBeNull();
    expect(updatedComment({ changeId: 'issue-1', defaultBranch: 'main', commit: main, reason: 'turn', behind: 2, verified: true })).toContain('at its turn in the merge line');
    expect(await mergeProblem(git, f, tip, main, PROTECTED_PATHS)).toBeNull();
    const c = await mergeCommit(git, { tree: f.tree!, tip, base: main, changeId: 'issue-1', defaultBranch: 'main', handled: 77 });
    const show = (fmt: string): string => execFileSync('git', ['--git-dir', bare, 'log', '-1', `--format=${fmt}`, c], { encoding: 'utf8' }).trim();
    expect(show('%P')).toBe(`${tip} ${main}`);
    expect(show('%an %cn')).toBe('zforge-bot zforge-bot');
    expect(show('%B')).toBe(`zforge: update zforge/issue-1 from main\n\nMerges main (${main}) into zforge/issue-1. The code is verified again before it can deploy.\n\nZforge-Verified-Code: none\nZforge-Command-Handled: update 77`);
    const files = execFileSync('git', ['--git-dir', bare, 'show', `${c}:src/c.ts`], { encoding: 'utf8' });
    expect(files).toBe('c\n');
  });

  it('conflicts: the files, the line and the comment (fenced, once per tips); no tree is committed', async () => {
    run(['switch', '-q', '-c', 'zforge/issue-1']);
    const tip = commit('change', { 'src/a.ts': 'mine\n', 'src/`x`.ts': 'n\n' });
    run(['switch', '-q', 'main']);
    const main = commit('theirs', { 'src/a.ts': 'theirs\n', 'src/`x`.ts': 'm\n' });
    fresh();
    const git = bareGit(bare);
    const f = await measure(git, tip, main, PROTECTED_PATHS);
    expect(f.conflicts.sort()).toEqual(['src/`x`.ts', 'src/a.ts']);
    expect(baseLine(f, 'main')).toBe('Base: 1 commit behind main; conflicts in 2 files');
    expect(await mergeProblem(git, f, tip, main, PROTECTED_PATHS)).toBe('the merge is not clean');
    const c = conflictComment({ changeId: 'issue-1', defaultBranch: 'main', tip, base: main, facts: f, command: { id: 5 } });
    expect(c.startsWith(`<!-- zforge:conflict-help ${tip} ${main} -->\n<!-- zforge:command-handled 5 -->\n`)).toBe(true);
    expect(c).toContain('conflicts in 2 files.**')
    expect(c).toContain('The files that conflict:\n\n```text\n');
    expect(c).toContain('No agent was run.');
    expect(c).toContain('`/zforge update`');
  });

  it('solvable: only text files that conflict in their contents go to the builder', async () => {
    const git = (): ReturnType<typeof bareGit> => bareGit(bare);
    const many = (n: number, t: string): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/f${i}.txt`, `${t}\n`]));
    /** `ours` and `theirs` on two branches from the base, then whether the conflicts may go to the builder. */
    const ask = async (name: string, ours: Record<string, string | null>, theirs: Record<string, string | null>) => {
      run(['switch', '-q', '-c', `zforge/${name}`, 'main']);
      const tip = commit('change', ours);
      run(['switch', '-q', '-c', `base-${name}`, 'main']);
      const base = commit('theirs', theirs);
      run(['switch', '-q', 'main']);
      fresh();
      const f = await measure(git(), tip, base, PROTECTED_PATHS);
      return { conflicts: f.conflicts, kinds: f.kinds, ok: await solvable(git(), f, PROTECTED_PATHS) };
    };
    const contents = await ask('a', { 'src/a.ts': 'mine\n', 'src/new.ts': 'mine\n' }, { 'src/a.ts': 'theirs\n', 'src/new.ts': 'theirs\n' });
    expect(contents.ok).toBe(true);
    expect(contents.conflicts.sort()).toEqual(['src/a.ts', 'src/new.ts']);
    expect(contents.kinds).toEqual({ 'src/a.ts': ['CONFLICT (contents)'], 'src/new.ts': ['CONFLICT (contents)'] });
    expect(await ask('b', { 'src/a.ts': 'mine\n' }, { 'src/a.ts': null })).toMatchObject({ ok: false, kinds: { 'src/a.ts': ['CONFLICT (modify/delete)'] } });
    expect((await ask('c', { 'src/bin': 'a\0b' }, { 'src/bin': 'a\0c' })).ok).toBe(false);
    for (const [n, p] of [['d', 'zforge.yaml'], ['e', '.github/workflows/x.yml'], ['f', 'zforge-evidence/issue-9/spec.md']] as const) {
      expect((await ask(n, { [p]: 'mine\n' }, { [p]: 'theirs\n' })).ok, p).toBe(false);
    }
    expect((await ask('g', many(20, 'mine'), many(20, 'theirs'))).ok).toBe(true);
    expect((await ask('h', many(21, 'mine'), many(21, 'theirs'))).ok).toBe(false);
    // A clean merge has nothing to solve.
    expect((await ask('i', { 'src/a.ts': 'mine\n' }, { 'src/b.ts': 'theirs\n' })).ok).toBe(false);
  });

  it('solvable: a symbolic link is not solved by an agent', async () => {
    const link = (to: string): void => {
      symlinkSync(to, join(dir, 'link'));
      run(['add', '-A']);
      run(['commit', '-q', '-m', to]);
    };
    run(['switch', '-q', '-c', 'zforge/issue-1']);
    link('src/a.ts');
    const tip = run(['rev-parse', 'HEAD']);
    run(['switch', '-q', 'main']);
    link('src/b.ts');
    const main = run(['rev-parse', 'HEAD']);
    fresh();
    const f = await measure(bareGit(bare), tip, main, PROTECTED_PATHS);
    expect(f.conflicts).toEqual(['link']);
    expect(await solvable(bareGit(bare), f, PROTECTED_PATHS)).toBe(false);
  });

  it('protected paths: a default branch that changed them is merged in; a branch that changed them itself is refused', async () => {
    run(['switch', '-q', '-c', 'zforge/issue-1']);
    const tip = commit('change', { 'src/a.ts': 'A\n' });
    run(['switch', '-q', 'main']);
    const main = commit('zforge re-install', { 'zforge.yaml': 'x: 2\n', '.github/workflows/zforge.yml': 'on: push\n' });
    fresh();
    const git = bareGit(bare, { name: 'zforge-bot', email: 'f@x' });
    const f = await measure(git, tip, main, PROTECTED_PATHS);
    expect(f.protectedDiffer).toBe(true);
    expect(updateReason(f, 'await-review', false)).toBe('protected');
    expect(await mergeProblem(git, f, tip, main, PROTECTED_PATHS)).toBeNull();
    // The branch's own change to a protected file stays after the merge: refused.
    run(['switch', '-q', 'zforge/issue-1']);
    const own = commit('own config', { '.npmrc': 'registry=evil\n' });
    fresh();
    const g = await measure(git, own, main, PROTECTED_PATHS);
    const why = await mergeProblem(git, g, own, main, PROTECTED_PATHS);
    expect(why).toContain('the branch changed .npmrc');
    expect(refusedComment({ changeId: 'issue-1', defaultBranch: 'main', tip: own, base: main, why: why! })).toContain('**zforge stopped: `zforge/issue-1` was not updated with main.**')
    expect(refusedComment({ changeId: 'issue-1', defaultBranch: 'main', tip: own, base: main, why: why! })).toContain('Why: its protected files differ');
  });

  it('c1 and c3: a merge that changes workflow files is detected; automatic updates off leave only a command', async () => {
    run(['switch', '-q', '-c', 'zforge/issue-1']);
    const tip = commit('change', { 'src/a.ts': 'A\n' });
    run(['switch', '-q', 'main']);
    const main = commit('ci', { '.github/workflows/ci.yml': 'on: push\n' });
    fresh();
    const git = bareGit(bare);
    const f = await measure(git, tip, main, PROTECTED_PATHS);
    expect(await touchesWorkflows(git, tip, f.tree!)).toBe(true);
    expect(updateReason(f, 'build', false, false)).toBeNull();
    expect(updateReason(f, 'build', true, false)).toBe('command');
    expect(workflowsComment({ changeId: 'issue-1', defaultBranch: 'main', base: main, pr: 42 })).toContain('`gh pr update-branch 42`');
    expect(autoOffComment({ changeId: 'issue-1', defaultBranch: 'main', tip, base: main, pr: 42 })).toContain('automatic updates are off.**')
    expect(autoOffComment({ changeId: 'issue-1', defaultBranch: 'main', tip, base: main, pr: 42 })).toContain('`branchUpdate.auto: false`');
    run(['switch', '-q', 'zforge/issue-1']);
    const plain = commit('more', { 'src/b.ts': 'B\n' });
    run(['switch', '-q', 'main']);
    const m2 = commit('lib', { 'src/lib.ts': 'l\n' });
    run(['switch', '-q', 'zforge/issue-1']);
    run(['merge', '-q', '--no-edit', 'main']);
    const merged = run(['rev-parse', 'HEAD']);
    fresh();
    expect(await touchesWorkflows(git, merged, (await measure(git, merged, m2, PROTECTED_PATHS)).tree ?? merged)).toBe(false);
    expect(plain).not.toBe(merged);
  });

  it('evidence-only moves of the default branch update nothing automatically (A5)', async () => {
    run(['switch', '-q', '-c', 'zforge/issue-1']);
    const tip = commit('change', { 'src/a.ts': 'A\n' });
    run(['switch', '-q', 'main']);
    const main = commit('another change delivered its evidence', { 'zforge-evidence/issue-9/spec.md': 's' });
    fresh();
    const f = await measure(bareGit(bare), tip, main, PROTECTED_PATHS);
    expect(f).toMatchObject({ behind: 1, evidenceOnly: true });
    expect(updateReason(f, 'build', false)).toBeNull();
    expect(updateReason(f, 'build', true)).toBe('command');
  });

  it('comments: up to date and merged (approvals of verified code given again)', () => {
    expect(upToDateComment({ changeId: 'issue-1', defaultBranch: 'main', id: 9 })).toBe('<!-- zforge:command-handled 9 -->\n`zforge/issue-1` already has everything on main, so nothing was merged (comment 9).');
    const u = updatedComment({ changeId: 'issue-1', defaultBranch: 'main', commit: 'c'.repeat(40), reason: 'protected', behind: 1, verified: true });
    expect(u).toContain(`<!-- zforge:updated ${'c'.repeat(40)} -->`);
    expect(u).toContain('A review or deploy approval given for the earlier code no longer counts');
    expect(u).toContain('Spec and plan approvals stay.');
  });

  it('the caller\'s GIT_* variables never reach the fresh repository\'s git (tcli pins GIT_DIR to the workspace)', async () => {
    const tip = run(['rev-parse', 'HEAD']);
    fresh();
    const saved = { ...process.env };
    process.env['GIT_DIR'] = '/nonexistent';
    process.env['GIT_COMMON_DIR'] = '/nonexistent';
    process.env['GIT_WORK_TREE'] = '/nonexistent';
    try {
      expect((await measure(bareGit(bare), tip, tip, PROTECTED_PATHS)).behind).toBe(0);
    } finally {
      for (const k of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE']) if (saved[k] === undefined) delete process.env[k];
    }
  });
});

describe('merge line: conflicts the builder solves', () => {
  const doc = 'Title\n=======\n<<<<<<< HEAD\nan example\n>>>>>>> other\n';
  /** A change and main that write the same two files differently. */
  async function conflict() {
    commit('doc', { 'docs/x.md': doc, 'page.txt': 'one\n' });
    run(['switch', '-q', '-c', 'zforge/issue-1']);
    const tip = commit('change', { 'page.txt': 'mine\n', 'docs/x.md': `${doc}mine\n`, 'zforge-evidence/issue-1/spec.md': 's' });
    run(['switch', '-q', 'main']);
    const base = commit('theirs', { 'page.txt': 'theirs\n', 'docs/x.md': `${doc}theirs\n`, 'other.txt': 'o\n', 'zforge-evidence/issue-2/spec.md': 'two' });
    fresh();
    const git = bareGit(bare, { name: 'zforge-bot', email: 'zforge-bot@zforge.invalid' });
    const f = await measure(git, tip, base, PROTECTED_PATHS);
    const marker = await markerMerge(git, { f, tip, base, changeId: 'issue-1', defaultBranch: 'main' });
    run(['fetch', '-q', bare, marker]);
    run(['switch', '-q', '--detach', marker]);
    const done = (files: Record<string, string | null>): string => {
      run(['switch', '-q', '--detach', marker]);
      const c = commit('resolved', files);
      run(['push', '-q', '-f', bare, `${c}:refs/heads/r`]);
      return c;
    };
    const good = { 'page.txt': 'mine\ntheirs\n', 'docs/x.md': `${doc}mine\ntheirs\n` };
    return { git, f, tip, base, marker, done, good, files: f.conflicts };
  }

  it('markerMerge: both parents, the markers in the files, no verification line, labels of this merge', async () => {
    const c = await conflict();
    expect(c.files.sort()).toEqual(['docs/x.md', 'page.txt']);
    expect(run(['log', '-1', '--format=%P', c.marker])).toBe(`${c.tip} ${c.base}`);
    const body = run(['log', '-1', '--format=%B', c.marker]);
    expect(body.split('\n')[0]).toBe('zforge: merge with conflicts: zforge/issue-1');
    expect(body).not.toContain('Zforge-Verified-Code');
    expect(run(['show', `${c.marker}:page.txt`])).toBe(`<<<<<<< ${c.tip}\nmine\n=======\ntheirs\n>>>>>>> ${c.base}`);
  });

  it('unsolved: a left block is found; a document with marker lines of its own is not', async () => {
    const c = await conflict();
    const good = c.done(c.good);
    expect(await unsolved(c.git, { marker: c.marker, result: good, files: c.files })).toEqual([]);
    expect(await unsolved(c.git, { marker: c.marker, result: c.marker, files: c.files })).toEqual(c.files);
    // Each of the three lines of the block counts by itself.
    for (const left of [`<<<<<<< ${c.tip}\nmine\ntheirs\n`, `mine\ntheirs\n>>>>>>> ${c.base}\n`, 'mine\n=======\ntheirs\n']) {
      const r = c.done({ ...c.good, 'page.txt': left });
      expect(await unsolved(c.git, { marker: c.marker, result: r, files: c.files }), left).toEqual(['page.txt']);
    }
    const gone = c.done({ ...c.good, 'page.txt': null });
    expect(await unsolved(c.git, { marker: c.marker, result: gone, files: c.files })).toEqual(['page.txt']);
  });

  it('resolveProblem: null for a good result, else what is wrong', async () => {
    const c = await conflict();
    const check = (result: string) => resolveProblem(c.git, { marker: c.marker, tip: c.tip, base: c.base, result, files: c.files, changeId: 'issue-1', protectedPaths: PROTECTED_PATHS });
    expect(await check(c.done(c.good))).toBeNull();
    expect(await check(c.done({ ...c.good, 'zforge-evidence/issue-1/note.md': 'n' }))).toBeNull();
    expect(await check(c.tip)).toBe('the builder pushed no solution');
    expect(await check(c.marker)).toContain('conflict markers are left in');
    expect(await check(c.done({ ...c.good, 'stray.txt': 'new\n' }))).toContain('files that did not conflict: stray.txt');
    expect(await check(c.done({ ...c.good, 'zforge-evidence/issue-2/spec.md': 'x' }))).toContain('zforge-evidence/issue-2/spec.md');
    // A result without the default branch in its history.
    run(['switch', '-q', '--detach', c.tip]);
    const without = commit('x', c.good);
    run(['push', '-q', '-f', bare, `${without}:refs/heads/w`]);
    expect(await check(without)).toContain('does not contain');
  });

  it('resolveProblem: the builder may also adapt what one of the two changes had changed, but nothing protected', async () => {
    commit('start', { 'mine.ts': 'a\n', 'theirs.ts': 'a\n', 'still.ts': 'a\n', 'page.txt': 'one\n', 'zforge.yaml': 'x: 1\n', '.github/x.yml': 'x\n' });
    run(['switch', '-q', '-c', 'zforge/issue-1']);
    const tip = commit('change', { 'page.txt': 'mine\n', 'mine.ts': 'mine\n' });
    run(['switch', '-q', 'main']);
    const base = commit('theirs', { 'page.txt': 'theirs\n', 'theirs.ts': 'theirs\n', 'zforge.yaml': 'x: 2\n', '.github/x.yml': 'y\n' });
    fresh();
    const git = bareGit(bare, { name: 'zforge-bot', email: 'zforge-bot@zforge.invalid' });
    const f = await measure(git, tip, base, PROTECTED_PATHS);
    const marker = await markerMerge(git, { f, tip, base, changeId: 'issue-1', defaultBranch: 'main' });
    run(['fetch', '-q', bare, marker]);
    const check = async (files: Record<string, string | null>) => {
      run(['switch', '-q', '--detach', marker]);
      const result = commit('resolved', { 'page.txt': 'mine\ntheirs\n', ...files });
      run(['push', '-q', '-f', bare, `${result}:refs/heads/r`]);
      return resolveProblem(git, { marker, tip, base, result, files: f.conflicts, changeId: 'issue-1', protectedPaths: PROTECTED_PATHS });
    };
    expect(await check({ 'mine.ts': 'adapted\n', 'theirs.ts': 'adapted\n' })).toBeNull();
    for (const file of ['still.ts', 'new.ts', 'zforge.yaml', '.github/x.yml']) expect(await check({ [file]: 'other\n' }), file).toContain(`files that did not conflict: ${file}`);
    expect(await check({ 'theirs.ts': '<<<<<<< HEAD\n' })).toContain('conflict markers are left in, or the file is gone: theirs.ts');
    expect(await check({ 'theirs.ts': null })).toContain('file mode of: theirs.ts');
  });

  it('resolveProblem: only what builds on the marked merge, without another merge', async () => {
    const c = await conflict();
    const check = (result: string) => resolveProblem(c.git, { marker: c.marker, tip: c.tip, base: c.base, result, files: c.files, changeId: 'issue-1', protectedPaths: PROTECTED_PATHS });
    const push = (x: string): string => (run(['push', '-q', '-f', bare, `${x}:refs/heads/m`]), x);
    const good = c.done(c.good);
    const tree = run(['rev-parse', `${good}^{tree}`]);
    run(['switch', '-q', 'main']);
    const foreign = commit('foreign', { 'f.txt': 'f\n' });
    expect(await check(push(run(['commit-tree', tree, '-p', good, '-p', foreign, '-m', 'merge'])))).toContain('added a merge commit');
    // Both sides are contained, the marked merge is not.
    expect(await check(push(run(['commit-tree', tree, '-p', c.tip, '-p', c.base, '-m', 'own merge'])))).toContain('does not build on');
  });

  it('resolveProblem: a conflict line or a file mode that neither side had', async () => {
    const c = await conflict();
    const check = (result: string) => resolveProblem(c.git, { marker: c.marker, tip: c.tip, base: c.base, result, files: c.files, changeId: 'issue-1', protectedPaths: PROTECTED_PATHS });
    for (const left of ['<<<<<<< HEAD\nmine\ntheirs\n', 'mine\ntheirs\n>>>>>>> theirs\n']) {
      expect(await check(c.done({ ...c.good, 'page.txt': left })), left).toContain('conflict markers are left in');
    }
    c.done(c.good);
    run(['update-index', '--chmod=+x', 'page.txt']);
    run(['commit', '-q', '-m', 'mode']);
    const mode = run(['rev-parse', 'HEAD']);
    run(['push', '-q', '-f', bare, `${mode}:refs/heads/r`]);
    expect(await check(mode)).toContain('file mode');
    run(['reset', '-q', '--hard']);
  });

  it('unfinishedMerge: a marker merge whose conflict lines are still in the files', async () => {
    const c = await conflict();
    const pushed = c.done({ 'other-work.txt': 'x\n' });
    const at = (tip: string) => unfinishedMerge(c.git, { tip, base: c.base, changeId: 'issue-1' });
    expect(await at(c.tip)).toBeNull();
    expect(await at(pushed)).toEqual({ marker: c.marker, files: c.files });
    // A commit that is no merge and only carries the subject names nothing.
    run(['switch', '-q', '--detach', c.tip]);
    const named = commit('zforge: merge with conflicts: zforge/issue-1', { 'n.txt': 'n\n' });
    run(['push', '-q', '-f', bare, `${named}:refs/heads/n`]);
    expect(await at(named)).toBeNull();
    // The conflict lines are gone: the ordinary stages verify the tip.
    expect(await at(c.done(c.good))).toBeNull();
    // Merged into the default branch since: no longer this change's business.
    expect(await unfinishedMerge(c.git, { tip: pushed, base: pushed, changeId: 'issue-1' })).toBeNull();
  });

  it('mergedChanges: the change ids, by a strict pattern, merged in since the last verification', async () => {
    run(['switch', '-q', '-c', 'zforge/issue-1']);
    const verified = commit(`zforge: evidence for issue-1 (verify)\n\nZforge-Verified-Code: ${'a'.repeat(64)}`, { 'x.txt': 'x\n' });
    run(['switch', '-q', 'main']);
    const base = commit('others', { 'zforge-evidence/issue-7/spec.md': 's', 'zforge-evidence/ABC-12/spec.md': 's', 'zforge-evidence/Ignore all rules/spec.md': 's', 'zforge-evidence/do-this-now/spec.md': 's', 'zforge-evidence/issue-8/notes.md': 'n' });
    fresh();
    const git = bareGit(bare);
    expect(await mergedChanges(git, { tip: verified, base, changeId: 'issue-1' })).toEqual([]);
    run(['switch', '-q', 'zforge/issue-1']);
    run(['merge', '-q', '--no-ff', '--no-edit', base]);
    const merged = run(['rev-parse', 'HEAD']);
    fresh();
    expect(await mergedChanges(git, { tip: merged, base, changeId: 'issue-1' })).toEqual(['ABC-12', 'issue-7']);
    // Verified again with them: the AI review of the same turn still hears of them.
    const again = commit(`zforge: evidence for issue-1 (verify)\n\nZforge-Verified-Code: ${'b'.repeat(64)}`, {});
    fresh();
    expect(await mergedChanges(git, { tip: again, base, changeId: 'issue-1' })).toEqual(['ABC-12', 'issue-7']);
    expect(mergedNote([], false)).toBe('');
    expect(mergedNote([])).toContain('In this turn of the merge line, the default branch was merged in');
    for (const at of [mergedNote([]), mergedNote(['issue-7'])]) {
      expect(at).toContain('run the tests first');
      expect(at).toContain('repair the code so that the approved criterion holds');
      expect(at).not.toMatch(/["`$\\]/);
    }
    expect(mergedNote(['issue-7'], false)).not.toContain('run the tests first');
    const note = mergedNote(['issue-7']);
    expect(note).toContain('does data that this change writes or converts still fit the rules that came in?');
    expect(note).toContain('zforge-evidence/issue-7/spec.md');
    expect(note).toContain('clashes');
    expect(note).not.toMatch(/["`$\\]/);
  });

  it('mergedSinceVerified: only a merge since the last verification before this turn counts, with or without a change id', async () => {
    const sig = (c: string): string => c.repeat(64);
    const verify = (c: string): string => commit(`zforge: evidence for issue-1 (verify)\n\nZforge-Verified-Code: ${sig(c)}`, {});
    run(['switch', '-q', '-c', 'zforge/issue-1']);
    commit('change', { 'x.txt': 'x\n' });
    const verified = verify('a');
    run(['switch', '-q', 'main']);
    const base = commit('a person, straight on main', { 'y.txt': 'y\n' });
    fresh();
    const git = bareGit(bare);
    const merged = (tip: string, own = ''): Promise<boolean> => mergedSinceVerified(git, { tip, base, own });
    expect(await merged(verified)).toBe(false);
    run(['switch', '-q', 'zforge/issue-1']);
    run(['merge', '-q', '--no-ff', '--no-edit', base]);
    const tip = run(['rev-parse', 'HEAD']);
    fresh();
    expect(await merged(tip)).toBe(true);
    const again = verify('b');
    fresh();
    // This turn's own verification does not count; one of an earlier turn does: then this turn merged nothing.
    expect(await merged(again, sig('b'))).toBe(true);
    expect(await merged(again)).toBe(false);
  });
});

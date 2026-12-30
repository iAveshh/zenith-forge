import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bareGit, type RunGit } from '../src/git/branch-update.js';
import type { OpenPull } from '../src/github/client.js';
import { PROTECTED_PATHS } from '../src/install/install.js';
import { codeSig, verifiedAt } from '../src/local/trusted-facts.js';
import { deployCommit, numberFacts, otherChanges, planOf, renamedOf, renumberCommit, type NumberFacts, type OtherChange } from '../src/numbers/git.js';
import type { NumberRule } from '../src/numbers/names.js';
import { isRecord } from '../src/status-app/trailers.js';

const rules: NumberRule[] = [{ files: ['migrations/*.sql'], afterDeploy: 'ask' }];
const renumberRules: NumberRule[] = [{ files: ['migrations/*.sql'], afterDeploy: 'renumber' }];
const me = { name: 'zforge-bot', email: 'zforge-bot@zforge.invalid' };
let dir: string;
let origin: string;
let work: string;
let fr: string;
let git: RunGit;

const env = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' });
const run = (args: string[], cwd = work): string => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** Writes (null: deletes) files on the current branch and commits them; resolves to the commit. */
function commit(files: Record<string, string | Buffer | null>, message = 'x'): string {
  for (const [path, content] of Object.entries(files)) {
    const file = join(work, path);
    if (content === null) rmSync(file);
    else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }
  run(['add', '-A']);
  run(['commit', '-q', '--allow-empty', '-m', message]);
  return run(['rev-parse', 'HEAD']);
}
const on = (branch: string, from = 'main'): void => {
  run(['switch', '-q', '-C', branch, from]);
};
/** The repository under test has what the work tree has. */
function sync(): void {
  run(['push', '-q', '--force', '--prune', 'origin', 'refs/heads/*:refs/heads/*']);
  run(['fetch', '-q', '--prune', 'origin', '+refs/heads/*:refs/heads/*'], fr);
}
const tip = (branch: string): string => run(['rev-parse', `refs/heads/${branch}`]);

const facts = async (change = 'issue-1', o: { rules?: NumberRule[]; others?: OtherChange[]; askedBy?: (id: number) => Promise<boolean> } = {}): Promise<NumberFacts> => {
  sync();
  return numberFacts(git, { tip: tip(`zforge/${change}`), base: tip('main'), changeId: change, rules: o.rules ?? rules, others: o.others ?? [], askedBy: o.askedBy ?? (async () => false) });
};
const paths = (files: readonly { path: string }[]): string[] => files.map((f) => f.path).sort();
const began = (parent: string): void => {
  commit({}, `zforge: deploy for issue-1\n\nZforge-Deploy-Began: ${parent}`);
};
const renumbered = (lines: { from: string; to: string | null; by?: number }[]): void => {
  commit({}, `zforge: renumber for issue-1\n\n${lines.map((l) => `Zforge-Renumbered: ${JSON.stringify(l)}`).join('\n')}\nZforge-Verified-Code: none`);
};
const move = (from: string, to: string): void => {
  run(['mv', from, to]);
  commit({}, 'moved');
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zf-numbers-'));
  origin = join(dir, 'origin.git');
  work = join(dir, 'work');
  fr = join(dir, 'fr.git');
  run(['init', '-q', '--bare', '-b', 'main', origin], dir);
  run(['init', '-q', '-b', 'main', work], dir);
  run(['remote', 'add', 'origin', origin]);
  run(['init', '-q', '--bare', '-b', 'none', fr], dir);
  run(['remote', 'add', 'origin', origin], fr);
  commit({ 'migrations/016_a.sql': 'a\n', 'readme.md': 'hello\n' });
  git = bareGit(fr, me);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('numberFacts', () => {
  it("counts only the change's own files, also after main was merged in", async () => {
    on('zforge/issue-1');
    commit({ 'migrations/017_b.sql': 'b\n' });
    run(['switch', '-q', 'main']);
    commit({ 'migrations/018_c.sql': 'c\n', 'src/x.ts': 'x\n' });
    run(['switch', '-q', 'zforge/issue-1']);
    run(['merge', '-q', '--no-ff', '-m', 'merge', 'main']);
    const f = await facts();
    expect(paths(f.own)).toEqual(['migrations/017_b.sql']);
    expect(paths(f.main)).toEqual(['migrations/016_a.sql', 'migrations/018_c.sql']);
    expect(f.taken).toEqual(expect.arrayContaining(['migrations/017_b.sql', 'migrations/018_c.sql', 'src/x.ts', 'readme.md']));
    expect(f.deployed).toEqual([]);
    expect(f.lost).toEqual([]);
  });

  it('leaves out the other half of a pair that main has, and a file that main has as it is', async () => {
    commit({ 'migrations/017_p.up.sql': 'up\n' });
    on('zforge/issue-1');
    commit({ 'migrations/017_p.down.sql': 'down\n', 'migrations/017_q.down.sql': 'q\n', 'migrations/018_r.sql': 'r\n' });
    run(['switch', '-q', 'main']);
    commit({ 'migrations/018_r.sql': 'r\n' });
    const f = await facts();
    expect(paths(f.own)).toEqual(['migrations/017_q.down.sql']);
  });

  it('names the files of a deploy record, also with later commits, and reads the real parent', async () => {
    on('zforge/issue-1');
    commit({ 'migrations/017_b.sql': 'b\n' });
    // What the trailer names does not count.
    began('0'.repeat(40));
    commit({ 'migrations/018_later.sql': 'l\n' });
    const f = await facts();
    expect(f.deployed).toEqual([{ path: 'migrations/017_b.sql', now: 'migrations/017_b.sql', at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) }]);
    expect(f.lost).toEqual([]);
  });

  it('counts an old deploy.json: its commit when that is an ancestor, also when it was deleted again', async () => {
    on('zforge/issue-1');
    const deployed = commit({ 'migrations/017_b.sql': 'b\n' });
    commit({ 'migrations/018_c.sql': 'c\n' });
    commit({ 'zforge-evidence/issue-1/deploy.json': JSON.stringify({ commit: deployed, success: false }) });
    commit({ 'zforge-evidence/issue-1/deploy.json': null });
    // The deletion counts too: what its parent had.
    expect(paths((await facts()).deployed)).toEqual(['migrations/017_b.sql', 'migrations/018_c.sql']);
    on('zforge/issue-2');
    const first = commit({ 'migrations/017_b.sql': 'b\n' });
    commit({ 'migrations/018_c.sql': 'c\n' });
    commit({ 'zforge-evidence/issue-2/deploy.json': JSON.stringify({ commit: first }) });
    expect(paths((await facts('issue-2')).deployed)).toEqual(['migrations/017_b.sql']);
    on('zforge/issue-3');
    commit({ 'migrations/017_b.sql': 'b\n' });
    commit({ 'zforge-evidence/issue-3/deploy.json': '{"commit":"nonsense"}' });
    expect(paths((await facts('issue-3')).deployed)).toEqual(['migrations/017_b.sql']);
  });

  it('does not count a later merge of the default branch as a change of deploy.json', async () => {
    on('zforge/issue-1');
    const first = commit({ 'migrations/017_b.sql': 'b\n' });
    commit({ 'zforge-evidence/issue-1/deploy.json': JSON.stringify({ commit: first }) });
    commit({ 'migrations/019_later.sql': 'l\n' });
    run(['switch', '-q', 'main']);
    commit({ 'src/x.ts': 'x\n' });
    run(['switch', '-q', 'zforge/issue-1']);
    run(['merge', '-q', '--no-ff', '-m', 'merge', 'main']);
    expect(paths((await facts()).deployed)).toEqual(['migrations/017_b.sql']);
  });

  it('has a deployed file that an agent renamed as lost', async () => {
    on('zforge/issue-1');
    began(commit({ 'migrations/017_b.sql': 'b\n' }));
    move('migrations/017_b.sql', 'migrations/019_b.sql');
    const f = await facts();
    expect(f.lost).toEqual([expect.objectContaining({ path: 'migrations/017_b.sql', now: 'migrations/017_b.sql' })]);
    expect(planOf(f, { yes: false })).toEqual({ kind: 'ask', files: [{ path: 'migrations/017_b.sql', to: 'migrations/019_b.sql', lost: true }] });
    expect(planOf(f, { yes: true })).toEqual({ kind: 'free' });
  });

  it('follows a recorded renaming only when a person asked for it', async () => {
    on('zforge/issue-1');
    began(commit({ 'migrations/017_b.sql': 'b\n' }));
    move('migrations/017_b.sql', 'migrations/019_b.sql');
    renumbered([{ from: 'migrations/017_b.sql', to: 'migrations/019_b.sql', by: 9 }]);
    const asked: number[] = [];
    const yes = await facts('issue-1', { askedBy: async (id) => { asked.push(id); return true; } });
    expect(asked).toEqual([9]);
    expect(yes.lost).toEqual([]);
    expect(yes.deployed).toEqual([expect.objectContaining({ path: 'migrations/017_b.sql', now: 'migrations/019_b.sql' })]);
    const no = await facts('issue-1', { askedBy: async () => false });
    expect(paths(no.lost)).toEqual(['migrations/017_b.sql']);
    await expect(facts('issue-1', { askedBy: async () => { throw new Error('down'); } })).rejects.toThrow('down');
  });

  it('counts a yes only in the oldest commit that carries it', async () => {
    on('zforge/issue-1');
    began(commit({ 'migrations/017_b.sql': 'b\n', 'migrations/020_o.sql': 'o\n' }));
    renumbered([{ from: 'migrations/020_o.sql', to: 'migrations/021_o.sql', by: 9 }]);
    move('migrations/020_o.sql', 'migrations/021_o.sql');
    move('migrations/017_b.sql', 'migrations/019_b.sql');
    renumbered([{ from: 'migrations/017_b.sql', to: 'migrations/019_b.sql', by: 9 }]);
    const f = await facts('issue-1', { askedBy: async () => true });
    expect(paths(f.lost)).toEqual(['migrations/017_b.sql']);
  });

  const claim = (id: number): void => void commit({}, `zforge: command for issue-1\n\nZforge-Command-Handled: update ${id}`);

  it('refuses a yes that an earlier commit already answered, also from a line on another side', async () => {
    on('zforge/issue-1');
    began(commit({ 'migrations/017_b.sql': 'b\n' }));
    move('migrations/017_b.sql', 'migrations/019_b.sql');
    const before = run(['rev-parse', 'HEAD']);
    claim(9);
    const claimed = run(['rev-parse', 'HEAD']);
    renumbered([{ from: 'migrations/017_b.sql', to: 'migrations/019_b.sql', by: 9 }]);
    expect(paths((await facts('issue-1', { askedBy: async () => true })).lost)).toEqual(['migrations/017_b.sql']);

    run(['switch', '-q', '--detach', before]);
    renumbered([{ from: 'migrations/017_b.sql', to: 'migrations/019_b.sql', by: 9 }]);
    const side = run(['rev-parse', 'HEAD']);
    run(['switch', '-q', '-C', 'zforge/issue-1', claimed]);
    run(['merge', '-q', '--no-ff', '-m', 'side', side]);
    expect(paths((await facts('issue-1', { askedBy: async () => true })).lost)).toEqual(['migrations/017_b.sql']);
  });

  it("counts zforge's own renaming, which carries the yes and its handled line", async () => {
    on('zforge/issue-1');
    began(commit({ 'migrations/017_b.sql': 'b\n' }));
    move('migrations/017_b.sql', 'migrations/019_b.sql');
    commit({}, 'zforge: renumber for issue-1\n\nZforge-Renumbered: {"from":"migrations/017_b.sql","to":"migrations/019_b.sql","by":9}\nZforge-Command-Handled: update 9');
    const f = await facts('issue-1', { askedBy: async () => true });
    expect(f.lost).toEqual([]);
    expect(f.yeses).toEqual([9]);
  });

  it('takes a renaming as recorded by none where the rule renumbers deployed files', async () => {
    on('zforge/issue-1');
    began(commit({ 'migrations/017_b.sql': 'b\n' }));
    move('migrations/017_b.sql', 'migrations/019_b.sql');
    renumbered([{ from: 'migrations/017_b.sql', to: 'migrations/019_b.sql' }]);
    const f = await facts('issue-1', { rules: renumberRules });
    expect(f.deployed).toEqual([expect.objectContaining({ now: 'migrations/019_b.sql' })]);
    expect(f.lost).toEqual([]);
    // Without the rule, the same line is nobody's yes.
    expect(paths((await facts()).lost)).toEqual(['migrations/017_b.sql']);
  });

  it('records a deployed file as gone', async () => {
    on('zforge/issue-1');
    began(commit({ 'migrations/017_b.sql': 'b\n' }));
    commit({ 'migrations/017_b.sql': null });
    renumbered([{ from: 'migrations/017_b.sql', to: null, by: 9 }]);
    const f = await facts('issue-1', { askedBy: async () => true });
    expect(f.lost).toEqual([]);
    expect(f.deployed).toEqual([expect.objectContaining({ path: 'migrations/017_b.sql', now: null })]);
  });
});

describe('planOf', () => {
  it('asks a person when a new name would not be read as a numbered file', async () => {
    const zero: NumberRule[] = [{ files: ['migrations/0*.sql'], afterDeploy: 'ask' }];
    commit({ 'migrations/099_c.sql': 'c\n' });
    on('zforge/issue-1', 'HEAD~1');
    commit({ 'migrations/017_b.sql': 'b\n' });
    const p = planOf(await facts('issue-1', { rules: zero }), { yes: false });
    expect(p).toEqual({ kind: 'problem', why: expect.stringContaining('migrations/100_b.sql') });
    expect(planOf(await facts(), { yes: false })).toMatchObject({ kind: 'rename' });
  });

  it('counts the deployed files of other changes as taken', async () => {
    on('zforge/issue-1');
    commit({ 'migrations/017_b.sql': 'b\n' });
    const other: OtherChange = { change: 'issue-2', files: [], deployed: [{ file: { path: 'migrations/017_o.sql', folder: 'migrations', prefix: '', digits: '017', number: 17, rest: '_o.sql', afterDeploy: 'ask' }, at: '' }] };
    expect(planOf(await facts('issue-1', { others: [other] }), { yes: false })).toMatchObject({ kind: 'rename', renames: [{ from: 'migrations/017_b.sql', to: 'migrations/018_b.sql' }] });
  });
});

describe('otherChanges', () => {
  const pull = (number: number, branch: string, here = true): OpenPull => ({ number, branch, sha: '', base: 'main', here });
  const gh = (pulls: OpenPull[], calls: string[] = []) => ({ openPullRequests: async () => { calls.push('pulls'); return pulls; } });
  const counted = (): { run: RunGit; calls: string[][] } => {
    const calls: string[][] = [];
    return { calls, run: (args) => { calls.push(args); return git(args); } };
  };
  const read = async (pulls: OpenPull[], run = git, calls: string[] = []): Promise<OtherChange[]> =>
    otherChanges(run, gh(pulls, calls), { self: 'issue-1', base: tip('main'), rules });

  it('reads the open changes of this repository and nobody else', async () => {
    for (const [branch, file] of [['zforge/issue-1', '017_self'], ['zforge/issue-2', '018_two'], ['zforge/issue-3', '019_three'], ['zforge/issue-4', '020_closed'], ['feature/x', '021_x']] as const) {
      on(branch);
      commit({ [`migrations/${file}.sql`]: 'x\n' });
    }
    on('zforge/issue-2', 'zforge/issue-2');
    commit({}, `zforge: deploy for issue-2\n\nZforge-Deploy-Began: ${tip('zforge/issue-2')}`);
    run(['mv', 'migrations/018_two.sql', 'migrations/022_two.sql']);
    commit({}, 'zforge: renumber for issue-2\n\nZforge-Renumbered: {"from":"migrations/018_two.sql","to":"migrations/022_two.sql","by":5}');
    sync();
    const calls: string[] = [];
    const found = await read([
      pull(1, 'zforge/issue-1'), pull(2, 'zforge/issue-2'), pull(3, 'zforge/issue-3'), pull(3, 'zforge/issue-3'), pull(4, 'zforge/issue-3', false), pull(5, 'feature/x'),
      pull(6, 'zforge/gone'), pull(7, 'zforge/a b'),
    ], git, calls);
    expect(calls).toEqual(['pulls']);
    expect(found.map((o) => [o.change, paths(o.files), o.deployed.map((d) => d.file.path)])).toEqual([
      ['issue-2', ['migrations/022_two.sql'], ['migrations/022_two.sql']],
      ['issue-3', ['migrations/019_three.sql'], []],
    ]);
  });

  it('fetches 50 branches at a time, and rejects when a fetch fails', async () => {
    on('zforge/issue-2');
    commit({ 'migrations/017_b.sql': 'b\n' });
    sync();
    for (let i = 3; i <= 121; i++) run(['update-ref', `refs/heads/zforge/issue-${i}`, tip('zforge/issue-2')], origin);
    const pulls = Array.from({ length: 120 }, (_, i) => pull(i + 2, `zforge/issue-${i + 2}`));
    const spy = counted();
    expect(await read(pulls, spy.run)).toHaveLength(120);
    expect(spy.calls.filter((a) => a[0] === 'fetch')).toHaveLength(3);
    const failing: RunGit = async (args) => (args[0] === 'fetch' ? { stdout: '', code: 128 } : git(args));
    await expect(read(pulls, failing)).rejects.toThrow();
    const dead: RunGit = async (args) => (args[0] === 'fetch' || args[0] === 'ls-remote' ? { stdout: '', code: 128 } : git(args));
    await expect(read(pulls, dead)).rejects.toThrow();
  }, 60_000);

  it('counts what the default branch does not have for a change with no common history, and rejects a failed merge-base', async () => {
    run(['switch', '-q', '--orphan', 'zforge/issue-2']);
    commit({ 'migrations/016_a.sql': 'other\n', 'migrations/017_o.sql': 'o\n' });
    commit({}, `zforge: deploy for issue-2\n\nZforge-Deploy-Began: ${tip('zforge/issue-2')}`);
    sync();
    const found = await read([pull(2, 'zforge/issue-2')]);
    expect(found.map((o) => [o.change, paths(o.files), o.deployed.map((d) => d.file.path)])).toEqual([['issue-2', ['migrations/017_o.sql'], ['migrations/017_o.sql']]]);
    const failing: RunGit = async (args) => (args[0] === 'merge-base' ? { stdout: '', code: 128 } : git(args));
    await expect(read([pull(2, 'zforge/issue-2')], failing)).rejects.toThrow();
  });

  it('asks for nothing when there is no other change, and rejects when GitHub cannot say', async () => {
    const spy = counted();
    sync();
    expect(await read([pull(1, 'zforge/issue-1')], spy.run)).toEqual([]);
    expect(spy.calls).toEqual([]);
    await expect(otherChanges(git, { openPullRequests: async () => { throw new Error('rate limit'); } }, { self: 'issue-1', base: tip('main'), rules })).rejects.toThrow('rate limit');
  });
});

describe('a numbered file that main has too, under the same path', () => {
  /** issue-1 adds 017_b (deployed or not), main gets another 017_b, and main is merged in by hand. */
  function byHand(keep: 'main' | 'change', deployed: boolean, main = 'theirs\n'): void {
    on('zforge/issue-1');
    commit({ 'migrations/017_b.sql': 'mine\n' });
    if (deployed) began(run(['rev-parse', 'HEAD']));
    run(['switch', '-q', 'main']);
    commit({ 'migrations/017_b.sql': main });
    run(['switch', '-q', 'zforge/issue-1']);
    try {
      run(['merge', '-q', '--no-commit', 'main']);
    } catch {
      /* both added the path */
    }
    commit({ 'migrations/017_b.sql': keep === 'main' ? main : 'mine\n' }, 'merge');
  }

  it("main's text kept: the deployed file is lost", async () => {
    byHand('main', true);
    const f = await facts();
    expect(f.own).toEqual([]);
    expect(f.lost.map((d) => d.now)).toEqual(['migrations/017_b.sql']);
    expect(planOf(f, { yes: false })).toEqual({ kind: 'ask', files: [{ path: 'migrations/017_b.sql', to: null, lost: true }] });
  });

  it('also after main moved on', async () => {
    byHand('main', true);
    run(['switch', '-q', 'main']);
    commit({ 'migrations/017_b.sql': 'edited\n' });
    expect((await facts()).lost.map((d) => d.now)).toEqual(['migrations/017_b.sql']);
  });

  it("main has the same text as the deployed one: nothing is lost", async () => {
    byHand('change', true, 'mine\n');
    const f = await facts();
    expect(f.lost).toEqual([]);
    expect(planOf(f, { yes: false })).toEqual({ kind: 'free' });
  });

  it.each([true, false])("the change's text kept (deployed %s): a person is asked, main's file was replaced", async (deployed) => {
    byHand('change', deployed);
    const f = await facts();
    expect(f.replaced).toEqual(['migrations/017_b.sql']);
    expect(planOf(f, { yes: false })).toMatchObject({ kind: 'problem', why: expect.stringContaining('migrations/017_b.sql') });
    expect(planOf(f, { yes: true })).toMatchObject({ kind: 'problem' });
  });

  it("a plain edit of a numbered file of main stays allowed, also with main merged in meanwhile", async () => {
    on('zforge/issue-1');
    commit({ 'migrations/016_a.sql': 'a fixed\n' });
    run(['switch', '-q', 'main']);
    commit({ 'migrations/018_m.sql': 'm\n' });
    run(['switch', '-q', 'zforge/issue-1']);
    run(['merge', '-q', '--no-ff', '-m', 'merge', 'main']);
    commit({ 'migrations/018_m.sql': 'm fixed\n' });
    const f = await facts();
    expect([f.replaced, f.lost]).toEqual([[], []]);
    expect(planOf(f, { yes: false })).toEqual({ kind: 'free' });
  });
});

const commitOf = async (o: Partial<Parameters<typeof renumberCommit>[1]> & { renames: { from: string; to: string }[] }): Promise<Awaited<ReturnType<typeof renumberCommit>>> => {
  sync();
  return renumberCommit(git, { tip: tip('zforge/issue-1'), base: tip('main'), changeId: 'issue-1', deployed: new Set(), protectedPaths: PROTECTED_PATHS, ...o });
};
const made = (r: Awaited<ReturnType<typeof renumberCommit>>): string => {
  if ('problem' in r) throw new Error(r.problem);
  return r.commit;
};
const show = (at: string, path: string): Buffer => execFileSync('git', ['cat-file', 'blob', `${at}:${path}`], { cwd: fr, env: env(), maxBuffer: 1 << 23 });
const listing = (at: string): Record<string, string> =>
  Object.fromEntries(run(['ls-tree', '-r', '-z', at], fr).split('\0').filter(Boolean).map((e) => [e.slice(e.indexOf('\t') + 1), e.slice(0, 6)]));
const message = (at: string): string => run(['log', '-1', '--format=%B', at], fr);

describe('renumberCommit', () => {
  it('renames, keeps modes, and replaces the names in the text files that the change changed', async () => {
    commit({ 'docs/old.md': 'see 017_b.sql\n', 'docs/changed.md': 'x\n', 'CODEOWNERS': 'a\n' });
    on('zforge/issue-1');
    writeFileSync(join(work, 'run.sh'), '017_b.sql\n');
    chmodSync(join(work, 'run.sh'), 0o755);
    mkdirSync(join(work, 'migrations'), { recursive: true });
    symlinkSync('017_b.sql', join(work, 'migrations/017_b.down.sql'));
    const binary = Buffer.from('017_b.sql\0\n');
    const latin1 = Buffer.from('017_b.sql caf\xe9\n', 'latin1');
    commit({
      'migrations/017_b.sql': '-- 017_b.sql\n', 'docs/changed.md': 'see migrations/017_b.sql\r\n', 'bin.dat': binary, 'latin.txt': latin1,
      'zforge-evidence/issue-1/plan.md': '017_b.sql\n', '.claude/notes.md': '017_b.sql\n', 'big.txt': `017_b.sql\n${'x'.repeat(1_100_000)}`,
    });
    const at = made(await commitOf({ renames: [{ from: 'migrations/017_b.sql', to: 'migrations/018_b.sql' }, { from: 'migrations/017_b.down.sql', to: 'migrations/018_b.down.sql' }] }));
    const files = listing(at);
    expect(files['migrations/018_b.sql']).toBe('100644');
    expect(files['migrations/018_b.down.sql']).toBe('120000');
    expect(files['run.sh']).toBe('100755');
    expect(Object.keys(files)).not.toContain('migrations/017_b.sql');
    expect(show(at, 'migrations/018_b.sql').toString()).toBe('-- 018_b.sql\n');
    expect(show(at, 'run.sh').toString()).toBe('018_b.sql\n');
    expect(show(at, 'docs/changed.md').toString()).toBe('see migrations/018_b.sql\r\n');
    expect(show(at, 'migrations/018_b.down.sql').toString()).toBe('017_b.sql');
    for (const [path, content] of [['docs/old.md', 'see 017_b.sql\n'], ['zforge-evidence/issue-1/plan.md', '017_b.sql\n'], ['.claude/notes.md', '017_b.sql\n']]) {
      expect(show(at, path!).toString(), path).toBe(content);
    }
    expect(show(at, 'bin.dat')).toEqual(binary);
    expect(show(at, 'latin.txt')).toEqual(latin1);
    expect(show(at, 'big.txt').toString().startsWith('017_b.sql\n')).toBe(true);
    expect(run(['rev-list', '--parents', '-n', '1', at], fr)).toBe(`${at} ${tip('zforge/issue-1')}`);
    expect(run(['log', '-1', '--format=%s', at], fr)).toBe('zforge: renumber for issue-1');
    expect(message(at).split('\n').filter((l) => l.startsWith('Zforge-'))).toEqual([
      'Zforge-Renumbered: {"from":"migrations/017_b.sql","to":"migrations/018_b.sql"}',
      'Zforge-Renumbered: {"from":"migrations/017_b.down.sql","to":"migrations/018_b.down.sql"}',
      'Zforge-Verified-Code: none',
    ]);
  });

  it('moves two files of which one takes the old name of the other, and writes the yes and the command', async () => {
    on('zforge/issue-1');
    commit({ 'migrations/017_x.sql': 'first\n', 'migrations/018_x.sql': 'second\n' });
    const at = made(await commitOf({
      renames: [{ from: 'migrations/017_x.sql', to: 'migrations/018_x.sql' }, { from: 'migrations/018_x.sql', to: 'migrations/019_x.sql' }],
      deployed: new Set(['migrations/018_x.sql']), by: 7, handled: 7, localRun: true, records: [{ from: 'migrations/015_gone.sql', to: null }],
    }));
    expect(show(at, 'migrations/018_x.sql').toString()).toBe('first\n');
    expect(show(at, 'migrations/019_x.sql').toString()).toBe('second\n');
    expect(Object.keys(listing(at))).not.toContain('migrations/017_x.sql');
    expect(message(at).split('\n').filter((l) => l.startsWith('Zforge-'))).toEqual([
      'Zforge-Renumbered: {"from":"migrations/017_x.sql","to":"migrations/018_x.sql"}',
      'Zforge-Renumbered: {"from":"migrations/018_x.sql","to":"migrations/019_x.sql","by":7}',
      'Zforge-Renumbered: {"from":"migrations/015_gone.sql","to":null,"by":7}',
      'Zforge-Verified-Code: none',
      'Zforge-Command-Handled: update 7',
      'Zforge-Local-Run: zforge run',
    ]);
  });

  it('makes a commit with the same code for records alone', async () => {
    on('zforge/issue-1');
    commit({ 'migrations/019_x.sql': 'x\n' });
    const at = made(await commitOf({ renames: [], records: [{ from: 'migrations/017_x.sql', to: 'migrations/019_x.sql' }], by: 7 }));
    expect(run(['rev-parse', `${at}^{tree}`], fr)).toBe(run(['rev-parse', `${tip('zforge/issue-1')}^{tree}`], fr));
  });

  it('gives a problem for a protected path, a missing file and a taken name', async () => {
    on('zforge/issue-1');
    commit({ 'migrations/017_b.sql': 'b\n', '.claude/1_x.sql': 'x\n' });
    for (const renames of [
      [{ from: '.claude/1_x.sql', to: '.claude/2_x.sql' }],
      [{ from: 'migrations/017_b.sql', to: '.claude/017_b.sql' }],
      [{ from: 'migrations/099_no.sql', to: 'migrations/100_no.sql' }],
      [{ from: 'migrations/017_b.sql', to: 'migrations/016_a.sql' }],
      [{ from: 'migrations/017_b.sql', to: 'zforge-evidence/issue-1/018_b.sql' }],
    ]) {
      expect(await commitOf({ renames }), renames[0]!.to).toEqual({ problem: expect.any(String) });
    }
  });
});

describe('renamedOf', () => {
  it('joins every renaming of the change, also one from before a verification: the review that follows it must hear it', async () => {
    on('zforge/issue-1');
    commit({ 'migrations/017_b.sql': 'b\n' });
    renumbered([{ from: 'migrations/015_b.sql', to: 'migrations/017_b.sql' }]);
    commit({}, `zforge: evidence for issue-1 (verify)\n\nZforge-Verified-Code: ${'a'.repeat(64)}`);
    renumbered([{ from: 'migrations/017_b.sql', to: 'migrations/018_b.sql' }, { from: 'migrations/018_c.sql', to: 'migrations/019_c.sql' }]);
    renumbered([{ from: 'migrations/018_b.sql', to: 'migrations/020_b.sql' }, { from: 'migrations/015_g.sql', to: null }]);
    commit({}, 'fix\n\nZforge-Renumbered: {"from":"migrations/020_b.sql","to":"migrations/099_b.sql"}');
    sync();
    expect(await renamedOf(git, { tip: tip('zforge/issue-1'), base: tip('main'), changeId: 'issue-1' })).toEqual([
      { from: 'migrations/015_b.sql', to: 'migrations/020_b.sql' },
      { from: 'migrations/018_c.sql', to: 'migrations/019_c.sql' },
    ]);
  });
});

describe('deployCommit', () => {
  it('is a record that changes no code and leaves the verification as it is', async () => {
    on('zforge/issue-1');
    commit({ 'migrations/017_b.sql': 'b\n' });
    sync();
    const code = await codeSig(async (a) => (await git(a)).stdout, tip('zforge/issue-1'), 'issue-1');
    commit({}, `zforge: evidence for issue-1 (verify)\n\nZforge-Verified-Code: ${code}`);
    sync();
    const parent = tip('zforge/issue-1');
    const at = await deployCommit(git, { tip: parent, changeId: 'issue-1' });
    const read = async (a: string[]): Promise<string> => {
      const r = await git(a);
      if (r.code !== 0) throw new Error(`git ${a[0]}`);
      return r.stdout;
    };
    expect(await codeSig(read, at, 'issue-1')).toBe(await codeSig(read, parent, 'issue-1'));
    expect((await verifiedAt(read, at, 'issue-1', tip('main'))).verified).toBe(true);
    expect(run(['rev-list', '--parents', '-n', '1', at], fr)).toBe(`${at} ${parent}`);
    expect(message(at)).toContain(`\nZforge-Deploy-Began: ${parent}`);
    expect(message(at)).not.toContain('Zforge-Verified-Code');
    expect(isRecord({ subject: run(['log', '-1', '--format=%s', at], fr) })).toBe(true);
    expect(isRecord({ subject: 'zforge: renumber for issue-1' })).toBe(false);
  });
});

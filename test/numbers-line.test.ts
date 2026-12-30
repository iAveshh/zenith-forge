/** The merge line redoes zforge's renaming before it compares (part 1, "How zforge checks its own renaming"). */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bareGit, type RunGit } from '../src/git/branch-update.js';
import { PROTECTED_PATHS } from '../src/install/install.js';
import { turnScope } from '../src/line/scope.js';
import { numberFacts, planInput, planOf, renumberCommit, type OtherChange } from '../src/numbers/git.js';
import { readNumbered, type NumberRule } from '../src/numbers/names.js';

const rules: NumberRule[] = [{ files: ['migrations/*.sql'], afterDeploy: 'ask' }];
const me = { name: 'zforge-bot', email: 'zforge-bot@zforge.invalid' };
let dir: string;
let bare: string;

const env = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' });
const run = (args: string[]): string => execFileSync('git', args, { cwd: dir, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
function commit(files: Record<string, string | null>, message = 'c'): string {
  for (const [p, t] of Object.entries(files)) {
    if (t === null) rmSync(join(dir, p));
    else {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), t);
    }
  }
  run(['add', '-A']);
  run(['commit', '-q', '--allow-empty', '-m', message]);
  return run(['rev-parse', 'HEAD']);
}
const on = (branch: string): void => void run(['switch', '-q', branch]);
function mergeMain(files: Record<string, string> = {}): string {
  try {
    run(['merge', '-q', '--no-commit', 'main']);
  } catch {
    /* conflicts: resolved by `files` */
  }
  return commit(files);
}
function fresh(): RunGit {
  rmSync(bare, { recursive: true, force: true });
  execFileSync('git', ['clone', '-q', '--mirror', dir, bare], { env: env() });
  return bareGit(bare, me);
}
/** An other change's deployed file. */
const deployedElsewhere = (path: string): OtherChange[] => [{ change: 'issue-2', files: [], deployed: [{ file: readNumbered(path, rules)!, at: '2026-12-24T00:00:00Z' }] }];
const factsOf = (git: RunGit, tip: string, base: string, o: { others?: OtherChange[]; rules?: NumberRule[] } = {}) =>
  numberFacts(git, { tip, base, changeId: 'issue-1', rules: o.rules ?? rules, others: o.others ?? [], askedBy: async () => false });

/** zforge's renaming commit on the branch, as a turn's run makes it. */
async function zforgeRenames(o: { others?: OtherChange[]; rules?: NumberRule[] } = {}): Promise<void> {
  const git = fresh();
  const [tip, base] = [run(['rev-parse', 'HEAD']), run(['rev-parse', 'main'])];
  const facts = await factsOf(git, tip, base, o);
  const plan = planOf(facts, { yes: false });
  if (plan.kind !== 'rename') throw new Error(`no renaming: ${plan.kind}`);
  const made = await renumberCommit(git, { tip, base, changeId: 'issue-1', renames: plan.renames, deployed: planInput(facts, false).deployed, protectedPaths: PROTECTED_PATHS });
  if (!('commit' in made)) throw new Error(made.problem);
  run(['fetch', '-q', bare, made.commit]);
  run(['reset', '-q', '--hard', made.commit]);
}

async function scope(codeAt: string, base: string, tip: string, o: { others?: OtherChange[]; rules?: NumberRule[]; without?: boolean } = {}) {
  const git = fresh();
  const numbers = o.without ? {} : { numbers: { atRequest: await factsOf(git, codeAt, base, o), atTip: await factsOf(git, tip, base, o) } };
  return turnScope(git, { codeAt, base, tip, changeId: 'issue-1', protectedPaths: PROTECTED_PATHS, ...numbers });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'numbers-line-'));
  bare = `${dir}-fresh.git`;
  run(['init', '-q', '-b', 'main']);
  commit({ 'migrations/016_a.sql': 'a\n', 'page.txt': 'one\n' });
  run(['switch', '-q', '-c', 'zforge/issue-1']);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(bare, { recursive: true, force: true });
});

const sql = 'create table x;\nalter table x;\n';
/** The change adds 017 and a text that names it; main gets its own 017. */
function meet(mine: Record<string, string> = {}, theirs: Record<string, string> = {}): { codeAt: string; base: string } {
  const codeAt = commit({ 'migrations/017_x.sql': sql, 'readme.txt': 'run 017_x.sql\n', ...mine });
  on('main');
  const base = commit({ 'migrations/017_y.sql': 'y\n', ...theirs });
  on('zforge/issue-1');
  return { codeAt, base };
}

describe('turnScope with numbered files', () => {
  it('accepts zforge\'s renaming with main merged in', async () => {
    const { codeAt, base } = meet();
    await zforgeRenames();
    const tip = mergeMain();
    const got = await scope(codeAt, base, tip);
    expect(got).toEqual({ ok: true, tree: expect.any(String), solved: [], from: expect.any(String) });
    expect(got.from).not.toBe(codeAt);
    // Without the facts the renaming is a change like any other.
    expect(await scope(codeAt, base, tip, { without: true })).toMatchObject({ ok: false, from: codeAt, extra: ['migrations/017_x.sql', 'migrations/018_x.sql', 'readme.txt'] });
  });

  it('refuses a number above the next free one, though nothing else differs', async () => {
    const { codeAt, base } = meet();
    run(['mv', 'migrations/017_x.sql', 'migrations/9999_x.sql']);
    commit({ 'readme.txt': 'run 9999_x.sql\n' });
    const got = await scope(codeAt, base, mergeMain());
    expect(got).toMatchObject({ ok: false, extra: [], numbers: expect.stringMatching(/higher than the next free number/), renumbered: ['migrations/9999_x.sql'] });
  });

  it('counts a deploy of another change for the upper limit, only while that change is open', async () => {
    const { codeAt, base } = meet();
    const others = deployedElsewhere('migrations/018_z.sql');
    await zforgeRenames({ others });
    const tip = mergeMain();
    expect(await scope(codeAt, base, tip, { others })).toMatchObject({ ok: true });
    expect(await scope(codeAt, base, tip)).toMatchObject({ ok: false, extra: [], numbers: expect.stringMatching(/higher than the next free number/) });
  });

  it('names a line that was changed in the renamed file', async () => {
    const { codeAt, base } = meet();
    await zforgeRenames();
    mergeMain();
    const tip = commit({ 'migrations/018_x.sql': 'create table x;\ndrop table users;\n' });
    expect(await scope(codeAt, base, tip)).toMatchObject({ ok: false, extra: ['migrations/018_x.sql'] });
  });

  it('a renaming and a solved conflict leave only the solved file', async () => {
    const { codeAt, base } = meet({ 'page.txt': 'mine\n' }, { 'page.txt': 'theirs\n' });
    await zforgeRenames();
    const tip = mergeMain({ 'page.txt': 'mine and theirs\n' });
    expect(await scope(codeAt, base, tip)).toMatchObject({ ok: true, solved: ['page.txt'] });
  });

  it('accepts two renamings in two turns', async () => {
    const { codeAt } = meet();
    await zforgeRenames();
    mergeMain();
    on('main');
    const base = commit({ 'migrations/018_w.sql': 'w\n' });
    on('zforge/issue-1');
    await zforgeRenames();
    const tip = mergeMain();
    expect(run(['ls-files', 'migrations'])).toContain('019_x.sql');
    expect(await scope(codeAt, base, tip)).toMatchObject({ ok: true, solved: [] });
  });

  it('refuses a renaming of a file whose number was free', async () => {
    const codeAt = commit({ 'migrations/017_x.sql': sql });
    on('main');
    const base = commit({ 'other.txt': 't\n' });
    on('zforge/issue-1');
    run(['mv', 'migrations/017_x.sql', 'migrations/018_x.sql']);
    commit({});
    const got = await scope(codeAt, base, mergeMain());
    expect(got.ok).toBe(false);
    expect(got).toMatchObject({ numbers: expect.stringMatching(/was free/) });
  });

  it('refuses a conflict solved in a file that main added under the same name', async () => {
    const codeAt = commit({ 'migrations/017_x.sql': sql });
    on('main');
    const base = commit({ 'migrations/017_x.sql': 'main\n' });
    on('zforge/issue-1');
    const tip = mergeMain({ 'migrations/017_x.sql': `main\n${sql}` });
    expect(await scope(codeAt, base, tip, { without: true })).toMatchObject({ ok: true });
    expect(await scope(codeAt, base, tip)).toMatchObject({ ok: false, extra: [], numbers: expect.stringMatching(/does not have one/) });
  });

  it('refuses the renaming of a deployed file, and takes it where the rule says renumber', async () => {
    const added = commit({ 'migrations/017_x.sql': sql });
    const codeAt = commit({}, `zforge: deploy for issue-1\n\nZforge-Deploy-Began: ${added}`);
    on('main');
    const base = commit({ 'migrations/017_y.sql': 'y\n' });
    on('zforge/issue-1');
    const free: NumberRule[] = [{ files: ['migrations/*.sql'], afterDeploy: 'renumber' }];
    await zforgeRenames({ rules: free });
    const tip = mergeMain();
    expect(await scope(codeAt, base, tip, { rules: free })).toMatchObject({ ok: true });
    expect(await scope(codeAt, base, tip)).toMatchObject({ ok: false, extra: ['migrations/017_x.sql', 'migrations/018_x.sql'], numbers: expect.stringMatching(/a person/) });
  });
});

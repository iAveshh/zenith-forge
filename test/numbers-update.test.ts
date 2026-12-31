/** Part 1 of the changes that meet, numbered files: `zforge update ...` and `zforge numbers note` against real repositories and a fake gh. */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { numbersNoteCommand } from '../src/cli/numbers.js';
import { updateDone, updatePlan, updateResolveCheck } from '../src/cli/update.js';
import { askedOf } from '../src/numbers/update.js';
import { askNumbersComment, hintNote, problemNumbersComment, renamedNote, renumberedComment, updateNumbersComment } from '../src/numbers/comments.js';
import { freshFixture } from './helpers/fresh-fixture.js';

const RULE = `numberedFiles:\n  - files: ['migrations/*.sql']\n`;
let dir: string;
let origin: string;
let work: string;
let fr: string;
let saved: NodeJS.ProcessEnv;

const env = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' });
const run = (args: string[], cwd = work): string => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

function commit(files: Record<string, string | null>, message = 'x'): string {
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
const on = (branch: string, from = 'main'): void => void run(['switch', '-q', '-C', branch, from]);
const tip = (branch = 'zforge/issue-1'): string => run(['rev-parse', `refs/heads/${branch}`]);
/** The origin and the workflow's fresh repository (which has no remote) hold what the work tree has. */
function sync(): void {
  run(['push', '-q', '--force', origin, 'refs/heads/*:refs/heads/*']);
  run(['fetch', '-q', origin, '+refs/heads/*:refs/heads/*'], fr);
}
const inFr = (args: string[]): string => run(args, fr);
const message = (c: string): string => inFr(['log', '-1', '--format=%B', c]);
const parents = (c: string): string[] => inFr(['log', '-1', '--format=%P', c]).split(' ');
const files = (c: string): string[] => inFr(['ls-tree', '-r', '--name-only', c, '--', 'migrations']).split('\n');
const began = (): void => void commit({}, `zforge: deploy for issue-1\n\nZforge-Deploy-Began: ${run(['rev-parse', 'HEAD'])}`);

const gh = (name: string, value: unknown): void => writeFileSync(join(dir, name), JSON.stringify(value));
const said = (): string[] => (existsSync(join(dir, 'comments.json')) ? (JSON.parse(readFileSync(join(dir, 'comments.json'), 'utf8')) as { body: string }[]).map((c) => c.body) : []);
const calls = (): string => (existsSync(join(dir, 'gh.log')) ? readFileSync(join(dir, 'gh.log'), 'utf8') : '');
/** A person's comment, written after everything that is there (`id` above 2000 sorts it after zforge's). */
const person = (id: number, body: string, o: { login?: string; edited?: boolean } = {}): void => {
  const file = join(dir, 'comments.json');
  const before = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { id: number }[]).filter((c) => c.id !== id) : [];
  const at = `2026-01-0${before.length === 0 ? 1 : 4}T00:00:00Z`;
  gh('comments.json', [...before, { id, body, user: { login: o.login ?? 'alice' }, created_at: at, updated_at: o.edited ? '2026-01-05T00:00:00Z' : at }]);
};
const questions = (): string[] => said().filter((b) => b.startsWith('<!-- zforge:numbers-ask '));
const otherPr = (branch: string): { number: number; head: { ref: string; sha: string; repo: { full_name: string } } } => ({ number: 8, head: { ref: branch, sha: 'a'.repeat(40), repo: { full_name: 'o/r' } } });

const FAKE_GH = `#!/usr/bin/env node
const fs = require('fs');
const D = process.env.FAKE_GH_DIR;
const a = process.argv.slice(2);
fs.appendFileSync(D + '/gh.log', a.join(' ').split('\\n')[0] + '\\n');
const read = (f, d) => (fs.existsSync(D + '/' + f) ? fs.readFileSync(D + '/' + f, 'utf8') : d);
if (a[0] === 'api' && a[1].startsWith('repos/o/r/pulls?state=open')) {
  if (fs.existsSync(D + '/pulls-fail')) process.exit(1);
  process.stdout.write('[' + read('pulls.json', '[]') + ']');
} else if (a[0] === 'api' && a[1] === 'repos/o/r/issues/7/comments') process.stdout.write('[' + read('comments.json', '[]') + ']');
else if (a[0] === 'api' && a[1].endsWith('/permission')) process.stdout.write(JSON.stringify({ permission: a[1].includes('/alice/') ? 'write' : 'read' }));
else if (a[0] === 'api' && a[1].includes('/activity?')) process.stdout.write(read('activity.json', '[[]]'));
else if (a[0] === 'pr' && a[1] === 'comment') {
  const all = JSON.parse(read('comments.json', '[]'));
  all.push({ id: 1000 + all.length, body: a[a.indexOf('--body') + 1], user: { login: 'github-actions[bot]', type: 'Bot' }, created_at: '2026-01-03T00:00:00Z' });
  fs.writeFileSync(D + '/comments.json', JSON.stringify(all));
} else process.exit(1);
`;

async function cli(command: (argv: string[]) => Promise<number>, argv: string[]): Promise<string> {
  let out = '';
  const real = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  try {
    expect(await command(argv)).toBe(0);
  } finally {
    process.stdout.write = real;
  }
  return out.trim();
}

const config = (extra = RULE): string => {
  const file = freshFixture(dir);
  writeFileSync(file, `${readFileSync(file, 'utf8')}${extra}`);
  return file;
};
interface Plan { stage?: string; rules?: string; command?: number; turn?: boolean; numbersOnly?: boolean; base?: string }
async function plan(o: Plan = {}): Promise<{ line: string; words: string[]; renamed: unknown }> {
  sync();
  const out = join(dir, 'renamed.json');
  rmSync(out, { force: true });
  writeFileSync(join(dir, 'protected'), 'zforge.yaml\0');
  const line = await cli(updatePlan, [
    '--git-dir', fr, '--tip', tip(), '--base', o.base ?? tip('main'), '--change', 'issue-1', '--stage', o.stage ?? 'build', '--default-branch', 'main',
    '--protected-file', join(dir, 'protected'), '--repo', 'o/r', '--pr', '7', '--config', config(o.rules), '--renamed-out', out,
    ...(o.command === undefined ? [] : ['--command', String(o.command)]), ...(o.turn ? ['--turn', '--conflicts-out', join(dir, 'conflicts.md')] : []),
    ...(o.numbersOnly ? ['--numbers-only'] : []),
  ]);
  return { line, words: line.split(' '), renamed: existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null };
}

/** issue-1 adds 017; `main` gets `file` afterwards. */
function meet(file = 'migrations/017_main.sql'): void {
  on('zforge/issue-1');
  commit({ 'migrations/017_b.sql': 'b\n', 'src/use.js': "run('017_b.sql');\n" });
  run(['switch', '-q', 'main']);
  commit({ [file]: 'm\n' });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zf-numbers-update-'));
  origin = join(dir, 'o', 'r.git');
  work = join(dir, 'work');
  fr = join(dir, 'fr.git');
  run(['init', '-q', '--bare', '-b', 'main', origin], dir);
  run(['init', '-q', '-b', 'main', work], dir);
  run(['init', '-q', '--bare', '-b', 'none', fr], dir);
  commit({ 'migrations/016_a.sql': 'a\n', 'readme.md': 'hello\n' });
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'gh'), FAKE_GH);
  chmodSync(join(dir, 'bin', 'gh'), 0o755);
  saved = { ...process.env };
  process.env['FAKE_GH_DIR'] = dir;
  process.env['PATH'] = `${join(dir, 'bin')}${delimiter}${process.env['PATH']}`;
  process.env['GITHUB_SERVER_URL'] = `file://${dir}`;
  delete process.env['ZFORGE_GH'];
});
afterEach(() => {
  process.env = saved;
  rmSync(dir, { recursive: true, force: true });
});

describe('update plan with numbered files', { timeout: 60_000 }, () => {
  it('main behind and the same number: a renaming, the merge on top of it, neither verified', async () => {
    meet();
    const r = await plan();
    const [word, c, why, behind] = r.words;
    expect([word, why, behind]).toEqual(['merged', 'behind', '1']);
    const [renaming, base] = parents(c!);
    expect(base).toBe(tip('main'));
    expect(parents(renaming!)).toEqual([tip()]);
    expect(message(renaming!)).toContain('zforge: renumber for issue-1');
    expect(message(renaming!)).toContain('Zforge-Verified-Code: none');
    expect(message(c!)).toContain('Zforge-Verified-Code: none');
    expect(files(c!)).toEqual(['migrations/016_a.sql', 'migrations/017_main.sql', 'migrations/018_b.sql']);
    expect(inFr(['show', `${c}:src/use.js`])).toBe("run('018_b.sql');");
    expect(r.renamed).toEqual([{ from: 'migrations/017_b.sql', to: 'migrations/018_b.sql' }]);
    expect(said()).toEqual([]);
  });

  it('main not behind, the number taken by a begun deploy of another change: the renaming alone', async () => {
    on('zforge/issue-2');
    commit({ 'migrations/017_o.sql': 'o\n' });
    began();
    on('zforge/issue-1');
    commit({ 'migrations/017_b.sql': 'b\n' });
    gh('pulls.json', [otherPr('zforge/issue-2')]);
    const r = await plan();
    expect(r.words.slice(2)).toEqual(['numbers', '0']);
    expect(parents(r.words[1]!)).toEqual([tip()]);
    expect(files(r.words[1]!)).toEqual(['migrations/016_a.sql', 'migrations/018_b.sql']);
  });

  it('two equal numbers after a merge by hand: the renaming alone', async () => {
    meet();
    run(['switch', '-q', 'zforge/issue-1']);
    run(['merge', '-q', '--no-ff', '-m', 'by hand', 'main']);
    const r = await plan({ stage: 'verify' });
    expect(r.words.slice(2)).toEqual(['numbers', '0']);
    expect(files(r.words[1]!)).toEqual(['migrations/016_a.sql', 'migrations/017_main.sql', 'migrations/018_b.sql']);
  });

  it('renames only when due: a command or a turn also at another stage or with automatic updates off', async () => {
    meet();
    expect((await plan({ stage: 'ai-fix' })).line).toBe('none');
    const off = `${RULE}branchUpdate:\n  auto: false\n`;
    expect((await plan({ rules: off })).line).toBe('none');
    person(9, '/zforge update');
    const cmd = await plan({ stage: 'ai-fix', rules: off, command: 9 });
    expect(cmd.words.slice(2)).toEqual(['command', '1']);
    // The renaming carries the command; the merge after it does not.
    const [renaming] = parents(cmd.words[1]!);
    expect(message(renaming!)).toContain('Zforge-Command-Handled: update 9');
    expect(message(cmd.words[1]!)).not.toContain('Zforge-Command-Handled');
    const turn = await plan({ stage: 'done', turn: true });
    expect(turn.words.slice(2)).toEqual(['turn', '1']);
    expect(message(parents(turn.words[1]!)[0]!)).toContain('zforge: renumber for issue-1');
  });

  it('--numbers-only never merges; without the setting it looks at nothing', async () => {
    meet();
    const r = await plan({ stage: 'verify', numbersOnly: true });
    expect(r.words.slice(2)).toEqual(['numbers', '0']);
    expect(parents(r.words[1]!)).toEqual([tip()]);
    rmSync(join(dir, 'gh.log'), { force: true });
    expect((await plan({ stage: 'verify', numbersOnly: true, rules: '', base: 'f'.repeat(40) })).line).toBe('none');
    expect(calls()).toBe('');
  });

  it('without the setting or without a numbered file of its own, no list of pull requests is read', async () => {
    meet();
    expect((await plan({ rules: '' })).words.slice(2)).toEqual(['behind', '1']);
    on('zforge/issue-1');
    commit({ 'src/x.js': 'x\n' });
    await plan();
    expect(calls()).not.toContain('pulls?state=open');
  });

  it('a deployed file in a turn: numbers, and the question once', async () => {
    on('zforge/issue-1');
    commit({ 'migrations/017_b.sql': 'b\n' });
    began();
    run(['switch', '-q', 'main']);
    commit({ 'migrations/018_m.sql': 'm\n' });
    expect((await plan({ stage: 'done', turn: true })).line).toBe('numbers');
    expect((await plan({ stage: 'done', turn: true })).line).toBe('numbers');
    expect(said()).toHaveLength(1);
    expect(said()[0]).toMatch(new RegExp(`^<!-- zforge:numbers-ask ${tip()} [0-9a-f]{16} -->`));
    expect(said()[0]).toContain('migrations/017_b.sql would become migrations/019_b.sql');
    // At another stage without a merge the run goes on.
    expect((await plan({ stage: 'ai-fix' })).line).toBe('none');
  });

  it('a late number at the deploy stage with no renaming due: numbers, and the comment asks for an update', async () => {
    meet('migrations/018_m.sql');
    const r = await plan({ stage: 'await-deploy-approval' });
    expect(r.line).toBe('numbers');
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain(`<!-- zforge:numbers-update ${tip()} -->`);
    expect(said()[0]).toContain('/zforge update');
  });

  it('a read that fails merges nothing', async () => {
    meet();
    writeFileSync(join(dir, 'pulls-fail'), '');
    expect((await plan()).line).toBe('failed');
    person(9, '/zforge update');
    expect((await plan({ command: 9 })).line).toBe('failed');
    expect(said().at(-1)).toContain('Nothing was merged');
  });
});

/** issue-1 has a deployed 017, and main an 018. */
function deployedAndLate(): void {
  on('zforge/issue-1');
  commit({ 'migrations/017_b.sql': 'b\n' });
  began();
  run(['switch', '-q', 'main']);
  commit({ 'migrations/018_m.sql': 'm\n' });
  run(['switch', '-q', 'zforge/issue-1']);
}

describe('/zforge update renumber', { timeout: 60_000 }, () => {
  /** zforge's question, as a turn posts it. */
  const asked = async (): Promise<void> => {
    expect((await plan({ stage: 'done', turn: true })).line).toBe('numbers');
  };

  it('renames the deployed file and records who allowed it', async () => {
    deployedAndLate();
    await asked();
    person(9, '/zforge update renumber');
    const r = await plan({ stage: 'deploy', command: 9 });
    expect(r.words.slice(2)).toEqual(['command', '1']);
    const [renaming] = parents(r.words[1]!);
    expect(message(renaming!)).toContain('Zforge-Renumbered: {"from":"migrations/017_b.sql","to":"migrations/019_b.sql","by":9}');
    expect(files(r.words[1]!)).toContain('migrations/019_b.sql');
  });

  it('records the present file of one an agent renamed, or that it is gone', async () => {
    deployedAndLate();
    run(['mv', 'migrations/017_b.sql', 'migrations/019_b.sql']);
    commit({}, 'moved');
    await asked();
    person(9, '/zforge update renumber');
    const r = await plan({ command: 9 });
    const [renaming] = parents(r.words[1]!);
    expect(message(renaming!)).toContain('Zforge-Renumbered: {"from":"migrations/017_b.sql","to":"migrations/019_b.sql","by":9}');
    expect(inFr(['rev-parse', `${renaming}^{tree}`])).toBe(inFr(['rev-parse', `${tip()}^{tree}`]));

    // Present but late: one line from the deployed name to the newest one.
    run(['switch', '-q', 'main']);
    commit({ 'migrations/020_m.sql': 'm\n' });
    // Other names than the ones asked about: asked again first.
    person(10, '/zforge update renumber');
    expect((await plan({ command: 10 })).line).toBe('numbers');
    person(11, '/zforge update renumber');
    const late = parents((await plan({ command: 11 })).words[1]!)[0]!;
    expect(message(late)).toContain('Zforge-Renumbered: {"from":"migrations/017_b.sql","to":"migrations/021_b.sql","by":11}');
    expect(files(late)).toContain('migrations/021_b.sql');

    run(['switch', '-q', 'zforge/issue-1']);
    commit({ 'migrations/019_b.sql': null, 'migrations/019_other.sql': 'o\n' });
    await asked();
    person(12, '/zforge update renumber');
    const gone = await plan({ command: 12 });
    expect(message(parents(gone.words[1]!)[0]!)).toContain('Zforge-Renumbered: {"from":"migrations/017_b.sql","to":null,"by":12}');
    expect(gone.renamed).toContainEqual({ from: 'migrations/017_b.sql', to: null, entry: 'staging' });
  });

  it('with nothing to do answers as every update', async () => {
    on('zforge/issue-1');
    commit({ 'migrations/017_b.sql': 'b\n' });
    began();
    person(9, '/zforge update renumber');
    expect((await plan({ command: 9 })).line).toBe('uptodate');
  });

  it.each([['an edited comment', { edited: true }], ['a person without write access', { login: 'bob' }]] as const)('%s is a plain update', async (_name, how) => {
    deployedAndLate();
    person(9, '/zforge update renumber', how);
    expect((await plan({ command: 9 })).line).toBe('numbers');
    expect(said().at(-1)).toContain('<!-- zforge:command-handled 9 -->');
    expect(said().at(-1)).toContain('would become');
    expect(said().at(-1)!.includes('your comment was edited')).toBe('edited' in how);
  });
});

describe('the yes is bound to the names shown', { timeout: 60_000 }, () => {
  const turn = async (): Promise<string> => (await plan({ stage: 'done', turn: true })).line;

  it('without a question zforge asks first and renames nothing', async () => {
    deployedAndLate();
    person(9, '/zforge update renumber');
    const r = await plan({ stage: 'deploy', command: 9 });
    expect(r.line).toBe('numbers');
    expect(questions()).toHaveLength(1);
    expect(questions()[0]).toContain('<!-- zforge:command-handled 9 -->');
    expect(questions()[0]).toContain('migrations/017_b.sql would become migrations/019_b.sql');
    expect(questions()[0]).toContain('asks before it renames');
    person(2001, '/zforge update renumber');
    expect((await plan({ command: 2001 })).words.slice(2)).toEqual(['command', '1']);
  });

  it('main moved after the question: nothing is renamed, the question names the new number', async () => {
    deployedAndLate();
    expect(await turn()).toBe('numbers');
    run(['switch', '-q', 'main']);
    commit({ 'migrations/019_n.sql': 'n\n' });
    run(['switch', '-q', 'zforge/issue-1']);
    person(2001, '/zforge update renumber');
    expect((await plan({ command: 2001 })).line).toBe('numbers');
    expect(questions()).toHaveLength(2);
    expect(questions()[1]).toContain('migrations/017_b.sql would become migrations/020_b.sql');
    expect(questions()[1]).toContain('changed since zforge asked');
    person(2002, '/zforge update renumber');
    const r = await plan({ command: 2002 });
    expect(files(r.words[1]!)).toContain('migrations/020_b.sql');
  });

  it('a question that a stranger wrote does not count', async () => {
    deployedAndLate();
    expect(await turn()).toBe('numbers');
    const real = said()[0]!;
    rmSync(join(dir, 'comments.json'));
    gh('comments.json', [{ id: 5, body: real, user: { login: 'mallory' }, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }]);
    person(2001, '/zforge update renumber');
    expect((await plan({ command: 2001 })).line).toBe('numbers');
  });

  it('nothing needs a new name any more: says so, renames nothing, and the next comment goes on', async () => {
    on('zforge/issue-2');
    commit({ 'migrations/017_o.sql': 'o\n' });
    began();
    on('zforge/issue-1');
    commit({ 'migrations/017_b.sql': 'b\n' });
    began();
    gh('pulls.json', [otherPr('zforge/issue-2')]);
    expect(await turn()).toBe('numbers');
    gh('pulls.json', []);
    person(2001, '/zforge update renumber');
    expect((await plan({ command: 2001 })).line).toBe('numbers');
    expect(questions().at(-1)).toContain('no deployed file needs your yes any more');
    person(2002, '/zforge update renumber');
    expect((await plan({ command: 2002 })).line).toBe('uptodate');
  });

  it('the file that asks is no longer due, another deployed one is: one more answer, then the merge goes through', async () => {
    const rules = `numberedFiles:\n  - files: ['migrations/*.sql']\n  - files: ['other/*.sql']\n    afterDeploy: renumber\n`;
    commit({ 'other/001_a.sql': 'a\n' });
    on('zforge/issue-2');
    commit({ 'migrations/017_o.sql': 'o\n' });
    began();
    on('zforge/issue-1');
    commit({ 'migrations/017_b.sql': 'b\n', 'other/002_c.sql': 'c\n' });
    began();
    run(['switch', '-q', 'main']);
    commit({ 'other/003_m.sql': 'm\n' });
    run(['switch', '-q', 'zforge/issue-1']);
    gh('pulls.json', [otherPr('zforge/issue-2')]);
    expect((await plan({ rules, stage: 'done', turn: true })).line).toBe('numbers');
    gh('pulls.json', []);
    person(2001, '/zforge update renumber');
    expect((await plan({ rules, command: 2001 })).line).toBe('numbers');
    expect(questions().at(-1)).toContain('no deployed file needs your yes any more');
    person(2002, '/zforge update renumber');
    const r = await plan({ rules, command: 2002 });
    expect(r.words[0]).toBe('merged');
    expect(r.renamed).toEqual([{ from: 'other/002_c.sql', to: 'other/004_c.sql' }]);
  });

  it('a yes that renamed closes the question, also when no comment says so', async () => {
    deployedAndLate();
    expect(await turn()).toBe('numbers');
    person(2001, '/zforge update renumber');
    const r = await plan({ command: 2001 });
    // As pushed by a local run, or by CI whose comment could not be posted: only the branch tells.
    run(['fetch', '-q', fr, r.words[1]!]);
    run(['merge', '-q', '--ff-only', r.words[1]!]);
    person(2002, '/zforge update renumber');
    expect((await plan({ command: 2002 })).line).toBe('uptodate');
    expect(questions()).toHaveLength(1);
  });

  it('a change that replaced a file of main gets the advice that fits', async () => {
    on('zforge/issue-1');
    commit({ 'migrations/016_a.sql': null });
    commit({ 'migrations/016_a.sql': 'other\n' });
    person(9, '/zforge update');
    expect((await plan({ command: 9 })).line).toBe('numbers');
    const [head] = said().at(-1)!.split('Why:');
    expect(head).toContain("put main's text back");
    expect(head).not.toContain('rename the file by hand');
  });

  it('a plain /zforge update with the question open is answered', async () => {
    deployedAndLate();
    expect(await turn()).toBe('numbers');
    person(2001, '/zforge update');
    expect((await plan({ command: 2001 })).line).toBe('numbers');
    expect(questions()).toHaveLength(2);
    expect(questions()[1]).toContain('<!-- zforge:command-handled 2001 -->');
    expect((await plan({ command: 2001 })).line).toBe('numbers');
    expect(questions()).toHaveLength(2);
  });

  it('the renamed files carry the environment whose entries to correct', async () => {
    deployedAndLate();
    expect(await turn()).toBe('numbers');
    person(2001, '/zforge update renumber');
    const r = await plan({ command: 2001 });
    expect(r.renamed).toEqual([{ from: 'migrations/017_b.sql', to: 'migrations/019_b.sql', entry: 'staging' }]);
    writeFileSync(join(dir, 'r.json'), JSON.stringify(r.renamed));
    rmSync(join(dir, 'comments.json'));
    await cli(updateDone, ['--repo', 'o/r', '--pr', '7', '--change', 'issue-1', '--default-branch', 'main', '--commit', 'b'.repeat(40), '--reason', 'command', '--behind', '1', '--verified', 'no', '--renamed', join(dir, 'r.json')]);
    expect(said()[0]).toContain('Before the next deploy to `staging`');
    expect(said()[0]).toContain('unless you already did');
  });
});

describe('update done with a renaming', { timeout: 60_000 }, () => {
  const done = async (o: { reason: string; behind: number; verified?: string; renames?: unknown }): Promise<string[]> => {
    if (o.renames !== undefined) writeFileSync(join(dir, 'r.json'), JSON.stringify(o.renames));
    await cli(updateDone, ['--repo', 'o/r', '--pr', '7', '--change', 'issue-1', '--default-branch', 'main', '--commit', 'b'.repeat(40), '--reason', o.reason, '--behind', String(o.behind), '--verified', o.verified ?? 'no', '--renamed', join(dir, 'r.json')]);
    return said();
  };
  it('names old and new, with the merge only when there was one; without renames as before', async () => {
    expect(await done({ reason: 'behind', behind: 1 })).toEqual([]);
    const [alone] = await done({ reason: 'numbers', behind: 0, renames: [{ from: 'migrations/017_b.sql', to: 'migrations/018_b.sql' }] });
    expect(alone).toContain(`<!-- zforge:renumbered ${'b'.repeat(40)} -->`);
    expect(alone).toContain('migrations/017_b.sql is now migrations/018_b.sql');
    expect(alone).not.toContain('merged main');
    rmSync(join(dir, 'comments.json'));
    const [merged] = await done({ reason: 'numbers', behind: 2, renames: [{ from: 'a', to: null }] });
    expect(merged).toContain('a is gone');
    expect(merged).toContain('zforge merged main (2 commits)');
    await expect(done({ reason: 'numbers', behind: 0, renames: [] })).rejects.toThrow('--behind');
  });
});

describe('resolve-check from a renaming', { timeout: 60_000 }, () => {
  /** A turn with a conflict and a renaming: the marker merge stands on the renaming commit. */
  async function turn(): Promise<{ marker: string; renaming: string }> {
    meet();
    commit({ 'readme.md': 'main\n' });
    run(['switch', '-q', 'zforge/issue-1']);
    commit({ 'readme.md': 'mine\n' });
    const r = await plan({ stage: 'done', turn: true });
    expect(r.words[0]).toBe('resolve');
    const marker = r.words[1]!;
    expect(r.renamed).toHaveLength(1);
    expect(message(parents(marker)[0]!)).toContain('zforge: renumber for issue-1');
    return { marker, renaming: parents(marker)[0]! };
  }
  /** The builder's solution on top of the marker, or `text` in its place. */
  function solve(marker: string, text: string): string {
    run(['fetch', '-q', fr, marker]);
    run(['switch', '-q', '--detach', marker]);
    const solved = commit({ 'readme.md': text });
    run(['push', '-q', '--force', origin, `HEAD:refs/heads/solved`]);
    run(['fetch', '-q', origin, 'refs/heads/solved'], fr);
    return solved;
  }
  const check = (marker: string, result: string): Promise<string> =>
    cli(updateResolveCheck, ['--git-dir', fr, '--marker', marker, '--tip', tip(), '--base', tip('main'), '--result', result, '--failed', 'no', '--change', 'issue-1', '--default-branch', 'main', '--repo', 'o/r', '--pr', '7']);

  it('ok from a renaming', async () => {
    const { marker } = await turn();
    expect(await check(marker, solve(marker, 'both\n'))).toBe('ok');
  });

  it('puts the branch back when the solution fails', async () => {
    const { marker } = await turn();
    const marked = solve(marker, inFr(['show', `${marker}:readme.md`]));
    gh('activity.json', [[{ before: tip(), after: marked, timestamp: '2026-01-01T00:00:00Z', actor: { login: 'github-actions[bot]' } }]]);
    expect(await check(marker, marked)).toBe('back');
    expect(said().at(-1)).toContain('conflicts in 1 file');
  });

  it('refuses a marker whose first parent is neither the tip nor its renaming', async () => {
    const { marker } = await turn();
    const other = inFr(['commit-tree', `${marker}^{tree}`, '-p', inFr(['commit-tree', `${tip()}^{tree}`, '-p', tip(), '-m', 'another']), '-p', tip('main'), '-m', 'zforge: merge with conflicts: zforge/issue-1']);
    const solved = solve(other, 'both\n');
    expect(await check(other, solved)).not.toBe('ok');
    expect(marker).not.toBe(other);
  });
});

describe('resolve-check: approved tests stay', { timeout: 60_000 }, () => {
  const TEST = "it('a', () => {\n  expect(x()).toBe(4);\n});\n";
  /** A turn with a conflict in readme.md; the change also added a test without a conflict. */
  async function turn(): Promise<string> {
    on('zforge/issue-1');
    commit({ 'readme.md': 'mine\n', 'test/a.test.js': TEST });
    run(['switch', '-q', 'main']);
    commit({ 'readme.md': 'main\n' });
    const r = await plan({ stage: 'done', turn: true, rules: '' });
    expect(r.words[0]).toBe('resolve');
    return r.words[1]!;
  }
  function solve(marker: string, files: Record<string, string>): string {
    run(['fetch', '-q', fr, marker]);
    run(['switch', '-q', '--detach', marker]);
    const solved = commit(files);
    run(['push', '-q', '--force', origin, 'HEAD:refs/heads/solved']);
    run(['fetch', '-q', origin, 'refs/heads/solved'], fr);
    return solved;
  }
  const kept = (): string => join(dir, 'kept.json');
  const check = (marker: string, result: string): Promise<string> =>
    cli(updateResolveCheck, ['--git-dir', fr, '--marker', marker, '--tip', tip(), '--base', tip('main'), '--result', result, '--failed', 'no', '--change', 'issue-1', '--default-branch', 'main', '--repo', 'o/r', '--pr', '7', '--kept-out', kept()]);

  it('ok when no test changed: no list is written', async () => {
    const marker = await turn();
    expect(await check(marker, solve(marker, { 'readme.md': 'both\n' }))).toBe('ok');
    expect(existsSync(kept())).toBe(false);
  });

  it('kept <sha>: the commit puts the test back, and its name is listed', async () => {
    const marker = await turn();
    const result = solve(marker, { 'readme.md': 'both\n', 'test/a.test.js': TEST.replace('toBe(4)', 'toBe(5)') });
    const [word, sha] = (await check(marker, result)).split(' ');
    expect(word).toBe('kept');
    expect(parents(sha!)).toEqual([result]);
    expect(inFr(['show', `${sha}:test/a.test.js`])).toBe(TEST.trim());
    expect(JSON.parse(readFileSync(kept(), 'utf8'))).toEqual(['test/a.test.js']);
    expect(said()).toEqual([]);
  });

  it('a lost test is a problem: the branch is put back and a person is told which', async () => {
    on('zforge/issue-1');
    const T = (...t: string[]): string => t.map((x) => `it('${x}', () => {});\n`).join('\n// -\n// -\n// -\n');
    run(['switch', '-q', 'main']);
    commit({ 'test/b.test.js': T('old') });
    on('zforge/issue-1');
    commit({ 'test/b.test.js': T('old', 'mine') });
    run(['switch', '-q', 'main']);
    commit({ 'test/b.test.js': T('old', 'theirs') });
    const r = await plan({ stage: 'done', turn: true, rules: '' });
    const marker = r.words[1]!;
    const result = solve(marker, { 'test/b.test.js': T('old', 'theirs') });
    gh('activity.json', [[{ before: tip(), after: result, timestamp: '2026-01-01T00:00:00Z', actor: { login: 'github-actions[bot]' } }]]);
    expect(await check(marker, result)).toBe('back');
    expect(said().at(-1)).toContain("a test is gone from test/b.test.js: it('mine', () => {});");
    expect(existsSync(kept())).toBe(false);
  });
});

describe('update done with tests put back', { timeout: 60_000 }, () => {
  const done = (extra: string[]): Promise<string> =>
    cli(updateDone, ['--repo', 'o/r', '--pr', '7', '--change', 'issue-1', '--default-branch', 'main', '--commit', 'b'.repeat(40), '--reason', 'turn', '--behind', '1', '--verified', 'no', ...extra]);
  const SENTENCE = "While it solved the conflicts, zforge's agent had also changed existing tests. zforge put them back:";

  it('names the files, fenced, also with a renaming; without them the comment is as before', async () => {
    await done([]);
    expect(said()[0]).not.toContain(SENTENCE);
    rmSync(join(dir, 'comments.json'));
    writeFileSync(join(dir, 'kept.json'), JSON.stringify(['test/a.test.js', 'test/`b`.js']));
    await done(['--kept', join(dir, 'kept.json')]);
    expect(said()[0]).toContain(`${SENTENCE}\n\n\`\`\`text\ntest/a.test.js\ntest/\`b\`.js\n\`\`\`\n\nIf one of them fails now, the next check decides by the approved spec whether the code or the test has to change.`);
    rmSync(join(dir, 'comments.json'));
    writeFileSync(join(dir, 'r.json'), JSON.stringify([{ from: 'a', to: null }]));
    await done(['--kept', join(dir, 'kept.json'), '--renamed', join(dir, 'r.json')]);
    expect(said()[0]).toContain('a is gone');
    expect(said()[0]).toContain(SENTENCE);
  });
});

describe('numbers note', { timeout: 60_000 }, () => {
  const OWN =
    " zforge itself looks after the numbers of this change's numbered files. A number that another open change has too, that leaves a gap or that is not the one in the spec or the plan is no finding: do not rename such a file and do not stop for it. Two different files of this change with the same number that are no up and down pair are still a finding: zforge does not repair that. Say this too in the question of a checkpoint.";
  const note = async (stage: string, rules = RULE): Promise<string> => {
    sync();
    let out = '';
    const real = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
    try {
      await numbersNoteCommand(['--git-dir', fr, '--tip', tip(), '--base', tip('main'), '--change', 'issue-1', '--stage', stage, '--repo', 'o/r', '--config', config(rules)]);
    } finally {
      process.stdout.write = real;
    }
    return out;
  };

  it('tells the next free number from main, the other branches and the change itself', async () => {
    on('zforge/issue-2');
    commit({ 'migrations/021_o.sql': 'o\n' });
    on('zforge/issue-1');
    commit({ 'migrations/017_b.sql': 'b\n' });
    gh('pulls.json', [otherPr('zforge/issue-2')]);
    expect(await note('draft-plan')).toBe(' The next free number in `migrations` is 022. Use it for a new file, also when the spec or the plan names a lower number; a higher one in the approved spec or plan stays. A file that this change already has keeps its number (zforge gives it another one itself when that is needed), unless two different files of this change that are no up and down pair share one.\n');
    expect(await note('build')).toContain('is 022.');
    // verify and the AI review get no number: they took the change's own file for wrong.
    expect(await note('draft-spec')).toBe('');
    expect(await note('build', '')).toBe('');
    writeFileSync(join(dir, 'pulls-fail'), '');
    expect(await note('build')).toBe('');
    // These two need nothing from GitHub.
    expect(await note('verify')).toBe(`${OWN}\n`);
    expect(await note('ai-review')).toBe(`${OWN}\n`);
  });

  it('tells verify and the AI review nothing when the change has no numbered file', async () => {
    on('zforge/issue-1');
    commit({ 'src.txt': 's\n' });
    expect(await note('verify')).toBe('');
    expect(await note('ai-review')).toBe('');
  });

  it('tells verify and the AI review what was renamed', async () => {
    meet();
    const r = await plan({ stage: 'verify' });
    run(['fetch', '-q', fr, r.words[1]!]);
    run(['switch', '-q', 'zforge/issue-1']);
    run(['merge', '-q', '--ff-only', r.words[1]!]);
    const renamed = ' zforge renamed numbered files of this change: `migrations/017_b.sql` is now `migrations/018_b.sql`. A spec or plan that names the old file is no deviation.';
    expect(await note('ai-review')).toBe(`${OWN}${renamed}\n`);
    expect(await note('verify')).toBe(`${OWN}${renamed}\n`);
    expect(await note('build')).not.toContain('renamed');
  });
});

describe('the texts of numbered files', () => {
  it('leaves a strange name out of a prompt', () => {
    expect(renamedNote([{ from: 'migrations/1_a b.sql', to: 'migrations/2_a b.sql' }, { from: 'm/1_$(x).sql', to: 'm/2_$(x).sql' }, { from: 'm/1_x.sql', to: null }])).toBe('');
    expect(hintNote({ next: { 'mig`rations': '2', 'db/ok': 'V019', '': '3' } })).toBe(' The next free number in `db/ok` is V019. The next free number in the top folder is 3. Use it for a new file, also when the spec or the plan names a lower number; a higher one in the approved spec or plan stays. A file that this change already has keeps its number (zforge gives it another one itself when that is needed), unless two different files of this change that are no up and down pair share one.');
    expect(hintNote({ next: {} })).toBe('');
  });

  it('are stable', () => {
    const tipSha = 'c'.repeat(40);
    const ask = { changeId: 'issue-1', tip: tipSha, defaultBranch: 'trunk', files: [{ from: 'migrations/017_x.sql', to: 'migrations/019_x.sql' }, { from: 'migrations/018_y.sql', to: null }], environment: 'staging' };
    const texts = [
      renumberedComment({ changeId: 'issue-1', commit: tipSha, renames: [{ from: 'migrations/017_x.sql', to: 'migrations/019_x.sql' }], verified: true, merge: { defaultBranch: 'trunk', behind: 1 } }),
      askNumbersComment({ ...ask, inTurn: true, mergeLine: true }),
      askNumbersComment({ ...ask, inTurn: false, mergeLine: false }),
      updateNumbersComment({ changeId: 'issue-1', tip: tipSha, defaultBranch: 'trunk', files: ['migrations/017_x.sql'] }),
      problemNumbersComment({ changeId: 'issue-1', tip: tipSha, defaultBranch: 'trunk', why: 'there is already a file migrations/019_x.sql', command: 9 }),
    ];
    expect(texts).toMatchSnapshot();
    for (const t of texts) expect(t.replace(/<!--.*?-->/g, '')).not.toMatch(/\u2014|\u2013|->|\u2192/);
    expect(texts[1]).toContain('/zforge update renumber');
    expect(texts[1]).toContain('/zforge merge off');
    expect(texts[2]).not.toContain('/zforge merge');
  });
});

describe('whether a question is still open', () => {
  const at = (id: number, body: string, login = 'alice'): { id: number; body: string; login: string; at: string } => ({ id, body, login, at: `2026-01-0${id}T00:00:00Z` });
  const question = at(2, `<!-- zforge:numbers-ask ${'a'.repeat(40)} ${'b'.repeat(16)} -->`, 'github-actions[bot]');
  const comments = [at(1, '/zforge update renumber'), question, at(3, '/zforge update renumber'), at(4, '<!-- zforge:renumbered x -->'), at(5, '/zforge update renumber')];
  const asked = askedOf({ issueComments: async () => comments }, 7, (c) => c.login === 'github-actions[bot]');

  it('is what the yeses of the branch say, not what a comment says', async () => {
    expect((await asked(5, []))?.open).toBe(true);
    expect((await asked(5, [3]))?.open).toBe(false);
    // A yes from before the question answered an earlier one.
    expect((await asked(5, [1]))?.open).toBe(true);
  });
});

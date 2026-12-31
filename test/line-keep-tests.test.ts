/** Approved tests stay as they are when the step `resolve` solves a conflict (src/line/keep-tests.ts), on real repositories. */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bareGit, markerMerge, measure } from '../src/git/branch-update.js';
import { keepTests, type KeptTests } from '../src/line/keep-tests.js';

let dir: string;
let bare: string;
const env = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' });
const run = (args: string[], cwd = dir): string => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

type Files = Record<string, string | Buffer | null>;
function write(files: Files): void {
  for (const [p, t] of Object.entries(files)) {
    if (t === null) rmSync(join(dir, p));
    else {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), t);
    }
  }
}
function commit(files: Files, msg = 'x'): string {
  write(files);
  run(['add', '-A']);
  run(['commit', '-q', '--allow-empty', '-m', msg]);
  return run(['rev-parse', 'HEAD']);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kt-'));
  bare = `${dir}-fresh.git`;
  run(['init', '-q', '-b', 'main']);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(bare, { recursive: true, force: true });
});

interface Met { marker: string; tip: string; base: string; files: string[]; markers: Record<string, string> }

/** `start` on main, then `mine` on the change and `theirs` on main; the merge with its markers, as the builder gets it. */
async function met(start: Files, mine: Files, theirs: Files): Promise<Met> {
  commit({ 'conflict.md': 'start\n', ...start });
  run(['switch', '-q', '-c', 'zforge/issue-1']);
  const tip = commit({ 'conflict.md': 'mine\n', ...mine });
  run(['switch', '-q', 'main']);
  const base = commit({ 'conflict.md': 'theirs\n', ...theirs });
  clone();
  const git = bareGit(bare, { name: 't', email: 't@x' });
  const f = await measure(git, tip, base, []);
  const marker = await markerMerge(git, { f, tip, base, changeId: 'issue-1', defaultBranch: 'main' });
  run(['fetch', '-q', bare, marker]);
  run(['switch', '-q', '--detach', marker]);
  const markers = Object.fromEntries(f.conflicts.map((p) => [p, execFileSync('git', ['show', `${marker}:${p}`], { cwd: dir, encoding: 'utf8' })]));
  return { marker, tip, base, files: f.conflicts, markers };
}
const clone = (): void => {
  rmSync(bare, { recursive: true, force: true });
  execFileSync('git', ['clone', '-q', '--mirror', dir, bare], { env: env(), stdio: 'ignore' });
};

/** The builder's commit on the marker merge (conflict.md is solved unless `solution` says otherwise), then keepTests. */
async function solve(m: Met, solution: Files): Promise<KeptTests & { result: string }> {
  const result = commit({ 'conflict.md': 'both\n', ...solution });
  run(['push', '-q', '--force', bare, 'HEAD:refs/heads/solved']);
  const git = bareGit(bare, { name: 'zforge-bot', email: 'zforge-bot@zforge.invalid' });
  return { ...(await keepTests(git, { marker: m.marker, tip: m.tip, base: m.base, result, files: m.files, changeId: 'issue-1' })), result };
}
const at = (commitId: string, path: string): Buffer => execFileSync('git', ['--git-dir', bare, 'show', `${commitId}:${path}`]);
const text = (commitId: string, path: string): string => at(commitId, path).toString('utf8');
const modeAt = (commitId: string, path: string): string => execFileSync('git', ['--git-dir', bare, 'ls-tree', commitId, '--', path], { encoding: 'utf8' }).slice(0, 6);

const API = [
  "it('returns exactly four fields', () => {",
  '  const o = get();',
  '  expect(Object.keys(o)).toHaveLength(4);',
  "  expect(o).toEqual({ a: 1, b: 2, c: 3, d: 4 });",
  '});',
  '',
].join('\n');
const API_CHANGED = API.replace('four', 'five').replace('toHaveLength(4)', 'toHaveLength(5)').replace('d: 4 }', 'd: 4, e: 5 }');

describe('keepTests: a test file without a conflict', { timeout: 60_000 }, () => {
  it("the trial's case: a changed title and two changed expectations go back, the solved file stays", async () => {
    const m = await met({}, { 'test/api.test.js': API }, {});
    const r = await solve(m, { 'test/api.test.js': API_CHANGED, 'conflict.md': 'four or five\n' });
    expect(r.files).toEqual(['test/api.test.js']);
    expect(r.lost).toEqual([]);
    expect(text(r.commit!, 'test/api.test.js')).toBe(API);
    expect(text(r.commit!, 'conflict.md')).toBe('four or five\n');
    const log = execFileSync('git', ['--git-dir', bare, 'log', '-1', '--format=%P%n%an%n%B', r.commit!], { encoding: 'utf8' });
    expect(log.split('\n').slice(0, 3)).toEqual([r.result, 'zforge-bot', 'zforge: keep the tests of zforge/issue-1']);
    expect(log).not.toContain('Zforge-');
  });

  it('added lines go back too: they can change what a test checks; a new test file goes', async () => {
    const m = await met({}, { 'test/api.test.js': API }, {});
    const r = await solve(m, { 'test/api.test.js': API.replace('const o = get();\n', 'const o = get();\n  o.d = 4;\n'), 'test/new.test.js': "it('new', () => {});\n" });
    expect(r.files).toEqual(['test/api.test.js', 'test/new.test.js']);
    expect(text(r.commit!, 'test/api.test.js')).toBe(API);
    expect(execFileSync('git', ['--git-dir', bare, 'ls-tree', '--name-only', r.commit!, '--', 'test/new.test.js'], { encoding: 'utf8' })).toBe('');
  });

  it.each([
    ['without a final line break', 'test/a.test.js', "it('a', () => {\n  expect(1).toBe(1);\n});"],
    ['with CRLF', 'test/a.test.js', "it('a', () => {\r\n  expect(1).toBe(1);\r\n});\r\n"],
    ['with a space in its name', 'test/a b.test.js', "it('a', () => {\n  expect(1).toBe(1);\n});\n"],
    ['with a non-ASCII name and text', 'test/ü.test.js', "it('grüße', () => {\n  expect(1).toBe('ü');\n});\n"],
    ['that starts with a byte order mark', 'test/bom.test.js', "\ufeffit('a', () => {\n  expect(1).toBe(1);\n});\n"],
  ])('a file %s goes back byte for byte', async (_what, path, content) => {
    const m = await met({}, { [path]: content }, {});
    const r = await solve(m, { [path]: content.replace('expect(1)', 'expect(2)') });
    expect(r.files).toEqual([path]);
    expect(at(r.commit!, path).equals(Buffer.from(content, 'utf8'))).toBe(true);
  });

  it('a file whose mode the builder changed, a binary one and a deleted one are put back whole', async () => {
    const binary = Buffer.from([0, 1, 2, 255, 10, 3]);
    const m = await met({}, { 'test/run.test.sh': 'echo\n', 'test/data.bin': binary, 'test/gone.test.js': API }, {});
    chmodSync(join(dir, 'test/run.test.sh'), 0o755);
    const r = await solve(m, { 'test/run.test.sh': 'echo\necho more\n', 'test/data.bin': Buffer.from([0, 9]), 'test/gone.test.js': null });
    expect(r.files).toEqual(['test/data.bin', 'test/gone.test.js', 'test/run.test.sh']);
    expect(modeAt(r.commit!, 'test/run.test.sh')).toBe('100644');
    expect(text(r.commit!, 'test/run.test.sh')).toBe('echo\n');
    expect(at(r.commit!, 'test/data.bin').equals(binary)).toBe(true);
    expect(text(r.commit!, 'test/gone.test.js')).toBe(API);
  });

  it('product code and evidence are never touched; no change gives nothing', async () => {
    const m = await met({}, { 'src/a.js': 'a\n', 'zforge-evidence/issue-1/test-output.txt': 'x\n', 'test/api.test.js': API }, {});
    const r = await solve(m, { 'src/a.js': 'b\n', 'zforge-evidence/issue-1/test-output.txt': 'y\n' });
    expect(r).toMatchObject({ commit: null, files: [], lost: [] });
  });
});

const lines = (...l: string[]): string => l.map((x) => `${x}\n`).join('');
/** A test file that conflicts in the expected value of one test, between two other tests. */
const T = (value: string): string => lines("it('first', () => {", '  expect(first()).toBe(1);', '});', '', "it('middle', () => {", `  expect(middle()).toBe(${value});`, '});', '', "it('last', () => {", '  expect(last()).toBe(3);', '});');
const conflicting = (): Promise<Met> => met({ 'test/x.test.js': T('0') }, { 'test/x.test.js': T('1') }, { 'test/x.test.js': T('2') });
/** The marker file with every conflict block replaced by `by`. */
const solved = (marker: string, ...by: string[]): string => {
  let i = 0;
  return marker.replace(/^<<<<<<< [\s\S]*?^>>>>>>> .*\n/gm, () => by[i++]!);
};

describe('keepTests: a test file with a conflict', { timeout: 60_000 }, () => {
  it('a changed line outside the block goes back; the solved block and an added line stay', async () => {
    const m = await conflicting();
    const marker = m.markers['test/x.test.js']!;
    const good = solved(marker, '  expect(middle()).toBe(12);\n').replace("it('last'", "// added\nit('last'");
    const r = await solve(m, { 'test/x.test.js': good.replace('toBe(3)', 'toBe(4)') });
    expect(r.files).toEqual(['test/x.test.js']);
    expect(r.lost).toEqual([]);
    expect(text(r.commit!, 'test/x.test.js')).toBe(good);
  });

  it('a solved block alone, and a line changed directly beside it, stay', async () => {
    const m = await conflicting();
    const beside = solved(m.markers['test/x.test.js']!, '  expect(middle()).toBe(12);\n');
    const r = await solve(m, { 'test/x.test.js': beside.replace('toBe(12);\n});', 'toBe(12);\n}, 10_000);') });
    expect(r).toMatchObject({ commit: null, files: [], lost: [] });
  });

  it('blocks at the first and the last line, and a changed line between them', async () => {
    const F = (a: string, z: string): string => lines(`const first = ${a};`, ...Array.from({ length: 4 }, (_, i) => `const x${i} = ${i};`), 'const keep = 2;', ...Array.from({ length: 4 }, (_, i) => `const y${i} = ${i};`), `const last = ${z};`);
    const m = await met({ 'test/x.test.js': F('0', '0') }, { 'test/x.test.js': F('1', '1') }, { 'test/x.test.js': F('2', '2') });
    const good = solved(m.markers['test/x.test.js']!, 'const first = 12;\n', 'const last = 12;\n');
    const r = await solve(m, { 'test/x.test.js': good.replace('keep = 2', 'keep = 9') });
    expect(text(r.commit!, 'test/x.test.js')).toBe(good);
  });

  it('removed lines outside a block go back, also in CRLF text without a final line break', async () => {
    const crlf = (v: string): string => T(v).replace(/\n$/, '').replace(/\n/g, '\r\n');
    const m = await met({ 'test/x.test.js': crlf('0') }, { 'test/x.test.js': crlf('1') }, { 'test/x.test.js': crlf('2') });
    const good = solved(m.markers['test/x.test.js']!, '  expect(middle()).toBe(12);\r\n');
    const r = await solve(m, { 'test/x.test.js': good.replace('  expect(first()).toBe(1);\r\n', '') });
    expect(at(r.commit!, 'test/x.test.js').equals(Buffer.from(good, 'utf8'))).toBe(true);
  });

  it('a file that is not UTF-8 is left as the builder wrote it', async () => {
    const latin = (v: string): Buffer => Buffer.from(T(v).replace("'first'", "'\xfcber'"), 'latin1');
    const m = await met({ 'test/x.test.js': latin('0') }, { 'test/x.test.js': latin('1') }, { 'test/x.test.js': latin('2') });
    const r = await solve(m, { 'test/x.test.js': Buffer.from('changed\n') });
    expect(r).toMatchObject({ commit: null, files: [], lost: [] });
  });
});

/** A test file with `tests`; both sides add at its end. */
const suite = (...tests: string[]): string => lines("import x from 'x';", ...tests.flatMap((t) => ['', `it('${t}', () => {`, `  run('${t}');`, '});']));
const lostCase = async (o: string[], t: string[], b: string[], r: string[]): Promise<KeptTests> => {
  const m = await met({ 'test/x.test.js': suite(...o) }, { 'test/x.test.js': suite(...t) }, { 'test/x.test.js': suite(...b) });
  return solve(m, { 'test/x.test.js': suite(...r) });
};

describe('keepTests: a lost test', { timeout: 60_000 }, () => {
  it('a new test of the change is lost: named, and nothing is committed', async () => {
    const r = await lostCase(['a'], ['a', 'mine'], ['a', 'theirs'], ['a', 'theirs']);
    expect(r).toMatchObject({ commit: null, lost: [{ file: 'test/x.test.js', test: "it('mine', () => {" }] });
  });

  it('a new test of the default branch is lost', async () => {
    const r = await lostCase(['a'], ['a', 'mine'], ['a', 'theirs'], ['a', 'mine']);
    expect(r.lost).toEqual([{ file: 'test/x.test.js', test: "it('theirs', () => {" }]);
  });

  it('both tests kept: nothing is lost', async () => {
    const r = await lostCase(['a'], ['a', 'mine'], ['a', 'theirs'], ['a', 'mine', 'theirs']);
    expect(r.lost).toEqual([]);
  });

  it('a test that one side removed is not lost', async () => {
    const r = await lostCase(['a', 'old'], ['a', 'mine'], ['a', 'old', 'theirs'], ['a', 'mine', 'theirs']);
    expect(r.lost).toEqual([]);
  });

  it('a title that both sides renamed may have a third name, but a further test may not go', async () => {
    const third = await lostCase(['a', 'e'], ['b', 'e'], ['c', 'e'], ['d', 'e']);
    expect(third.lost).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    run(['init', '-q', '-b', 'main']);
    const gone = await lostCase(['a', 'e'], ['b', 'e'], ['c', 'e'], ['d']);
    expect(gone.lost.map((l) => l.test)).toContain("it('e', () => {");
    expect(gone.commit).toBeNull();
  });
});

/** Both sides add `mine` and `theirs` at the end of the file; the builder's solution has `result` in place of both. */
const added = async (path: string, mine: string, theirs: string, result: string): Promise<KeptTests> => {
  const start = 'start\n';
  const m = await met({ [path]: start }, { [path]: start + mine }, { [path]: start + theirs });
  return solve(m, { [path]: start + result });
};
const js = (title: string, head = '() => {'): string => `it(${title}, ${head}\n  run();\n});\n`;
const java = (name: string, body = '1'): string => `  @Test\n  // why\n  @Tag("x")\n  void ${name}() { run(${body}); }\n`;
const py = (name: string, args = '', body = '1'): string => `def ${name}(${args}):\n    run(${body})\n`;

describe('keepTests: a test is known by its title or its function name', { timeout: 60_000 }, () => {
  it.each([
    ['async added', 'test/x.test.js', js("'mine'"), js("'theirs'"), js("'mine'", 'async () => {') + js("'theirs'")],
    ['the quote style changed', 'test/x.test.js', js("'mine'"), js("'it\\'s theirs'"), js('"mine"') + js('"it\'s theirs"')],
    ['a pytest parameter added', 'tests/test_x.py', py('test_mine'), py('test_theirs'), py('test_mine', 'db="memory"') + py('test_theirs', 'db')],
    ['the same Java method added by both, joined into one', 'src/test/ATest.java', java('same', '1'), java('same', '2'), java('same', '3')],
  ])('%s is no loss', async (_what, path, mine, theirs, result) => {
    expect((await added(path, mine, theirs, result)).lost).toEqual([]);
  });

  it.each([
    ['one of two new Java methods', 'src/test/ATest.java', java('mine'), java('theirs'), java('mine'), 'theirs'],
    ['a new pytest function', 'tests/test_x.py', py('test_mine'), py('test_theirs'), py('test_mine'), 'def test_theirs():'],
  ])('%s dropped is a loss', async (_what, path, mine, theirs, result, test) => {
    expect((await added(path, mine, theirs, result)).lost).toEqual([{ file: path, test }]);
  });

  it.each([
    ['it.each table', 'test/x.test.js', 'it.each([\n  [1],\n])(title, check);\n'],
    ['t.Run', 'x_test.go', 't.Run(tc.name, func(t *testing.T) {\n\trun(t)\n})\n'],
  ])('a %s without a title that is dropped is not refused', async (_what, path, table) => {
    expect((await added(path, table, 'other := 2\n', 'other := 3\n')).lost).toEqual([]);
  });

  it('a file that one side does not have at this path is not checked', async () => {
    const m = await met({ 'test/x.test.js': js("'a'") }, { 'test/x.test.js': js("'a'") + js("'mine'") }, { 'test/x.test.js': js("'a'") + js("'theirs'") });
    run(['rm', '-rqf', '.']);
    const without = run(['commit-tree', run(['write-tree']), '-p', m.base, '-m', 'without']);
    run(['reset', '-q', '--hard', m.marker]);
    const marker = commit({ 'test/x.test.js': `<<<<<<< ${m.tip}\n${js("'mine'")}=======\n>>>>>>> ${without}\n` });
    clone();
    const result = commit({ 'test/x.test.js': '' });
    run(['push', '-q', '--force', bare, 'HEAD:refs/heads/solved', `${without}:refs/heads/without`]);
    const git = bareGit(bare, { name: 't', email: 't@x' });
    const r = await keepTests(git, { marker, tip: m.tip, base: without, result, files: ['test/x.test.js'], changeId: 'issue-1' });
    expect(r.lost).toEqual([]);
  });
});

/** One test of each form that has a name. */
const call = (head: string) => (name: string): string => `${head}${name}', () => {\n  run();\n});\n`;
const jvm = (head: string) => (name: string): string => `${head}${name}() { run(); }\n`;

describe('keepTests: where no name is sure, none is given', { timeout: 60_000 }, () => {
  const inline = (title: string, arg: string): string => `it(${title}, () => expect(f('${arg}')).toBe(1));\n`;
  const each = (name: string, value: string): string => `it.each(['${value}', 'b)'])('${name} %s', check);\n`;
  const template = (name: string, value: string): string => 'test.each`a|${\'' + value + '\'}`(\'' + name + ' $a\', check);\n';
  const csv = (name: string, row: string): string => `  @ParameterizedTest\n  @CsvSource({\n    "${row}",\n  })\n  void ${name}(int a, int b) {}\n`;
  const kotlin = (name: string, check = 'assertEquals'): string => `  @Test\n  fun \`returns ${name}\`() = ${check}(4, f())\n`;

  it.each([
    ['a title that is a constant', 'test/x.test.js', inline('A', 'a'), inline('B', 'c'), inline('A', 'x') + inline('B', 'y')],
    ['a changed value in an each table', 'test/x.test.js', each('mine', 'a'), each('theirs', 'c'), each('mine', 'x') + each('theirs', 'y')],
    ['a changed value in a template table', 'test/x.test.js', template('mine', 'q'), template('theirs', 'r'), template('mine', 'x') + template('theirs', 'y')],
    ['a changed condition of skipIf', 'test/x.test.js', "it.skipIf(os === 'a')('mine', check);\n", "it.skipIf(os === 'b')('theirs', check);\n", "it.skipIf(os === 'c')('mine', check);\nit.skipIf(os === 'd')('theirs', check);\n"],
    ['a changed row of an annotation over several lines', 'src/test/ATest.java', csv('mine', '1, 2'), csv('theirs', '3, 4'), csv('mine', '1, 3') + csv('theirs', '3, 5')],
    ['a changed body of a Kotlin test', 'src/test/ATest.kt', kotlin('four'), kotlin('five'), kotlin('four', 'assertSame') + kotlin('five', 'assertSame')],
  ])('%s is no loss', async (_what, path, mine, theirs, result) => {
    expect((await added(path, mine, theirs, result)).lost).toEqual([]);
  });

  it.each([
    ['a Kotlin backtick test', 'src/test/ATest.kt', kotlin('four'), kotlin('five'), 'returns five'],
    ['an each test with a title', 'test/x.test.js', each('mine', 'a'), each('theirs', 'c'), each('theirs', 'c').trim()],
  ])('%s that is dropped is a loss', async (_what, path, mine, theirs, test) => {
    expect((await added(path, mine, theirs, mine)).lost).toEqual([{ file: path, test }]);
  });

  it.each([
    ['Go func', 'x_test.go', (n: string) => `func Test${n}(t *testing.T) {\n\trun(t)\n}\n`],
    ['Go t.Run', 'x_test.go', (n: string) => `t.Run("${n}", func(t *testing.T) { run(t) })\n`],
    ['Rust', 'tests/x.rs', (n: string) => `#[test]\nfn ${n}() { run(); }\n`],
    ['Rust pub(crate)', 'tests/x.rs', (n: string) => `#[test]\npub(crate) fn ${n}() { run(); }\n`],
    ['C# Fact', 'src/ATests.cs', jvm('  [Fact]\n  public void ')],
    ['C# Theory', 'src/ATests.cs', (n: string) => `  [Theory]\n  [InlineData("a)", 2)]\n  public void ${n}(string a, int b) {}\n`],
    ['Java on one line', 'src/test/ATest.java', jvm('  @Test void ')],
    ['JS double quotes', 'test/x.test.js', (n: string) => `it("${n}", check);\n`],
    ['JS backticks', 'test/x.test.js', (n: string) => `it(\`${n}\`, check);\n`],
    ['JS it.only', 'test/x.test.js', call("it.only('")],
    ['Ruby', 'spec/x_spec.rb', (n: string) => `it '${n}' do\n  run\nend\n`],
  ])('%s: a dropped test is noticed', async (_what, path, test) => {
    expect((await added(path, test('Mine'), test('Theirs'), test('Mine'))).lost).toHaveLength(1);
  });

  it('very long lines cost little time, and a test beside them is still found', async () => {
    const long = `it(${'\\"'.repeat(80_000)}\n@Test\n${'a'.repeat(160_000)}\n`;
    const m = await met({ 'test/x.test.js': long }, { 'test/x.test.js': long + js("'mine'") }, { 'test/x.test.js': long + js("'theirs'") });
    const started = Date.now();
    const r = await solve(m, { 'test/x.test.js': long + js("'theirs'") });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(r.lost.map((l) => l.test)).toEqual(["it('mine', () => {"]);
  });
});

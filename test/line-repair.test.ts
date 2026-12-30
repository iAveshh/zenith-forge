import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import type { ZforgeConfig } from '../src/config/schema.js';
import { bareGit } from '../src/git/branch-update.js';
import { PROTECTED_PATHS } from '../src/install/install.js';
import { TEST_START } from '../src/evidence/test-integrity.js';
import { smallRepair, touchedByEither } from '../src/line/repair.js';

const config = loadConfig('test/fixtures/zforge.valid.yaml');
const limit = (repairLines: number): ZforgeConfig => ({ ...config, mergeLine: { ...config.mergeLine, repairLines } });
/** `n` numbered lines, with the text of some replaced. */
const lines = (n: number, o: Record<number, string> = {}): string => Array.from({ length: n }, (_, i) => `${o[i + 1] ?? `line ${i + 1}`}\n`).join('');

let dir: string;
let bare: string;
let codeAt: string;
let base: string;
const env = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' });
const run = (args: string[]): string => execFileSync('git', args, { cwd: dir, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
function write(files: Record<string, string>): void {
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), t);
  }
}
function commit(files: Record<string, string> = {}): string {
  write(files);
  run(['add', '-A']);
  run(['commit', '-q', '--allow-empty', '-m', 'c']);
  return run(['rev-parse', 'HEAD']);
}
/** The change (`mine`) and main (`theirs`), from one start; then main is merged into the change. */
function setup(mine: Record<string, string>, theirs: Record<string, string>, start: Record<string, string> = {}): void {
  commit({ 'zforge.yaml': 'x: 1\n', 'src/untouched.ts': lines(9), ...start });
  run(['switch', '-q', '-c', 'zforge/issue-1']);
  codeAt = commit(mine);
  run(['switch', '-q', 'main']);
  base = commit(theirs);
  run(['switch', '-q', 'zforge/issue-1']);
  run(['merge', '-q', '--no-edit', 'main']);
}
/** The repair of the present tip, as the merge step asks for it: `files` differ from what the merge gives. */
async function judge(o: { config?: ZforgeConfig; files?: string[] } = {}) {
  const tip = run(['rev-parse', 'HEAD']);
  const tree = run(['merge-tree', '--write-tree', codeAt, base]);
  const files = o.files ?? run(['diff', '--name-only', '--no-renames', tree, tip]).split('\n').filter((n) => n !== '' && !n.startsWith('zforge-evidence/issue-1/'));
  rmSync(bare, { recursive: true, force: true });
  execFileSync('git', ['clone', '-q', '--bare', dir, bare], { env: env() });
  return smallRepair(bareGit(bare), { tree, codeAt, base, tip, changeId: 'issue-1', files, protectedPaths: PROTECTED_PATHS, config: o.config ?? config });
}
const refused = async (why: RegExp, o?: Parameters<typeof judge>[0]): Promise<void> => {
  expect(await judge(o)).toEqual({ ok: false, why: expect.stringMatching(why) });
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'repair-'));
  bare = `${dir}-fresh.git`;
  run(['init', '-q', '-b', 'main']);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(bare, { recursive: true, force: true });
});

describe('smallRepair', () => {
  /** mine.ts is the change's, theirs.ts is main's. */
  const usual = (mine: Record<string, string> = {}, theirs: Record<string, string> = {}, start: Record<string, string> = {}): void =>
    setup({ 'src/mine.ts': lines(9, { 2: 'mine' }), ...mine }, { 'src/theirs.ts': lines(9, { 2: 'theirs' }), ...theirs }, { 'src/mine.ts': lines(9), 'src/theirs.ts': lines(9), ...start });

  it('allows a small edit in a file the change had changed and one that main changed', async () => {
    usual();
    commit({ 'src/mine.ts': lines(9, { 2: 'mine', 5: 'adapted' }), 'src/theirs.ts': `${lines(9, { 2: 'theirs' })}added\n` });
    expect(await judge()).toEqual({ ok: true, files: [{ file: 'src/mine.ts', lines: 2 }, { file: 'src/theirs.ts', lines: 1 }] });
  });

  it('refuses a file that neither side changed', async () => {
    usual();
    commit({ 'src/untouched.ts': lines(9, { 1: 'x' }) });
    await refused(/neither/);
  });

  it('refuses a file the caller names that does not differ', async () => {
    usual();
    await refused(/./, { files: ['src/mine.ts'] });
    await refused(/./, { files: [] });
  });

  it('counts added and removed lines against mergeLine.repairLines', async () => {
    usual();
    commit({ 'src/mine.ts': `${lines(9, { 2: 'mine' })}${lines(40)}` });
    expect(await judge()).toMatchObject({ ok: true });
    commit({ 'src/mine.ts': `${lines(9, { 2: 'mine' })}${lines(41)}` });
    await refused(/^it changes 41 lines, and at most 40 are allowed \(mergeLine.repairLines\)$/);
    commit({ 'src/mine.ts': lines(9, { 2: 'mine', 3: 'x' }) });
    expect(await judge({ config: limit(2) })).toMatchObject({ ok: true });
    await refused(/at most 1 are allowed/, { config: limit(1) });
    await refused(/off \(mergeLine.repairLines: 0\)/, { config: limit(0) });
  });

  it('refuses more than 100 characters for each allowed line', async () => {
    usual();
    commit({ 'src/mine.ts': `${lines(9, { 2: 'mine' })}${'x'.repeat(4001)}\n` });
    await refused(/4001 characters, and at most 4000/);
  });

  it('refuses a protected file, also one that main has in the tip but not in the merge result', async () => {
    usual({ 'zforge.yaml': 'x: mine\n' });
    commit({ 'zforge.yaml': 'x: 1\n' });
    await refused(/protected/);
  });

  it.each([
    ['.github/x', /\.github/], ['.GitHub/x', /\.github/], ['package.json', /package, lock or Docker/], ['web/Dockerfile', /package, lock or Docker/], ['go.sum', /package, lock or Docker/],
    ['zforge-evidence/issue-9/spec.md', /./],
  ])('refuses %s', async (file, why) => {
    usual({}, { [file]: 'a\n' });
    commit({ [file]: 'b\n' });
    await refused(why);
  });

  it('refuses a binary file, and .gitattributes of the branch hides no lines', async () => {
    usual();
    commit({ 'src/mine.ts': 'a\0b\n' });
    await refused(/not text/);
    commit({ 'src/mine.ts': lines(60), '.gitattributes': '*.ts binary\n' });
    await refused(/^it changes \d+ lines/, { files: ['src/mine.ts'] });
  });

  it('refuses content and names that are not UTF-8', async () => {
    usual();
    writeFileSync(join(dir, 'src/mine.ts'), Buffer.from([0x61, 0xff, 0x0a]));
    commit();
    await refused(/not text/);
  });

  it('refuses a deleted file, a file that comes back, a new mode and a symlink', async () => {
    setup({ 'src/mine.ts': 'm\n' }, { 'src/theirs.ts': 't\n' }, { 'src/theirs.ts': 'o\n', 'src/gone.ts': 'g\n' });
    run(['rm', '-q', 'src/theirs.ts']);
    commit();
    await refused(/adds, deletes/);
    run(['reset', '-q', '--hard', 'HEAD~1']);
    chmodSync(join(dir, 'src/theirs.ts'), 0o755);
    commit();
    await refused(/adds, deletes/);
    run(['reset', '-q', '--hard', 'HEAD~1']);
    rmSync(join(dir, 'src/theirs.ts'));
    symlinkSync('mine.ts', join(dir, 'src/theirs.ts'));
    commit();
    await refused(/adds, deletes/);
  });

  it('refuses a file that main deleted and that comes back', async () => {
    commit({ 'src/gone.ts': 'g\n', 'src/mine.ts': 'o\n' });
    run(['switch', '-q', '-c', 'zforge/issue-1']);
    codeAt = commit({ 'src/mine.ts': 'm\n' });
    run(['switch', '-q', 'main']);
    run(['rm', '-q', 'src/gone.ts']);
    base = commit();
    run(['switch', '-q', 'zforge/issue-1']);
    run(['merge', '-q', '--no-edit', 'main']);
    commit({ 'src/gone.ts': 'g\n' });
    await refused(/adds, deletes/);
  });

  it('refuses a skipped or focused test', async () => {
    usual({ 'test/mine.test.ts': "it('a', () => {});\n" });
    commit({ 'test/mine.test.ts': "it.skip('a', () => {});\n" });
    await refused(/skips or focuses/);
  });

  it('refuses a repair that removes a test of the change itself', async () => {
    const both = "it('a', () => {});\nit('b', () => {});\n";
    usual({ 'test/mine.test.ts': both });
    commit({ 'test/mine.test.ts': "it('a', () => {});\n" });
    await refused(/^it removes a test$/);
    // A renamed test and a changed line inside one stay allowed.
    commit({ 'test/mine.test.ts': "it('a', () => { x(); });\nit('b, renamed', () => {});\n" });
    expect(await judge()).toMatchObject({ ok: true });
  });

  it.each([
    'it(', 'test(', 'describe(', 'context(', 'specify(', 'it.each([1])(', 'it.each`', 'test.only(', 'it.concurrent(', 'test.describe(', 'scenario(',
    'def test_a(self):', 'async def test_a():', 'func TestA(t *testing.T) {', '@Test', '@ParameterizedTest', '[Fact]', '[Theory]', '[Test]', '[TestMethod]',
    '#[test]', '#[tokio::test]', 'fn test_a() {', 'it "adds" do', "it 'adds' do", 'test "adds" do',
    'it.each<T>([1])(', 'test<T>(', 'it.for([1])(', 'test.sequential(', 'it.runIf(x)(', 'suite(', "Deno.test('a', f)", 't.Run("a", f)',
    'def testAdds(self):', 'public function testAdds()', 'func testAdds() {', '@RepeatedTest(3)', '@org.junit.jupiter.api.Test', '[TestCase(1)]',
    '#[Test]', '@Override @Test', 'export async function testAdds() {', 'pub async fn test_a() {', 'RSpec.describe "x" do',
  ])('counts %s as the start of a test', async (start) => {
    usual({ 'test/mine.test.ts': `x\n  ${start}\ny\n` });
    commit({ 'test/mine.test.ts': 'x\ny\n' });
    await refused(/^it removes a test$/);
  });

  it.each([
    ["it('b', f);", "// it('b', f);"],
    ["it('b', f);", " * it('b', f);"],
    ["it('b', f);", "/* it('b', f); */"],
    ["it('b', f);", "const n = 'it(';"],
    ['def test_a():', '# def test_a():'],
    ['func TestA(t *testing.T) {', '// func TestA(t *testing.T) {'],
    ['@Test', '// @Test'],
    ['#[test]', '// #[test]'],
  ])('%s turned into %s counts as removed', async (from, to) => {
    usual({ 'test/mine.test.ts': `x\n${from}\ny\n` });
    commit({ 'test/mine.test.ts': `x\n${to}\ny\n` });
    await refused(/^it removes a test$/);
  });

  it.each(['it "', 'it(', "it '", '@a', '@a.', '@a(', 'export ', ' ', 'it.each', 'describe "do', '#[', '@Test(', 'func '])('judges a 100,000 character line of %j within a second', (part) => {
    const line = part.repeat(Math.ceil(100_000 / part.length));
    const from = Date.now();
    for (const text of [line, `it "${line}`, `${line}x`]) TEST_START.test(text);
    expect(Date.now() - from).toBeLessThan(1000);
  });

  it('refuses a hostile line by its length, within a second', async () => {
    usual({ 'test/mine.test.ts': 'x\n' });
    commit({ 'test/mine.test.ts': `${'it "'.repeat(25_000)}\n` });
    const from = Date.now();
    await refused(/^it changes 100001 characters/);
    expect(Date.now() - from).toBeLessThan(1000);
  });

  describe.each([
    ['src/lib.rs', '#[cfg(test)]', '#[test]\nfn adds() {}', '#[ignore]\n#[test]\nfn adds() {}'],
    ['src/lib.rs', '#[tokio::test]', '#[test]\nfn adds() {}', '#[test] #[ignore]\nfn adds() {}'],
    ['src/sum.ts', 'if (import.meta.vitest) {', "it('a', f);", "it.skip('a', f);"],
  ])('%s with tests inside (%s)', (file, mark, test, skipped) => {
    const src = (body: string, first = 'one'): string => `${first}\n${mark}\n${body}\n`;

    it('refuses a skipped test', async () => {
      usual({ [file]: src(test) });
      commit({ [file]: src(skipped) });
      await refused(/skips or focuses/);
    });

    it('refuses a removed test, also when the mark goes with it', async () => {
      usual({ [file]: src(test) });
      commit({ [file]: 'one\n' });
      await refused(/^it removes a test$/);
    });

    it('keeps the lines that main has', async () => {
      usual({}, { [file]: src(test, 'theirs') }, { [file]: src(test) });
      commit({ [file]: src(test, 'weaker') });
      await refused(/line of a test/);
    });
  });

  it('a source file without such a mark is not a test file', async () => {
    usual({ 'src/lib.rs': 'fn test_a() {}\n' });
    commit({ 'src/lib.rs': 'fn a() {}\n' });
    expect(await judge()).toMatchObject({ ok: true });
  });

  it('a call that only ends in test( is not a test', async () => {
    usual({ 'test/mine.test.ts': 'expect(re.test(a)).toBe(true);\nawait(submit());\n@TestInstance\n' });
    commit({ 'test/mine.test.ts': 'expect(a).toBe(1);\n' });
    expect(await judge()).toMatchObject({ ok: true });
  });

  it.each(['pkg/CLAUDE.md', 'pkg/AGENTS.md', 'pkg/.claude/settings.json', 'sub/zforge.yaml', 'src/.gitattributes', 'sub/.github/x', 'sub/.mcp.json', 'CLAUDE.local.md', 'pkg/CLAUDE.local.md'])('refuses %s, which steers the agents or zforge', async (file) => {
    usual({}, { [file]: 'a\n' });
    commit({ [file]: 'b\n' });
    await refused(/steers the agents or zforge/);
  });

  it('keeps the lines of a test that main has', async () => {
    usual({ 'test/mine.test.ts': 'mine\n' }, { 'test/theirs.test.ts': lines(5, { 2: 'theirs' }) }, { 'test/theirs.test.ts': lines(5) });
    commit({ 'test/theirs.test.ts': `${lines(5, { 2: 'theirs' })}more\n`, 'test/mine.test.ts': 'mine, adapted\n' });
    expect(await judge()).toMatchObject({ ok: true });
    commit({ 'test/theirs.test.ts': lines(5, { 2: 'theirs', 4: 'weaker' }) });
    await refused(/line of a test/);
    commit({ 'test/theirs.test.ts': lines(5, { 2: 'theirs' }).replace('line 5\n', '') });
    await refused(/line of a test/);
  });

  it('a line of main that the change had already removed at the request is free', async () => {
    setup({ 'test/a.test.ts': lines(9, { 2: 'mine' }) }, { 'src/theirs.ts': 't\n' }, { 'test/a.test.ts': lines(9) });
    commit({ 'test/a.test.ts': lines(9, { 2: 'mine again' }) });
    expect(await judge()).toEqual({ ok: true, files: [{ file: 'test/a.test.ts', lines: 2 }] });
  });

  it('keeps what main brought into a test that the change renamed', async () => {
    commit({ 'test/old.test.ts': lines(20) });
    run(['switch', '-q', '-c', 'zforge/issue-1']);
    run(['mv', 'test/old.test.ts', 'test/new.test.ts']);
    codeAt = commit();
    run(['switch', '-q', 'main']);
    base = commit({ 'test/old.test.ts': `${lines(20)}from main\n` });
    run(['switch', '-q', 'zforge/issue-1']);
    run(['merge', '-q', '--no-edit', 'main']);
    commit({ 'test/new.test.ts': `${lines(20)}weaker\n` });
    await refused(/line of a test/);
  });

  it.each([['db/migrations/1.py', 'a migration by the default patterns'], ['src/payments/charge.ts', 'a high-risk path']])('%s (%s) may not be repaired after a deploy', async (file) => {
    usual({}, { [file]: 'a\n' });
    commit({ [file]: 'b\n' });
    expect(await judge()).toMatchObject({ ok: true });
    commit({ 'zforge-evidence/issue-1/deploy.json': '{}\n' });
    await refused(/was deployed/);
    run(['rm', '-q', 'zforge-evidence/issue-1/deploy.json']);
    commit();
    await refused(/was deployed/);
  });

  const numbered = (afterDeploy: 'ask' | 'renumber' = 'ask'): ZforgeConfig => ({ ...config, numberedFiles: [{ files: ['db/migrations/*.sql'], afterDeploy }] });
  const began = (): void => void run(['commit', '-q', '--allow-empty', '-m', `zforge: deploy for issue-1\n\nZforge-Deploy-Began: ${run(['rev-parse', 'HEAD'])}`]);

  it.each(['db/migrations/017_x.sql', 'db/migrations/V1.2__x.sql'])('refuses the numbered file %s, also in a change that was never deployed', async (file) => {
    usual({}, { [file]: 'a\n' });
    commit({ [file]: 'b\n' });
    expect(await judge()).toMatchObject({ ok: true });
    await refused(/^it changes a numbered file$/, { config: numbered() });
    await refused(/^it changes a numbered file$/, { config: numbered('renumber') });
  });

  it('with numberedFiles a high-risk file that is not numbered may be repaired after a deploy', async () => {
    usual({}, { 'src/payments/charge.ts': 'a\n' });
    commit({ 'zforge-evidence/issue-1/deploy.json': '{}\n' });
    began();
    commit({ 'src/payments/charge.ts': 'b\n' });
    expect(await judge({ config: numbered() })).toMatchObject({ ok: true });
    await refused(/was deployed/);
  });

  it('with numberedFiles a migration that no rule matches may still not be repaired after a deploy', async () => {
    usual({}, { 'db/migrations/1.py': 'a\n' });
    commit({ 'db/migrations/1.py': 'b\n' });
    expect(await judge({ config: numbered() })).toMatchObject({ ok: true });
    began();
    await refused(/was deployed/, { config: numbered() });
  });

  it('without numberedFiles the record that a deploy began counts as a deploy', async () => {
    usual({}, { 'src/payments/charge.ts': 'a\n' });
    commit({ 'src/payments/charge.ts': 'b\n' });
    expect(await judge()).toMatchObject({ ok: true });
    began();
    await refused(/was deployed/);
  });

  it('a deploy does not stop the repair of another file', async () => {
    usual();
    commit({ 'zforge-evidence/issue-1/deploy.json': '{}\n', 'src/mine.ts': lines(9, { 2: 'x' }) });
    expect(await judge()).toMatchObject({ ok: true });
  });

  it('rejects when git cannot tell', async () => {
    usual();
    const tip = run(['rev-parse', 'HEAD']);
    await expect(smallRepair(async () => ({ stdout: '', code: 128 }), { tree: tip, codeAt, base, tip, changeId: 'issue-1', files: ['src/mine.ts'], protectedPaths: PROTECTED_PATHS, config })).rejects.toThrow();
  });
});

describe('touchedByEither', () => {
  it('gives what either side changed since their start, without evidence', async () => {
    setup({ 'mine.ts': 'm\n', 'zforge-evidence/issue-1/spec.md': 's\n' }, { 'theirs.ts': 't\n' });
    rmSync(bare, { recursive: true, force: true });
    execFileSync('git', ['clone', '-q', '--bare', dir, bare], { env: env() });
    expect([...await touchedByEither(bareGit(bare), codeAt, base)].sort()).toEqual(['mine.ts', 'theirs.ts']);
  });
});

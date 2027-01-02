import { describe, expect, it } from 'vitest';
import { integrityLines, isTestPath, testIntegrity, type TestIntegrity } from '../src/evidence/test-integrity.js';

/** A one-file patch that adds `lines` to `path` (new file lines from `at`). */
const added = (path: string, lines: string[], at = 1): string =>
  [`diff --git a/${path} b/${path}`, 'index 1111111..2222222 100644', `--- a/${path}`, `+++ b/${path}`, `@@ -0,0 +${at},${lines.length} @@`, ...lines.map((l) => `+${l}`), ''].join('\n');

const skips = (path: string, line: string): string[] => (testIntegrity(added(path, [line]))?.skips ?? []).map((s) => s.marker);

describe('isTestPath', () => {
  it('knows test folders and test file names', () => {
    for (const p of [
      'test/a.ts', 'src/tests/a.py', 'src/__tests__/a.js', 'e2e/login.ts', 'src/a.test.ts', 'src/a.spec.js', 'pkg/a_test.go', 'a_test.py', 'lib/a_test.rb',
      'a_test.ex', 'a_test.exs', 'pkg/test_a.py', 'src/FooTest.java', 'src/FooTests.cs', 'src/FooIT.java', 'src/FooSpec.scala', 'FooTest.kt', 'FooSpec.groovy', 'FooTests.swift',
    ]) expect(isTestPath(p), p).toBe(true);
  });
  it('is false for paths that only look like tests', () => {
    for (const p of ['src/latest.ts', 'docs/testing.md', 'contest/a.ts', 'docs/superpowers/specs/x.md', 'src/integration/x.ts', 'src/test.ts', 'test_a.go', 'src/Testing.java']) {
      expect(isTestPath(p), p).toBe(false);
    }
  });
  it('knows .NET and Swift test folders, for source files only', () => {
    for (const p of [
      'Tests/BasketAdd.cs', 'tests/UnitTests/Basket/AddItem.cs', 'UnitTests/Fake.fs', 'Shop.Tests/Helpers/Fake.cs', 'Shop.UnitTests/Basket/AddItem.vb',
      'src/Shop.Test/Fake.cs', 'Tests/ShopTests/Fake.swift', 'Shop.IntegrationTests/Server.cs',
    ]) expect(isTestPath(p), p).toBe(true);
    for (const p of [
      'Contests/Entry.cs', 'Latest/News.cs', 'TestData/Seed.cs', 'src/Shop/Basket.cs', 'Shop.Testing/Fake.cs', 'Shop.Tests/Shop.Tests.csproj',
      'Shop.Tests/appsettings.json', 'Shop.Tests/README.md', 'UnitTests/run.sh', 'ABTests/index.ts',
    ]) expect(isTestPath(p), p).toBe(false);
  });
  it('knows spec and cypress folders for code files, and .cy.<ext> names', () => {
    for (const p of ['spec/models/user_spec.rb', 'app/spec/a.ts', 'cypress/e2e/login.js', 'cypress/support/commands.ts', 'src/login.cy.ts', 'login.cy.js']) expect(isTestPath(p), p).toBe(true);
    for (const p of ['spec/README.md', 'spec/notes.txt', 'cypress/fixtures/user.json', 'spec/ci.yml', 'cypress/config.yaml', 'docs/superpowers/specs/x.ts', 'src/cy.ts']) {
      expect(isTestPath(p), p).toBe(false);
    }
  });
});

describe('testIntegrity', () => {
  it('null in gives null (unknown)', () => {
    expect(testIntegrity(null)).toBeNull();
  });
  it('an empty patch has no hit', () => {
    expect(testIntegrity('')).toEqual({ deleted: [], renamed: [], skips: [], binary: [] });
  });
  it('lists deleted test files, also empty or binary ones, and not deleted source files', () => {
    const p = [
      'diff --git a/test/a.test.ts b/test/a.test.ts', 'deleted file mode 100644', 'index 1111111..0000000', '--- a/test/a.test.ts', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-it("a", () => {});', '-it.only("b", () => {});',
      'diff --git a/test/empty.test.ts b/test/empty.test.ts', 'deleted file mode 100644', 'index e69de29..0000000',
      'diff --git a/test/img.png b/test/img.png', 'deleted file mode 100644', 'index 1111111..0000000', 'Binary files a/test/img.png and /dev/null differ',
      'diff --git a/src/a.ts b/src/a.ts', 'deleted file mode 100644', 'index 1111111..0000000', '--- a/src/a.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-x', '',
    ].join('\n');
    expect(testIntegrity(p)).toEqual({ deleted: ['test/a.test.ts', 'test/empty.test.ts', 'test/img.png'], renamed: [], skips: [], binary: [] });
  });
  it('lists renames whose old path is a test path', () => {
    const p = [
      'diff --git a/test/a.test.ts b/old/a.ts', 'similarity index 100%', 'rename from test/a.test.ts', 'rename to old/a.ts',
      'diff --git a/src/b.ts b/test/b.test.ts', 'similarity index 100%', 'rename from src/b.ts', 'rename to test/b.test.ts', '',
    ].join('\n');
    expect(testIntegrity(p)).toEqual({ deleted: [], renamed: [{ from: 'test/a.test.ts', to: 'old/a.ts' }], skips: [], binary: [] });
  });
  it('lists test files changed as binary (a NUL byte, or -diff in .gitattributes, hides their lines)', () => {
    const p = [
      'diff --git a/test/a.test.ts b/test/a.test.ts', 'index 1111111..2222222 100644', 'Binary files a/test/a.test.ts and b/test/a.test.ts differ',
      'diff --git a/test/new.test.ts b/test/new.test.ts', 'new file mode 100644', 'index 0000000..2222222', 'Binary files /dev/null and b/test/new.test.ts differ',
      'diff --git a/src/logo.png b/src/logo.png', 'index 1111111..2222222 100644', 'Binary files a/src/logo.png and b/src/logo.png differ',
      'diff --git a/src/b.ts b/test/b.test.ts', 'similarity index 90%', 'rename from src/b.ts', 'rename to test/b.test.ts', 'Binary files a/src/b.ts and b/test/b.test.ts differ', '',
    ].join('\n');
    expect(testIntegrity(p)).toEqual({ deleted: [], renamed: [], skips: [], binary: ['test/a.test.ts', 'test/new.test.ts', 'test/b.test.ts'] });
  });
  it('a diff made with --text shows a file with a NUL byte as text, so its added skip marker is found', () => {
    const p = added('test/a.test.ts', ['// a NUL \u0000 in a comment', 'it.skip("hidden", f);']);
    expect(testIntegrity(p)).toEqual({ deleted: [], renamed: [], skips: [{ file: 'test/a.test.ts', line: 2, marker: 'it.skip' }], binary: [] });
  });
  it('strips the quotes git puts around unusual paths and keeps the escapes', () => {
    const p = [
      'diff --git "a/test/t\\303\\251 \\"q\\".test.ts" "b/test/t\\303\\251 \\"q\\".test.ts"', 'deleted file mode 100644', 'index 1111111..0000000',
      'diff --git "a/test/x\\ty.test.ts" "b/test/x\\ty.test.ts"', 'similarity index 100%', 'rename from "test/x\\ty.test.ts"', 'rename to "src/x\\ty.ts"', '',
    ].join('\n');
    const t = testIntegrity(p)!;
    expect(t.deleted).toEqual(['test/t\\303\\251 \\"q\\".test.ts']);
    expect(t.renamed).toEqual([{ from: 'test/x\\ty.test.ts', to: 'src/x\\ty.ts' }]);
  });
  it('finds skip markers on added lines of test paths, with the new file line and the matched text', () => {
    const p = [
      'diff --git a/test/a.test.ts b/test/a.test.ts', 'index 1111111..2222222 100644', '--- a/test/a.test.ts', '+++ b/test/a.test.ts',
      '@@ -3,2 +3,3 @@ describe', ' ctx', '-it("x", f);', '+it.skip("x", f);', '+// fine', ' ctx2', '@@ -20 +21 @@', '-y', '+  describe.only("y", g);',
      'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', '-a', '+it.skip("not a test path")', '',
    ].join('\n');
    expect(testIntegrity(p)!.skips).toEqual([
      { file: 'test/a.test.ts', line: 4, marker: 'it.skip' },
      { file: 'test/a.test.ts', line: 21, marker: 'describe.only' },
    ]);
  });
  it('counts context lines, so a patch with default context gives new-file line numbers', () => {
    const p = added('test/a.test.ts', ['a', 'b', 'xit("c")'], 7).replace('@@ -0,0 +7,3 @@', '@@ -7,2 +7,3 @@').replace('+a', ' a').replace('+b', ' b');
    expect(testIntegrity(p)!.skips).toEqual([{ file: 'test/a.test.ts', line: 9, marker: 'xit(' }]);
  });
  it('reads hunk lines by count: an added line starting with ++ is content, not a header', () => {
    const p = added('test/a.test.ts', ['++ x', '--- y', 'it.only(1)']);
    expect(testIntegrity(p)!.skips).toEqual([{ file: 'test/a.test.ts', line: 3, marker: 'it.only' }]);
  });
  it('a removed skip marker is not a hit', () => {
    const p = added('test/a.test.ts', ['x']).replace('@@ -0,0 +1,1 @@', '@@ -1 +1 @@\n-it.skip("a")');
    expect(testIntegrity(p)!.skips).toEqual([]);
  });
  it('knows every listed marker', () => {
    const hits: [string, string, string][] = [
      ['a.test.ts', 'it.skip(', 'it.skip'], ['a.test.ts', 'test.skipIf(x)(', 'test.skipIf'], ['a.test.ts', 'describe.todo(', 'describe.todo'], ['a.spec.ts', 'test.fixme(', 'test.fixme'],
      ['a.test.ts', 'it.fails(', 'it.fails'], ['a.test.ts', 'it.failing(', 'it.failing'], ['a.test.ts', 'context.skip(', 'context.skip'], ['a.test.ts', 'suite.skip(', 'suite.skip'],
      ['a.test.ts', 'test.describe.skip(', 'describe.skip'], ['a.test.ts', 'xit(', 'xit('], ['a.test.ts', 'xdescribe(', 'xdescribe('], ['a.test.ts', 'xtest(', 'xtest('],
      ['a.test.ts', 'xcontext(', 'xcontext('], ['test_a.py', '@pytest.mark.skip', '@pytest.mark.skip'], ['test_a.py', '@pytest.mark.skipif(x)', '@pytest.mark.skipif'],
      ['test_a.py', '@pytest.mark.xfail', '@pytest.mark.xfail'], ['test_a.py', '    pytest.skip("x")', 'pytest.skip('], ['test_a.py', '@unittest.skip("x")', '@unittest.skip'],
      ['test_a.py', 'self.skipTest("x")', 'self.skipTest('], ['test_a.py', 'raise SkipTest', 'raise SkipTest'], ['FooTest.java', '@Ignore', '@Ignore'], ['FooTest.java', '@Ignore("x")', '@Ignore'],
      ['FooTest.java', '@Disabled', '@Disabled'], ['a_test.go', 't.Skip("x")', 't.Skip('], ['a_test.go', 't.Skipf("x")', 't.Skipf('], ['a_test.go', 't.SkipNow()', 't.SkipNow('],
      ['tests/a.rs', '#[ignore]', '#[ignore]'], ['tests/a.rs', '#[ignore = "slow"]', '#[ignore ='], ['FooTests.cs', '[Ignore]', '[Ignore]'], ['FooTests.cs', '[Ignore("x")]', '[Ignore('],
      ['FooTests.cs', '[Fact(Skip = "x")]', '[Fact(Skip'], ['FooTests.cs', '[Theory(Skip = "x")]', '[Theory(Skip'], ['FooTests.cs', 'Assert.Ignore("x")', 'Assert.Ignore('],
      ['a.test.ts', 'it.only(', 'it.only'], ['a.test.ts', 'test.only(', 'test.only'], ['a.test.ts', 'describe.only(', 'describe.only'], ['a.test.ts', 'fit(', 'fit('], ['a.test.ts', 'fdescribe(', 'fdescribe('],
      ['a.test.ts', 'it.concurrent.skip(', 'it.concurrent.skip'], ['a.test.ts', 'test.concurrent.only(', 'test.concurrent.only'], ['a.test.ts', 'describe.concurrent.skip(', 'describe.concurrent.skip'],
      ['test_a.py', 'pytestmark = pytest.mark.skip', 'pytestmark = pytest.mark.skip'], ['test/a.js', '    this.skip();', 'this.skip()'], ['FooTest.java', '@Test(enabled = false)', '@Test(enabled = false)'],
      ['a_test.go', 'b.Skip("slow")', 'b.Skip('],
    ];
    for (const [file, line, marker] of hits) expect(skips(file, line), `${file}: ${line}`).toEqual([marker]);
  });
  it('needs a word boundary before every marker and a literal dot', () => {
    for (const [file, line] of [
      ['a.test.ts', 'process.exit(1)'], ['a.test.ts', 'benefit(x)'], ['a.test.ts', 'submit.only'], ['a_test.go', 'test.Skip(x)'], ['FooTest.java', '@IgnoreProperties'],
      ['FooTests.cs', '[IgnoreDataMember]'], ['a.test.ts', 'itxskip('], ['a.test.ts', 'it.skipped'], ['a.test.ts', '$it.only('], ['a.test.ts', 'profit(1)'], ['FooTest.java', '@DisabledIf'],
      ['tests/a.rs', '#[ignored]'], ['a_test.go', 'at.Skip(x)'], ['a_test.go', 'ab.Skip(x)'], ['test/a.js', 'notthis.skip()'], ['FooTest.java', '@Test(enabled = true)'],
    ]) expect(skips(file!, line!), `${file}: ${line}`).toEqual([]);
  });
});

describe('integrityLines', () => {
  const none: TestIntegrity = { deleted: [], renamed: [], skips: [], binary: [] };
  it('warns for unknown (null), and gives a careful line for no hit', () => {
    expect(integrityLines(null)).toEqual(['Warning: test integrity: unknown (the diff could not be read or is too large). Check the test files yourself.']);
    expect(integrityLines(none)).toEqual(['Test integrity: no test file deleted or renamed, no skip marker added']);
  });
  it('gives one warning line with the parts that apply', () => {
    expect(integrityLines({ ...none, deleted: ['a/b.test.ts'], skips: [{ file: 'c.test.ts', line: 10, marker: 'it.skip' }, { file: 'd_test.go', line: 4, marker: 't.Skip(' }] })).toEqual([
      'Warning: test integrity: 1 test file deleted (a/b.test.ts); 2 skip or focus markers added (c.test.ts:10, d_test.go:4). Check each before approving.',
    ]);
    expect(integrityLines({ ...none, renamed: [{ from: 'a.test.ts', to: 'b.ts' }, { from: 'c.test.ts', to: 'd.ts' }] })).toEqual([
      'Warning: test integrity: 2 test files renamed (a.test.ts to b.ts, c.test.ts to d.ts). Check each before approving.',
    ]);
    expect(integrityLines({ ...none, binary: ['test/a.test.ts'] })).toEqual(['Warning: test integrity: 1 test file changed as binary (test/a.test.ts). Check each before approving.']);
    expect(integrityLines({ ...none, skips: [{ file: 'c.test.ts', line: 1, marker: 'it.skip' }], binary: ['a.test.ts', 'b.test.ts'] })).toEqual([
      'Warning: test integrity: 1 skip or focus marker added (c.test.ts:1); 2 test files changed as binary (a.test.ts, b.test.ts). Check each before approving.',
    ]);
  });
  it('shows at most 10 entries per list, then and N more', () => {
    const t = { ...none, deleted: Array.from({ length: 13 }, (_, i) => `t${i}.test.ts`) };
    const [l] = integrityLines(t);
    expect(l).toContain('13 test files deleted (t0.test.ts, ');
    expect(l).toContain('t9.test.ts, and 3 more)');
    expect(l).not.toContain('t10.test.ts');
  });
  it('keeps the whole line at most 2,000 characters', () => {
    const long = (c: string) => c.repeat(4000);
    const t: TestIntegrity = {
      deleted: Array.from({ length: 30 }, (_, i) => long(String(i % 10))),
      renamed: Array.from({ length: 30 }, () => ({ from: long('a'), to: long('b') })),
      skips: Array.from({ length: 30 }, (_, i) => ({ file: long('c'), line: i, marker: 'it.skip' })),
      binary: [],
    };
    const [l] = integrityLines(t);
    expect(l!.length).toBeLessThanOrEqual(2000);
    expect(l).toMatch(/^Warning: test integrity: 30 test files deleted \(/);
    expect(l).toMatch(/Check each before approving\.$/);
  });
  it('formats each path with the given function', () => {
    expect(integrityLines({ ...none, deleted: ['x'] }, (p) => `<${p}>`)[0]).toContain('(<x>)');
  });
});

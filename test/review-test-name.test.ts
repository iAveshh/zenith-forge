import { describe, expect, it } from 'vitest';
import { findTest, type TestFound } from '../src/review/test-name.js';

const F = 'test/x.test.ts';
const look = (text: string, names: string[], want: TestFound, path = F): void => {
  for (const name of names) expect(findTest(path, text, name), name).toBe(want);
};
const src = (...l: string[]): string => l.join('\n');

describe('a test is found under its name as the run prints it', () => {
  const text = src(
    "describe('delivery date', () => {",
    "  describe('at noon', () => {",
    "    it('uses the day in UTC', () => {});",
    "  });",
    "  it('is in the README', () => {});",
    "});",
    "it('outside any group', () => {});",
  );
  it('with the groups around it, all or the nearest', () => {
    look(text, ['uses the day in UTC', 'at noon uses the day in UTC', 'at noon > uses the day in UTC', 'delivery date at noon uses the day in UTC',
      'delivery date > at noon > uses the day in UTC', 'delivery date › at noon › uses the day in UTC', 'delivery date > at noon uses the day in UTC',
      'delivery date is in the README', 'delivery date > at noon', 'delivery date at noon'], 'runs');
    look(text, ['delivery date > uses the day in UTC', 'delivery date / is in the README', 'delivery date | is in the README', 'delivery date: is in the README',
      'at noon > is in the README', 'delivery date > outside any group', 'uses the day in UTC > at noon'], 'absent');
  });
  it('with the file in front, and no other file', () => {
    look(text, ['test/x.test.ts > delivery date > is in the README', 'x.test.ts > delivery date > is in the README', 'test/x.test.ts > outside any group',
      'test/x.test.ts delivery date is in the README', 'test/x.test.ts > at noon > uses the day in UTC'], 'runs');
    look(text, ['test/y.test.ts > delivery date > is in the README', 'other/x.test.ts > outside any group', 'y.test.ts > outside any group'], 'absent');
  });
  it('a skipped test or group is skipped under every name', () => {
    const t = src("describe.skip('off group', () => {", "  it('one case here', () => {});", '});', "describe('on group', () => {", "  it.skip('left out here', () => {});", '});');
    look(t, ['one case here', 'off group > one case here', 'test/x.test.ts > off group one case here', 'on group > left out here'], 'skipped');
  });
});

describe('a case of a table is found under the title as printed', () => {
  it('with each placeholder', () => {
    const t = src(
      "describe('delivery date', () => {",
      '  it.each([',
      "    ['Friday morning gives Tuesday', '2026-03-06', 3, -1.5, 1_000],",
      "    // ['only in a comment row', '2026-03-09'],",
      "    /* ['only in a block row'], */",
      "    [\"noon isn't before noon\", '2026-03-06'],",
      "  ])('%s', (_n, placed) => {});",
      "  it.each([[2, 3, -1.5]])('adds %i and %d and %f', () => {});",
      "  it.each([['pear', 'fig']])('takes %j or %o', () => {});",
      "  it.each([['plum']])('takes %p', () => {});",
      "  it.each([['x1']])('row %# and %$ are 100%% of %s', () => {});",
      "  test.for([{ name: 'alpha', a: { b: 'beta' } }])('case $name has $a.b.', () => {});",
      "  describe.each([['north']])('region %s', () => { it('sends the parcel', () => {}); });",
      "  it.each([[1_000]])('costs %d cents', () => {});",
      '});',
    );
    look(t, ['costs 1000 cents', 'Friday morning gives Tuesday', "noon isn't before noon", 'delivery date > Friday morning gives Tuesday', 'delivery date Friday morning gives Tuesday',
      'test/x.test.ts > delivery date > Friday morning gives Tuesday', '%s', 'adds 2 and 3 and -1.5', 'takes "pear" or \'fig\'',
      "takes 'plum'", 'row 0 and 1 are 100% of x1', 'case alpha has beta.', 'region north > sends the parcel', 'delivery date > region north'], 'runs');
    look(t, ['Friday morning gives Monday', 'only in a comment row', 'only in a block row', 'adds 2 and 4 and 3', 'adds 3 and 3 and 3', 'takes "fig" or \'pear\'', 'adds 1000 and 3 and 3', 'adds two and 3 and 3', 'takes pear or pear',
      'row one and 1 are 100% of x1', 'case gamma has beta.', 'region south > sends the parcel', 'Friday morning'], 'absent');
  });
  it('from a table held in a const of this file, or a tagged template', () => {
    const t = src(
      "const NAMES = [['from the const table'], ['second of the const']] as const;",
      "const OTHER = [['not in this table']];",
      "it.each(NAMES)('%s', () => {});",
      'test.each`',
      '  who             | n',
      "  ${'tagged row name'} | ${7}",
      "`('greets $who $n times', () => {});",
      "it.each(imported)('%s from elsewhere', () => {});",
      "it.each(makeRows('built by a call'))('%s built', () => {});",
    );
    look(t, ['from the const table', 'second of the const', 'greets tagged row name 7 times'], 'runs');
    look(t, ['not in this table', 'greets nobody 7 times', 'greets tagged row name 8 times', 'anything from elsewhere', 'built by a call built'], 'absent');
  });
  it('${...} in a quoted title of a table is plain text', () => {
    look("it.each([['pear']])('keeps ${raw} for %s', () => {});", ['keeps ${raw} for pear'], 'runs');
    look("it.each([['pear']])('keeps ${raw} for %s', () => {});", ['keeps pear for pear'], 'absent');
  });
  it('%i takes a number only, and a commented line of a tagged table is no row', () => {
    const t = src("it.each([['two'], [2]])('adds %i up', () => {});", 'test.each`', '  who', '  // ${\'commented name\'}', "  ${'real name'}", "`('greets $who', () => {});");
    look(t, ['adds 2 up', 'greets real name'], 'runs');
    look(t, ['adds two up', 'greets commented name'], 'absent');
  });
  it('a long $ value is cut as the run prints it', () => {
    const long = 'a case name that is much longer than forty characters';
    const t = `it.each([{ name: '${long}' }])('does $name', () => {});`;
    look(t, [`does ${long}`, `does ${long.slice(0, 39)}…`], 'runs');
    look(t, [`does ${long.slice(0, 10)}…`], 'absent');
    look("it.each([{ name: 'short one' }])('does $name', () => {});", ['does short one…'], 'absent');
  });
  it('a skipped table, a group skipped around it or no body stays skipped', () => {
    const t = src(
      "it.skip.each([['skipped table row']])('%s', () => {});",
      "describe.skip('off group', () => { it.each([['row in off group']])('%s', () => {}); });",
      "it.each([['row without body']])('%s');",
      "describe.skip.each([['west']])('region %s', () => { it('parcel is sent', () => {}); });",
    );
    look(t, ['skipped table row', 'row in off group', 'off group > row in off group', 'row without body', 'region west', 'region west > parcel is sent'], 'skipped');
  });
});

describe('a title made in a loop takes its value from the list', () => {
  it('for of, forEach, a named const and a template title', () => {
    const t = src(
      "const cases = [{ name: 'rounds the price up', n: 1 }, { name: 'rounds the price down', n: 2 }];",
      "const other = ['never looped over'];",
      "describe('price', () => {",
      '  for (const c of cases) it(c.name, () => {});',
      '  cases.forEach((c) => {',
      '    it(`again ${c.name} twice`, () => {});',
      '  });',
      "  for (const [label, v] of [['first label', 1], ['second label', 2]]) {",
      '    test(label, () => {});',
      '  }',
      "  ['inline one', 'inline two'].forEach(function (word) { it(`says ${word}`, () => {}); });",
      '  for (const c of imported) it(`imported ${c.name}`, () => {});',
      '  for (const d of cases) it(`upper ${d.name.toUpperCase()}`, () => {});',
      '});',
    );
    look(t, ['rounds the price up', 'price > rounds the price down', 'again rounds the price up twice', 'first label', 'second label', 'says inline one',
      'price says inline two'], 'runs');
    look(t, ['never looped over', 'rounds the price sideways', 'again never looped over twice', 'says never looped over', 'imported rounds the price up',
      'upper ROUNDS THE PRICE UP', 'says first label'], 'absent');
  });
  it('only the loop around the call, only its own variable, only a plain list', () => {
    const t = src(
      "const cases = [{ name: 'first case' }];",
      'for (const c of cases) { it(c.name, () => {}); }',
      'it(`after ${c.name}`, () => {});',
      'for (const d of cases) it(`other ${c.name}`, () => {});',
      'data.cases.forEach((e) => it(`owned ${e.name}`, () => {}));',
      "rows[0].forEach((f) => it(`indexed ${f}`, () => {}));",
      'for (const g of cases) it(`upper ${g.name.toUpperCase()}`, () => {});',
      "for (const h of cases) it('quoted ${h.name}', () => {});",
      'for (const j of cases) total += j.n;',
      'it(`no braces ${j.name}`, () => {});',
      "for (const k of ['k one']) { check(k); }",
      "for (const l of ['l one']) { it(`sibling ${k}`, () => {}); }",
      "for (const m of ['m one'])\n  it(`bare body ${m}`, () => {});",
    );
    look(t, ['first case', 'quoted ${h.name}', 'bare body m one'], 'runs');
    look(t, ['after first case', 'other first case', 'owned first case', 'indexed 0', 'upper first case', 'quoted first case', 'no braces first case', 'sibling k one'], 'absent');
  });
  it('a value no loop in this file gives stays absent', () => {
    const t = src("const word = 'outside a loop';", 'it(`says ${word}`, () => {});', 'it(c.name, () => {});', "const c = [{ name: 'some name' }];");
    look(t, ['says outside a loop', 'some name'], 'absent');
  });
});

describe('several names in one proof', () => {
  const t = src("it('first good test', () => {});", "it('second good test', () => {});", "it.skip('third is left out', () => {});", "it('a name; with a semicolon', () => {});");
  it('all parts must be found and run', () => {
    look(t, ['first good test; second good test', 'first good test\nsecond good test', 'a name; with a semicolon'], 'runs');
    look(t, ['first good test; third is left out'], 'skipped');
    look(t, ['first good test; a made up test', 'first good test, second good test', 'first good test and second good test', 'first good test / second good test',
      'first good test; it'], 'absent');
    look("it('first good test', () => {});\nit('works', () => {});", ['first good test; works'], 'absent');
    const nine = Array.from({ length: 9 }, (_, i) => `it('case number ${i}', () => {});`).join('\n');
    look(nine, [Array.from({ length: 8 }, (_, i) => `case number ${i}`).join('; ')], 'runs');
    look(nine, [Array.from({ length: 9 }, (_, i) => `case number ${i}`).join('; ')], 'absent');
  });
});

describe('other languages', () => {
  it('pytest: a case in brackets needs a parametrized test', () => {
    const py = src('import pytest', '', '@pytest.mark.parametrize(', '    "n",', '    [1, 2],', ')', 'def test_adds(n):', '    assert n', '', 'def test_plain():', '    assert True',
      '', 'class TestSums:', '    @pytest.mark.parametrize("n", [1])', '    def test_sum(self, n):', '        assert n', '', '@pytest.mark.skip', '@pytest.mark.parametrize("n", [1])',
      'def test_off(n):', '    assert n');
    look(py, ['test_adds[1]', 'test_adds[a case]', 'tests/test_a.py::TestSums::test_sum[1]', 'my-dir/test_a.py::test_adds[2]'], 'runs', 'tests/test_a.py');
    look(py, ['test_plain[1]', 'test_gone[1]'], 'absent', 'tests/test_a.py');
    look(py, ['test_off[1]'], 'skipped', 'tests/test_a.py');
  });
  it('go: a subtest needs its test and its text in that function', () => {
    const go = src('package a', 'func TestX(t *testing.T) {', '\tfor _, c := range []struct{ name string }{{"sub case"}, {"other_one"}} {', '\t\tt.Run(c.name, func(t *testing.T) {})', '\t}', '}',
      'func TestY(t *testing.T) {', '\tt.Run("only in y", func(t *testing.T) {})', '}', 'func TestOff(t *testing.T) {', '\tt.Skip("x")', '\tt.Run("sub case", nil)', '}');
    look(go, ['TestX/sub case', 'TestX/sub_case', 'TestX/other_one', 'TestY/only_in_y'], 'runs', 'a_test.go');
    look(go, ['TestX/only in y', 'TestX/made up', 'TestZ/sub case'], 'absent', 'a_test.go');
    look(go, ['TestOff/sub case'], 'skipped', 'a_test.go');
  });
});

describe('Java: an annotation that only starts like a skip', () => {
  // The header of spring-petclinic's OwnerControllerTests.
  const petclinic = (...on: string[]): string => src('@WebMvcTest(OwnerController.class)', ...on, 'class OwnerControllerTests {', '',
    '\t@Test', '\tvoid processFindFormRequestsTenOwnersPerPage() throws Exception {', '\t}', '', '}');
  const J = 'src/test/java/OwnerControllerTests.java';
  const NAME = ['processFindFormRequestsTenOwnersPerPage'];
  it('a class left out of native and AOT runs only still runs', () => {
    look(petclinic('@DisabledInNativeImage', '@DisabledInAotMode'), NAME, 'runs', J);
    look(petclinic('@org.springframework.test.context.aot.DisabledInAotMode', '@org.springframework.test.context.DisabledInNativeImage'), NAME, 'runs', J);
  });
  it('every other @Disabled... and @Ignore... skips, also beside the two', () => {
    for (const a of ['@DisabledOnOs(OS.LINUX)', '@DisabledIfEnvironmentVariable(named = "CI", matches = "true")', '@DisabledIf("off")', '@DisabledForJreRange(min = JRE.JAVA_17)',
      '@org.junit.jupiter.api.Disabled', '@DisabledInNativeImageToo', '@IgnoreIf({ true })']) look(petclinic('@DisabledInAotMode', a), NAME, 'skipped', J);
    look(src('class SumsSpec {', '  @IgnoreIf({ true })', '  def testAddsUp() {', '  }', '}'), ['testAddsUp'], 'skipped', 'SumsSpec.groovy');
  });
  it('@Disabled and @Ignore still skip', () => {
    for (const a of ['@Disabled', '@Disabled("why")', '@Ignore', '@Disabled // later']) look(petclinic('@DisabledInAotMode', a), NAME, 'skipped', J);
  });
  it('assumeTrue(false) skips, a value whose name starts with false does not', () => {
    const t = (arg: string): string => src('class SumsTest {', '  @Test', '  void addsUp() {', `    assumeTrue(${arg});`, '  }', '}');
    look(t('false'), ['addsUp'], 'skipped', 'SumsTest.java');
    look(t('false, "later"'), ['addsUp'], 'skipped', 'SumsTest.java');
    look(t('falsePositivesAllowed'), ['addsUp'], 'runs', 'SumsTest.java');
  });
});

describe('a line that starts with skip or pending', () => {
  const rb = (line: string): string => src('def test_adds', `  ${line}`, '  assert true', 'end');
  it('skips a Ruby test when it is a call', () => {
    for (const line of ["skip 'x'", 'skip("x")', 'skip', 'pending', 'skip if old?', "pending 'later'", 'skip :slow']) look(rb(line), ['test_adds'], 'skipped', 'a_test.rb');
    look(src('check_it() {', '  skip "no server"', '}'), ['check_it'], 'skipped', 'test/run.sh');
  });
  it('skips in every language: a skip that was imported, ScalaTest pending', () => {
    look(src('from pytest import skip', '', 'def test_adds():', '    skip("later")', '    assert True'), ['test_adds'], 'skipped', 'tests/test_a.py');
    look(src('class SumsTest {', '  @Test', '  def addsUp(): Unit = {', '    pending', '  }', '}'), ['addsUp'], 'skipped', 'SumsTest.scala');
    for (const line of ['skip == true', 'pending(1);', 'skip, take']) look(rb(line), ['test_adds'], 'skipped', 'a_test.rb');
  });
  it('is no skip as an assignment or a longer word', () => {
    for (const line of ['skip = 10', 'skip := 10', 'pending = [1]', 'pending += 1', 'pending ||= []', 'skip, take = page', 'skip, take := page()', 'skip++', 'pending <- job',
      'pending[0] = 1', 'skip: int = 0', 'skip: true,', 'pending.append(1)', 'skipped 1', 'skip_auth', 'pending?']) {
      look(rb(line), ['test_adds'], 'runs', 'a_test.rb');
    }
    look(src('def test_adds():', '    pending = [1]', '    assert pending'), ['test_adds'], 'runs', 'tests/test_a.py');
    look(src('package a', 'func TestPage(t *testing.T) {', '\tvar (', '\t\tskip int', '\t\tpending []string', '\t)', '\tskip = 10', '}'), ['TestPage'], 'runs', 'a_test.go');
  });
});

describe('a name the plain reading found before is still found, with the same answer', () => {
  it('go suites, packages and methods', () => {
    const go = src('package a', 'func TestSuite(t *testing.T) { suite.Run(t, new(S)) }', 'func (s *S) TestMethod() { s.True(true) }', 'func TestOff(t *testing.T) { t.Skip() }');
    look(go, ['TestSuite/TestMethod', 'pkg/TestSuite', 'S.TestMethod'], 'runs', 'a_test.go');
    look(go, ['pkg/TestOff'], 'skipped', 'a_test.go');
  });
  it('pytest, ruby and java names in parts', () => {
    const py = src('class TestSums:', '    def test_sum(self):', '        assert 1');
    look(py, ['tests/test_a.py::TestSums.test_sum', 'TestSums.test_sum', 'test_a.py::TestSums::test_sum', 'test_a.py::TestGone::test_sum', 'TestSums#test_sum',
      'tests/test_a/TestSums/test_sum'], 'runs', 'tests/test_a.py');
    look('def test_adds\nend', ['SumsTest#test_adds', 'SumsTest::test_adds'], 'runs', 'a_test.rb');
    look('@Test\nvoid addsUp() {}', ['SumsTest.addsUp', 'com.example.SumsTest#addsUp'], 'runs', 'SumsTest.java');
  });
  it('a literal title that reads like a path, a placeholder or a list', () => {
    const t = src("it.skip('group one here', () => {});", "describe('group', () => { it('one here', () => {}); });", "it.each([['a']])('shows %s', () => {});",
      "it('one; two', () => {});");
    look(t, ['group one here'], 'skipped');
    look(t, ['shows %s', 'one; two'], 'runs');
  });
});

describe('the values of one title come from one row, under their own key or column', () => {
  it('positional placeholders take the columns of one row', () => {
    const t = src("it.each([['admin', 'allowed'], ['guest', 'refused']])('%s is %s', () => {});", "it.each(['flat one', 'flat two'])('flat %s and %s', () => {});",
      "it.each([['a1'], ['b1']])('case %# of %$ %s', () => {});");
    look(t, ['admin is allowed', 'guest is refused', 'case 0 of 1 a1', 'case 1 of 2 b1'], 'runs');
    look(t, ['guest is allowed', 'admin is refused', 'allowed is admin', 'flat flat one and flat two', 'case 999 of 2 b1', 'case 0 of 1 b1'], 'absent');
  });
  it('$ and ${...} take the value of that key or column', () => {
    const t = src("it.each([{ who: 'guest', ok: 'refused' }, { who: 'admin', ok: 'allowed' }])('$who is $ok', () => {});",
      "for (const c of [{ name: 'real name', input: 'the user is deleted' }]) it(c.name, () => {});",
      "for (const { role, can: verb } of [{ role: 'owner', can: 'writes' }, { role: 'reader', can: 'reads' }]) it(`the ${role} ${verb}`, () => {});",
      "for (const [left, right] of [['north', 'south'], ['east', 'west']]) it(`${left} to ${right}`, () => {});",
      "for (const x of ['outer one', 'outer two']) for (const y of ['inner one', 'inner two']) it(`${x} and ${y} and ${x}`, () => {});",
      "test.each`\n  left | right\n  ${'red'} | ${'blue'}\n  ${'green'} | ${'pink'}\n`('$left beside $right', () => {});");
    look(t, ['guest is refused', 'admin is allowed', 'real name', 'the owner writes', 'the reader reads', 'north to south', 'east to west',
      'outer one and inner two and outer one', 'red beside blue', 'green beside pink'], 'runs');
    look(t, ['guest is allowed', 'refused is guest', 'the user is deleted', 'the owner reads', 'the writes owner', 'north to west', 'south to north',
      'outer one and inner two and outer two', 'red beside pink', 'blue beside red'], 'absent');
  });
  it('only the list itself, not one that is filtered, cut or joined', () => {
    const t = src("for (const c of ['one real', 'one gone'].filter((x) => x !== 'one gone')) it(`does ${c}`, () => {});",
      "it.each([['two real'], ['two gone']].slice(0, 1))('%s', () => {});", "const A = ['three gone'].filter(Boolean);", "const B = ['four gone']\n  .map(String);",
      "const C = ['five kept'] as const;", "const D = ['six kept'] satisfies string[];", "it.each(A)('%s', () => {});", "it.each(B)('%s', () => {});",
      "it.each(C)('%s', () => {});", "for (const d of D) it(d, () => {});", "it.each(C.concat(A))('joined %s', () => {});",
      "it.each([['real case', () => fail('never a case')]])('%s', () => {});");
    look(t, ['five kept', 'six kept', 'real case'], 'runs');
    look(t, ['does one real', 'does one gone', 'two real', 'two gone', 'three gone', 'four gone', 'joined five kept', 'never a case'], 'absent');
  });
  it('a row or a loop that leaves a case out counts as skipped', () => {
    const t = src("it.each([{ name: 'row kept', skip: false }, { name: 'row left out', skip: true }, { name: 'row to do', todo: 'later' }])('$name', () => {});",
      "for (const c of [{ name: 'flag kept' }, { name: 'flag left out', skip: true }]) it(c.name, () => {});",
      "for (const c of [{ name: 'passed over', off: true }]) { if (c.off) continue; it(c.name, () => {}); }",
      "[{ name: 'returned early' }].forEach((c) => { if (c.off) return; it(c.name, () => {}); });",
      "describe.each([{ area: 'west side', skip: true }])('$area', () => { it('sends it', () => {}); });");
    look(t, ['row kept', 'flag kept'], 'runs');
    look(t, ['row left out', 'row to do', 'flag left out', 'passed over', 'returned early', 'west side', 'west side > sends it'], 'skipped');
  });
  it('a value that something is done to, or that a spread may replace, is no value', () => {
    const t = src("it.each([['loud word'.toUpperCase()]])('%s', () => {});", "it.each([['sum word' + suffix]])('%s', () => {});",
      "it.each([['turned one', 'turned two'].reverse()])('%s first', () => {});", "it.each([{ name: 'before spread', ...other }])('$name', () => {});",
      "it.each([...imported, ['after spread']])('case %# %s', () => {});", "it.each([...imported, ['past spread']])('%s', () => {});");
    look(t, ['past spread'], 'runs');
    look(t, ['loud word', 'sum word', 'turned one first', 'before spread', 'case 1 after spread', 'case 0 after spread'], 'absent');
  });
  it('a skip column of a tagged table', () => {
    const t = src('test.each`', '  name | skip', "  ${'tagged kept'} | ${false}", "  ${'tagged left out'} | ${true}", "`('$name', () => {});");
    look(t, ['tagged kept'], 'runs');
    look(t, ['tagged left out'], 'skipped');
  });
  it('a bare return, or one behind a condition with a call, may leave a case out', () => {
    const t = src("[{ name: 'guarded by a call' }].forEach((c) => { if (isOff(c)) return; it(c.name, () => {}); });",
      "[{ name: 'left after a log' }].forEach((c) => { if (c.off) { log(c); return; } it(c.name, () => {}); });",
      "[{ name: 'helper returns a value' }].forEach((c) => { const n = () => { return 1; }; it(c.name, () => {}); });");
    look(t, ['helper returns a value'], 'runs');
    look(t, ['guarded by a call', 'left after a log'], 'skipped');
  });
});

describe('smaller readings', () => {
  it('a typed table', () => {
    look("it.each<[string]>([['typed row']])('%s', () => {});", ['typed row'], 'runs');
  });
  it('the const the call can see', () => {
    const t = src("const L = ['right one'];", "function f() { const L = ['wrong one']; }", 'for (const c of L) it(`x ${c}`, () => {});');
    look(t, ['x right one'], 'runs');
    look(t, ['x wrong one'], 'absent');
  });
  it('go: a subtest is named by Run or by a table row, not by any string', () => {
    const go = src('package a', 'func TestX(t *testing.T) {', '\tfor name, c := range map[string]int{"by map key": 1} {', '\t\tt.Run(name, nil)', '\t}',
      '\tfor _, c := range []struct{ desc string }{{desc: "by desc key"}} {', '\t}', '\tfor _, n := range []string{"flat one", "flat two"} {', '\t}',
      '\tt.Run("real sub", func(t *testing.T) {})', '\tt.Fatal("wrong total")', '}');
    look(go, ['TestX/by map key', 'TestX/by desc key', 'TestX/flat two', 'TestX/real sub'], 'runs', 'a_test.go');
    look(go, ['TestX/wrong total'], 'absent', 'a_test.go');
  });
  it('a title joined from very many strings', () => {
    look(`it(${"'a'+".repeat(20000)}'b', () => {});\nit('a plain one', () => {});`, ['a plain one'], 'runs');
  });
});

describe('the literal words true, false, null and undefined are values', () => {
  it('for %s, $name and %j, not for a number', () => {
    const t = src("it.each([{ on: true }])('flag is $on', () => {});", "it.each([['a word', null]])('%s and %s', () => {});",
      "it.each([undefined])('value given %s', () => {});", "it.each([[false, null]])('json is %j then %j', () => {});",
      "it.each([[true]])('number is %d', () => {});");
    look(t, ['flag is true', 'a word and null', 'value given undefined', 'json is false then null'], 'runs');
    look(t, ['flag is false', 'a word and undefined', "json is 'false' then null", 'number is true'], 'absent');
  });
  it('in a loop and a tagged table', () => {
    const t = src('for (const c of [{ key: null }]) { it(`key holds ${c.key}`, () => {}); }',
      'test.each`', '  a | b', '  ${true} | ${undefined}', "`('cells $a and $b', () => {});");
    look(t, ['key holds null', 'cells true and undefined'], 'runs');
    look(t, ['key holds true', 'cells false and undefined'], 'absent');
  });
  it('an identifier that starts like one is no literal', () => {
    const t = src("it.each([trueish, nullable, null.x, !true])('value is %s', () => {});");
    look(t, ['value is true', 'value is null', 'value is trueish', 'value is nullable'], 'absent');
  });
});

describe('the work is bounded', () => {
  const timed = (text: string, name: string, path = F): void => {
    const from = Date.now();
    findTest(path, text, name);
    expect(Date.now() - from).toBeLessThan(8000);
  };
  it('a 5 MB file with thousands of titles', () => {
    const flat = `it.each([['a'], ['aa']])('%s%s%s%s%s%s%s%s', () => {});\n`.repeat(3000) + `describe('g', () => { it('t', () => {}); });\n`.repeat(20000);
    timed(flat.slice(0, 5 * 1024 * 1024), 'a'.repeat(300));
  }, 60_000);
  it('a table of many lengths and a title of many placeholders', () => {
    const rows = Array.from({ length: 300 }, (_, i) => `'${'a'.repeat(i + 1)}'`).join(',');
    const t = `const R = [${rows}];\n` + `it.each(R)('${'%s'.repeat(20)}!', () => {});\n`.repeat(20000);
    timed(t, 'a'.repeat(300));
  }, 60_000);
  const extra = (text: string, name: string): void => {
    const from = Date.now();
    findTest(F, text, name);
    expect(Date.now() - from).toBeLessThan(3000);
  };
  const eight = Array.from({ length: 8 }, (_, i) => `made up name ${i}`).join('; ');
  it('deeply nested tables', () => {
    extra("it.each(['aa', ".repeat(5000) + '1' + "])('%s x', () => {})".repeat(5000), eight);
  }, 120_000);
  it('deeply nested loops', () => {
    extra("['aa',".repeat(5000) + '1' + '].map((c) => { it(`${c} x`, () => {}) })'.repeat(5000), eight);
  }, 120_000);
  it('many loop heads followed by long runs of spaces', () => {
    extra('it(`${c}`, () => {});\n' + `for (const${' '.repeat(390)}\n`.repeat(2000) + `for (const${' '.repeat(190)}o${' '.repeat(190)}\n`.repeat(1000), eight);
  }, 120_000);
  it('5 MB of ordinary tests and eight names', () => {
    const one = "describe('a group of things', () => {\n  it('does the thing it says', () => {\n    expect(1).toBe(1);\n  });\n});\n";
    extra(one.repeat(Math.ceil((5 * 1024 * 1024) / one.length)), eight);
  }, 120_000);
  it('a budget that is used up leaves the plain titles', () => {
    const rows = Array.from({ length: 2000 }, (_, i) => `['r${i}']`).join(',');
    const t = `const R = [${rows}];\n` + "it.each(R)('a made %s up', () => {});\n".repeat(3000) + "it('plain title here', () => {});";
    look(t, ['plain title here'], 'runs');
    look(t, ['a made nothing up'], 'absent');
  }, 120_000);
  it('thousands of loops and loop titles', () => {
    timed(`const L = ['x1'];\nfor (const c of L) { it(c.name, () => {}); }\n`.repeat(20000), 'a made up test name');
  }, 60_000);
  it('a value nested very deep in a table is no value', () => {
    for (const [open, close] of [['[', ']'], ['{ a: ', ' }']] as const) {
      const text = `it.each([${open.repeat(5000)}1${close.repeat(5000)}])('takes %s', () => {});\nit('plain title here', () => {});`;
      look(text, ['takes 1'], 'absent');
      look(text, ['plain title here'], 'runs');
    }
  });
});

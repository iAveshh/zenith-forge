import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { RESERVED_IDS, type Finding } from '../src/review/findings.js';
import { TRUSTED_FINDING_IDS } from '../src/review/prompt-facts.js';
import { parseReviewRecord, readReviewRecord, reviewerOwed, REVIEWER_OWED_IDS, type ReviewRecord } from '../src/review/records.js';
import { criteriaTable, pausedComment, postReview } from '../src/review/post.js';
import { burstLog } from '../src/review/burst.js';
import { FakePr } from './helpers/fake-pr.js';

const ID = 'issue-7';
const SIG1 = 'a'.repeat(64);
const SIG2 = 'b'.repeat(64);
const DIFF = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n x\n+y\n';
const SPEC = '# Spec\n\n## Acceptance criteria\n\n- One\n';
const CFG = 'client: c\nharness: claude-code\nstack: { language: ts, testCommand: npm test }\ncodeHost: { kind: github, defaultBranch: main }\ndeploy: { adapter: command, command: echo, environment: staging }\n';
const API = CFG + "aiReview: { enabled: true, depth: thorough, e2e: { start: 'node s.js', ready: 'http://localhost:1/', use: [api] } }\n";
const NOAPP = CFG + 'aiReview: { enabled: true, depth: thorough }\n';

let base: string;
let ev: string;
let cfg: string;
let n = 0;

const put = (path: string, text: string): void => { mkdirSync(dirname(join(base, path)), { recursive: true }); writeFileSync(join(base, path), text); };
const git = (...a: string[]): string => execFileSync('git', ['-C', base, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
function file(name: string, content: unknown): string {
  const p = join(base, 'in', `${n++}-${name}`);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
  return p;
}
const lines = (...e: Record<string, unknown>[]): string => e.map((x) => JSON.stringify(x)).join('\n') + '\n';
const HTTP = { kind: 'http', method: 'GET', path: '/api/items?x=1', status: 200 };
const SHOT = { kind: 'screenshot', path: '/', n: 2, status: null };
const BURST = [{ kind: 'burst-request', method: 'POST', path: '/api/items', status: 201 }, { kind: 'burst', sent: 20 }];
const testResult = (exitCode: number): void => put(`zforge-evidence/${ID}/test-result.json`, JSON.stringify({ command: 'npm test', exitCode }));

async function record(input: unknown, o: { log?: string; code?: string; flags?: string[] } = {}): Promise<number> {
  return main(['review', 'record', '--change', ID, '--evidence-dir', ev, '--config', cfg,
    '--findings', file('findings.json', input), '--e2e', file('e2e.json', { passed: 1, failed: 0 }), '--diff', file('diff', DIFF),
    '--changed-files', file('changed', 'src/a.ts\n'), '--code', o.code ?? SIG1, '--e2e-log', file('log.jsonl', o.log ?? lines(HTTP, SHOT)), ...(o.flags ?? [])]);
}
const rec = (): ReviewRecord => readReviewRecord(join(ev, ID))!;
const all = (): Finding[] => [...rec().findings, ...rec().bodyOnly];
const open = (): string[] => all().filter((f) => f.status === 'open').map((f) => f.id).sort();

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'review-proof-'));
  ev = join(base, 'zforge-evidence');
  cfg = join(base, 'zforge.yaml');
  writeFileSync(cfg, NOAPP);
  git('init', '-q');
  put('src/a.ts', 'one\ntwo\nthree\n');
  put('src/a.test.ts', "it(`returns   404 for a\n  missing id`, () => {});\nit(`rejects ${kind} ids with 400`, () => {});\nit('it\\'s quoted', () => {});\n");
  git('add', '-A');
  git('commit', '-qm', 'c');
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => { if (process.env.DBG) console.log('ERR', String(s)); return true; });
  expect(await main(['evidence', 'init', '--change', ID, '--evidence-dir', ev, '--config', cfg, '--tier', 'low'])).toBe(0);
  put(`zforge-evidence/${ID}/spec.md`, SPEC);
  testResult(0);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

const met = (by: Record<string, unknown>) => ({ criterion: 1, verdict: 'met', evidence: 'seen', ...by });
const NOT_NEEDED = { needed: false, why: 'wording only' };
const one = async (c: Record<string, unknown>, o: Parameters<typeof record>[1] = {}) => {
  rmSync(join(ev, ID, 'ai-review.json'), { force: true });
  expect(await record({ findings: [], criteria: [c], load: NOT_NEEDED }, o)).toBe(0);
  return rec().criteria![0]!;
};
const refused = async (c: Record<string, unknown>, reason: RegExp, o: Parameters<typeof record>[1] = {}): Promise<void> => {
  const got = await one(c, o);
  expect(got.verdict, JSON.stringify(c)).toBe('unverified');
  expect(got.evidence, JSON.stringify(c)).toMatch(reason);
  expect(rec().green).toBe(false);
  expect(open()).toEqual(['criteria-unverified']);
};
const held = async (c: Record<string, unknown>, o: Parameters<typeof record>[1] = {}): Promise<void> => {
  const got = await one(c, o);
  expect(got.verdict, `${JSON.stringify(c)} ${got.evidence}`).toBe('met');
  expect(rec().green).toBe(true);
};

describe('a met needs proof zforge can check', () => {
  it('a met with no proof kind counts as unverified', async () => {
    await refused(met({}), /no proof kind/);
    await refused(met({ by: 'reading' }), /no proof kind/);
  });
  it('by live: only a path that was requested, with its method, or a screenshot that was taken', async () => {
    await held(met({ by: 'live', request: 'GET /api/items?x=1' }));
    await held(met({ by: 'live', request: 'GET /api/items -> 200' }));
    await held(met({ by: 'live', request: 'screenshot 2' }));
    await refused(met({ by: 'live', request: 'GET /api/other' }), /never sent/);
    await refused(met({ by: 'live', request: 'POST /api/items?x=1' }), /never sent/);
    await refused(met({ by: 'live', request: 'screenshot 9' }), /screenshot 9 was never taken/);
    await refused(met({ by: 'live' }), /names no request/);
    await refused(met({ by: 'live', request: 'command' }), /did not run/);
    await held(met({ by: 'live', request: 'command' }), { log: lines({ kind: 'command', exit: 0 }) });
  });
  it('by live: a request of a burst counts', async () => {
    await held(met({ by: 'live', request: 'POST /api/items' }), { log: lines(...BURST) });
  });
  it('by test: the file is a test file of the reviewed commit, holds the name, and the trusted run passed', async () => {
    const test = (f: string, name: string) => met({ by: 'test', test: { file: f, name } });
    await held(test('src/a.test.ts', 'returns 404 for a missing id'));
    await held(test('src/a.test.ts', 'rejects ${kind} ids with 400'));
    await held(test('src/a.test.ts', "it's quoted"));
    await refused(test('src/b.test.ts', 'returns 404'), /is not in the reviewed commit/);
    await refused(test('src/a.ts', 'two three'), /is not a test file/);
    await refused(test('src/a.test.ts', 'returns 500 on a bad id'), /the test "returns 500 on a bad id" is not in src\/a\.test\.ts/);
    await refused(test('src/a.test.ts', 'it'), /too short/);
    await refused(met({ by: 'test' }), /names no test/);
    put('src/new.test.ts', 'not committed anywhere');
    await refused(test('src/new.test.ts', 'not committed'), /is not in the reviewed commit/);
    testResult(1);
    await refused(test('src/a.test.ts', 'rejects ${kind} ids with 400'), /test run did not pass/);
    rmSync(join(ev, ID, 'test-result.json'));
    await refused(test('src/a.test.ts', 'rejects ${kind} ids with 400'), /test run did not pass/);
  });
  it('the reason names the test that was looked for, and the name can do no harm where it is shown', async () => {
    const name = 'has `tick` | pipe @octocat <!-- <b>x</b>\nfixes #5';
    const got = await one(met({ by: 'test', test: { file: 'src/a.test.ts', name } }));
    expect(got.evidence).toContain('the test "has `tick` | pipe @');
    expect(got.evidence).not.toMatch(/\n|<!--|<b>|@octocat|fixes #5/);
    const row = criteriaTable(rec().criteria!).full.split('\n').at(-1)!;
    expect(row).toContain('the test "has `tick` \\| pipe');
    expect(row.match(/(?<!\\)\|/g)).toHaveLength(4);
    expect(all()[0]!.body).not.toMatch(/<!--|<b>|@octocat/);
    expect(readFileSync(join(ev, ID, 'ai-review.json'), 'utf8')).not.toMatch(/@octocat|<b>/);
    put('src/s.test.ts', "it.skip('a test left out', () => {});");
    git('add', '-A');
    git('commit', '-qm', 's');
    await refused(met({ by: 'test', test: { file: 'src/s.test.ts', name: 'a test left out' } }), /the test "a test left out" in src\/s\.test\.ts is skipped or todo/);
  });
  it('by code: the line exists in the reviewed commit, and why says nothing can run it', async () => {
    const code = (f: string, line: number, why?: string) => met({ by: 'code', file: f, line, ...(why === undefined ? {} : { why }) });
    await held(code('src/a.ts', 3, 'a comment only'));
    await refused(code('src/a.ts', 4, 'x'), /has no line 4/);
    await refused(code('src/gone.ts', 1, 'x'), /is not in the reviewed commit/);
    await refused(code('src/a.ts', 1), /why nothing can run it/);
    await refused(code('src/a.ts', 1, '  '), /why nothing can run it/);
    await refused(met({ by: 'code', why: 'x' }), /names no file and line/);
  });
  it('--head names the reviewed commit; a later commit is not read', async () => {
    const head = git('rev-parse', 'HEAD').trim();
    put('src/later.ts', 'x\n');
    git('add', '-A');
    git('commit', '-qm', 'later');
    await refused(met({ by: 'code', file: 'src/later.ts', line: 1, why: 'x' }), /is not in the reviewed commit/, { flags: ['--head', head] });
    expect(await record({ findings: [] }, { flags: ['--head', 'main'] })).toBe(2);
  });
  it('a second entry that agrees and has proof that holds is enough', async () => {
    expect(await record({ findings: [], load: NOT_NEEDED, criteria: [met({ by: 'live', request: 'GET /nope' }), met({ by: 'live', request: 'screenshot 2' })] })).toBe(0);
    expect(rec().criteria![0]).toMatchObject({ verdict: 'met', by: 'live' });
  });
  it('the finding says the proof did not hold, not that a person must check; the next round with proof closes it', async () => {
    await one(met({ by: 'live', request: 'GET /nope' }));
    const body = all()[0]!.body;
    expect(body).toContain('could not confirm');
    expect(body).toContain('GET /nope');
    expect(body).not.toContain('could not check');
    expect(pausedComment(rec(), {}, SIG1)).not.toContain('could not check');
    expect(reviewerOwed(rec())).toBe(true);
    expect(await record({ findings: [], criteria: [met({ by: 'live', request: 'screenshot 2' })], load: NOT_NEEDED }, { code: SIG2 })).toBe(0);
    expect(rec().green).toBe(true);
  });
  it('the posted table shows the kind, and an old record without it still loads and renders', async () => {
    const t = criteriaTable([{ criterion: 1, verdict: 'met', evidence: 'e', by: 'test' }, { criterion: 2, verdict: 'met', evidence: 'f' }]).full;
    expect(t).toContain('| 1 | Met (shown by a test) | e |');
    expect(t).toContain('| 2 | Met | f |');
    await one(met({ by: 'live', request: 'screenshot 2' }));
    expect(rec().criteria![0]!.by).toBe('live');
    const old = JSON.parse(readFileSync(join(ev, ID, 'ai-review.json'), 'utf8')) as { criteria: unknown[] };
    old.criteria = [{ criterion: 1, verdict: 'met', evidence: 'e' }];
    expect(parseReviewRecord(old)?.criteria).toEqual(old.criteria);
  });
});

describe('load must be looked at', () => {
  const good = met({ by: 'live', request: 'screenshot 2' });
  const run = async (load: unknown, o: Parameters<typeof record>[1] = {}): Promise<string[]> => {
    rmSync(join(ev, ID, 'ai-review.json'), { force: true });
    expect(await record({ findings: [], criteria: [good], ...(load === undefined ? {} : { load }) }, o)).toBe(0);
    return open();
  };
  it('a missing or invalid load is an open high zforge writes', async () => {
    for (const load of [undefined, 'no', {}, { needed: 'no' }, { needed: false }, { needed: true, by: 'guess', evidence: 'x' }, { needed: true, by: 'code', why: 'x' }]) {
      expect(await run(load), JSON.stringify(load)).toEqual(['load-unchecked']);
    }
    expect(all()[0]).toMatchObject({ severity: 'high', file: 'PR description' });
    expect(all()[0]!.body).toContain('zforge:ai-review-override');
    expect(rec().green).toBe(false);
    expect(await run(NOT_NEEDED)).toEqual([]);
  });
  it('by burst needs a burst in the log', async () => {
    writeFileSync(cfg, API);
    const load = { needed: true, why: 'writes rows', by: 'burst', evidence: '20 writes, all 201' };
    expect(await run(load)).toEqual(['load-unchecked']);
    expect(await run(load, { log: lines(SHOT, ...BURST) })).toEqual([]);
  });
  it('by code while the app can take a burst needs why none was sent', async () => {
    const load = { needed: true, by: 'code', evidence: 'one transaction, src/a.ts:2' };
    writeFileSync(cfg, API);
    expect(await run(load)).toEqual(['load-unchecked']);
    expect(await run({ ...load, why: 'needs a sign-in' })).toEqual([]);
    writeFileSync(cfg, API.replace('use: [api]', 'use: [browser]'));
    expect(await run(load)).toEqual([]);
    writeFileSync(cfg, NOAPP);
    expect(await run(load)).toEqual([]);
  });
  it('closes in the next round, is held with the app down, and is not asked without criteria', async () => {
    expect(await run(undefined)).toEqual(['load-unchecked']);
    expect(await record({ findings: [], criteria: [good], load: NOT_NEEDED }, { code: SIG2 })).toBe(0);
    expect(all().map((f) => [f.id, f.status, f.closedBy])).toEqual([['load-unchecked', 'fixed', 'trusted']]);
    expect(await run(undefined, { flags: ['--reviewer-changed-files', 'yes', '--app-started', 'yes'] })).toEqual(['reviewer-changed-files']);
    put(`zforge-evidence/${ID}/spec.md`, '# Spec\n');
    expect(await run(undefined)).toEqual([]);
  });
  it('the reviewer cannot write it, and only another review round clears it', async () => {
    for (const list of [RESERVED_IDS, TRUSTED_FINDING_IDS, REVIEWER_OWED_IDS]) expect(list).toContain('load-unchecked');
  });
});

describe('a test proof names a test that runs', () => {
  const commit = (path: string, text: string): void => { put(path, text); git('add', '-A'); git('commit', '-qm', path); };
  const test = (f: string, name: string) => met({ by: 'test', test: { file: f, name } });
  const each = async (path: string, text: string, good: string[], bad: [string, RegExp][]): Promise<void> => {
    commit(path, text);
    for (const name of good) await held(test(path, name));
    for (const [name, why] of bad) await refused(test(path, name), why);
  };
  const SKIPPED = /is skipped or todo/;
  const ABSENT = /the test ".+" is not in /;

  it('in JavaScript and TypeScript it is the quoted first argument of a test call', async () => {
    await each('src/b.test.ts', [
      "import x from 'y';",
      "// it('only in a line comment', () => {});",
      "/* it('only in a block comment', () => {}); */",
      "const s = 'only in a string value';",
      "const t = \"it('a call inside a string')\";",
      "run('not a test call');",
      "it('admin sees the list', () => {});",
      "test.each([[1], [2]])('adds %i to the total', () => {});",
      "it.concurrent(\n  'name on the next line',\n  () => {});",
    ].join('\n'),
    ['admin sees the list', 'adds %i to the total', 'name on the next line'],
    [['only in a line comment', ABSENT], ['only in a block comment', ABSENT], ['only in a string value', ABSENT], ['a call inside a string', ABSENT],
      ['not a test call', ABSENT], ['admin sees', ABSENT], ['import', /too generic/]]);
  });
  it('a skipped or todo test in JavaScript is no proof', async () => {
    await each('src/c.test.ts', [
      "it.skip('skipped with skip', () => {});",
      "it.todo('still to be written');",
      "xit('skipped with xit', () => {});",
      "test.skipIf(process.env.CI)('skipped on CI', () => {});",
      "it.fails('expected to fail', () => {});",
      "it('skipped by an option', { skip: true }, () => {});",
      "it('skipped from inside', function () { this.skip(); });",
      "describe.skip('a skipped group', () => {\n  it('inside a skipped group', () => { expect(f(')')).toBe(1); });\n});",
      "it('after the skipped group', () => {});",
      "it('not skipped by its option', { skip: false }, () => {});",
    ].join('\n'),
    ['after the skipped group', 'not skipped by its option'],
    ['skipped with skip', 'still to be written', 'skipped with xit', 'skipped on CI', 'expected to fail', 'skipped by an option', 'skipped from inside', 'inside a skipped group']
      .map((n): [string, RegExp] => [n, SKIPPED]));
  });
  it('a JavaScript test without a body is no proof', async () => {
    await each('src/nobody.test.ts', [
      "it('has no body at all');",
      "test('only a trailing comma',);",
      "it('only a time limit', 5000);",
      "test('only some options', { timeout: 5 });",
      "it('an undefined body', undefined);",
      "it('a body by name', body);",
      "it('options then a body', { retry: 2 }, async () => {});",
      "test('a body with one argument', done => done());",
    ].join('\n'), ['a body by name', 'options then a body', 'a body with one argument'],
    ['has no body at all', 'only a trailing comma', 'only a time limit', 'only some options', 'an undefined body'].map((n): [string, RegExp] => [n, SKIPPED]));
  });
  it('a test in a skipped group is no proof at any depth', async () => {
    await each('src/deep.test.ts', [
      "describe('switched off', { skip: true }, () => {\n  describe('nested one', () => {\n    it('under a skip option', () => {});\n  });\n});",
      "suite('a todo suite', { todo: 'later' }, () => {\n  it('under a todo option', () => {});\n});",
    ].join('\n'), [], ['under a skip option', 'under a todo option'].map((n): [string, RegExp] => [n, SKIPPED]));
  });
  it('a describe title is a proof only when a test inside it runs', async () => {
    await each('src/groups.test.ts', [
      "describe('a group that runs', () => {\n  describe('nested and running', () => {\n    it('one test', () => {});\n  });\n});",
      "describe('a group of generated tests', () => {\n  cases.forEach((c) => it(c.name, () => {}));\n});",
      "describe('an empty group', () => {});",
      "describe('a group of todos', () => {\n  it.todo('not yet');\n  it('no body either');\n  it.skip('left out', () => {});\n});",
      "describe('a group of skipped groups', () => {\n  xdescribe('inner', () => {\n    it('two test', () => {});\n  });\n});",
    ].join('\n'), ['a group that runs', 'nested and running', 'a group of generated tests'],
    ['an empty group', 'a group of todos', 'a group of skipped groups'].map((n): [string, RegExp] => [n, SKIPPED]));
  });
  it('a test call with a type argument and Deno.test are read', async () => {
    await each('src/typed.test.ts', [
      "test<Ctx>('with a type argument', (t) => {});",
      "it<{ run: () => Promise<void> }>('with a nested type', () => {});",
      "test.skip<Ctx>('typed and skipped', () => {});",
      "Deno.test('a deno test', () => {});",
      "Deno.test.ignore('an ignored deno test', () => {});",
      "Deno.test('ignored by option', { ignore: true }, () => {});",
    ].join('\n'), ['with a type argument', 'with a nested type', 'a deno test'],
    ['typed and skipped', 'an ignored deno test', 'ignored by option'].map((n): [string, RegExp] => [n, SKIPPED]));
  });
  it('a regular expression with a quote or a backtick does not hide the rest of a JavaScript file', async () => {
    await each('src/re.test.ts', [
      "const code = l.matchAll(/`([^`]+)`/g);",
      "const quotes = /['\"]/;",
      "const slash = a.split(/\\/*/);",
      "if (x) return /don't/.test(y);",
      "const half = total / 2; // it's a division",
      "const two = (a + b) / 2 / c;",
      "it('found after the expressions', () => {});",
      "it.skip('skipped after the expressions', () => {});",
    ].join('\n'), ['found after the expressions'], [['skipped after the expressions', SKIPPED]]);
    await each('src/view.test.tsx', "render(<p>a</p>);\nconst v = <A x={y} />; it('after the JSX tags', () => {});\n", ['after the JSX tags'], []);
  });
  it('in Python it is a test function that is not skipped', async () => {
    await each('tests/test_a.py', [
      'import pytest',
      '# def test_in_comment():',
      'DOC = """\ndef test_in_docstring():\n"""',
      'def test_lists_items():\n    assert True',
      '@pytest.mark.skip\ndef test_marked_skip():\n    assert True',
      '@pytest.mark.skipif(\n    True,\n    reason="x",\n)\ndef test_marked_skipif():\n    assert True',
      'def test_skips_itself():\n    pytest.skip("x")',
      '@unittest.skip("x")\nclass TestOld:\n    def test_in_skipped_class(self):\n        pass',
      'class TestNew:\n    def test_in_class(self):\n        pass',
      'def load_items():\n    pass',
    ].join('\n\n'),
    ['test_lists_items', 'test_in_class', 'TestNew::test_in_class'],
    [['test_in_comment', ABSENT], ['test_in_docstring', ABSENT], ['load_items', ABSENT], ['test_marked_skip', SKIPPED], ['test_marked_skipif', SKIPPED],
      ['test_skips_itself', SKIPPED], ['test_in_skipped_class', SKIPPED]]);
  });
  it('in Go, Rust, Java and C# it is a test function that is not skipped', async () => {
    await each('pkg/a_test.go', 'package a\n// func TestInComment(t *testing.T) {}\nfunc TestLists(t *testing.T) {\n\tt.Run("an empty list", func(t *testing.T) {})\n}\nfunc TestSkips(t *testing.T) {\n\tt.Skip("x")\n}\n',
      ['TestLists', 'an empty list'], [['TestSkips', SKIPPED], ['TestInComment', ABSENT]]);
    await each('tests/a.rs', '#[test]\nfn lists_items() {}\n\n#[test]\n#[ignore]\nfn ignored_case() {}\n\nfn helper_case() {}\n',
      ['lists_items'], [['ignored_case', SKIPPED], ['helper_case', ABSENT]]);
    await each('src/test/java/ATest.java', 'class ATest {\n  @Test\n  void listsItems() {}\n\n  @Disabled("x")\n  @Test\n  void disabledCase() {}\n\n  // @Test void commentedCase() {}\n  void helperCase() {}\n}\n',
      ['listsItems', 'ATest.listsItems'], [['disabledCase', SKIPPED], ['commentedCase', ABSENT], ['helperCase', ABSENT]]);
    await each('tests/ATests.cs', 'public class ATests {\n  [Fact]\n  public void ListsItems() {}\n\n  [Fact(Skip = "x")]\n  public void SkippedCase() {}\n}\n',
      ['ListsItems'], [['SkippedCase', SKIPPED]]);
  });
  it('in Ruby, Elixir, Kotlin, Swift and PHP a test that runs is told from a skipped one', async () => {
    await each('spec/a_spec.rb', "describe 'x' do\n  it 'lists the items' do\n  end\n  xit 'marked with xit' do\n  end\n  it 'pending inside' do\n    skip\n  end\n  xdescribe 'grp' do\n    it 'inside the group' do\n    end\n  end\nend\n",
      ['lists the items'], [['marked with xit', SKIPPED], ['pending inside', SKIPPED], ['inside the group', SKIPPED]]);
    await each('test/a_test.exs', 'test "adds the numbers" do\nend\n\n@tag :skip\ntest "tagged to skip" do\nend\n', ['adds the numbers'], [['tagged to skip', SKIPPED]]);
    await each('src/test/kotlin/ATest.kt', 'class ATest {\n  @Test\n  fun `lists the items`() {}\n\n  @Disabled\n  @Test\n  fun `is switched off`() {}\n}\n',
      ['lists the items'], [['is switched off', SKIPPED]]);
    await each('Tests/ATests.swift', 'class A: XCTestCase {\n  func testLists() {}\n  func testSkips() throws { throw XCTSkip() }\n}\n', ['testLists'], [['testSkips', SKIPPED]]);
    await each('tests/ATest.php', "<?php\nit('lists the items', function () {});\nit('skipped by a chain', function () {})->skip();\n",
      ['lists the items'], [['skipped by a chain', SKIPPED]]);
  });
  it('in an unknown kind of file it is a quoted string or a function name outside a comment', async () => {
    await each('test/a.sh', '# function commented_case\n# "quoted in a comment"\n@test "lists the items" {\n  true\n}\nfunction checks_items {\n  true\n}\n',
      ['lists the items', 'checks_items'], [['commented_case', ABSENT], ['quoted in a comment', ABSENT]]);
  });
});

describe('a live proof reads the logged status', () => {
  const ask = (status: number, ...more: number[]) => lines(...[status, ...more].map((s) => ({ kind: 'http', method: 'GET', path: '/admin', status: s })));
  const live = (evidence = 'seen') => ({ ...met({ by: 'live', request: 'GET /admin' }), evidence });
  it('refuses when every answer was 5xx, 401, 403 or 404, unless the evidence names the status', async () => {
    await held(live('an unknown id gets 404'), { log: ask(404) });
    for (const s of [500, 503, 401, 403, 404]) await refused(live(), new RegExp(`answered only ${s}`), { log: ask(s) });
    await refused(live(), /answered only 401, 500/, { log: ask(401, 500) });
    await held(live('a signed-out visitor gets 401'), { log: ask(401) });
    await held(live(), { log: ask(401, 200) });
  });
  it('a burst logs every status a path answered with, so one success among refusals is seen', async () => {
    const answer = (status: number) => ({ method: 'GET' as const, path: '/admin', status, timedOut: false, ms: 1, body: '' });
    const log = lines(...burstLog({ answers: [answer(401), answer(200)], before: [], during: [] }));
    await held(live(), { log });
  });
  it('the posted table shows the status', async () => {
    await one(live(), { log: ask(200, 404) });
    expect(criteriaTable(rec().criteria!).full).toContain('| 1 | Met (shown live, answered 200, 404) | seen |');
  });
});

describe('the reasons of the reviewer are recorded and shown', () => {
  const posted = async (): Promise<string> => {
    const gh = new FakePr();
    await postReview(gh, 1, rec(), {}, {});
    return gh.reviewsPosted.map((r) => r.body).join('\n');
  };
  const good = met({ by: 'live', request: 'screenshot 2' });
  const run = async (c: Record<string, unknown>, load: unknown, o: Parameters<typeof record>[1] = {}): Promise<string> => {
    rmSync(join(ev, ID, 'ai-review.json'), { force: true });
    expect(await record({ findings: [], criteria: [c], load }, o)).toBe(0);
    return posted();
  };
  it('the why of a code proof, cleaned', async () => {
    const body = await run(met({ by: 'code', file: 'src/a.ts', line: 1, why: 'only a comment, says @octocat <!-- x -->' }), NOT_NEEDED);
    expect(rec().criteria![0]!.why).toContain('only a comment');
    expect(rec().criteria![0]!.why).not.toContain('<!--');
    expect(body).toContain('Why nothing can run it: only a comment');
    expect(body).not.toContain('<!-- x');
    expect(body).not.toMatch(/(?<![`\w])@octocat/);
  });
  it('why load was not looked at, the burst, and a skipped burst', async () => {
    expect(await run(good, { needed: false, why: 'only wording, says @octocat <!-- x -->' })).toContain('Under load: no check needed, because only wording');
    expect(rec().load!.why).not.toContain('<!--');
    writeFileSync(cfg, API);
    expect(await run(good, { needed: true, why: 'writes rows', by: 'burst', evidence: '20 writes, all 201' }, { log: lines(SHOT, ...BURST) }))
      .toContain('Under load: needed (writes rows). Checked by a burst: 20 writes, all 201');
    expect(await run(good, { needed: true, why: 'needs a sign-in', by: 'code', evidence: 'one transaction' }))
      .toContain('Under load: needed (needs a sign-in). Checked by reading only, no burst was sent: one transaction');
    expect(await run(good, undefined)).not.toContain('Under load: ');
  });
});

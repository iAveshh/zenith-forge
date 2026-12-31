import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bodies, branchOf, command, dispatched, finish, git, ok, onMain, patch, tipOfBranch, turn, turnWith } from './helpers/merge-line.js';
import { pipeline, sh, usePipelineBundle, type Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

/** The test of the second change: its expected value is what was approved. `n`: what it counts. */
const test = (n: string): string => [
  'const it = (_name, f) => f();',
  'const expect = (a) => ({ toBe: (b) => { if (a !== b) process.exit(1); } });',
  "it('has exactly four fields', () => {",
  `  expect(${n}).toBe(4);`,
  '});',
].join('\n');

/** Two changes that add src/page.js differently, the second with a test of its own; the first is merged, the second has its turn. */
function meeting(name: string, content: string, before: (p: Pipe) => void = () => {}, o: { aiReview?: boolean } = {}): Pipe {
  const p = pipeline(name, o);
  before(p);
  finish(p, 1, 'page.js', { content: '// one' });
  finish(p, 2, 'page.js', { content: '// two', env: { AGENT_ALSO: 'test/fields.test.js', AGENT_ALSO_CONTENT: content } });
  ok(command(p, 1, '/zforge merge').run);
  command(p, 2, '/zforge merge');
  expect(dispatched(p).map((d) => d.change)).toEqual(['issue-2']);
  return p;
}

const SENTENCE = "zforge's agent had also changed existing tests. zforge put them back:";

describe('approved tests in the conflicts of a turn', { timeout: 900_000 }, () => {
  it('a test that the builder changed outside the conflict lands as approved: the comment names it, and no repair is listed', () => {
    const p = meeting('keep-lands', test('4'));
    const t = turn(p, { AGENT_RESOLVE: 'tests' });
    ok(t.run);
    expect(t.line, t.run.out.slice(-3000)).toContain('issue-2: merged');
    expect(git(p, 'show main:test/fields.test.js')).toBe(test('4'));
    expect(git(p, 'show main:src/page.js').split('\n')).toEqual(['// two', '// one']);
    const updated = bodies(p, 2, 'zforge:updated ');
    expect(updated).toHaveLength(1);
    expect(updated[0]).toContain(`${SENTENCE}\n\n\`\`\`text\ntest/fields.test.js\n\`\`\``);
    expect(git(p, 'log --format=%s main')).toContain('zforge: keep the tests of zforge/issue-2');
    expect(bodies(p, 2, 'zforge:line-merged').join()).not.toMatch(/test\/fields|repair/i);
    expect(readFileSync(`${p.log}.prompt-verify`, 'utf8')).toContain('When a test from before the merge fails, repair the code');
    expect(readFileSync(`${p.log}.prompt-resolve`, 'utf8')).toContain('zforge puts back');
  });

  it('the put back test fails in the open, verify repairs the code, and the change lands', () => {
    // The default branch's test command runs the change's test.
    const runs = (p: Pipe): void => void sh(p.dir, `git clone -q -b main "${p.origin}" harness && cd harness && git config user.email h@h && git config user.name human && echo "if (fs.existsSync(path.join(__dirname, 'test', 'fields.test.js'))) require('./test/fields.test.js');" >> test.js && git commit -qam tests && PUSHER=alice git push -q origin HEAD`);
    const lines = "require('fs').readFileSync(__dirname + '/../src/page.js', 'utf8').trim().split('\\\\n').length";
    const p = meeting('keep-repairs', test(`3 + ${lines}`), runs);
    const t = turn(p, { AGENT_RESOLVE: 'tests', AGENT_DO_AT: 'verify', AGENT_DO: "sed -i '/one/d' src/page.js && git commit -qam repair && git push -q origin HEAD" });
    ok(t.run);
    expect(t.line, t.run.out.slice(-3000)).toContain('issue-2: merged');
    expect(git(p, 'show main:test/fields.test.js')).toContain('.toBe(4);');
    expect(git(p, 'show main:src/page.js')).toBe('// two');
  });

  it('main changed what the test expects: the adapted test is put back, verify adapts it, and it lands as a small repair', () => {
    const lines = "require('fs').readFileSync(__dirname + '/../src/page.js', 'utf8').trim().split('\\\\n').length";
    const runs = (p: Pipe): void => void sh(p.dir, `git clone -q -b main "${p.origin}" harness && cd harness && git config user.email h@h && git config user.name human && echo "if (fs.existsSync(path.join(__dirname, 'test', 'fields.test.js'))) require('./test/fields.test.js');" >> test.js && git commit -qam tests && PUSHER=alice git push -q origin HEAD`);
    // With the line that main brought, the value is 5: the builder says so, zforge puts 4 back, verify says so again.
    // A small repair lands only when the run has tested and reviewed it: the AI reviewer is on.
    const p = meeting('keep-honest', test(`3 + ${lines}`), runs, { aiReview: true });
    const t = turn(p, { AGENT_RESOLVE: 'tests', AGENT_DO_AT: 'verify', AGENT_DO: "sed -i 's/toBe(4)/toBe(5)/' test/fields.test.js && git commit -qam adapt && git push -q origin HEAD" });
    ok(t.run);
    expect(t.line, t.run.out.slice(-3000)).toContain('issue-2: merged');
    expect(git(p, 'show main:test/fields.test.js')).toContain('.toBe(5);');
    expect(git(p, 'log --format=%s main')).toContain('zforge: keep the tests of zforge/issue-2');
    expect(bodies(p, 2, 'test/fields.test.js (2 lines)').filter((b) => b.includes('zforge is merging')), t.line).toHaveLength(1);
  });

  it("a person's push that wins the race against the put back tests stays, and a person is told", () => {
    const p = meeting('keep-race', test('4'));
    const person = `git clone -q -b ${branchOf(2)} "${p.origin}" "${p.dir}/person" && (cd "${p.dir}/person" && git config user.email h@h && git config user.name human && echo mine > person.txt && git add person.txt && git commit -qm person && PUSHER=alice git push -q origin HEAD)`;
    const t = turnWith(p, patch('  if resolve_push "$1" "$2"; then', (f) => `  ${person}\n${f}`), { AGENT_RESOLVE: 'tests' });
    expect(git(p, `log -1 --format=%s ${branchOf(2)} --author=human`)).toBe('person');
    expect(git(p, `show ${branchOf(2)}:person.txt`)).toBe('mine');
    expect(git(p, `log --format=%s ${branchOf(2)}`)).not.toContain('keep the tests');
    const told = bodies(p, 2, 'zforge:resolve-kept');
    expect(told, t.run.out.slice(-3000)).toHaveLength(1);
    expect(told[0]).toContain('Changed tests could not be put back.');
    expect(bodies(p, 2, 'zforge:updated ')).toEqual([]);
    expect(onMain(p, 'test/fields.test.js')).toBe(false);
    expect(t.line).toContain('issue-2: taken out (pushed-after)');
  });

  it('a lost test takes the solution off the branch and asks a person', () => {
    const p = pipeline('keep-lost');
    finish(p, 1, 'page.js', { path: 'src/test/page.js', content: "it('one', () => {});" });
    finish(p, 2, 'page.js', { path: 'src/test/page.js', content: "it('two', () => {});" });
    ok(command(p, 1, '/zforge merge').run);
    command(p, 2, '/zforge merge');
    const code = git(p, `rev-parse ${branchOf(2)}:src/test/page.js`);
    const t = turn(p, { AGENT_RESOLVE: 'mine' });
    expect(git(p, `rev-parse ${branchOf(2)}:src/test/page.js`), t.run.out.slice(-3000)).toBe(code);
    expect(git(p, `log --format=%s main..${tipOfBranch(p, 2)}`)).not.toContain('merge with conflicts');
    const help = bodies(p, 2, 'zforge:resolve-help');
    expect(help).toHaveLength(1);
    expect(help[0]).toContain("a test is gone from src/test/page.js: it('one', () => {});");
    expect(t.line).toContain('issue-2: gave up its turn');
  });
});

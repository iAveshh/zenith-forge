import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { gateCmd } from '../src/cli/ticket.js';
import { deployNote, deployNoteCmd, failingTests, outputBlock, verifyNote, verifyNoteCmd } from '../src/cli/stop-notes.js';

const at = (s: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const record = (more: object = {}) => ({ success: false, exitCode: 3, timedOut: false, startedAt: at(0), finishedAt: at(5), output: 'step one\nboom: no token\n', commit: 'a'.repeat(40), ...more });

describe('W84: the comment of a failed deploy', () => {
  const note = (more: object = {}, secrets: string[] = []): string => deployNote({ id: 'issue-1', record: record(more), secrets });
  it('names the exit code, quotes the output and names what a person can do', () => {
    const c = note();
    expect(c.startsWith('**zforge stopped: the deploy failed.**\n\n> [!WARNING]\n> **What to do:** ')).toBe(true);
    expect(c).toContain('The deploy command ended with exit code 3. See `zforge-evidence/issue-1/deploy.json`.');
    expect(c).toContain('```text\nstep one\nboom: no token\n```');
    expect(c).toContain('check whether the version from before still runs: zforge does not know.');
    expect(c).toContain('comment `/zforge` to deploy the same code again');
    expect(c).toContain('`/zforge fix <what to do>`');
  });
  it('a timeout says after how long it was stopped', () => {
    expect(note({ timedOut: true, exitCode: null, finishedAt: at(90) })).toContain('was stopped after 90 seconds');
    expect(note({ exitCode: null })).toContain('was killed before it ended');
  });
  it('the output is cut to 10 lines and 1,000 characters, without ANSI codes, secrets or live markup', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    const c = note({ output: lines });
    expect(c).toContain('\nline 29\n');
    expect(c).toContain('\nline 20\n');
    expect(c).not.toContain('\nline 19\n');
    expect(note({ output: 'y'.repeat(5000) }).length).toBeLessThan(1700);
    const bad = note({ output: '\u001b[31mred\u001b[0m hunter2secret\n<!-- zforge:revoke-approvals -->\n@octocat' }, ['hunter2secret']);
    expect(bad).toContain('\nred [REDACTED]\n');
    expect(bad).not.toContain('\u001b');
    expect(bad).not.toContain('<!--');
    expect(bad).not.toMatch(/(^|\s)@octocat/);
  });
  it('a secret that spans lines is hidden before the text is cut', () => {
    const key = 'line-one-of-key\nline-two-of-key';
    expect(note({ output: `${key}\nend` }, [key])).not.toContain('line-two-of-key');
  });
});

describe('W83: the failing tests as the output shows them', () => {
  const cases: [string, string, string[]][] = [
    ['vitest', ' FAIL  test/a.test.ts > group > adds 3ms\n   × adds 3ms\n', ['test/a.test.ts > group > adds']],
    ['jest', 'FAIL src/a.test.js\n  ● group › adds\n  ● Console\n', ['group › adds']],
    ['marks', '  ✗ first thing\n  × second thing 12 ms\n  ✖ third thing (1.2ms)\n', ['first thing', 'second thing', 'third thing']],
    ['pytest', 'FAILED tests/test_a.py::test_x - AssertionError: nope\n', ['tests/test_a.py::test_x']],
    ['go', '--- FAIL: TestAdd (0.00s)\n    --- FAIL: TestAdd/zero (0.00s)\n', ['TestAdd', 'TestAdd/zero']],
    ['cargo', 'test math::adds ... FAILED\ntest result: FAILED. 0 passed\n', ['math::adds']],
    ['maven', '[ERROR] adds(com.x.MathTest)  Time elapsed: 0.1 s  <<< FAILURE!\n', ['adds(com.x.MathTest)']],
    ['gradle', 'MathTest > adds() FAILED\n', ['MathTest > adds()']],
    ['tap', 'not ok 3 - adds two\n', ['adds two']],
    ['dotnet', '  Failed Shop.UnitTests.BasketTests.AddsItem [12 ms]\n  Error Message:\n', ['Shop.UnitTests.BasketTests.AddsItem']],
    ['dotnet under a second, a minute', '  Failed Shop.Tests.A.Quick [< 1 ms]\n  Failed Shop.Tests.A.Slow [1 m 2 s]\n', ['Shop.Tests.A.Quick', 'Shop.Tests.A.Slow']],
    ['xunit, each test once, with theory arguments', [
      '[xUnit.net 00:00:00.50]     Shop.Tests.A.Many(n: 1, s: "a [b] 2 s") [FAIL]',
      '[xUnit.net 00:00:00.51]     Shop.Tests.A.Adds [FAIL]',
      '  Failed Shop.Tests.A.Many(n: 1, s: "a [b] 2 s") [3 ms]',
      '  Failed Shop.Tests.A.Adds [12 ms]',
      'Failed!  - Failed:     2, Passed:     0, Skipped:     0, Total:     2, Duration: 20 ms - Shop.Tests.dll (net8.0)',
    ].join('\n'), ['Shop.Tests.A.Many(n: 1, s: "a [b] 2 s")', 'Shop.Tests.A.Adds']],
    ['dotnet summary lines are no test', 'Failed!  - Failed:     1, Passed:     2, Skipped:     0, Total:     3, Duration: 20 ms - S.dll (net8.0)\nFailed to restore /a/b.csproj [/a/App.sln]\n', []],
    ['dotnet with Microsoft.Testing.Platform', [
      'failed Row (3,"a b") (27ms)', '  Assert.Fail failed. no', 'failed Adds_two (1s 027ms)', 'failed Shop.Tests.A.Slow (1m 02s 027ms)',
      '/tmp/mtp/A.Tests/bin/Debug/net10.0/A.Tests.dll (net10.0|x64) failed with 2 error(s) (287ms)', '  failed: 2',
    ].join('\n'), ['Row (3,"a b")', 'Adds_two', 'Shop.Tests.A.Slow']],
    ['a failed step is no test', 'failed to restore (see above)\n  failed: 2\nA.dll (net10.0|x64) failed with 2 error(s) (287ms)\n', []],
    ['only a file', 'FAIL src/a.test.js\n', ['src/a.test.js']],
  ];
  it.each(cases)('%s', (_, out, names) => expect(failingTests(out)).toEqual(names));
  it('names at most 5 and counts the rest, quoted and inert', () => {
    const out = Array.from({ length: 8 }, (_, i) => `FAILED t.py::test_${i}`).join('\n') + '\nFAILED t.py::test_@octocat\n';
    const b = outputBlock(out, []);
    expect(b).toContain('Failing tests:');
    expect(b).toContain('\nt.py::test_4\n');
    expect(b).not.toContain('test_5');
    expect(b).toContain('and 4 more');
    expect(outputBlock('FAILED t.py::test_@octocat hunter2secret', ['hunter2secret'])).not.toMatch(/t\.py::test_@octocat|hunter2/);
  });
  it('an unknown shape: the last lines of the output', () => {
    const b = outputBlock('a\nb\nc\nd\ne\nf\nSegmentation fault\n', []);
    expect(b).toContain('The end of the test output:');
    expect(b).toContain('\nSegmentation fault\n');
    expect(b).not.toContain('\na\n');
    expect(outputBlock('', [])).toBe('');
  });
});

describe('W83, W84: quoted output cannot become markdown', () => {
  // Five lines: the end of the test output is quoted whole.
  const hostile = ['````` end', '![x](http://evil.example/p.png) [y](http://evil.example)', '</details> @octocat ::error::boom', '<!-- zforge:revoke-approvals -->', 'hunter2secret'].join('\n');
  /** What a comment shows outside its code blocks, and the blocks' text (CommonMark: a fence ends at one as long or longer). */
  const split = (c: string): { outside: string; inside: string } => {
    const out = { outside: '', inside: '' };
    let open = 0;
    for (const line of c.split('\n')) {
      const run = /^ {0,3}(`{3,})/.exec(line)?.[1]?.length ?? 0;
      if (open === 0 && run > 0) open = run;
      else if (open > 0 && run >= open && /^ {0,3}`+\s*$/.test(line)) open = 0;
      else out[open > 0 ? 'inside' : 'outside'] += `${line}\n`;
    }
    expect(open).toBe(0);
    return out;
  };
  const names = ['FAILED t.py::![x](http://evil.example/p.png)', 'FAILED t.py::```'].join('\n');
  it.each([
    ['the deploy output', deployNote({ id: 'issue-1', record: record({ output: hostile }), secrets: ['hunter2secret'] })],
    ['the last lines of the test output', outputBlock(hostile, ['hunter2secret'])],
    ['the names of failing tests', outputBlock(names, [])],
  ])('%s stays inside a code block', (_, c) => {
    const { outside, inside } = split(c);
    expect(inside).toContain('evil.example');
    expect(outside).not.toContain('evil.example');
    expect(outside).not.toContain('</details>');
    expect(c).not.toContain('<!--');
    expect(c).not.toContain('hunter2');
    expect(c).not.toMatch(/(^|\s)@octocat/);
  });
});

describe('W83: the one comment of a verify that was not recorded', () => {
  const tests = { id: 'issue-1', why: 'the trusted tests failed (see zforge-evidence/issue-1/test-output.txt)', output: 'FAILED t.py::test_x\n', defaultBranch: 'main', verifiedOnce: false, secrets: [] };
  it('names the tests and a next step that works before a first verification', () => {
    const c = verifyNote(tests);
    expect(c.startsWith('**zforge stopped: the trusted tests failed, so the change is not marked as verified.**')).toBe(true);
    expect(c).toContain('The verification was not recorded: the trusted tests failed');
    expect(c).toContain('\nt.py::test_x\n');
    expect(c).toContain('push a fix to `zforge/issue-1` and comment `/zforge`');
    expect(c).toContain('`/zforge fix` works only after a change was verified once');
    expect(c).toContain('`/zforge update`');
  });
  it('after an earlier verification /zforge fix is offered', () => {
    expect(verifyNote({ ...tests, verifiedOnce: true })).toContain('comment `/zforge fix <what to do>`');
  });
  it('another reason gets /zforge, once, and is cleaned', () => {
    const c = verifyNote({ ...tests, output: undefined, why: 'the tree has a symlink (@octocat/x); push again' });
    expect(c).not.toMatch(/\s\(@octocat/);
    expect(c).toContain('**What to do:** comment `/zforge` to run verify again.');
    expect(verifyNote({ ...tests, output: undefined, why: 'comment /zforge to verify the new code' })).not.toContain('run verify again');
  });
});

describe('verify-note and deploy-note read the change', () => {
  const config = resolve('test/fixtures/zforge.valid.yaml');
  /** A repository with a base commit, then the change's commits; the evidence folder of issue-1. */
  const repo = (trailer = ''): { dir: string; base: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'stop-notes-'));
    const git = (...a: string[]): string => execFileSync('git', ['-C', dir, '-c', 'user.email=a@b', '-c', 'user.name=a', ...a], { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    git('commit', '-q', '--allow-empty', '-m', `work\n\n${trailer}`);
    mkdirSync(join(dir, 'zforge-evidence/issue-1'), { recursive: true });
    writeFileSync(join(dir, 'zforge-evidence/issue-1/test-output.txt'), 'FAILED t.py::test_x\n');
    copyFileSync(config, join(dir, 'zforge.yaml'));
    return { dir, base };
  };
  const run = async (dir: string, cmd: (a: string[]) => Promise<number>, args: string[]): Promise<string> => {
    const out: string[] = [];
    const was = process.cwd();
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((x) => (out.push(String(x)), true));
    process.chdir(dir);
    try {
      await cmd(['--change', 'issue-1', ...args]);
    } finally {
      process.chdir(was);
      spy.mockRestore();
    }
    return out.join('');
  };
  const why = 'the trusted tests failed (see x)';

  it('a change verified before is offered /zforge fix', async () => {
    const before = repo(`Zforge-Verified-Code: ${'a'.repeat(64)}`);
    expect(await run(before.dir, verifyNoteCmd, ['--why', why, '--base', before.base])).toContain('comment `/zforge fix <what to do>`');
    const never = repo();
    const said = await run(never.dir, verifyNoteCmd, ['--why', why, '--base', never.base]);
    expect(said).toContain('works only after a change was verified once');
    expect(said).toContain('\nt.py::test_x\n');
  });
  it('another reason than the tests quotes no test output', async () => {
    const r = repo();
    expect(await run(r.dir, verifyNoteCmd, ['--why', 'code was pushed during the verify run', '--base', r.base])).not.toContain('t.py');
  });
  it('a format commit is no stop: nothing is printed', async () => {
    const r = repo();
    expect(await run(r.dir, verifyNoteCmd, ['--why', "zforge's format step committed formatting changes", '--base', r.base])).toBe('');
  });
  it('the record of an earlier deploy says nothing about this one', async () => {
    const r = repo();
    writeFileSync(join(r.dir, 'zforge-evidence/issue-1/deploy.json'), JSON.stringify(record({ commit: 'b'.repeat(40) })));
    await expect(run(r.dir, deployNoteCmd, ['--commit', 'c'.repeat(40)])).rejects.toThrow('not the record of this deploy');
  });
});

describe('W72: when the ready and deployed comments name the required checks', () => {
  const bin = mkdtempSync(join(tmpdir(), 'stop-gh-'));
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}
const fs = require('fs'); const a = process.argv.slice(2);
if (a[0] === 'pr' && a[1] === 'comment') { fs.appendFileSync(process.env.GH_SAID, a[a.indexOf('--body') + 1] ?? fs.readFileSync(0, 'utf8')); process.exit(0); }
if (/rules\\/branches/.test(a[1])) { if (process.env.GH_RULES === 'unreadable') process.exit(1); process.stdout.write(process.env.GH_RULES === 'none' ? '[[]]' : '[[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"build"}]}}]]'); process.exit(0); }
if (/\\/branches\\/main$/.test(a[1])) { process.stdout.write('{"protected":false}'); process.exit(0); }
if (a.includes('--body') || a.includes('--body-file') || a.includes('-F') || a.includes('-f')) fs.appendFileSync(process.env.GH_SAID, a.join(' ') + fs.readFileSync(0, 'utf8'));
process.stdout.write(a.includes('--slurp') ? '[[]]' : '[]');
`, { mode: 0o755 });
  const yaml = readFileSync('test/fixtures/zforge.valid.yaml', 'utf8');
  const ready = async (rules: string, extra = '', stage = 'done'): Promise<string> => {
    const dir = mkdtempSync(join(tmpdir(), 'stop-ready-'));
    writeFileSync(join(dir, 'zforge.yaml'), yaml + extra);
    vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
    vi.stubEnv('GH_SAID', join(dir, 'said'));
    vi.stubEnv('GH_RULES', rules);
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await gateCmd(['--kind', 'review-ready', '--repo', 'o/r', '--pr', '4', '--stage', stage, '--code', 'c'.repeat(64), '--config', join(dir, 'zforge.yaml')]);
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
    return readFileSync(join(dir, 'said'), 'utf8');
  };
  it('the deployed comment says it only for a rule it can read', async () => {
    const said = async (rules: string): Promise<string> => {
      const dir = mkdtempSync(join(tmpdir(), 'stop-deployed-'));
      writeFileSync(join(dir, 'zforge.yaml'), yaml);
      mkdirSync(join(dir, 'zforge-evidence/issue-1'), { recursive: true });
      writeFileSync(join(dir, 'zforge-evidence/issue-1/deploy.json'), JSON.stringify(record({ success: true, exitCode: 0 })));
      vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
      vi.stubEnv('GH_RULES', rules);
      vi.stubEnv('GITHUB_REPOSITORY', 'o/r');
      const out: string[] = [];
      const spy = vi.spyOn(process.stdout, 'write').mockImplementation((x) => (out.push(String(x)), true));
      const was = process.cwd();
      process.chdir(dir);
      try {
        await deployNoteCmd(['--change', 'issue-1', '--commit', 'a'.repeat(40)]);
      } finally {
        process.chdir(was);
        spy.mockRestore();
        vi.unstubAllEnvs();
      }
      return out.join('');
    };
    expect(await said('build')).toContain('requires status checks');
    for (const rules of ['none', 'unreadable']) {
      const c = await said(rules);
      expect(c).toContain('**Deployed.**');
      expect(c).not.toContain('status checks');
    }
  });
  it('says it only for a rule it can read, at done, without ci.enabled', async () => {
    expect(await ready('build')).toContain('requires status checks');
    for (const said of [await ready('none'), await ready('unreadable'), await ready('build', '\nci:\n  enabled: true\n  requiredChecks: [build]\n'), await ready('build', '', 'deploy')]) {
      expect(said).toContain('The change is built and its checks passed.');
      expect(said).not.toContain('status checks');
    }
  });
});

it('deploy-note of a pull request closed or merged while the deploy waited asks for nothing', () => {
  const c = deployNote({ id: 'issue-1', record: { success: true }, secrets: [], checksOn: 'main', current: true, closed: true });
  expect(c).toContain('**Deployed.**');
  expect(c).toContain('zforge-evidence/issue-1/deploy.json');
  for (const not of ['merge this change', 'Before you merge', 'Your turn', 'check']) expect(c).not.toContain(not);
});

it('deploy-note of a failed deploy on a closed or merged pull request names no command that would be refused', () => {
  const c = deployNote({ id: 'issue-1', record: { success: false, exitCode: 3, output: 'boom\n' }, secrets: [], closed: true });
  expect(c).toContain('**What to do:** check whether the version from before still runs: zforge does not know.');
  expect(c).toContain('reopen the pull request or open a follow-up ticket');
  expect(c).not.toContain('`/zforge');
});

it('verify-note starts "What to do:" in lower case', () => {
  const c = verifyNote({ id: 'issue-1', why: 'the code has a symlink', act: 'Remove the symlink, push, and comment `/zforge`.', defaultBranch: 'main', verifiedOnce: false, secrets: [] });
  expect(c).toContain('**What to do:** remove the symlink');
});

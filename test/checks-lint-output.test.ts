import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseLint, problemKey, type Problem } from '../src/checks/lint-output.js';

const ROOT = '/tmp/lintfx.nVbKI3';
const ROOT2 = '/tmp/lintfx2.UeobIQ';
const fixture = (name: string): string => readFileSync(join(import.meta.dirname, 'fixtures/lint-output', `${name}.txt`), 'utf8');

const problems = (output: string, root = '/work'): Problem[] => {
  const r = parseLint(output, { root, cut: false });
  if (!r.readable) throw new Error(`not readable: ${r.why}`);
  return r.problems;
};
const unreadable = (output: string, cut = false): string => {
  const r = parseLint(output, { root: '/work', cut });
  if (r.readable) throw new Error(`readable: ${JSON.stringify(r.problems)}`);
  return r.why;
};
const p = (file: string, line: number | null, level: 'error' | 'warning', message: string, rule: string | null): Problem => ({ file, line, level, message, rule });

type Case = [fixture: string, folder: string, count: number, first: Problem, last: Problem];
const CASES: Case[] = [
  ['eslint', 'js', 4,
    p('src/a.ts', 1, 'error', 'Unexpected any. Specify a different type', '@typescript-eslint/no-explicit-any'),
    p('src/b.ts', 2, 'error', "'y' is never reassigned. Use 'const' instead", 'prefer-const')],
  ['tsc', 'js', 7,
    p('src/a.ts', 4, 'error', "Type 'string' is not assignable to type 'number'.", 'TS2322'),
    p('src/b.ts', 7, 'error', "Type '(a: string) => string' is not assignable to type '(a: number) => void'.", 'TS2322')],
  ['tsc-pretty', 'js', 7,
    p('src/a.ts', 4, 'error', "Type 'string' is not assignable to type 'number'.", 'TS2322'),
    p('src/b.ts', 7, 'error', "Type '(a: string) => string' is not assignable to type '(a: number) => void'.", 'TS2322')],
  ['ruff-full', 'py', 4,
    p('pkg/a.py', 1, 'error', '`os` imported but unused', 'F401'),
    p('pkg/b.py', 5, 'error', 'Undefined name `undefined`', 'F821')],
  ['ruff-concise', 'py', 4,
    p('pkg/a.py', 1, 'error', '`os` imported but unused', 'F401'),
    p('pkg/b.py', 5, 'error', 'Undefined name `undefined`', 'F821')],
  ['mypy', 'py', 4,
    p('pkg/a.py', 7, 'error', 'Incompatible return value type (got "int", expected "str")', 'return-value'),
    p('pkg/b.py', 5, 'error', 'Name "undefined" is not defined', 'name-defined')],
  ['mypy-pretty', 'py', 4,
    p('pkg/a.py', 7, 'error', 'Incompatible return value type (got "int", expected "str")', 'return-value'),
    p('pkg/b.py', 5, 'error', 'Name "undefined" is not defined', 'name-defined')],
  ['flake8', 'py', 5,
    p('pkg/a.py', 1, 'error', "'os' imported but unused", 'F401'),
    p('pkg/b.py', 5, 'error', "undefined name 'undefined'", 'F821')],
  ['pyright', 'py', 4,
    p('pkg/a.py', 7, 'error', 'Type "int" is not assignable to return type "str"', 'reportReturnType'),
    p('pkg/b.py', 5, 'error', '"undefined" is not defined', 'reportUndefinedVariable')],
  ['golangci-lint', 'go', 6,
    p('main.go', 14, 'error', 'Error return value of `os.Remove` is not checked', 'errcheck'),
    p('main.go', 10, 'error', 'func unused is unused', 'unused')],
  ['golangci-lint-typecheck', 'go', 1,
    p('util/v.go', 3, 'error', 'undefined: y', 'typecheck'),
    p('util/v.go', 3, 'error', 'undefined: y', 'typecheck')],
  ['go-vet', 'go', 4,
    p('util/u.go', 10, 'error', 'self-assignment of x', null),
    p('main.go', 13, 'error', 'fmt.Printf format %d has arg "x" of wrong type string', null)],
  ['go-vet-compile', 'go', 1,
    p('util/v.go', 3, 'error', 'undefined: y', null),
    p('util/v.go', 3, 'error', 'undefined: y', null)],
  ['clippy', 'rs', 7,
    p('src/lib.rs', 5, 'warning', 'unused variable: `unused`', null),
    p('src/main.rs', 2, 'warning', 'unneeded `return` statement', 'clippy::needless_return')],
  ['clippy-all-targets', 'rs', 7,
    p('src/lib.rs', 5, 'warning', 'unused variable: `unused`', null),
    p('src/main.rs', 2, 'warning', 'unneeded `return` statement', 'clippy::needless_return')],
  ['clippy-deny', 'rs', 5,
    p('src/lib.rs', 5, 'error', 'unused variable: `unused`', null),
    p('src/lib.rs', 9, 'error', 'unneeded `return` statement', 'clippy::needless_return')],
  ['clippy-compile-error', 'rs', 2,
    p('src/lib.rs', 11, 'error', 'mismatched types', 'E0308'),
    p('src/lib.rs', 5, 'warning', 'unused variable: `unused`', null)],
  ['dotnet-build', '', 3,
    p('/src/App/Program.cs', 5, 'warning', "The variable 'x' is declared but never used", 'CS0168'),
    p('/src/App/Mail.cs', 12, 'error', "Cannot implicitly convert type 'string' to 'int'", 'CS0029')],
];

describe('parseLint on saved output', () => {
  it.each(CASES)('%s', (name, folder, count, first, last) => {
    const found = problems(fixture(name), folder ? `${ROOT}/${folder}` : '/work');
    expect(found).toHaveLength(count);
    expect(found[0]).toEqual(first);
    expect(found.at(-1)).toEqual(last);
  });
});

describe('parseLint', () => {
  const one = 'src/a.ts(4,9): error TS2322: Nope.\n';

  it('ignores colour codes and CRLF', () => {
    const out = '\u001b[96msrc/a.py\u001b[0m\u001b[36m:\u001b[0m3:1: \u001b[31mF401\u001b[0m [\u001b[36m*\u001b[0m] unused\r\nFound 1 error.\r\n';
    expect(problems(out)).toEqual([p('src/a.py', 3, 'error', 'unused', 'F401')]);
  });

  it('takes the folder of the copy out of paths and messages', () => {
    const out = `/work/src/a.ts(4,9): error TS2322: Type 'import("/work/src/b").B' is wrong.\n`;
    expect(problems(out)).toEqual([p('src/a.ts', 4, 'error', `Type 'import("src/b").B' is wrong.`, 'TS2322')]);
  });

  it('leaves a folder that only starts like the copy', () => {
    expect(problems('/work-old/a.ts(1,1): error TS1: x\n')[0]?.file).toBe('/work-old/a.ts');
  });

  it('reads Windows paths, with the root written either way', () => {
    expect(problems('C:\\x\\y.ts(3,4): error TS1005: x.\n', 'C:\\x')).toEqual([p('y.ts', 3, 'error', 'x.', 'TS1005')]);
    expect(problems('C:\\x\\y.ts(3,4): error TS1005: x.\n')[0]?.file).toBe('C:/x/y.ts');
    expect(problems('C:/w/src/y.py:3:4: E1 x\n', 'C:\\w')[0]?.file).toBe('src/y.py');
  });

  it("reads go vet's prefix, and no indented line of quoted source", () => {
    expect(problems('vet: ./a.go:3:2: undefined: y\n\t// see b.go:3: why\n\t^\n')).toEqual([p('a.go', 3, 'error', 'undefined: y', null)]);
  });

  it('takes the root out whatever the case of a Windows drive', () => {
    expect(problems('c:\\w\\a.py:1:1: E1 x\n', 'C:\\w')[0]?.file).toBe('a.py');
  });

  it('takes a tsc error without a file', () => {
    expect(problems("error TS5023: Unknown compiler option '--foo'.\n")).toEqual([p('', null, 'error', "Unknown compiler option '--foo'.", 'TS5023')]);
  });

  it('gives warnings and errors alike', () => {
    expect(problems('a.ts(1,1): error TS1: x\n\n/work/a.js\n  2:3  warning  y  r\n').map((x) => x.level)).toEqual(['error', 'warning']);
  });

  it('reads an ESLint warning', () => {
    expect(problems('\n/work/a.js\n  2:3  warning  Unexpected console statement  no-console\n\n✖ 1 problem (0 errors, 1 warning)\n'))
      .toEqual([p('a.js', 2, 'warning', 'Unexpected console statement', 'no-console')]);
  });

  it('takes the first line of a long ESLint message, and the rule from its last', () => {
    const out = '\n/work/c.ts\n  1:1  error  Do not stop here.\n\nA second paragraph.\n  1 | debugger;\n    | ^ here  t/multi\n  2:1  error  Parsing error: x\n\n✖ 2 problems (2 errors, 0 warnings)\n';
    expect(problems(out)).toEqual([p('c.ts', 1, 'error', 'Do not stop here.', 't/multi'), p('c.ts', 2, 'error', 'Parsing error: x', null)]);
  });

  it('counts no summary line, npm header or address as a problem', () => {
    const out = `> app@1.0.0 lint\n> eslint .\n\nListening on http://localhost:3000: ready\nat 12:30:45: done\n${one}Found 1 error.\n[*] 5 fixable with the \`--fix\` option.\n`;
    expect(problems(out)).toHaveLength(1);
  });

  it('checks each total against the problems since the one before', () => {
    const out = 'a.py:1:1: F401 x\nb.py:1:1: F401 x\nFound 2 errors.\nc.py:1: error: y  [misc]\nFound 1 error in 1 file (checked 1 source file)\n';
    expect(problems(out)).toHaveLength(3);
  });

  it.each([
    ['Found N errors', `${one}Found 2 errors in 1 file.\n`],
    ['ESLint', '/work/a.js\n  1:1  error  x  r\n\n✖ 12 problems (12 errors, 0 warnings)\n'],
    ['golangci-lint', 'a.go:1:1: x (unused)\n2 issues:\n'],
    ['clippy warnings', 'warning: x\n --> src/a.rs:1:1\n\nwarning: `a` (lib) generated 2 warnings\n'],
    ['clippy errors', 'error: x\n --> src/a.rs:1:1\n\nerror: could not compile `a` (lib) due to 2 previous errors\n'],
    ['pyright', '  /work/a.py:1:1 - error: x\n2 errors, 0 warnings, 0 informations\n'],
    ['dotnet', 'a.cs(1,1): error CS1: x [/work/a.csproj]\n    0 Warning(s)\n    2 Error(s)\n'],
    ['a total and no problem', 'Found 3 errors.\n'],
  ])('is not readable when a total differs: %s', (_, out) => {
    expect(unreadable(out)).toMatch(/total|no problem/);
  });

  it('is not readable when the output was cut', () => {
    expect(unreadable(one, true)).toMatch(/cut/);
  });

  it.each(['', 'Oops! Something went wrong!\nError: Cannot find module\n    at Object.<anonymous> (/work/x.js:1:2)\n'])('is not readable with no problem: %j', (out) => {
    expect(unreadable(out)).toMatch(/no problem|not understood/);
  });
});

describe('problemKey', () => {
  const a = p('src/a.py', 3, 'error', 'unused', 'F401');

  it('is 16 hex digits of file, level, message and rule, not of the line', () => {
    expect(problemKey(a)).toMatch(/^[0-9a-f]{16}$/);
    expect(problemKey({ ...a, line: 99 })).toBe(problemKey(a));
    for (const other of [{ file: 'b.py' }, { level: 'warning' as const }, { message: 'used' }, { rule: 'F402' }])
      expect(problemKey({ ...a, ...other })).not.toBe(problemKey(a));
  });

  it('takes another name for a renamed file', () => {
    expect(problemKey(a, 'src/b.py')).toBe(problemKey({ ...a, file: 'src/b.py' }));
  });

  it('leaves a line number inside the message out', () => {
    const at = (n: number) => problemKey({ ...a, message: `Name "x" already defined on line ${n}` });
    expect(at(3)).toBe(at(8));
  });

  it.each([
    ['too many lines (301)', 'too many lines (305)'],
    ['block of 10-20 lines', 'block of 12-22 lines'],
    ['copy of src/b.ts:12', 'copy of src/b.ts:40'],
    ['copy of src/b.ts:12-30', 'copy of src/b.ts:14-32'],
  ])('leaves a place inside the message out: %s', (a1, a2) => {
    expect(problemKey({ ...a, message: a1 })).toBe(problemKey({ ...a, message: a2 }));
  });

  it('keeps other numbers', () => {
    expect(problemKey({ ...a, message: 'expected 2 arguments' })).not.toBe(problemKey({ ...a, message: 'expected 3 arguments' }));
  });
});

describe('parseLint on saved output of other tools', () => {
  it('reads prettier --check', () => {
    expect(problems(fixture('prettier'))).toEqual([p('src/new.ts', null, 'error', 'not formatted', null)]);
  });

  it('reads ruff format --check, with its diff', () => {
    expect(problems(fixture('ruff-format'))).toEqual([p('b.py', 1, 'error', 'File would be reformatted', 'unformatted')]);
  });

  it('reads pylint, with the rule apart from the message', () => {
    const found = problems(fixture('pylint'));
    expect(found).toHaveLength(6);
    expect(found[0]).toEqual(p('c.py', 1, 'error', 'Missing module docstring', 'missing-module-docstring'));
    expect(problems('c.py:4: [E0602(undefined-variable), F] Undefined variable\n')).toEqual([p('c.py', 4, 'error', 'Undefined variable', 'undefined-variable')]);
  });

  it('reads pnpm -r, and puts the package before its files', () => {
    const found = problems(fixture('pnpm-recursive'), `${ROOT2}/ws`);
    expect(found.map((x) => `${x.file}:${x.line} ${x.rule}`).sort()).toEqual([
      'packages/a/src/i.js:1 no-var', 'packages/a/src/t.ts:1 TS2322', 'packages/b/src/i.js:1 no-var', 'packages/b/src/t.ts:1 TS2322',
    ]);
  });

  it('checks the total of a package against that package', () => {
    const out = 'p/a lint$ eslint .\np/a lint: \np/a lint: /work/p/a/x.js\np/a lint:   1:1  error  new  no-var\np/a lint: \np/a lint: ✖ 2 problems (2 errors, 0 warnings)\n';
    expect(unreadable(out)).toMatch(/total/);
  });
});

describe('parseLint never reads fewer', () => {
  const one = 'src/a.ts(4,9): error TS2322: Nope.\n';

  it('reads a flake8 path without an extension or with a quote', () => {
    expect(problems("tool:2:1: F401 'os' imported but unused\nit's.py:1:1: E1 x\n")).toEqual([
      p('tool', 2, 'error', "'os' imported but unused", 'F401'), p("it's.py", 1, 'error', 'x', 'E1'),
    ]);
  });

  it('reads the lines flake8 and ruff write beside their problems', () => {
    expect(problems('a.py:1:1: F401 x\nraise Error("see b.py:3")\n^\n1 file would be reformatted\n')).toHaveLength(1);
    expect(problems('Would reformat: b.py\n1 file would be reformatted\n')).toEqual([p('b.py', null, 'error', 'not formatted', null)]);
  });

  it('keeps tsc, then eslint, each with its own total', () => {
    const out = `${one}\n/work/a.js\n  1:1  error  x  r\n\n✖ 1 problem (1 error, 0 warnings)\n\nFound 1 error in src/a.ts:4\n`;
    expect(problems(out)).toHaveLength(2);
    expect(problems('src/a.ts:4:9 - error TS1: x\n\nFound 1 error in src/a.ts:4\n\n/work/a.js\n  1:1  error  x  r\n\n✖ 1 problem (1 error, 0 warnings)\n')).toHaveLength(2);
    expect(problems('a.py:1: error: y  [misc]\nFound 1 error in 1 file (checked 1 source file)\nb.py:1:1: F401 x\nFound 1 error.\n')).toHaveLength(2);
  });

  it.each([
    ['an unknown place', `${one}weird.thing:12 something bad\n`],
    ['a place in brackets', `${one}at lib/x.c(3,4) bad\n`],
    ['a place without column and extension', `${one}tool:2: bad\n`],
    ['an unknown head over an arrow', 'strange head\n --> b.py:1:3\n'],
    ['a [warn] line that is no file', `${one}[warn] something odd happened\n`],
    ['a prettier error', '[error] src/bad.ts: SyntaxError: x (1:7)\n'],
    ['a count of errors', `${one}svelte-check found 1 error and 0 warnings in 1 file\n`],
    ['svelte-check', `${one}/work/a.svelte:3:5\nError: Type x\n`],
    ['a traceback', 'a.py:1:1: F401 x\nTraceback (most recent call last):\n  File "x", line 3\n'],
    ['a crash', `${one}TypeError: boom\n`],
    ['a stack trace', `${one}    at load (/work/x.js:1:2)\n`],
    ['a finding behind a prefix', `${one}[lint]   1:1  error  new  no-var\n`],
    ['a coded finding behind a prefix', `${one}web | error TS1: x\n`],
    ['an error with no place', `${one}error: linker cc not found\n`],
  ])('is not readable: %s, quoted in why', (_, out) => {
    expect(unreadable(out)).toMatch(/not understood/);
  });

  it('quotes at most 80 characters', () => {
    const why = unreadable(`${one}weird.thing:12 ${'x'.repeat(300)}\n`);
    expect(why).toContain('weird.thing:12');
    expect(why.length).toBeLessThan(140);
  });

  it('leaves the usual end of a failed script alone', () => {
    const out = `${one}npm error Lifecycle script \`lint\` failed with error:\nnpm error path /work/a\n ELIFECYCLE  Command failed with exit code 2.\nerror Command failed with exit code 2.\nerror: script "lint" exited with code 2\nmake: *** [Makefile:3: lint] Error 2\nexit status 1\nDone in 1.2s.\ninfo Visit https://yarnpkg.com/en/docs/cli/run\n`;
    expect(problems(out)).toHaveLength(1);
  });

  it.each([
    'a.go:1:1: x\na.go:2:1: too many errors\n',
    `${one}too many errors emitted, stopping now\n`,
  ])('takes "too many errors" as a cut: %j', (out) => {
    expect(unreadable(out)).toMatch(/cut|too many errors/);
  });

  it('is not readable with a line over 20,000 characters', () => {
    expect(unreadable(`${one}${'x'.repeat(20_001)}\n`)).toMatch(/line/);
  });

  const golangci = (texts: string[], linter = 'errcheck') => texts.map((t, i) => `a.go:${i + 1}:1: ${t} (${linter})\n`).join('') + `${texts.length} issues:\n`;
  const distinct = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);

  it.each([
    ['one text 3 times', golangci(['x', 'x', 'x'])],
    ['one linter 50 times', golangci(distinct(50))],
  ])('is not readable when golangci-lint may hide problems: %s', (_, out) => {
    expect(unreadable(out)).toContain('golangci-lint hides repeated problems; add `--max-same-issues 0 --max-issues-per-linter 0` to the command');
  });

  it('reads golangci-lint output that is past its limits, so they are off', () => {
    expect(problems(golangci(['x', 'x', 'x', 'x']))).toHaveLength(4);
    expect(problems(golangci(distinct(51)))).toHaveLength(51);
    expect(problems(golangci(['x', 'x']))).toHaveLength(2);
  });
});

describe('parseLint on hostile output', () => {
  const fill = (unit: string, line = 19_000): string => `${unit.repeat(Math.ceil(line / unit.length)).slice(0, line)}\n`.repeat(Math.ceil((4 << 20) / line));

  it.each([
    ['projects', 'a.cs(1,1): error CS1: ', ' ['],
    ['codes', 'a.py:1: error: ', ' ['],
    ['coded codes', 'a.py:1: error: x ', '[a'],
    ['words', '', 'a'],
    ['addresses', '', 'a://'],
    ['digits', '', '1'],
    ['times', '', '1:'],
    ['spaces', 'a', ' '],
    ['spaced words', '  1:1  error  ', 'a  '],
    ['dots', '', 'a.'],
    ['slashes', '', '/a'],
    ['brackets', '', '(1,'],
    ['places', '', 'a.b:1:'],
    ['arrows', '--> ', 'a:1:1 '],
    ['lint links', 'error: x\n --> a:1:1\n', 'rust-clippy/'],
    ['counts', '', '1 '],
    ['pyright rules', '  a.py:1:1 - error: x ', ' (report'],
    ['line counts', 'a.py:1:1: E1 ', '1-1'],
  ])('is quick on long lines of %s', (_, head, unit) => {
    const out = `${head}${fill(unit)}`;
    const t = Date.now();
    const r = parseLint(out, { root: '/work', cut: false });
    if (r.readable) for (const x of r.problems) problemKey(x);
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it.each([
    'a.py:1:1: E1 x\n', 'Found 1 error.\n', '  1:1  error  x\n', 'error: x\n --> a:1:1\n', '/work/a.js\n\n', 'a.ts(1,1): error TS1: x\n',
  ])('is quick on 4 MB of %j', (unit) => {
    const t = Date.now();
    parseLint(unit.repeat(Math.ceil((4 << 20) / unit.length)), { root: '/work', cut: false });
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe('parseLint, second review', () => {
  const one = 'src/a.ts(4,9): error TS2322: Nope.\n';
  const eslintBlock = (prefix: string, rule: string): string =>
    ['', '/work/p/a/x.js', `  1:1  error  bad  ${rule}`, '', '✖ 1 problem (1 error, 0 warnings)', ''].map((l) => prefix + l).join('\n');

  it('keeps both blocks when pnpm runs the same script twice', () => {
    const run = (rule: string): string => `p/a lint$ eslint .\n${eslintBlock('p/a lint: ', rule)}\n`;
    expect(problems(run('first') + run('second')).map((x) => x.rule)).toEqual(['first', 'second']);
  });

  it('takes no finding for a pnpm header', () => {
    expect(problems('src/n.js:1:2: foo$ is unused\n')).toEqual([p('src/n.js', 1, 'error', 'foo$ is unused', null)]);
    expect(problems('p/a lint:ts$ tsc\np/a lint:ts: a.ts(1,1): error TS1: x\n')[0]?.file).toBe('p/a/a.ts');
  });

  it('reads the rule after a long ESLint message, however far the column is padded', () => {
    const found = problems(fixture('eslint-react-hooks'), '/tmp/lintfx3.uSMiHY');
    expect(found).toEqual([
      p('src/App.jsx', 6, 'error', 'Error: Calling setState synchronously within an effect can trigger cascading renders', 'react-hooks/set-state-in-effect'),
      p('src/App.jsx', 12, 'error', 'Error: This value cannot be modified', 'react-hooks/immutability'),
    ]);
  });

  it('reads a list of bare file names, as prettier -l and gofmt -l write it', () => {
    const file = (name: string): Problem => p(name, null, 'error', 'not formatted', null);
    expect(problems('src/new.ts\napp/(shop)/[id].tsx\nutil/u.go\n')).toEqual([file('src/new.ts'), file('app/(shop)/[id].tsx'), file('util/u.go')]);
    expect(problems(`${one}/work/main.go\n`).at(-1)).toEqual(file('main.go'));
  });

  it('takes no progress line for a file name', () => {
    for (const progress of ['..C', '...W', '.E', '....']) expect(problems(`${progress}\n${one}`), progress).toHaveLength(1);
    expect(problems('.eslintrc\nsrc/.prettierrc\napp/[id].tsx\n').map((x) => x.file)).toEqual(['.eslintrc', 'src/.prettierrc', 'app/[id].tsx']);
  });

  it('reads a bare file name with a space beside other findings', () => {
    expect(problems('src/a.ts\nsrc/my file.ts\n').map((x) => x.file)).toEqual(['src/a.ts', 'src/my file.ts']);
    expect(problems('src/my file.ts\nsrc/your file.ts\nsrc/a.ts\n')).toHaveLength(3);
    expect(problems(`${one}> eslint src/x.ts\n$ prettier -l src/x.ts\n`)).toHaveLength(1);
  });

  it("takes no file header of ESLint or pyright for such a name", () => {
    expect(problems('\n/work/a.js\n  1:1  error  x  r\n')).toHaveLength(1);
    expect(problems('/work/a.py\n  /work/a.py:1:1 - error: x\n')).toHaveLength(1);
    expect(problems('\n/work/my dir/a.js\n  1:1  error  x  r\n')).toHaveLength(1);
    expect(problems('/work/my dir/a.py\n  /work/my dir/a.py:1:1 - error: x\n')).toHaveLength(1);
  });

  it("leaves npm-run-all's closing line alone", () => {
    expect(problems(`${one}ERROR: "lint:ts" exited with 2.\n`)).toHaveLength(1);
  });
});

describe('parseLint, sentences and crashes', () => {
  const one = 'src/a.ts(4,9): error TS2322: Nope.\n';

  it('drops a line with spaces that stands beside no bare file name', () => {
    expect(problems(`Loaded config from config/eslint.config.js\n${one}`)).toHaveLength(1);
    expect(problems(`${one}src/my file.ts\n`)).toHaveLength(1);
    expect(unreadable('Loaded config from config/eslint.config.js\n')).toMatch(/no problem/);
    expect(unreadable('Loaded config from config/eslint.config.js\nUsing the rules in config/rules.json\n')).toMatch(/no problem/);
  });

  it.each([
    'Killed', 'Segmentation fault (core dumped)', 'Aborted (core dumped)', 'Invalid option \'--x\' - perhaps you meant \'-c\'?',
    'Unknown option: --x', 'out of memory', 'JavaScript heap out of memory',
  ])('is not readable after a crash: %s', (crash) => {
    expect(unreadable(`${one}${crash}\n`)).toMatch(/not understood/);
  });
});

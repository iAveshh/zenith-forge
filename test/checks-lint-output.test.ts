import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseLint, problemKey, type Problem } from '../src/checks/lint-output.js';

const ROOT = '/tmp/lintfx.nVbKI3';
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
  ['eslint', 'js', 3,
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
  // One error, so the warning is left out.
  ['clippy-compile-error', 'rs', 1,
    p('src/lib.rs', 11, 'error', 'mismatched types', 'E0308'),
    p('src/lib.rs', 11, 'error', 'mismatched types', 'E0308')],
  ['dotnet-build', '', 2,
    p('/src/App/Program.cs', 7, 'error', "The name 'y' does not exist in the current context", 'CS0103'),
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
    expect(problems('vet: ./a.go:3:2: undefined: y\n\t// see b.go:3: why\n')).toEqual([p('a.go', 3, 'error', 'undefined: y', null)]);
  });

  it('takes the root out whatever the case of a Windows drive', () => {
    expect(problems('c:\\w\\a.py:1:1: E1 x\n', 'C:\\w')[0]?.file).toBe('a.py');
  });

  it('takes a tsc error without a file', () => {
    expect(problems("error TS5023: Unknown compiler option '--foo'.\n")).toEqual([p('', null, 'error', "Unknown compiler option '--foo'.", 'TS5023')]);
  });

  it('gives the warnings when there is no error', () => {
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
    expect(unreadable(out)).toMatch(/no problem/);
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
});

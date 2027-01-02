import { describe, expect, it } from 'vitest';
import { switchedOff, type Switched } from '../src/checks/switched-off.js';

const head = (path: string): string[] => [`diff --git a/${path} b/${path}`, 'index 1111111..2222222 100644', `--- a/${path}`, `+++ b/${path}`];
/** A one-file patch with one hunk; `body` lines carry their own `+`, `-` or space, and the hunk starts at line `at`. */
const patch = (path: string, body: string[], at = 1): string => {
  const count = (skip: string): number => body.filter((l) => l[0] !== skip).length;
  return [...head(path), `@@ -${at},${count('+')} +${at},${count('-')} @@`, ...body, ''].join('\n');
};
const added = (path: string, ...lines: string[]): string => patch(path, lines.map((l) => `+${l}`));

const none = { commands: [] as string[], scripts: { before: {}, after: {} } };
const run = (diff: string): Switched => switchedOff(diff, none);
const texts = (path: string, line: string): string[] => run(added(path, line)).comments.map((c) => c.text);

describe('ignore comments', () => {
  it('finds each one in a file of its language, with file, line and the comment', () => {
    const cases: [string, string, string][] = [
      ['src/a.js', 'console.log(1); // eslint-disable-line no-console', 'eslint-disable-line no-console'],
      ['src/a.tsx', '{/* eslint-disable-next-line react/x */}', 'eslint-disable-next-line react/x'],
      ['src/a.ts', '// @ts-ignore: old types', '@ts-ignore: old types'],
      ['src/a.ts', '  // @ts-expect-error wrong on purpose', '@ts-expect-error wrong on purpose'],
      ['src/a.mjs', '// @ts-nocheck', '@ts-nocheck'],
      ['a.py', 'import x  # noqa: F401', '# noqa: F401'],
      ['a.py', '# ruff: noqa', '# ruff: noqa'],
      ['a.py', 'x = f()  # type: ignore[arg-type]', '# type: ignore[arg-type]'],
      ['a.pyi', 'x: int  # pyright: ignore', '# pyright: ignore'],
      ['a.go', 'f() //nolint:errcheck', '//nolint:errcheck'],
      ['src/lib.rs', '#[allow(dead_code)]', '#[allow(dead_code)]'],
      ['src/lib.rs', '#![allow(clippy::all)]', '#![allow(clippy::all)]'],
      ['src/A.java', '@SuppressWarnings("unchecked")', '@SuppressWarnings("unchecked")'],
      ['src/A.cs', '#pragma warning disable CS8618', '#pragma warning disable CS8618'],
    ];
    for (const [file, line, text] of cases) expect(run(added(file, line)).comments, line).toEqual([{ file, line: 1, text }]);
  });

  it('is silent in a file of another language, and for a marker inside a string', () => {
    expect(texts('README.md', '// eslint-disable')).toEqual([]);
    expect(texts('a.py', '// eslint-disable')).toEqual([]);
    expect(texts('a.ts', 'x = 1 # noqa')).toEqual([]);
    expect(texts('a.ts', 'const s = "// @ts-ignore";')).toEqual([]);
    expect(texts('a.py', 's = "# noqa"')).toEqual([]);
  });

  it('gives the line of the new file, and leaves out removed lines and zforge-evidence/', () => {
    expect(run(patch('src/a.ts', [' a', '+// @ts-ignore', ' b'], 7)).comments).toEqual([{ file: 'src/a.ts', line: 8, text: '@ts-ignore' }]);
    expect(run(patch('src/a.ts', ['-// @ts-ignore', '-const x: any = 1;'])).comments).toEqual([]);
    const evidence = run(added('zforge-evidence/7/a.ts', '// @ts-ignore'));
    expect(evidence.comments).toEqual([]);
  });

  it('does not count a comment that was only moved within a file', () => {
    const diff = [...head('src/a.ts'), '@@ -1,2 +1 @@', '-  // eslint-disable-next-line no-console', ' a', '@@ -9 +8,2 @@', ' b', '+// eslint-disable-next-line no-console', ''].join('\n');
    expect(run(diff).comments).toEqual([]);
  });

  it('counts the second copy of a moved comment, and the same line in another file', () => {
    expect(run(patch('a.py', ['-x  # noqa', '+x  # noqa', '+x  # noqa'])).comments).toHaveLength(1);
    const two = patch('a.py', ['-x  # noqa']) + added('b.py', 'x  # noqa');
    expect(run(two).comments.map((c) => c.file)).toEqual(['b.py']);
  });

  it('does not count a comment kept on a line that was edited, but does one that names another rule', () => {
    expect(run(patch('a.ts', ['-f(a); // eslint-disable-line x', '+f(b); // eslint-disable-line x'])).comments).toEqual([]);
    expect(run(patch('a.ts', ['-const a: any = f();', '+const a: any = g();'])).comments).toEqual([]);
    expect(run(patch('a.ts', ['-f(a); // eslint-disable-line x', '+f(a); // eslint-disable-line y'])).comments).toHaveLength(1);
  });

  it('lists at most 50 and counts the rest', () => {
    const got = run(added('a.py', ...Array.from({ length: 53 }, (_, i) => `x${i}  # noqa`)));
    expect(got.comments).toHaveLength(50);
    expect(got.more).toBe(3);
  });

  it('cuts a long comment', () => {
    expect(texts('a.py', `x  # noqa ${'y'.repeat(500)}`)[0]).toHaveLength(150);
  });
});

describe('new any types', () => {
  it('finds `: any`, `as any`, `<any>` and `any[]` in TypeScript', () => {
    for (const line of ['let a: any;', 'f(x as any);', 'new Set<any>();', 'let r: Record<string, any>;', 'type L = any[];', 'g(a?:any) {}']) {
      for (const file of ['a.ts', 'a.tsx']) expect(texts(file, line), line).toHaveLength(1);
    }
    expect(texts('a.ts', 'let a: any;')).toEqual([': any']);
  });

  it('is silent for other words, strings, comments and JavaScript', () => {
    for (const line of [
      'let a: anyone;', 'const s = "x as any";', "const s = 'a: any';", 'const s = `<any>`;', '// returns: any', 'f(); /* as any */', ' * @param x: any[]', 'const many = company[0];',
    ]) expect(texts('a.ts', line), line).toEqual([]);
    expect(texts('a.js', 'let a: any;')).toEqual([]);
  });
});

describe('files that set the rules', () => {
  const rules = (path: string): string[] => run(added(path, 'x')).rules;

  it('knows the config files of the tools, in any folder', () => {
    for (const p of [
      'eslint.config.js', 'web/eslint.config.mjs', '.eslintrc', '.eslintrc.json', '.eslintignore', 'tsconfig.json', 'tsconfig.build.json',
      'ruff.toml', '.ruff.toml', 'pyproject.toml', '.flake8', 'setup.cfg', 'tox.ini', 'mypy.ini', '.mypy.ini', 'pyrightconfig.json', '.golangci.yml', 'clippy.toml', '.clippy.toml',
    ]) expect(rules(p), p).toEqual([p]);
  });

  it('is silent for other files, .github/ and zforge-evidence/', () => {
    for (const p of ['src/a.ts', 'package.json', 'tsconfig.md', 'docs/eslint.md', '.github/linters/.eslintrc.json', 'zforge-evidence/1/tsconfig.json']) expect(rules(p), p).toEqual([]);
  });

  it('lists a deleted config file and both names of a renamed one', () => {
    const diff = [
      'diff --git a/.flake8 b/.flake8', 'deleted file mode 100644', 'index 1111111..0000000', '--- a/.flake8', '+++ /dev/null', '@@ -1 +0,0 @@', '-x',
      'diff --git a/eslint.config.js b/old.js', 'similarity index 100%', 'rename from eslint.config.js', 'rename to old.js', '',
    ].join('\n');
    expect(run(diff).rules).toEqual(['.flake8', 'eslint.config.js']);
  });
});

describe('changed scripts of package.json', () => {
  const changed = (commands: string[], name: string, more: Record<string, string> = {}): string[] =>
    switchedOff('', { commands, scripts: { before: { ...more, [name]: 'eslint .' }, after: { ...more, [name]: 'eslint . --quiet' } } }).rules;

  it('counts a script that a command runs', () => {
    for (const [command, name] of [
      ['npm run lint', 'lint'], ['pnpm lint', 'lint'], ['pnpm run lint', 'lint'], ['yarn typecheck', 'typecheck'], ['npm --prefix web run lint', 'lint'],
      ['pnpm --filter web lint', 'lint'], ['npm run lint -- --quiet', 'lint'], ['npm run other && npm run lint', 'lint'], ['npm run lint', 'prelint'],
    ] as const) expect(changed([command], name), command).toEqual([`package.json (script ${name})`]);
  });

  it('follows a script that runs another one', () => {
    expect(changed(['npm run lint'], 'lint:js', { lint: 'npm run lint:js && npm run lint:css' })).toEqual(['package.json (script lint:js)']);
  });

  it('counts an added or removed script', () => {
    expect(switchedOff('', { commands: ['npm run lint'], scripts: { before: { lint: 'eslint .' }, after: {} } }).rules).toEqual(['package.json (script lint)']);
    expect(switchedOff('', { commands: ['npm run lint'], scripts: { before: {}, after: { lint: 'true' } } }).rules).toEqual(['package.json (script lint)']);
  });

  it('is silent for a script that no command runs, and for one that did not change', () => {
    expect(changed(['npm run lint'], 'build')).toEqual([]);
    expect(changed(['npx tsc --noEmit'], 'tsc')).toEqual([]);
    expect(changed([], 'lint')).toEqual([]);
    expect(switchedOff('', { commands: ['npm run lint'], scripts: { before: { lint: 'a' }, after: { lint: 'a' } } }).rules).toEqual([]);
  });
});

describe('long untrusted lines', () => {
  const quick = (diff: string): Switched => {
    const start = performance.now();
    const got = run(diff);
    expect(performance.now() - start).toBeLessThan(2000);
    return got;
  };

  it('reads long runs of spaces in linear time', () => {
    expect(quick(added('a.ts', ...Array.from({ length: 100 }, () => `${' '.repeat(9999)}x`))).comments).toEqual([]);
  });

  it('reads quotes that never close in linear time', () => {
    expect(quick(added('a.ts', ...Array.from({ length: 100 }, () => `'${"\\'".repeat(4999)}`))).comments).toEqual([]);
  });

  it('pairs lines packed with any in linear time', () => {
    const line = (i: number): string => `const a${i}: [${'x: any, '.repeat(1200)}] = y;`;
    const lines = Array.from({ length: 300 }, (_, i) => line(i));
    expect(quick([...head('a.ts'), `@@ -1,${lines.length} +1,${lines.length} @@`, ...lines.map((l) => `-${l}`), ...lines.map((l) => `+${l}`), ''].join('\n')).comments).toEqual([]);
  });

  it('pairs very many hits in linear time', () => {
    const n = 40000;
    const body = [...Array.from({ length: n }, (_, i) => `-a${i}  # noqa: A`), ...Array.from({ length: n }, (_, i) => `+b${i}  # noqa: B`)];
    expect(quick(patch('a.py', body)).more).toBe(n - 50);
  });

  it('reads only the first 10,000 characters of a line', () => {
    expect(texts('a.py', `${'x'.repeat(10_000)}  # noqa`)).toEqual([]);
  });
});

describe('any, counted by number', () => {
  const count = (...body: string[]): number => run(patch('a.ts', body)).comments.length;

  it('counts every any on a line', () => {
    expect(texts('a.ts', 'function f(a: any, b: any): any {}')).toHaveLength(3);
    expect(texts('a.ts', 'let m: Map<any, any>;')).toHaveLength(2);
    expect(texts('a.ts', 'let l: any[];')).toHaveLength(1);
  });

  it('pairs removed and added ones by number on lines that are alike', () => {
    expect(count('-const a: any = f();', '+const a: any = g(x as any, y as any);')).toBe(2);
    expect(count('-export const a: any = 1;', '+export const a: any = 2;')).toBe(0);
    expect(count('-return x as any;', '+return x.y as any;')).toBe(0);
    expect(count('-const a: any = 1;', '+function g(q: any) {}')).toBe(1);
    expect(count('-export const a: any = 1;', '+export const b: any = 1;')).toBe(1);
  });

  it('counts `= any` and `| any`, not comparisons, assignments of a value named any, or `||`', () => {
    for (const line of ['type T = any;', 'function f<T = any>() {}', 'let a: string | any;']) expect(texts('a.ts', line), line).toHaveLength(1);
    for (const line of ['if (x == any) {}', 'if (x >= any) {}', 'n += any;', 'const v = x || any;', 'if (a < any) {}']) expect(texts('a.ts', line), line).toEqual([]);
  });
});

describe('ts directives in block comments', () => {
  it('finds them in a doc comment and on the last line of a block comment', () => {
    for (const d of ['@ts-ignore', '@ts-expect-error']) {
      expect(texts('a.ts', `/** ${d} */`)).toEqual([d]);
      expect(texts('a.ts', ` * ${d} */`)).toEqual([d]);
      expect(texts('a.ts', ` * ${d} is not for this code`)).toEqual([]);
    }
  });
});

describe('Rust, Java and C# markers', () => {
  it('end at the closing bracket, so that an edit after the marker is not new', () => {
    expect(texts('a.rs', '#[allow(dead_code)] fn a() {}')).toEqual(['#[allow(dead_code)]']);
    expect(texts('a.rs', '#[allow(dead_code, reason = "a)b")] fn a() {}')).toEqual(['#[allow(dead_code, reason = "a)b")]']);
    expect(texts('A.java', '@SuppressWarnings({"a", "b"}) void f() {}')).toEqual(['@SuppressWarnings({"a", "b"})']);
    expect(texts('A.cs', '#pragma warning disable CS1 // why')).toEqual(['#pragma warning disable CS1']);
    expect(run(patch('a.rs', ['-#[allow(dead_code)] fn a() {}', '+#[allow(dead_code)] fn b() {}'])).comments).toEqual([]);
  });

  it('do not count in commented-out code', () => {
    for (const [file, line] of [
      ['a.rs', '// #[allow(dead_code)]'], ['A.java', '// @SuppressWarnings("x")'], ['A.java', '/* @SuppressWarnings("x") */'], ['A.java', ' * @SuppressWarnings("x")'], ['A.cs', '// #pragma warning disable CS1'],
    ] as const) expect(texts(file, line), line).toEqual([]);
  });
});

describe('more ways to run a script', () => {
  it('finds the script', () => {
    for (const command of ['yarn workspaces run lint', 'npm run "lint"', "npm run 'lint'", 'npm --loglevel error run lint', 'npm --loglevel error test && pnpm --loglevel warn lint']) {
      const got = switchedOff('', { commands: [command], scripts: { before: { lint: 'a' }, after: { lint: 'b' } } });
      expect(got.rules, command).toEqual(['package.json (script lint)']);
    }
  });
});

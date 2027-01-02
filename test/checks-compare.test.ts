import { describe, expect, it } from 'vitest';
import { compare, readBase, type Base, type SideRun } from '../src/checks/compare.js';
import { problemKey } from '../src/checks/lint-output.js';

const run = (output: string, exit: number | null = 1, o: Partial<SideRun> = {}): SideRun => ({ exit, timedOut: false, output, cut: false, root: '/tmp/copy', ...o });
const line = (file: string, n: number, message = 'x is not used') => `${file}:${n}:1: ${message}`;
const failed = (...lines: string[]): Base => readBase(run(lines.join('\n')));
const NO_RENAMES = new Map<string, string>();
const passed: Base = { state: 'passed', exit: 0 };
const junk = 'Segmentation fault';

describe('readBase', () => {
  it('reads a pass, a readable failure and an unreadable one', () => {
    expect(readBase(run('', 0))).toEqual(passed);
    const b = readBase(run(`${line('a.js', 1)}\n${line('a.js', 2)}`, 2));
    expect(b).toMatchObject({ state: 'failed', exit: 2, count: 2 });
    expect(Object.values((b as Extract<Base, { state: 'failed' }>).keys)).toEqual([2]);
    expect(readBase(run(junk))).toEqual({ state: 'unreadable', exit: 1 });
    expect(readBase(run(line('a.js', 1), 1, { cut: true }))).toEqual({ state: 'unreadable', exit: 1 });
  });

  it.each([
    ['exit 126', run('', 126)],
    ['exit 127', run('', 127)],
    ['a timeout', run('', 1, { timedOut: true })],
    ['no exit code', run('', null)],
  ])('is broken on %s', (_, side) => {
    expect(readBase(side)).toMatchObject({ state: 'broken', why: expect.any(String) });
  });
});

describe('compare', () => {
  const change = run(line('a.js', 5));

  it('passes a change that passes, whatever the base', () => {
    expect(compare(run('', 0), undefined, NO_RENAMES)).toEqual({ state: 'passed', new: [], old: null });
  });

  it.each([
    ['exit 126', run('', 126)],
    ['exit 127', run('', 127)],
    ['a timeout', run('', 0, { timedOut: true })],
    ['no exit code', run('', null)],
  ])('gives no result on %s', (_, side) => {
    expect(compare(side, passed, NO_RENAMES)).toMatchObject({ state: 'none', new: [], old: null, why: expect.any(String) });
  });

  it('gives no result for a failed change without a base', () => {
    expect(compare(change, undefined, NO_RENAMES).state).toBe('none');
  });

  it('counts every problem as new when the base passes', () => {
    const r = compare(change, passed, NO_RENAMES);
    expect(r).toMatchObject({ state: 'compared', old: 0 });
    expect(r.new).toMatchObject([{ file: 'a.js', line: 5, message: 'x is not used' }]);
  });

  it('gives no result when the base passes or is readable and the change is not', () => {
    expect(compare(run(junk), passed, NO_RENAMES)).toMatchObject({ state: 'none', why: expect.any(String) });
    expect(compare(run(junk), failed(line('a.js', 1)), NO_RENAMES)).toMatchObject({ state: 'none', why: expect.any(String) });
  });

  it.each<[string, Base]>([
    ['unreadable', { state: 'unreadable', exit: 1 }],
    ['broken', { state: 'broken', why: 'the install failed' }],
  ])('cannot compare with a base that is %s', (_, base) => {
    for (const side of [change, run(junk)]) {
      expect(compare(side, base, NO_RENAMES)).toMatchObject({ state: 'uncompared', new: [], old: null, why: expect.any(String) });
    }
  });

  it('names why the base could not be run', () => {
    expect(compare(change, { state: 'broken', why: 'the install failed' }, NO_RENAMES).why).toContain('the install failed');
  });

  it('does not take moved lines for new problems', () => {
    expect(compare(change, failed(line('a.js', 90)), NO_RENAMES)).toEqual({ state: 'compared', new: [], old: 1 });
  });

  it('takes a second problem with the same key as new', () => {
    const r = compare(run(`${line('a.js', 1)}\n${line('a.js', 2)}`), failed(line('a.js', 1)), NO_RENAMES);
    expect(r.new.map((p) => p.line)).toEqual([2]);
    expect(r.old).toBe(1);
  });

  it('compares a renamed file under its old name', () => {
    const renamed = run(line('new.js', 1));
    expect(compare(renamed, failed(line('old.js', 1)), new Map([['new.js', 'old.js']])).new).toEqual([]);
    expect(compare(renamed, failed(line('old.js', 1)), NO_RENAMES).new).toHaveLength(1);
  });

  it('finds 1 new among 412 old', () => {
    const old = Array.from({ length: 412 }, (_, i) => line('a.js', i + 1));
    const r = compare(run([...old, line('b.js', 1)].join('\n')), failed(...old), NO_RENAMES);
    expect(r.new).toHaveLength(1);
    expect(r.old).toBe(412);
  });

  it('gives no result for nothing new with another exit code than the base', () => {
    const r = compare(run(line('a.js', 1), 2), failed(line('a.js', 1)), NO_RENAMES);
    expect(r).toMatchObject({ state: 'none', new: [], old: null });
    expect(r.why).toMatch(/exit code 2/);
    // Something new with another exit code still names what is new.
    expect(compare(run(line('b.js', 1), 2), failed(line('a.js', 1)), NO_RENAMES)).toMatchObject({ state: 'compared' });
  });

  it('keys the base as problemKey does', () => {
    const b = failed(line('a.js', 1)) as Extract<Base, { state: 'failed' }>;
    expect(b.keys).toEqual({ [problemKey({ file: 'a.js', line: 1, level: 'error', message: 'x is not used', rule: null })]: 1 });
  });
});

describe('errors and warnings', () => {
  const warn = (file: string, n: number, message = 'x is not used') => `${file}:${n}:1: warning: ${message}`;
  const err = (file: string, n: number) => line(file, n, 'y is missing');
  const news = (change: SideRun, base: Base) => compare(change, base, NO_RENAMES).new.map((q) => `${q.level} ${q.file}`);

  it('keeps the keys of all problems of the base, and counts the errors', () => {
    const b = failed(err('a.js', 1), warn('a.js', 2), warn('b.js', 3)) as Extract<Base, { state: 'failed' }>;
    expect(b.count).toBe(1);
    expect(Object.keys(b.keys)).toHaveLength(3);
  });

  it('counts the warnings of a base without an error', () => {
    expect(failed(warn('a.js', 1), warn('b.js', 2))).toMatchObject({ count: 2 });
  });

  it('reports only the new errors of a change with errors', () => {
    const change = run([err('a.js', 1), err('b.js', 1), warn('c.js', 1)].join('\n'));
    const base = failed(err('a.js', 9));
    expect(news(change, base)).toEqual(['error b.js']);
    expect(compare(change, base, NO_RENAMES).old).toBe(1);
  });

  it('does not take a warning of the base for an error of the change', () => {
    expect(news(run(line('a.js', 1)), failed(warn('a.js', 1)))).toEqual(['error a.js']);
  });

  it('reports the new warnings of a change with warnings alone, also when the base had errors', () => {
    const change = run([warn('a.js', 1), warn('b.js', 1)].join('\n'));
    expect(news(change, failed(err('c.js', 1), warn('a.js', 5)))).toEqual(['warning b.js']);
  });

  it('finds nothing new when the last error is repaired and the old warnings still fail the command', () => {
    const base = failed(err('a.js', 1), warn('b.js', 1));
    expect(compare(run(warn('b.js', 1)), base, NO_RENAMES)).toEqual({ state: 'compared', new: [], old: 1 });
    expect(compare(run(warn('b.js', 1), 2), base, NO_RENAMES).state).toBe('none');
  });

  it('counts every problem that counts as new when the base passes', () => {
    expect(news(run([err('a.js', 1), warn('b.js', 1)].join('\n')), passed)).toEqual(['error a.js']);
    expect(news(run(warn('b.js', 1)), passed)).toEqual(['warning b.js']);
  });
});

describe('compare with lines that only look like file names', () => {
  const old = line('a.py', 1);

  it('gives no result when the change prints a banner and is killed', () => {
    const banner = 'Loaded config from config/eslint.config.js';
    const base = failed(banner, old);
    expect(compare(run(`${banner}\nKilled`, 1), base, NO_RENAMES).state).toBe('none');
  });

  it('reads nothing new when only a time in a banner differs', () => {
    const out = (s: string) => `Scanned 12 files in ${s} with config/eslint.json\n${old}`;
    expect(compare(run(out('1.2s')), readBase(run(out('3.4s'))), NO_RENAMES)).toMatchObject({ state: 'compared', new: [] });
  });
});

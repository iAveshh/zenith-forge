import { describe, expect, it } from 'vitest';
import type { Base, Result } from '../src/checks/compare.js';
import { problemKey, type Problem } from '../src/checks/lint-output.js';
import {
  CHECKS_RECORD_MAX, checksFact, checksText, listKeys, mergePart, openCount, openProblems, parseChecksRecord, type CheckPart, type ChecksRecord,
} from '../src/checks/record.js';

const SHA = 'a'.repeat(40);
const p = (file: string, line = 1, message = 'x is not used'): Problem => ({ file, line, level: 'error', message, rule: 'no-unused' });
const compared = (...list: Problem[]): Result => ({ state: 'compared', new: list, old: 3 });
const none: Result = { state: 'none', new: [], old: null, why: 'the command did not finish in time' };
const merge = (r: Result, prev?: CheckPart, codeSig = 'c1') => mergePart(prev, 'lint', 'npm run lint', 1, r, codeSig);
const allow = (part: CheckPart): CheckPart => ({ ...part, allowed: { by: 'ann', at: '2027-01-02T00:00:00Z', reason: 'generated code', comment: 7, id: part.id!, keys: listKeys(part) } });
const many = (n: number, file = 'f') => Array.from({ length: n }, (_, i) => p(`${file}${i}.js`));

const record = (o: Partial<ChecksRecord> = {}): ChecksRecord => ({
  version: 1, codeSig: 'c1', tip: SHA, base: SHA, fixRounds: 0, restarts: 0, readTo: 0, parts: {}, bases: {}, switched: { comments: [], more: 0, rules: [] }, ...o,
});
const COMMANDS = { lint: 'npm run lint' };
const fact = (r: ChecksRecord | null) => checksFact(r, { commands: COMMANDS, codeSig: 'c1' });

describe('checks record', () => {
  it('comes back as it was written', () => {
    const r = record({
      fixFrom: SHA, unfinished: true,
      parts: { lint: allow(merge(compared(p('a.js')))), types: mergePart(undefined, 'types', 'tsc', 2, none, 'c1') },
      bases: { lint: { commit: SHA, command: 'npm run lint', result: { state: 'failed', exit: 1, count: 1, keys: { [problemKey(p('a.js'))]: 1 } } } },
      switched: { comments: [{ file: 'a.js', line: 2, text: 'eslint-disable' }], more: 1, rules: ['tsconfig.json'] },
    });
    expect(parseChecksRecord(checksText(r))).toEqual(r);
  });

  it('is null when odd or over 1 MB', () => {
    expect(parseChecksRecord('not json')).toBeNull();
    expect(parseChecksRecord('{"version":1}')).toBeNull();
    expect(parseChecksRecord(JSON.stringify({ ...record(), extra: 1 }))).toBeNull();
    expect(parseChecksRecord(checksText(record()) + ' '.repeat(CHECKS_RECORD_MAX))).toBeNull();
  });

  it('keeps 100 new problems, counts the rest and stays open', () => {
    const part = merge(compared(...many(130)));
    expect(part.new).toHaveLength(100);
    expect(part.more).toBe(30);
    expect(openProblems(part)).toHaveLength(100);
    expect(fact(record({ parts: { lint: part } }))).toEqual({ state: 'fix', rounds: 0 });
    // Only the listed ones allowed: the rest still holds.
    const listed = { ...allow(part), allowed: { ...allow(part).allowed!, id: 'lint-000000000000', keys: listKeys({ ...part, more: undefined, keys: undefined }) } };
    expect(fact(record({ parts: { lint: listed } }))?.state).toBe('fix');
    expect(fact(record({ parts: { lint: allow(part) } }))?.state).toBe('clean');
  });

  it('keeps an allow of a long list for a shorter one, and stops one more', () => {
    const allowed = allow(merge(compared(...many(130))));
    const shorter = merge(compared(...many(130).slice(1)), allowed);
    expect(fact(record({ parts: { lint: shorter } }))?.state).toBe('clean');
    const longer = merge(compared(...many(130), p('z.js')), allowed);
    expect(openProblems(longer).map((q) => q.file)).toEqual(['z.js']);
    expect(fact(record({ parts: { lint: longer } }))?.state).toBe('fix');
  });

  it('caps long texts', () => {
    const part = merge(compared({ file: 'f'.repeat(2000), line: 1, level: 'error', message: 'm'.repeat(2000), rule: 'r'.repeat(2000) }));
    expect(parseChecksRecord(checksText(record({ parts: { lint: part } })))).not.toBeNull();
    expect(part.new[0]!.message.length).toBeLessThanOrEqual(500);
  });

  it('caps a long reason of a missing result, of a part and of a base', () => {
    const why = 'w'.repeat(2000);
    const r = record({
      parts: { lint: merge({ ...none, why }) },
      bases: { lint: { commit: SHA, command: 'l', result: { state: 'broken', why } } },
    });
    expect(parseChecksRecord(checksText(r))).not.toBeNull();
  });

  it('can still be read with the longest lists it may hold', () => {
    const big = many(5000).map((q) => ({ ...q, message: '\u0001'.repeat(500) }));
    const part = (kind: 'lint' | 'types') => allow(mergePart(undefined, kind, 'c', 1, compared(...big), 'c1'));
    const keys = listKeys(part('lint'));
    const base = { commit: SHA, command: 'c', result: { state: 'failed' as const, exit: 1, count: 5000, keys } };
    const text = checksText(record({
      parts: { lint: part('lint'), types: part('types') }, bases: { lint: base, types: base },
      switched: { comments: [], more: 0, rules: Array.from({ length: 5000 }, (_, i) => `${'d/'.repeat(500)}${i}/tsconfig.json`) },
    }));
    expect(parseChecksRecord(text)).not.toBeNull();
  });

  it('does not store a base with more than 5,000 distinct keys', () => {
    const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i.toString(16).padStart(16, '0'), 1]));
    const base = (n: number): Base => ({ state: 'failed', exit: 1, count: n, keys: keys(n) });
    const r = record({ bases: { lint: { commit: SHA, command: 'l', result: base(5001) }, types: { commit: SHA, command: 't', result: base(5000) } } });
    const read = parseChecksRecord(checksText(r))!;
    expect(read.bases.lint).toBeUndefined();
    expect(read.bases.types).toEqual(r.bases.types);
  });
});

describe('ids', () => {
  it('is the same for the same list in another order and with other lines, and another for one more problem', () => {
    const id = merge(compared(p('a.js', 1), p('b.js', 2))).id;
    expect(id).toMatch(/^lint-[0-9a-f]{12}$/);
    expect(merge(compared(p('b.js', 9), p('a.js', 8))).id).toBe(id);
    expect(merge(compared(p('a.js'), p('b.js'), p('b.js'))).id).not.toBe(id);
    expect(mergePart(undefined, 'types', 'tsc', 2, compared(p('a.js'), p('b.js')), 'c1').id).toMatch(/^types-/);
  });

  it('of a missing result changes with the code', () => {
    const id = merge(none).id;
    expect(id).toMatch(/^lint-[0-9a-f]{12}$/);
    expect(merge(none).id).toBe(id);
    expect(merge(none, undefined, 'c2').id).not.toBe(id);
  });

  it('is absent when nothing is open', () => {
    expect(merge({ state: 'passed', new: [], old: null }).id).toBeUndefined();
    expect(merge({ state: 'uncompared', new: [], old: null, why: 'w' }).id).toBeUndefined();
  });
});

describe('allow', () => {
  it('covers a shorter list and not a longer one', () => {
    const allowed = allow(merge(compared(p('a.js'), p('b.js'))));
    const shorter = merge(compared(p('b.js', 40)), allowed, 'c2');
    expect(shorter.allowed).toEqual(allowed.allowed);
    expect(openProblems(shorter)).toEqual([]);
    const longer = merge(compared(p('a.js'), p('b.js'), p('b.js', 2)), shorter, 'c3');
    expect(openProblems(longer).map((q) => q.file)).toEqual(['b.js']);
  });

  it('allows a missing result for that code only', () => {
    const allowed = allow(merge(none));
    expect(openProblems(allowed)).toEqual([]);
    expect(openProblems(merge(none, allowed))).toEqual([]);
    expect(openProblems(merge(none, allowed, 'c2'))).toMatchObject([{ message: none.why }]);
  });
});

describe('repaired', () => {
  it('grows when an open problem goes, over the life of the change', () => {
    const first = merge(compared(p('a.js'), p('b.js'), p('b.js', 2)));
    expect(first.repaired).toBe(0);
    const second = merge(compared(p('b.js')), first, 'c2');
    expect(second.repaired).toBe(2);
    const third = merge({ state: 'passed', new: [], old: null }, second, 'c3');
    expect(third.repaired).toBe(3);
  });

  it('does not grow for an allowed problem that goes, or when there is no result', () => {
    const allowed = allow(merge(compared(p('a.js'))));
    expect(merge({ state: 'passed', new: [], old: null }, allowed).repaired).toBe(0);
    const open = merge(compared(p('a.js')));
    expect(merge(none, open).repaired).toBe(0);
    expect(merge({ state: 'uncompared', new: [], old: null, why: 'w' }, open).repaired).toBe(0);
  });
});

describe('checksFact', () => {
  const lint = merge(compared(p('a.js')));

  it('is undefined with no command set', () => {
    expect(checksFact(record(), { commands: {}, codeSig: 'c1' })).toBeUndefined();
    expect(checksFact(null, { commands: {}, codeSig: 'c1' })).toBeUndefined();
  });

  it('is unchecked for no record, other code, a missing part or another command', () => {
    const unchecked = { state: 'unchecked', rounds: 0 };
    expect(fact(null)).toEqual(unchecked);
    expect(fact(record({ codeSig: 'c0', parts: { lint } }))).toEqual(unchecked);
    expect(fact(record())).toEqual(unchecked);
    expect(checksFact(record({ parts: { lint } }), { commands: { lint: 'yarn lint' }, codeSig: 'c1' })).toEqual(unchecked);
    expect(checksFact(record({ parts: { lint } }), { commands: { ...COMMANDS, types: 'tsc' }, codeSig: 'c1' })).toEqual(unchecked);
  });

  it('is unfinished while the record says so', () => {
    expect(fact(record({ unfinished: true, fixRounds: 1 }))).toEqual({ state: 'unfinished', rounds: 1 });
  });

  it('asks for a fix, then a person', () => {
    expect(fact(record({ parts: { lint } }))).toEqual({ state: 'fix', rounds: 0 });
    expect(fact(record({ parts: { lint }, fixRounds: 2 }))).toEqual({ state: 'person', rounds: 2 });
  });

  it('puts no result before a fix', () => {
    const types = mergePart(undefined, 'types', 'tsc', null, none, 'c1');
    expect(checksFact(record({ parts: { lint, types } }), { commands: { ...COMMANDS, types: 'tsc' }, codeSig: 'c1' })).toEqual({ state: 'none', rounds: 0 });
  });

  it('is clean when all is allowed or could not be compared', () => {
    expect(fact(record({ parts: { lint: allow(lint) } }))).toEqual({ state: 'clean', rounds: 0 });
    expect(fact(record({ parts: { lint: allow(merge(none)) } }))).toEqual({ state: 'clean', rounds: 0 });
    expect(fact(record({ parts: { lint: merge({ state: 'uncompared', new: [], old: null, why: 'w' }) } }))).toEqual({ state: 'clean', rounds: 0 });
  });

  it('ignores the part of a command that is no longer set', () => {
    const types = mergePart(undefined, 'types', 'tsc', null, none, 'c1');
    expect(fact(record({ parts: { lint: allow(lint), types } }))?.state).toBe('clean');
  });
});

describe('a missing result the builder can repair', () => {
  const fixable: Result = { state: 'none', fixable: true, new: [], old: null, why: 'the command fails on this change and passes on the default branch', output: 'boom\n' };

  it('is a fix for two rounds, then for a person', () => {
    const lint = merge(fixable);
    for (const [fixRounds, state] of [[0, 'fix'], [1, 'fix'], [2, 'person']] as const) expect(fact(record({ parts: { lint }, fixRounds }))?.state).toBe(state);
  });

  it('is beaten by one the builder cannot repair', () => {
    const types = mergePart(undefined, 'types', 'tsc', null, none, 'c1');
    expect(checksFact(record({ parts: { lint: merge(fixable), types } }), { commands: { ...COMMANDS, types: 'tsc' }, codeSig: 'c1' })?.state).toBe('none');
  });

  it('is kept in the record with its output, and gone with the next result', () => {
    const r = record({ parts: { lint: merge(fixable) } });
    expect(parseChecksRecord(checksText(r))!.parts.lint).toMatchObject({ fixable: true, output: 'boom\n' });
    const next = merge({ state: 'passed', new: [], old: null }, r.parts.lint);
    expect(next.fixable).toBeUndefined();
    expect(next.output).toBeUndefined();
  });

  it('has the id and the allow of a missing result', () => {
    expect(merge(fixable).id).toBe(merge(none).id);
    const allowed = allow(merge(fixable));
    expect(fact(record({ parts: { lint: allowed } }))?.state).toBe('clean');
    expect(openProblems(merge(fixable, allowed, 'c2'))).toHaveLength(1);
  });
});

describe('openCount', () => {
  it('counts the open problems, the unlisted ones too, and a missing result as one', () => {
    expect(openCount(merge(compared(...many(130))))).toBe(130);
    expect(openCount(allow(merge(compared(...many(130)))))).toBe(0);
    expect(openCount(merge(none))).toBe(1);
    expect(openCount(merge({ state: 'passed', new: [], old: null }))).toBe(0);
  });
});

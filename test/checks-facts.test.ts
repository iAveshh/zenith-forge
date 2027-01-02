import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checksText, mergePart, parseChecksRecord, type ChecksRecord } from '../src/checks/record.js';
import { validateEvidenceName } from '../src/cli/evidence.js';
import { RECORD_NAMES } from '../src/evidence/record-names.js';
import { heldAfterSettle } from '../src/review/settled.js';
import { onlyZforgeWrites } from '../src/scan/record.js';

const CLI = resolve('src/cli.ts');
const FIXTURE = resolve('test/fixtures/zforge.valid.yaml');
const SIG = 'c'.repeat(64);
let dir: string;
const run = (args: string[]) => spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), CLI, ...args], { cwd: dir, encoding: 'utf8' });
const facts = (...args: string[]) => {
  const r = run(['facts', '--change', 'c1', ...args]);
  expect(r.status, r.stderr).toBe(0);
  return (JSON.parse(r.stdout) as { checks?: unknown }).checks;
};
const part = mergePart(undefined, 'lint', 'npm run lint', 1, { state: 'compared', new: [{ file: 'a.ts', line: 1, level: 'error', message: 'm', rule: null }], old: 0 }, SIG);
const record = (o: Partial<ChecksRecord> = {}): ChecksRecord => ({
  version: 1, codeSig: SIG, tip: 'a'.repeat(40), base: 'b'.repeat(40), fixRounds: 1, restarts: 0, readTo: 7, parts: { lint: part }, bases: {},
  switched: { comments: [], more: 0, rules: [] }, ...o,
});
const withCommand = (): void => writeFileSync(join(dir, 'zforge.yaml'), readFileSync(FIXTURE, 'utf8').replace('stack:\n', 'stack:\n  lintCommand: npm run lint\n'));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zforge-checks-facts-'));
  withCommand();
  expect(run(['evidence', 'init', '--change', 'c1', '--tier', 'low']).status).toBe(0);
  writeFileSync(join(dir, 'checks.json'), checksText(record()));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('zforge facts --checks', () => {
  const all = ['--checks', '--checks-record', 'checks.json', '--checks-code', SIG];
  it('has no checks fact without --checks, as a workflow of an older zforge', () => expect(facts()).toBeUndefined());
  it('reads the record the workflow names, for the code it names', () => {
    expect(facts(...all)).toEqual({ state: 'fix', rounds: 1 });
    expect(facts('--checks', '--checks-record', 'checks.json', '--checks-code', 'd'.repeat(64))).toEqual({ state: 'unchecked', rounds: 1 });
    expect(facts('--checks', '--checks-record', 'checks.json')).toEqual({ state: 'unchecked', rounds: 1 });
  });
  it('counts no record and a broken one as unchecked', () => {
    expect(facts('--checks', '--checks-code', SIG)).toEqual({ state: 'unchecked', rounds: 0 });
    expect(facts('--checks', '--checks-record', 'none.json', '--checks-code', SIG)).toEqual({ state: 'unchecked', rounds: 0 });
    writeFileSync(join(dir, 'checks.json'), '{"version":1}');
    expect(facts(...all)).toEqual({ state: 'unchecked', rounds: 0 });
  });
  it('has no fact with neither command set', () => {
    writeFileSync(join(dir, 'zforge.yaml'), readFileSync(FIXTURE, 'utf8'));
    expect(facts(...all)).toBeUndefined();
  });
  it('refuses the other two options without --checks, and a wrong code', () => {
    expect(run(['facts', '--change', 'c1', '--checks-record', 'checks.json']).status).not.toBe(0);
    expect(run(['facts', '--change', 'c1', '--checks-code', SIG]).status).not.toBe(0);
    expect(run(['facts', '--change', 'c1', '--checks', '--checks-code', 'abc']).status).not.toBe(0);
  });
});

describe('the key scan and the record of the checks', () => {
  it('a key in checks.json is for a person, as in the other records of zforge', () => {
    expect(onlyZforgeWrites('zforge-evidence/c1/checks.json', 'c1')).toBe(true);
  });
});

describe('the record is trusted', () => {
  it('is a record of zforge and no name the agent may write', () => {
    expect(RECORD_NAMES).toContain('checks.json');
    expect(() => validateEvidenceName('checks.json')).toThrow(/reserved/);
  });
});

describe('a record held by a job during a settle commit', () => {
  const allowed = { by: 'a', at: 'x', reason: 'r', comment: 9, id: part.id!, keys: {} };
  const ok = record({ fixRounds: 2, restarts: 1, parts: { lint: { ...part, allowed } }, bases: { lint: { commit: 'b'.repeat(40), command: 'npm run lint', result: { state: 'passed', exit: 0 } } } });
  const next = (was: string, left: string | null): ChecksRecord => parseChecksRecord(heldAfterSettle('x/checks.json', checksText(ok), was, left)!)!;

  it('is checked again, base included, and keeps its counts', () => {
    for (const left of [null, checksText(ok)]) {
      expect(next('{}', left)).toMatchObject({ codeSig: '', bases: {}, fixRounds: 2, restarts: 1, readTo: 7 });
      expect(next('{}', left).parts.lint!.allowed).toEqual(allowed);
    }
  });
  it('drops an allow that stood when the job began and settle did not leave, and reads the comments again', () => {
    const r = next(checksText(ok), checksText(record()));
    expect(r.parts.lint!.allowed).toBeUndefined();
    expect(r.readTo).toBe(0);
    expect(next(checksText(ok), checksText(ok)).parts.lint!.allowed).toEqual(allowed);
  });
});

import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateEvidenceName } from '../src/cli/evidence.js';
import { parseFacts } from '../src/cli/stage.js';
import { CI_OWNED } from '../src/local/run-steps.js';
import { mergePackages, mergeScan, recordText, type ScanRecord } from '../src/scan/record.js';

const CLI = resolve('src/cli.ts');
const FIXTURE = resolve('test/fixtures/zforge.valid.yaml');
let dir: string;
const run = (args: string[]) => spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), CLI, ...args], { cwd: dir, encoding: 'utf8' });
const facts = (...args: string[]) => {
  const r = run(['facts', '--change', 'c1', ...args]);
  expect(r.status, r.stderr).toBe(0);
  return (JSON.parse(r.stdout) as { scan?: unknown }).scan;
};
const record = (inTip: boolean): ScanRecord => ({ ...mergeScan(null, { ok: true, commits: 1, findings: [{ id: 'leak-111111', kind: 'k', title: 't', confidence: 'high', commit: '1'.repeat(40), file: 'a', line: 1, inTip }] }, { base: 'a'.repeat(40), tip: 'b'.repeat(40) }), packages: mergePackages(undefined, { ok: true, state: 'unchanged', of: 'f'.repeat(64) }) });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zforge-scan-facts-'));
  copyFileSync(FIXTURE, join(dir, 'zforge.yaml'));
  expect(run(['evidence', 'init', '--change', 'c1', '--tier', 'low']).status).toBe(0);
  writeFileSync(join(dir, 'scan.json'), recordText(record(true)));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('zforge facts --scan', () => {
  it('has no scan fact without --scan, as a workflow of an older zforge', () => expect(facts()).toBeUndefined());
  it('reads the record the workflow names, and whether it covers the tip', () => {
    expect(facts('--scan', '--scan-record', 'scan.json', '--scan-covered', 'yes')).toEqual({ state: 'fix', rounds: 0 });
    expect(facts('--scan', '--scan-record', 'scan.json', '--scan-covered', 'no')).toEqual({ state: 'unscanned', rounds: 0 });
    expect(facts('--scan', '--scan-record', 'scan.json')).toEqual({ state: 'unscanned', rounds: 0 });
  });
  it('counts no record, a broken one and a wrong shape as unscanned', () => {
    expect(facts('--scan')).toEqual({ state: 'unscanned', rounds: 0 });
    expect(facts('--scan', '--scan-record', 'none.json', '--scan-covered', 'yes')).toEqual({ state: 'unscanned', rounds: 0 });
    for (const text of ['{', '{"version":1}']) {
      writeFileSync(join(dir, 'scan.json'), text);
      expect(facts('--scan', '--scan-record', 'scan.json', '--scan-covered', 'yes')).toEqual({ state: 'unscanned', rounds: 0 });
    }
  });
  it('is unscanned while a part in stop mode was never looked at', () => {
    const { packages: _, ...keys } = record(true);
    writeFileSync(join(dir, 'scan.json'), recordText(keys));
    expect(facts('--scan', '--scan-record', 'scan.json', '--scan-covered', 'yes')).toEqual({ state: 'unscanned', rounds: 0 });
  });
  it('has no fact when both settings are off or warn', () => {
    const yaml = readFileSync(join(dir, 'zforge.yaml'), 'utf8');
    for (const mode of ['off', 'warn']) {
      writeFileSync(join(dir, 'zforge.yaml'), `${yaml}\nsecurityScan: { secrets: ${mode}, packages: ${mode} }\n`);
      expect(facts('--scan', '--scan-record', 'scan.json', '--scan-covered', 'yes')).toBeUndefined();
    }
  });
  it('refuses the other two options without --scan, and a wrong value', () => {
    expect(run(['facts', '--change', 'c1', '--scan-record', 'scan.json']).status).not.toBe(0);
    expect(run(['facts', '--change', 'c1', '--scan-covered', 'yes']).status).not.toBe(0);
    expect(run(['facts', '--change', 'c1', '--scan', '--scan-covered', 'maybe']).status).not.toBe(0);
  });
});

describe('the record is trusted', () => {
  it('is no name the agent may write', () => expect(() => validateEvidenceName('security-scan.json')).toThrow(/reserved/));
  it('is never committed by a local run', () => expect(CI_OWNED).toContain('security-scan.json'));
  it('next-stage takes only a fact of the right shape', () => {
    const base = { specDrafted: true, planDrafted: true, built: true, verified: false, deployed: false };
    expect(parseFacts(JSON.stringify({ ...base, scan: { state: 'fix', rounds: 1 } })).scan).toEqual({ state: 'fix', rounds: 1 });
    for (const scan of [1, {}, { state: 'ok', rounds: 0 }, { state: 'clean', rounds: -1 }, { state: 'clean' }]) {
      expect(() => parseFacts(JSON.stringify({ ...base, scan }))).toThrow(/scan/);
    }
  });
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { fingerprint } from '../src/review/findings.js';

const code = 'a'.repeat(64);
const owed = { id: 'criteria-unverified', severity: 'high', file: 'PR description', title: 'Acceptance criteria without a verdict', body: 'b', status: 'open' };
const unverified = (criterion: number, o: object = {}) => ({ criterion, verdict: 'unverified', evidence: 'needs a phone', ...o });
const record = (o: object = {}): object => ({
  round: 1, codeSig: code, at: '2026-12-30T10:00:00Z', depth: 'balanced', restarts: 0, findings: [], bodyOnly: [owed], e2e: { passed: 1, failed: 0 }, green: false,
  history: [], criteria: [{ criterion: 1, verdict: 'met', evidence: 'ran it', by: 'test' }, unverified(9), unverified(7)], ...o,
});

let dir: string;
let out: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'own-'));
  out = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const own = async (text: string | null, sig = code): Promise<string> => {
  const file = join(dir, 'ai-review.json');
  if (text !== null) writeFileSync(file, text);
  out = [];
  expect(await main(['review', 'own', '--record', file, '--code', sig])).toBe(0);
  return out.join('');
};
const of = (o: object = {}) => own(JSON.stringify(record(o)));

describe('zforge review own', () => {
  it('green, or the criteria that nobody could check', async () => {
    expect(await of({ green: true, bodyOnly: [] })).toBe('green\n');
    expect(await of()).toBe('accepted:7,9\n');
  });

  it.each([
    ['an answer round', { answerRound: { answers: [], from: 1 } }],
    ['a green answer round', { green: true, answerRound: { answers: [], from: 1 } }],
    ['a finding open', { findings: [{ ...owed, id: 'x', title: 'Another' }] }],
    ['a criterion not met', { criteria: [unverified(2), { criterion: 3, verdict: 'not-met', evidence: 'no' }] }],
    ['a failed proof', { criteria: [unverified(2, { proofFailed: true })] }],
    ['no reason given', { criteria: [unverified(2, { evidence: ' ' })] }],
    ['no criterion left unchecked', { criteria: [] }],
    ['more criteria than the output can carry', { criteria: Array.from({ length: 21 }, (_, i) => unverified(i + 1)) }],
    ['a number too large', { criteria: [unverified(1000)] }],
  ])('nothing for %s', async (_n, o) => {
    expect(await of(o)).toBe('');
  });

  it('counts an answered question of the folder as closed', async () => {
    const asked = { id: 'd1', severity: 'decision' as const, file: 'a', title: 'Which?', body: 'b', status: 'open' as const };
    expect(await of({ findings: [asked] })).toBe('');
    writeFileSync(join(dir, 'ai-review-decisions.json'), JSON.stringify({ d1: { login: 'alice', at: '2026-12-30T09:00:00Z', text: 'the first', fingerprint: fingerprint(asked) } }));
    expect(await of({ findings: [asked] })).toBe('accepted:7,9\n');
  });

  it('nothing for another code, broken JSON or no file', async () => {
    expect(await own(null)).toBe('');
    expect(await own(JSON.stringify(record({ green: true })), 'b'.repeat(64))).toBe('');
    expect(await own(JSON.stringify(record({ green: true })), '')).toBe('');
    expect(await own('{')).toBe('');
  });
});

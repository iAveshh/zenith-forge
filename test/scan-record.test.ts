import { builderNote } from '../src/scan/text.js';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { nextStage, STAGES, type RunFacts } from '../src/gates/gates.js';
import { mergeScan, parseScanRecord, recordText, SCAN_FIX_ROUNDS, scanFact, type ScanRecord } from '../src/scan/record.js';
import type { KeyFinding, KeyScan } from '../src/scan/keys.js';
import { parseConfig } from '../src/config/load.js';

const sha = (c: string): string => c.repeat(40);
const BASE = sha('a');
const TIP = sha('b');
const TIP2 = sha('c');

const finding = (n: number, o: Partial<KeyFinding> = {}): KeyFinding => ({
  id: `leak-${n.toString(16).padStart(6, '0')}`, kind: 'github-pat', title: 'GitHub token', confidence: 'high', commit: sha('1'), file: 'src/a.ts', line: n + 1, inTip: true, ...o,
});
const good = (...findings: KeyFinding[]): KeyScan => ({ ok: true, commits: 3, findings });
/** The key scan alone: packages are off. */
const keysOnly = (secrets: 'stop' | 'warn' | 'off') => ({ secrets, packages: 'off' as const });
const merge = (prev: ScanRecord | null, scan: KeyScan, tip = TIP): ScanRecord => mergeScan(prev, scan, { base: BASE, tip });
const allow = (r: ScanRecord, id: string): ScanRecord => ({
  ...r, keys: r.keys.map((k) => (k.id === id ? { ...k, state: 'allowed' as const, allowed: { by: 'alice', at: '2026-12-31T10:00:00Z', reason: 'test data', comment: 5 } } : k)),
});

describe('mergeScan', () => {
  it('a first scan makes an open record', () => {
    expect(merge(null, good(finding(1)))).toEqual({
      version: 1, scannedTip: TIP, base: BASE, commits: 3, failed: null, fixRounds: 0, readTo: 0, keys: [{ ...finding(1), state: 'open' }],
    });
  });
  it('keeps what a person allowed, after new commits, and leaves the other open', () => {
    const first = allow(merge(null, good(finding(1), finding(2))), finding(1).id);
    const second = merge(first, good(finding(1), finding(2), finding(3)), TIP2);
    expect(second.scannedTip).toBe(TIP2);
    expect(second.keys.map((k) => [k.id, k.state])).toEqual([[finding(1).id, 'allowed'], [finding(2).id, 'open'], [finding(3).id, 'open']]);
    expect(second.keys[0]!.allowed?.reason).toBe('test data');
  });
  it('keeps a finding the scan no longer gives, as not in the file, with its allow', () => {
    const first = allow(merge(null, good(finding(1), finding(2))), finding(2).id);
    const second = merge(first, good(), TIP2);
    expect(second.keys.map((k) => [k.id, k.inTip, k.state])).toEqual([[finding(1).id, false, 'open'], [finding(2).id, false, 'allowed']]);
  });
  it('carries fixRounds and readTo over', () => {
    const second = merge({ ...merge(null, good()), fixRounds: 2, readTo: 99 }, good(), TIP2);
    expect([second.fixRounds, second.readTo]).toEqual([2, 99]);
  });
  it('a failed scan keeps the findings, says why and takes the tip; a good one clears it', () => {
    const first = merge(null, good(finding(1)));
    const failed = merge({ ...first, fixRounds: 1 }, { ok: false, detail: 'git rev-list failed' }, TIP2);
    expect(failed).toMatchObject({ failed: 'git rev-list failed', scannedTip: TIP2, commits: 3, fixRounds: 1 });
    expect(failed.keys).toEqual(first.keys);
    expect(merge(failed, good(finding(1)), TIP2).failed).toBeNull();
    expect(merge(null, { ok: false, detail: 'x' })).toMatchObject({ failed: 'x', keys: [], commits: 0, scannedTip: TIP, base: BASE });
  });
  it('keeps the 500 most serious (confidence, then order) and counts the others', () => {
    const many = Array.from({ length: 502 }, (_, i) => finding(i, { confidence: i < 3 ? 'low' : i === 501 ? 'high' : 'medium' }));
    const r = merge(null, good(...many));
    expect(r.keys).toHaveLength(500);
    expect(r.more).toBe(2);
    const ids = r.keys.map((k) => k.id);
    expect(ids).toContain(finding(501).id);
    expect(ids).toContain(finding(0).id);
    expect(ids).not.toContain(finding(1).id);
    expect(ids).not.toContain(finding(2).id);
    expect(merge(r, good(finding(501)), TIP2).keys).toHaveLength(500);
  });
  it('never reads clean while a medium or high finding did not fit, also with all kept ones allowed', () => {
    const r = merge(null, good(...Array.from({ length: 501 }, (_, i) => finding(i, { confidence: 'medium' }))));
    expect([r.more, r.moreSerious]).toEqual([1, 1]);
    const allowed = r.keys.reduce((acc, k) => ({ ...acc, keys: acc.keys.map((x) => (x.id === k.id ? allow(acc, k.id).keys.find((y) => y.id === k.id)! : x)) }), r);
    expect(scanFact(allowed, { modes: keysOnly('stop'), covered: true })).toEqual({ state: 'person', rounds: 0 });
    expect(scanFact(r, { modes: keysOnly('stop'), covered: true })?.state).toBe('person');
    expect(parseScanRecord(recordText(r))).toEqual(r);
    expect(merge(r, { ok: false, detail: 'x' }).moreSerious).toBe(1);
  });
  it('does not hold a change for low findings that did not fit', () => {
    const r = merge(null, good(...Array.from({ length: 502 }, (_, i) => finding(i, { confidence: 'low' }))));
    expect([r.more, r.moreSerious]).toEqual([2, undefined]);
    expect(scanFact(r, { modes: keysOnly('stop'), covered: true })?.state).toBe('clean');
  });
  it.each([
    ['kind', { kind: 'other' }], ['commit', { commit: sha('2') }], ['file', { file: 'src/b.ts' }], ['line', { line: 99 }],
  ])('does not carry an allow to a finding with the same id and another %s', (_n, change) => {
    const first = allow(merge(null, good(finding(1))), finding(1).id);
    const second = merge(first, good(finding(1, change)), TIP2);
    expect(second.keys).toEqual([{ ...finding(1, change), state: 'open' }]);
  });
  it('carries an allow when the texts were cut alike', () => {
    const long = finding(1, { kind: 'k'.repeat(300), file: 'f'.repeat(900) });
    const second = merge(allow(merge(null, good(long)), long.id), good(long), TIP2);
    expect(second.keys[0]!.state).toBe('allowed');
  });
  it('stays readable whatever the texts hold', () => {
    const long = 'ü'.repeat(5000);
    const r = merge(null, good(...Array.from({ length: 500 }, (_, i) => finding(i, { file: long, title: long, kind: long }))));
    const text = recordText(r);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1024 * 1024);
    expect(parseScanRecord(text)).toEqual(r);
    expect(r.keys.length + (r.more ?? 0)).toBe(500);
  });
});

describe('parseScanRecord', () => {
  const r = allow(merge(null, good(finding(1), finding(2, { file: null, line: null }))), finding(1).id);
  it('reads what recordText wrote', () => expect(parseScanRecord(recordText(r))).toEqual(r));
  it('gives null for anything that does not fit', () => {
    const k = r.keys[0]!;
    const bad: unknown[] = [
      [], null, {}, { ...r, version: 2 }, { ...r, extra: 1 }, { ...r, scannedTip: 'main' }, { ...r, fixRounds: -1 }, { ...r, readTo: 1.5 }, { ...r, failed: 'x'.repeat(400) },
      { ...r, keys: [{ ...k, state: 'closed' }] }, { ...r, keys: [{ ...k, value: 'secret' }] }, { ...r, keys: [{ ...k, id: 'x' }] },
      { ...r, keys: [{ ...k, state: 'allowed', allowed: undefined }] }, { ...r, keys: [{ ...k, state: 'open' }] },
      { ...r, keys: [{ ...k, allowed: { ...k.allowed!, reason: '' } }] }, { ...r, keys: Array.from({ length: 501 }, () => r.keys[1]) },
    ];
    for (const x of bad) expect(parseScanRecord(JSON.stringify(x)), JSON.stringify(x).slice(0, 80)).toBeNull();
    expect(parseScanRecord('not json')).toBeNull();
    expect(parseScanRecord(recordText(r) + ' '.repeat(1024 * 1024))).toBeNull();
  });
});

describe('scanFact', () => {
  const stop = { modes: keysOnly('stop'), covered: true };
  const open = merge(null, good(finding(1)));
  const gone = merge(open, good(), TIP2);
  const failed = merge(open, { ok: false, detail: 'x' });
  const rows: [string, ScanRecord | null, { modes: ReturnType<typeof keysOnly>; covered: boolean }, ReturnType<typeof scanFact>][] = [
    ['off', open, { modes: keysOnly('off'), covered: true }, undefined],
    ['warn', open, { modes: keysOnly('warn'), covered: false }, undefined],
    ['no record', null, stop, { state: 'unscanned', rounds: 0 }],
    ['not covered', { ...open, fixRounds: 1 }, { modes: keysOnly('stop'), covered: false }, { state: 'unscanned', rounds: 1 }],
    ['failed with open findings', failed, stop, { state: 'failed', rounds: 0 }],
    ['open and in the file', open, stop, { state: 'fix', rounds: 0 }],
    ['medium stops too', merge(null, good(finding(1, { confidence: 'medium' }))), stop, { state: 'fix', rounds: 0 }],
    ['low is never open work', merge(null, good(finding(1, { confidence: 'low' }))), stop, { state: 'clean', rounds: 0 }],
    ['out of the file', gone, stop, { state: 'person', rounds: 0 }],
    ['allowed', allow(open, finding(1).id), stop, { state: 'clean', rounds: 0 }],
    ['nothing', merge(null, good()), stop, { state: 'clean', rounds: 0 }],
  ];
  it.each(rows)('%s', (_n, r, o, want) => expect(scanFact(r, o)).toEqual(want));
});

describe('a finding in a file that only zforge writes', () => {
  const o = { modes: keysOnly('stop'), covered: true, change: 'c1' };
  const state = (...files: string[]): string | undefined => scanFact(merge(null, good(...files.map((file, i) => finding(i, { file })))), o)?.state;
  it.each([
    'ticket.md', 'baseline.json', 'cost.json', 'network.json', 'security-scan.json', 'ai-review.json', 'ai-review-replies.json', 'ai-review-decisions.json', 'ai-review-posted.json', 'deploy.json',
  ])('%s: a person deals with it, no fix round', (name) => expect(state(`zforge-evidence/c1/${name}`)).toBe('person'));
  it.each(['src/ticket.md', 'zforge-evidence/c2/ticket.md', 'zforge-evidence/c1/spec.md', 'zforge-evidence/c1/checkpoints.json'])('%s: the builder gets a fix round', (file) => expect(state(file)).toBe('fix'));
  it('another open finding still gets its fix round', () => expect(state('zforge-evidence/c1/ticket.md', 'src/a.ts')).toBe('fix'));
  it('the builder is not told about it', () => {
    const r = merge(null, good(finding(1, { file: 'zforge-evidence/c1/ticket.md' }), finding(2, { file: 'src/a.ts' })));
    const note = builderNote(r, keysOnly('stop'), 'c1');
    expect(note).toContain(finding(2).id);
    expect(note).not.toContain(finding(1).id);
  });
});

describe('nextStage with the scan', () => {
  const cfg = parseConfig(readFileSync('test/fixtures/zforge.valid.yaml', 'utf8'), 'zforge.yaml');
  const facts = (scan: RunFacts['scan'], o: Partial<RunFacts> = {}): RunFacts => ({ specDrafted: true, planDrafted: true, built: true, verified: false, deployed: false, ...(scan === undefined ? {} : { scan }), ...o });
  const stage = (f: RunFacts) => nextStage([], [], [], f, 'low');
  it('after build and before verify', () => {
    expect(cfg.securityScan).toEqual({ secrets: 'stop', packages: 'stop' });
    expect(stage(facts(undefined))).toBe('verify');
    expect(stage(facts({ state: 'clean', rounds: 2 }))).toBe('verify');
    expect(stage(facts({ state: 'fix', rounds: 0 }, { built: false }))).toBe('build');
    for (let rounds = 0; rounds < SCAN_FIX_ROUNDS; rounds++) expect(stage(facts({ state: 'fix', rounds }))).toBe('scan-fix');
    expect(stage(facts({ state: 'fix', rounds: SCAN_FIX_ROUNDS }))).toBe('await-scan');
    for (const state of ['person', 'failed', 'unscanned'] as const) expect(stage(facts({ state, rounds: 0 }))).toBe('await-scan');
    expect(stage(facts({ state: 'person', rounds: 0 }, { verified: true, deployed: true }))).toBe('await-scan');
    expect(STAGES).toContain('scan-fix');
    expect(STAGES).toContain('await-scan');
  });
  it('also on the high tier, on the short road and with the client CI on', () => {
    const scan = { state: 'fix' as const, rounds: 0 };
    const held = { state: 'person' as const, rounds: 0 };
    const high = (s: RunFacts['scan']) => nextStage(['spec', 'plan', 'deploy'], [], [], facts(s, { verified: true }), 'high');
    const approvals = (['spec', 'plan'] as const).map((gate) => ({ gate, actor: 'alice', at: '2026-12-31T10:00:00Z' }));
    const after = (s: RunFacts['scan'], o: Partial<RunFacts>, tier: 'low' | 'high') => nextStage(['spec', 'plan'], approvals, [], facts(s, o), tier);
    expect(high(held)).toBe('await-spec-approval');
    expect(after(undefined, { verified: true }, 'high')).toBe('await-review');
    expect(after(held, { verified: true, reviewApproved: true }, 'high')).toBe('await-scan');
    const short: Partial<RunFacts> = { planDrafted: false, road: { road: 'short', maxLines: 25, maxFiles: 3 } };
    expect(after(undefined, short, 'low')).toBe('verify');
    expect(after(scan, short, 'low')).toBe('scan-fix');
    expect(after(held, short, 'low')).toBe('await-scan');
    const ci = (state: 'green' | 'failed' | 'pending'): Partial<RunFacts> => ({ verified: true, ci: { enabled: true, state, fixRounds: 0, waited: false } });
    for (const state of ['green', 'failed', 'pending'] as const) {
      expect(after(scan, ci(state), 'low')).toBe('scan-fix');
      expect(after(held, ci(state), 'low')).toBe('await-scan');
    }
    expect(after({ state: 'clean', rounds: 0 }, ci('failed'), 'low')).toBe('ci-fix');
  });
});

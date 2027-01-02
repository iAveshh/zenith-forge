import { describe, expect, it } from 'vitest';
import type { KeyFinding } from '../src/scan/keys.js';
import type { PackageFinding, PackageScan } from '../src/scan/packages.js';
import {
  mergePackages, mergeScan, parseScanRecord, presentModes, recordText, SCAN_RECORD_MAX, scanFact,
  type PackagesPart, type ScanModes, type ScanRecord,
} from '../src/scan/record.js';
import { scanHolds } from '../src/scan/text.js';

const sha = (c: string): string => c.repeat(40);
const of = (c: string): string => c.repeat(64);

const pkg = (n: number, o: Partial<PackageFinding> = {}): PackageFinding => ({
  id: `pkg-${n.toString(16).padStart(6, '0')}`, kind: 'problem', level: 'stop', ecosystem: 'npm', name: `left-pad${n}`, version: '1.0.0', file: 'package-lock.json',
  problem: 'GHSA-x', title: 'Bad', severity: 9.8, fixed: ['1.0.1'], ...o,
});
const checked = (...findings: PackageFinding[]): PackageScan => ({ ok: true, state: 'checked', of: of('a'), files: 2, existing: 3, findings });
const down: PackageScan = { ok: false, of: of('z'), detail: 'the list of known problems could not be downloaded' };
const back: PackageScan = { ok: true, state: 'unchanged', of: of('b') };
const same = { ok: true, state: 'same' } as const;
const allowed = { by: 'alice', at: '2027-01-01T10:00:00Z', reason: '\u20ac'.repeat(300), comment: 5 };
const allow = (p: PackagesPart, id: string): PackagesPart => ({ ...p, found: p.found.map((f) => (f.id === id ? { ...f, state: 'allowed' as const, allowed } : f)) });
const states = (p: PackagesPart): [string, string][] => p.found.map((f) => [f.id, f.state]);

const key = (n: number, o: Partial<KeyFinding> = {}): KeyFinding => ({
  id: `leak-${n.toString(16).padStart(6, '0')}`, kind: 'github-pat', title: 'GitHub token', confidence: 'high', commit: sha('1'), file: 'src/a.ts', line: n + 1, inTip: true, ...o,
});
const keys = (...findings: KeyFinding[]): ScanRecord => mergeScan(null, { ok: true, commits: 1, findings }, { base: sha('a'), tip: sha('b') });
const withPackages = (packages: PackagesPart, r: ScanRecord = keys()): ScanRecord => ({ ...r, packages });
const both: ScanModes = { secrets: 'stop', packages: 'stop' };

describe('mergePackages', () => {
  it('a dropped finding that is gone is not counted', () => {
    const first = mergePackages(undefined, checked(...Array.from({ length: 150 }, (_, i) => pkg(i))));
    const second = mergePackages(first, checked(...Array.from({ length: 150 }, (_, i) => pkg(i + 200))));
    expect(second.found.map((f) => f.state)).toEqual(Array(150).fill('open'));
    expect(second.more).toBeUndefined();
    const third = mergePackages(first, checked(...Array.from({ length: 151 }, (_, i) => pkg(i + 200))));
    expect([third.more, third.moreSerious]).toEqual([1, 1]);
  });
  it('a first good scan makes an open part', () => {
    expect(mergePackages(undefined, checked(pkg(1)))).toEqual({ state: 'checked', of: of('a'), failed: null, files: 2, existing: 3, found: [{ ...pkg(1), state: 'open' }] });
  });
  it('keeps the number of packages that were not checked until the next good look', () => {
    const missing = pkg(1, { kind: 'unversioned', level: 'warn', version: '', problem: '', severity: null, fixed: [] });
    const first = mergePackages(undefined, { ...checked(missing), unchecked: 1 } as PackageScan);
    expect(first.unchecked).toBe(1);
    expect(parseScanRecord(recordText(withPackages(first)))?.packages).toEqual(first);
    expect(mergePackages(first, down).unchecked).toBe(1);
    expect(mergePackages(first, same).unchecked).toBe(1);
    expect(mergePackages(first, back)).not.toHaveProperty('unchecked');
    expect(mergePackages(first, checked())).not.toHaveProperty('unchecked');
  });
  it('a serious finding that is no longer given is gone, a warning is dropped, an allowed one stays allowed', () => {
    const first = allow(mergePackages(undefined, checked(pkg(1), pkg(2), pkg(3, { level: 'warn' }))), pkg(2).id);
    const second = mergePackages(first, checked());
    expect(states(second)).toEqual([[pkg(1).id, 'gone'], [pkg(2).id, 'allowed']]);
    expect(states(mergePackages(second, checked()))).toEqual(states(second));
  });
  it('an open one whose package has the same problem at another version is dropped, not repaired', () => {
    const again = (n: number, version: string): PackageFinding => pkg(n, { name: 'x', version });
    const first = allow(mergePackages(undefined, checked(again(1, '1'), again(2, '2'))), pkg(2).id);
    expect(states(mergePackages(first, checked(again(3, '3'))))).toEqual([[pkg(2).id, 'allowed'], [pkg(3).id, 'open']]);
    const other = [pkg(3, { name: 'x', version: '3', problem: 'GHSA-y' }), pkg(4, { name: 'x', version: '3', ecosystem: 'PyPI' })];
    expect(states(mergePackages(mergePackages(undefined, checked(again(1, '1'))), checked(...other)))[0]).toEqual([pkg(1).id, 'gone']);
  });
  const staleOne = (file: string): PackageFinding => pkg(1, { kind: 'stale', problem: '', fixed: [], severity: null, file });
  it('a package the lock file does not hold is gone when no longer given, and an allow holds for its file', () => {
    const first = mergePackages(undefined, checked(staleOne('package.json')));
    expect(states(mergePackages(first, checked()))).toEqual([[pkg(1).id, 'gone']]);
    const held = allow(first, pkg(1).id);
    expect(states(mergePackages(held, checked(staleOne('package.json'))))).toEqual([[pkg(1).id, 'allowed']]);
    expect(states(mergePackages(held, checked(staleOne('web/package.json'))))).toEqual([[pkg(1).id, 'open']]);
    expect(parseScanRecord(recordText(withPackages(first)))?.packages?.found[0]?.kind).toBe('stale');
    expect(scanFact(withPackages(first), { modes: both, covered: true })?.state).toBe('fix');
  });
  it('a package the lock file does not hold, altered again, is not repaired and open at once', () => {
    const of = (n: number, version: string, file = 'package.json'): PackageFinding => pkg(n, { kind: 'stale', name: 'x', version, problem: '', fixed: [], severity: null, file });
    const first = mergePackages(undefined, checked(of(1, '^1')));
    expect(states(mergePackages(first, checked(of(2, '^2'))))).toEqual([[pkg(2).id, 'open']]);
    expect(states(mergePackages(first, checked(of(2, '^2', 'web/package.json'))))).toEqual([[pkg(1).id, 'gone'], [pkg(2).id, 'open']]);
  });
  const unreadable = (o: Partial<PackageFinding>): PackageFinding => pkg(9, { kind: 'unreadable', ecosystem: '', name: '', version: '', problem: '', ...o });
  it('a finding of a file that was read but for an include can be repaired', () => {
    const first = mergePackages(undefined, checked(pkg(1)));
    const second = mergePackages(first, checked(unreadable({ level: 'warn', partial: true })));
    expect(states(second)).toEqual([[pkg(1).id, 'gone'], [pkg(9).id, 'open']]);
    expect(second.found[1]).not.toHaveProperty('partial');
  });
  it('a finding of a file that could not be read stays open, also when the problem is at another version elsewhere', () => {
    const first = mergePackages(undefined, checked(pkg(1, { name: 'x' })));
    const second = mergePackages(first, checked(pkg(2, { name: 'x', version: '2', file: 'other/yarn.lock' }), unreadable({})));
    expect(states(second)).toEqual([[pkg(1).id, 'open'], [pkg(2).id, 'open'], [pkg(9).id, 'open']]);
  });
  it('an allowed version does not stand in for an open one', () => {
    const again = (n: number, version: string): PackageFinding => pkg(n, { name: 'x', version });
    const first = allow(mergePackages(undefined, checked(again(1, '1'), again(2, '2'))), pkg(2).id);
    expect(states(mergePackages(first, checked(again(2, '2'))))).toEqual([[pkg(1).id, 'gone'], [pkg(2).id, 'allowed']]);
  });
  it('one that comes back is open again, or allowed when it was', () => {
    const first = allow(mergePackages(undefined, checked(pkg(1), pkg(2))), pkg(2).id);
    const third = mergePackages(mergePackages(first, checked()), checked(pkg(1), pkg(2)));
    expect(states(third)).toEqual([[pkg(1).id, 'open'], [pkg(2).id, 'allowed']]);
    expect(third.found[1]!.allowed).toEqual(allowed);
  });
  it.each([
    ['ecosystem', { ecosystem: 'PyPI' }], ['name', { name: 'other' }], ['version', { version: '2' }], ['problem', { problem: 'GHSA-y' }], ['kind', { kind: 'unreadable' as const }],
  ])('an allow does not carry to the same id with another %s', (_n, change) => {
    const first = allow(mergePackages(undefined, checked(pkg(1))), pkg(1).id);
    expect(states(mergePackages(first, checked(pkg(1, change))))).toEqual([[pkg(1).id, 'open']]);
  });
  it('an allow for an unreadable file holds for that file only', () => {
    const f = (file: string): PackageFinding => pkg(1, { kind: 'unreadable', ecosystem: '', name: '', version: '', problem: '', file });
    const first = allow(mergePackages(undefined, checked(f('a/yarn.lock'))), pkg(1).id);
    expect(states(mergePackages(first, checked(f('a/yarn.lock'))))).toEqual([[pkg(1).id, 'allowed']]);
    expect(states(mergePackages(first, checked(f('b/yarn.lock'))))).toEqual([[pkg(1).id, 'open']]);
  });
  it('a change that takes its package change back leaves the open ones gone', () => {
    const r = mergePackages(mergePackages(undefined, checked(pkg(1))), back);
    expect(r).toMatchObject({ state: 'unchanged', of: of('b'), failed: null, files: 0, existing: 0 });
    expect(states(r)).toEqual([[pkg(1).id, 'gone']]);
  });
  it('a failed scan keeps what was there, its of included; same clears the failure', () => {
    const first = mergePackages(undefined, checked(pkg(1)));
    const failed = mergePackages(first, down);
    expect(failed).toEqual({ ...first, failed: 'the list of known problems could not be downloaded' });
    expect(mergePackages(failed, same)).toEqual(first);
    expect(mergePackages(undefined, down)).toMatchObject({ of: '', failed: expect.any(String), found: [] });
  });
  const broken = (file: string): PackageFinding => pkg(9, { kind: 'unreadable', ecosystem: '', name: '', version: '', problem: '', severity: null, fixed: [], file });
  it('an open finding stays open while its file cannot be read, and is gone once it reads well without it', () => {
    const first = mergePackages(undefined, checked(pkg(1), pkg(2)));
    const unread = mergePackages(allow(first, pkg(2).id), checked(broken('package-lock.json')));
    expect(states(unread)).toEqual([[pkg(1).id, 'open'], [pkg(2).id, 'allowed'], [pkg(9).id, 'open']]);
    // The lock file is removed and the manifest stays: the same finding about the file.
    const removed = mergePackages(unread, checked(broken('package-lock.json')));
    expect(states(removed)).toEqual(states(unread));
    const readable = mergePackages(removed, checked());
    expect(states(readable)).toEqual([[pkg(1).id, 'gone'], [pkg(2).id, 'allowed'], [pkg(9).id, 'gone']]);
  });
  it('another file that cannot be read keeps nothing open', () => {
    const r = mergePackages(mergePackages(undefined, checked(pkg(1))), checked(broken('web/yarn.lock')));
    expect(states(r)[0]).toEqual([pkg(1).id, 'gone']);
  });
  it('with no lock file left to read the open ones stay open; unchanged clears them', () => {
    const none: PackageScan = { ok: true, state: 'no-lock-file', of: of('c'), files: 0, existing: 0, findings: [] };
    const r = mergePackages(mergePackages(undefined, checked(pkg(1), pkg(2, { level: 'warn' }))), none);
    expect(states(r)).toEqual([[pkg(1).id, 'open']]);
    expect(states(mergePackages(r, back))).toEqual([[pkg(1).id, 'gone']]);
  });
  it('keeps at most 150, the serious and open first, and counts the others', () => {
    const many = Array.from({ length: 160 }, (_, i) => pkg(i, { level: i < 20 ? 'warn' : 'stop' }));
    const r = mergePackages(undefined, checked(...many));
    expect([r.found.length, r.more, r.moreSerious]).toEqual([150, 10, undefined]);
    expect(r.found.filter((f) => f.level === 'warn')).toHaveLength(10);
    const serious = mergePackages(undefined, checked(...Array.from({ length: 151 }, (_, i) => pkg(i))));
    expect([serious.more, serious.moreSerious]).toEqual([1, 1]);
    expect(mergePackages(serious, down).moreSerious).toBe(1);
    expect(scanFact(withPackages(serious), { modes: both, covered: true })?.state).toBe('person');
  });
  it('cuts long texts, and both full parts with an allow on each stay readable under the limit', () => {
    const long = 'x'.repeat(5000);
    const part = (text: string): PackagesPart => mergePackages(undefined, checked(...Array.from({ length: 200 }, (_, i) =>
      pkg(i, { ecosystem: text, name: text, version: text, file: text, problem: text, title: text, fixed: [text, text, text, text, text, text] }))));
    expect(part(long).found[0]!.fixed).toHaveLength(5);
    const full = (part: PackagesPart): PackagesPart => part.found.reduce((acc, f) => allow(acc, f.id), part);
    // Long texts fill the byte limits; short ones fill the counts, where the reasons weigh most.
    for (const text of [long, 'a']) {
      const k = keys(...Array.from({ length: 600 }, (_, i) => key(i, { file: text, title: text, kind: text })));
      const r: ScanRecord = { ...k, keys: k.keys.map((x) => ({ ...x, state: 'allowed' as const, allowed })), packages: full(part(text)) };
      const written = recordText(r);
      expect(Buffer.byteLength(written), text.slice(0, 1)).toBeLessThan(SCAN_RECORD_MAX);
      expect(parseScanRecord(written)).toEqual(r);
    }
  });
});

describe('the record with packages', () => {
  const r = withPackages(allow(mergePackages(undefined, checked(pkg(1), pkg(2, { severity: null, first: true }))), pkg(1).id));
  it('reads what recordText wrote, and a record of part 1', () => {
    expect(parseScanRecord(recordText(r))).toEqual(r);
    expect(parseScanRecord(recordText(keys()))).toEqual(keys());
    expect(parseScanRecord(recordText({ ...r, keysOff: true }))?.keysOff).toBe(true);
  });
  it('refuses a part that does not fit', () => {
    const p = r.packages!;
    const f = p.found[1]!;
    for (const bad of [
      { ...p, state: 'same' }, { ...p, extra: 1 }, { ...p, found: [{ ...f, id: 'leak-111111' }] }, { ...p, found: [{ ...f, state: 'closed' }] },
      { ...p, found: [{ ...f, state: 'allowed' }] }, { ...p, found: [{ ...f, allowed }] }, { ...p, found: Array.from({ length: 151 }, () => f) },
    ]) expect(parseScanRecord(JSON.stringify({ ...r, packages: bad })), JSON.stringify(bad).slice(0, 80)).toBeNull();
  });
  it('a key scan carries the packages, and drops keysOff', () => {
    const next = mergeScan({ ...r, keysOff: true }, { ok: true, commits: 1, findings: [] }, { base: sha('a'), tip: sha('c') });
    expect(next.packages).toEqual(r.packages);
    expect(next.keysOff).toBeUndefined();
    expect(mergeScan(r, { ok: false, detail: 'x' }, { base: sha('a'), tip: sha('c') }).packages).toEqual(r.packages);
  });
});

describe('scanFact with both parts', () => {
  const openKey = keys(key(1));
  const part = mergePackages(undefined, checked(pkg(1)));
  const dirty = withPackages(part, openKey);
  const modes = ['stop', 'warn', 'off'] as const;
  it.each(modes.flatMap((secrets) => modes.map((packages) => [secrets, packages] as const)))('secrets %s, packages %s: each part counts in stop mode only', (secrets, packages) => {
    const m = { secrets, packages };
    const held = secrets === 'stop' || packages === 'stop';
    expect(scanFact(dirty, { modes: m, covered: true })).toEqual(held ? { state: 'fix', rounds: 0 } : undefined);
    expect(scanFact(null, { modes: m, covered: true })?.state).toBe(held ? 'unscanned' : undefined);
    expect(scanFact(openKey, { modes: m, covered: true })?.state).toBe(!held ? undefined : packages === 'stop' ? 'unscanned' : 'fix');
    expect(scanFact({ ...withPackages(part), keysOff: true }, { modes: m, covered: true })?.state).toBe(!held ? undefined : secrets === 'stop' ? 'unscanned' : 'fix');
    expect(scanHolds(dirty, m)).toBe(held);
  });

  const failed = mergePackages(part, down);
  const noRepair = mergePackages(undefined, checked(pkg(1, { fixed: [] })));
  const unreadable = mergePackages(undefined, checked(pkg(1, { kind: 'unreadable', fixed: [] })));
  const tooMany = { ...part, moreSerious: 1 };
  const clean = mergePackages(undefined, checked());
  const keyFailed = mergeScan(null, { ok: false, detail: 'x' }, { base: sha('a'), tip: sha('b') });
  const gone = mergeScan(openKey, { ok: true, commits: 1, findings: [] }, { base: sha('a'), tip: sha('c') });
  it.each<[string, ScanRecord, boolean, string]>([
    ['unscanned before failed', keyFailed, true, 'unscanned'],
    ['not covered before failed', withPackages(failed), false, 'unscanned'],
    ['failed packages before too many', withPackages(failed, { ...openKey, moreSerious: 1 }), true, 'failed'],
    ['failed keys before a fix', withPackages(part, keyFailed), true, 'failed'],
    ['too many packages before a fix', withPackages(tooMany, openKey), true, 'person'],
    ['too many keys before a fix', withPackages(part, { ...openKey, moreSerious: 1 }), true, 'person'],
    ['a repaired version', withPackages(part), true, 'fix'],
    ['an unreadable file', withPackages(unreadable), true, 'fix'],
    ['no repaired version', withPackages(noRepair), true, 'person'],
    ['a key fix and a package for a person', withPackages(noRepair, openKey), true, 'fix'],
    ['a key for a person and a package fix', withPackages(part, gone), true, 'fix'],
    ['a warning', withPackages(mergePackages(undefined, checked(pkg(1, { level: 'warn' })))), true, 'clean'],
    ['allowed', withPackages(allow(part, pkg(1).id)), true, 'clean'],
    ['gone', withPackages(mergePackages(part, checked())), true, 'clean'],
    ['nothing', withPackages(clean), true, 'clean'],
  ])('%s', (_n, r, covered, state) => expect(scanFact(r, { modes: both, covered })?.state).toBe(state));

  it('both parts share the rounds', () => expect(scanFact({ ...dirty, fixRounds: 2 }, { modes: both, covered: true })).toEqual({ state: 'fix', rounds: 2 }));

  it('a record holds for a failed part or too many, in stop mode only', () => {
    expect(scanHolds(withPackages(failed), both)).toBe(true);
    expect(scanHolds(withPackages(tooMany), both)).toBe(true);
    expect(scanHolds(withPackages(failed), { secrets: 'stop', packages: 'warn' })).toBe(false);
    expect(scanHolds(keyFailed, { secrets: 'warn', packages: 'stop' })).toBe(false);
    expect(scanHolds(withPackages(clean), both)).toBe(false);
  });

  it('presentModes: a part that the record does not have is left out, the other still counts', () => {
    expect(presentModes(openKey, both)).toEqual({ secrets: 'stop', packages: 'off' });
    expect(presentModes({ ...withPackages(part), keysOff: true }, both)).toEqual({ secrets: 'off', packages: 'stop' });
    expect(presentModes(dirty, { secrets: 'warn', packages: 'stop' })).toEqual({ secrets: 'warn', packages: 'stop' });
    expect(presentModes(null, both)).toEqual(both);
  });
});

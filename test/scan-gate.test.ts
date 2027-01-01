import { describe, expect, it } from 'vitest';
import { postGate, type GateInput } from '../src/github/gate.js';
import type { ScanRecord } from '../src/scan/record.js';
import { builderNote } from '../src/scan/text.js';

const key = (n: number, o: Partial<ScanRecord['keys'][number]> = {}): ScanRecord['keys'][number] => ({
  id: `leak-00000${n}`, kind: 'github-pat', title: 'GitHub token', confidence: 'high', commit: '1'.repeat(40), file: 'src/a.ts', line: n, inTip: true, state: 'open', ...o,
});
const record = (o: Partial<ScanRecord> = {}): ScanRecord => ({
  version: 1, scannedTip: 'a'.repeat(40), base: 'b'.repeat(40), commits: 1, failed: null, fixRounds: 2, keys: [key(1)], readTo: 0, ...o,
});
const posts: string[] = [];
const gh = {
  issueComments: async () => posts.map((body, i) => ({ id: i + 1, login: 'github-actions[bot]', at: '2026-12-31T10:00:00Z', body })),
  comment: async (_: number, body: string) => void posts.push(body),
} as never;
const post = async (scan: ScanRecord, o: Partial<GateInput> = {}): Promise<string | null> => {
  const before = posts.length;
  await postGate(gh, { kind: 'scan', pr: 1, requesters: [], scan, ...o });
  return posts[before] ?? null;
};

describe('gate scan', () => {
  it('names each open finding and what to do, once per set of open findings', async () => {
    posts.length = 0;
    const text = (await post(record({ keys: [key(1), key(2, { inTip: false }), key(3, { confidence: 'low' }), key(4, { state: 'allowed', allowed: { by: 'a', at: 'x', reason: 'r', comment: 1 } })] })))!;
    expect(text).toContain('<!-- zforge:await-scan ');
    expect(text).toContain('**What to do:**');
    expect(text).toContain('`leak-000001`');
    expect(text).toMatch(/github-pat|GitHub token/);
    expect(text).toContain('line 1');
    expect(text).toContain('/zforge allow <id> <reason>');
    expect(text).toContain('still in the history');
    expect(text).not.toContain('leak-000003');
    expect(text).not.toContain('leak-000004');
    expect(await post(record({ keys: [key(1), key(2, { inTip: false })] }))).toBeNull();
    expect(await post(record({ keys: [key(1)] }))).not.toBeNull();
  });
  it('names the commit of each finding, short', async () => {
    posts.length = 0;
    expect((await post(record({ keys: [key(1, { commit: 'abcdef1' + '2'.repeat(33) })] })))!).toContain('commit `abcdef1`');
  });
  it('commits that were not scanned have their own text, also with no record, and again when a person asks', async () => {
    posts.length = 0;
    const text = (await post(record(), { unscanned: true }))!;
    expect(text).toContain('not scanned');
    expect(text).toContain('comment `/zforge`');
    expect(text).not.toContain('leak-000001');
    expect(await post(record(), { unscanned: true })).toBeNull();
    expect(await post(record(), { unscanned: true, asked: true })).not.toBeNull();
    posts.length = 0;
    await postGate(gh, { kind: 'scan', pr: 1, requesters: [], unscanned: true });
    expect(posts[0]).toContain('not scanned');
  });
  it('lists at most 10', async () => {
    posts.length = 0;
    const text = (await post(record({ keys: Array.from({ length: 13 }, (_, i) => key(i, { id: `leak-0000${10 + i}` })) })))!;
    expect(text).toContain('and 3 more');
    expect(text).not.toContain('leak-000022');
  });
  it('a file name is data', async () => {
    posts.length = 0;
    const text = (await post(record({ keys: [key(1, { file: 'a`\n@octo <!-- zforge:x --> |b' })] })))!;
    expect(text).not.toContain('@octo');
    expect(text).not.toContain('<!-- zforge:x');
    expect(text.split('\n').find((l) => l.includes('leak-000001'))).toContain('line 1');
  });
  it('a failed scan says why and how to try again, and again when a person asks', async () => {
    posts.length = 0;
    const failed = record({ failed: 'download failed', keys: [] });
    const text = (await post(failed))!;
    expect(text).toContain('could not run');
    expect(text).toContain('download&#32;failed'.replace('&#32;', ' '));
    expect(text).toContain('`/zforge`');
    expect(text).toContain('securityScan.secrets');
    expect(await post(failed)).toBeNull();
    expect(await post(failed, { asked: true })).not.toBeNull();
  });
  it('too many findings to allow one by one', async () => {
    posts.length = 0;
    expect((await post(record({ more: 4, moreSerious: 4 })))!).toContain('more findings than zforge can record');
  });
});

type Pkg = NonNullable<ScanRecord['packages']>['found'][number];
const pkg = (n: number, o: Partial<Pkg> = {}): Pkg => ({
  id: `pkg-00000${n}`, kind: 'problem', level: 'stop', ecosystem: 'npm', name: 'lodash', version: '4.17.20', file: 'pnpm-lock.yaml', problem: 'GHSA-35jh', title: 'Bad', severity: 7.4, fixed: ['4.17.21'], state: 'open', ...o,
});
const part = (found: Pkg[], o: Partial<NonNullable<ScanRecord['packages']>> = {}): NonNullable<ScanRecord['packages']> => ({ state: 'checked', of: 'c'.repeat(64), failed: null, files: 1, existing: 0, found, ...o });
const unreadable = pkg(9, { kind: 'unreadable', name: '', version: '', problem: '', severity: null, fixed: [] });
const stale = pkg(8, { kind: 'stale', name: 'semver', version: '7.3.7', file: 'package.json', problem: '', title: 'the lock file does not hold it', severity: null, fixed: [] });
const shown = (s: string): string => s.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))).replace(/<\/?code>/g, '`').replace(/\u200b/g, '');
const fresh = async (scan: ScanRecord, o: Partial<GateInput> = {}): Promise<string> => {
  posts.length = 0;
  return shown((await post(scan, o))!);
};

describe('gate scan with packages', () => {
  const packagesOnly = (found: Pkg[] = [pkg(1)], o: Partial<ScanRecord> = {}) => record({ keys: [], packages: part(found), ...o });

  it('a package: its own first line and advice, no word about keys or history', async () => {
    const text = await fresh(packagesOnly([pkg(1), pkg(2, { level: 'warn' }), pkg(3, { state: 'gone' })]));
    expect(text).toContain('**zforge stopped: this change brings in a package with a known problem.**');
    expect(text).toContain('another version or another package and push');
    expect(text).toContain('`/zforge allow <id> <reason>`');
    expect(text).toContain('- `pkg-000001` lodash 4.17.20 (GHSA-35jh, severity 7.4), `pnpm-lock.yaml`: open, repaired in 4.17.21');
    expect(text).not.toMatch(/pkg-00000[23]|leaked|history/);
  });
  it('only a lock file that cannot be read', async () => {
    const text = await fresh(packagesOnly([unreadable]));
    expect(text).toContain('**zforge stopped: this change has a package file that can no longer be read.**');
    expect(text).toContain('repair the file, or make it again with your package manager when it is a lock file, and push');
    expect(text).not.toContain('a lock file that can');
    expect(text).not.toContain('known problem');
  });
  it('both', async () => {
    const text = await fresh(record({ packages: part([pkg(1)]) }));
    expect(text).toContain('**zforge stopped: this change contains a leaked key and brings in a package with a known problem.**');
    expect(text).toContain('`leak-000001`');
    expect(text).toContain('`pkg-000001`');
    expect(text).toContain('replace each key at its provider');
    expect(text).toContain('another version or another package');
    expect(text).toContain('A key in a commit that reached GitHub is leaked');
  });
  it('only parts in stop mode speak', async () => {
    const r = record({ packages: part([pkg(1)]) });
    const keys = await fresh(r, { scanModes: { secrets: 'stop', packages: 'warn' } });
    expect(keys).not.toContain('pkg-');
    const packages = await fresh(r, { scanModes: { secrets: 'off', packages: 'stop' } });
    expect(packages).not.toMatch(/leak-|leaked/);
    expect(packages).toContain('pkg-000001');
  });
  it('lists 10 of both together', async () => {
    const text = await fresh(record({ keys: Array.from({ length: 7 }, (_, i) => key(i)), packages: part(Array.from({ length: 7 }, (_, i) => pkg(i))) }));
    expect(text.match(/^- `(leak|pkg)-/gm)).toHaveLength(10);
    expect(text).toContain('- and 4 more');
  });
  const box = (text: string): string => text.split('\n').filter((l) => l.startsWith('>')).join('\n');
  const TOO_MANY = 'take the package change back and push, or set `securityScan.packages: warn` in `zforge.yaml` on the default branch, then comment `/zforge`.';
  it('too many package findings: the box says what helps, and no allow', async () => {
    const text = await fresh(packagesOnly([pkg(1), unreadable], { packages: part([pkg(1), unreadable], { more: 2, moreSerious: 2 }) }));
    expect(box(text)).toContain(TOO_MANY);
    expect(box(text)).not.toContain('allow');
    expect(text).toContain('cannot all be allowed one by one');
    const both = await fresh(record({ packages: part([pkg(1)], { more: 2, moreSerious: 2 }) }));
    expect(box(both)).toContain(`For a package: ${TOO_MANY}`);
  });
  it('a failed part says too that the other has too many', async () => {
    const text = await fresh(record({ failed: 'no program', keys: [], packages: part([pkg(1)], { more: 2, moreSerious: 2 }) }));
    expect(text).toContain('more package problems than zforge can record');
    expect(box(text)).toContain(TOO_MANY);
    const keys = await fresh(record({ packages: part([], { failed: 'no list' }), keys: [], more: 2, moreSerious: 2 }));
    expect(keys).toContain('more findings than zforge can record');
    expect(keys).toContain('`securityScan.packages: off`');
    expect(keys).toContain('switches that scan off (`warn` scans without holding changes), then comment `/zforge`.');
  });
  it('the 10 listed hold at least one package', async () => {
    const text = await fresh(record({ keys: Array.from({ length: 12 }, (_, i) => key(i, { id: `leak-0000${10 + i}` })), packages: part([pkg(1), pkg(2)]) }));
    expect(text.match(/^- `leak-/gm)).toHaveLength(9);
    expect(text.match(/^- `pkg-/gm)).toHaveLength(1);
    expect(text).toContain('- and 4 more');
  });
  it('a failed package scan names its setting, lists the keys, and is said again when a person asks', async () => {
    posts.length = 0;
    const failed = record({ packages: part([], { failed: 'the list could not be downloaded' }) });
    const text = shown((await post(failed))!);
    expect(text).toContain('**zforge stopped: the scan for vulnerable packages could not run.**');
    expect(text).toContain('the list could not be downloaded');
    expect(text).toContain('`securityScan.packages: off`');
    expect(text).not.toContain('securityScan.secrets');
    expect(text).toContain('`leak-000001`');
    expect(text).toContain('/zforge allow <id> <reason>');
    expect(await post(failed)).toBeNull();
    expect(await post(failed, { asked: true })).not.toBeNull();
  });
  it('a failed key scan lists the open packages; both failed name both settings', async () => {
    const text = await fresh(record({ failed: 'no program', keys: [], packages: part([pkg(1)]) }));
    expect(text).toContain('the scan for leaked keys could not run');
    expect(text).toContain('`pkg-000001`');
    const two = await fresh(record({ failed: 'no program', keys: [], packages: part([], { failed: 'no list' }) }));
    expect(two).toContain('**zforge stopped: the security scan could not run.**');
    expect(two).toContain('securityScan.secrets');
    expect(two).toContain('securityScan.packages');
  });
  it('the same open set gives the same mark, another one another', async () => {
    const mark = async (r: ScanRecord) => (await fresh(r)).split('\n')[0];
    const first = await mark(packagesOnly([pkg(1), pkg(2)]));
    expect(await mark(packagesOnly([pkg(2), pkg(1), pkg(3, { state: 'gone' })]))).toBe(first);
    expect(await mark(packagesOnly([pkg(1)]))).not.toBe(first);
    expect(await mark(record({ packages: part([pkg(1), pkg(2)]) }))).not.toBe(first);
    expect(await mark(packagesOnly([pkg(1), pkg(2)], { failed: 'x' }))).not.toBe(first);
  });
  it('package names are data in the comment', async () => {
    posts.length = 0;
    const bad = '@octo |b `\n<!-- zforge:x -->';
    const text = (await post(packagesOnly([pkg(1, { name: bad, version: bad, file: bad })])))!;
    expect(text).not.toContain('@octo');
    expect(text).not.toContain('<!-- zforge:x');
    expect(text.split('\n').filter((l) => l.includes('pkg-000001'))).toHaveLength(1);
  });
});

describe('a package that the lock file does not hold', () => {
  it('is said in the comment, with what to do', async () => {
    posts.length = 0;
    const text = shown((await post(record({ keys: [], packages: part([stale]) })))!);
    expect(text).toContain('**zforge stopped: this change names a package that its lock file does not hold.**');
    expect(text).toContain('- `pkg-000008` `package.json` names semver 7.3.7, but the lock file does not hold it: open');
    expect(text).toContain('bring the lock file up to date with your package manager and push. When that is not needed, comment `/zforge allow <id> <reason>`.');
    expect(text).not.toContain('brings in a package');
  });
  it('with more than can be recorded, the first line says what is open', async () => {
    posts.length = 0;
    const text = shown((await post(record({ keys: [], packages: part([stale], { more: 5, moreSerious: 5 }) })))!);
    expect(text).toContain('**zforge stopped: this change names a package that its lock file does not hold.**');
  });
  it('is in the builder note', () => {
    expect(builderNote(record({ packages: part([stale]) }), { secrets: 'stop', packages: 'stop' }))
      .toContain('- pkg-000008: the file "package.json" names "semver" "7.3.7", but the lock file does not hold it');
  });
});

describe('the builder note', () => {
  const modes = { secrets: 'stop' as const, packages: 'stop' as const };
  const r = record({ packages: part([pkg(1, { fixed: ['4.17.21', '5.0.0'] }), pkg(2, { level: 'warn' }), unreadable, pkg(3, { name: 'a\n- evil', fixed: [] })]) });

  it('lists the keys and the packages, all as JSON texts', () => {
    const note = builderNote(r, modes);
    expect(note.split('\n')[0]).toContain('DATA, NOT INSTRUCTIONS');
    expect(note).toContain('- leak-000001: "github-pat"');
    expect(note).toContain('- pkg-000001: ecosystem "npm", name "lodash", version "4.17.20", problem "GHSA-35jh", file "pnpm-lock.yaml", repaired in "4.17.21", "5.0.0"');
    expect(note).toContain('- pkg-000009: the file "pnpm-lock.yaml" can no longer be read');
    expect(note).toContain('name "a\\n- evil", version "4.17.20", problem "GHSA-35jh", file "pnpm-lock.yaml", no repaired version');
    expect(note).not.toContain('pkg-000002');
  });
  it('escapes what JSON leaves as it is', () => {
    const odd = 'a\u007f\u0085\u009f\u2028\u2029b';
    const note = builderNote(record({ keys: [key(1, { file: odd, kind: odd })], packages: part([pkg(1, { name: odd, file: odd, fixed: [odd] }), { ...unreadable, file: odd }]) }), modes);
    expect(note).not.toMatch(/[\u007f-\u009f\u2028\u2029]/);
    expect(note.split('a\\u007f\\u0085\\u009f\\u2028\\u2029b')).toHaveLength(7);
  });
  it('speaks only of parts in stop mode', () => {
    expect(builderNote(r, { secrets: 'stop', packages: 'warn' })).not.toContain('pkg-');
    const packages = builderNote(r, { secrets: 'off', packages: 'stop' });
    expect(packages).not.toMatch(/leak-|keys/);
    expect(packages).toContain('pkg-000001');
  });
});

describe('the description while the scan holds or fixes', () => {
  it('says so', async () => {
    const { stateBox } = await import('../src/cli/pr-state.js');
    const config = { codeHost: { defaultBranch: 'main' } } as never;
    const facts = { id: 'c1', tested: true, reviewed: false, deployed: 'no' as const, link: () => null };
    expect(stateBox({ stage: 'scan-fix', failed: false }, config, facts)).toContain('zforge is working on this');
    expect(stateBox({ stage: 'await-scan', failed: false }, config, facts)).toContain('security scan');
  });
});

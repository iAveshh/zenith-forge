import { describe, expect, it } from 'vitest';
import { postGate, type GateInput } from '../src/github/gate.js';
import type { ScanRecord } from '../src/scan/record.js';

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

describe('the description while the scan holds or fixes', () => {
  it('says so', async () => {
    const { stateBox } = await import('../src/cli/pr-state.js');
    const config = { codeHost: { defaultBranch: 'main' } } as never;
    const facts = { id: 'c1', tested: true, reviewed: false, deployed: 'no' as const, link: () => null };
    expect(stateBox({ stage: 'scan-fix', failed: false }, config, facts)).toContain('zforge is working on this');
    expect(stateBox({ stage: 'await-scan', failed: false }, config, facts)).toContain('security scan');
  });
});

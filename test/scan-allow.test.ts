import { describe, expect, it } from 'vitest';
import {
  classifyComment, COMMANDS_HELP, parseCommand, pendingCommand, readAllows, runKind, saidInWindow, strictPerson, type CommandClient,
} from '../src/github/command.js';
import type { IssueComment } from '../src/github/client.js';
import type { RunFacts } from '../src/gates/gates.js';
import type { ScanRecord } from '../src/scan/record.js';

const at = '2026-12-31T10:00:00Z';
const ic = (id: number, login: string, body: string, more: Partial<IssueComment> = {}): IssueComment => ({ id, login, body, at, updatedAt: at, ...more });
const ID1 = 'leak-111111';
const ID2 = 'leak-222222';
const key = (id: string, more: Partial<ScanRecord['keys'][number]> = {}): ScanRecord['keys'][number] => ({
  id, kind: 'github-pat', title: 'GitHub token', confidence: 'high', commit: '1'.repeat(40), file: 'a.ts', line: 1, inTip: true, state: 'open', ...more,
});
const record = (more: Partial<ScanRecord> = {}): ScanRecord => ({
  version: 1, scannedTip: 'b'.repeat(40), base: 'a'.repeat(40), commits: 1, failed: null, fixRounds: 0, readTo: 0, keys: [key(ID1), key(ID2)], ...more,
});
const roles: Record<string, string> = { alice: 'write', bob: 'admin', tri: 'triage' };
const isPerson = async (l: string): Promise<boolean> => roles[l] === 'write' || roles[l] === 'admin';

describe('/zforge allow: the parser', () => {
  it('takes the id and the reason from the first line', () => {
    expect(parseCommand(`/zforge allow ${ID1} test data\nmore`)).toEqual({ kind: 'allow', text: `${ID1} test data` });
    expect(parseCommand('/zforge allow')).toEqual({ kind: 'allow', text: '' });
    expect(parseCommand('/zforge Allow x y')?.kind).toBe('unknown');
  });
  it('reads a no-break space after a command word as a space', () => {
    expect(parseCommand(`/zforge allow\u00a0${ID1}\u00a0test`)).toEqual({ kind: 'allow', text: `${ID1} test` });
    expect(parseCommand('/zforge\u00a0fix\u00a0it')).toEqual({ kind: 'fix', text: 'it' });
    expect(parseCommand('/zforge merge\u00a0off\u00a0')?.kind).toBe('merge-off');
  });
  it('has a row in the help', () => expect(COMMANDS_HELP).toContain('| `/zforge allow <id> <reason>` |'));
  it('starts a run for a person with write access, and for nobody else', async () => {
    const gh = { issueComments: async () => [], permission: async (l: string) => roles[l] ?? null, comment: async () => {} };
    const c = { pr: 7, id: 1, body: `/zforge allow ${ID1} x` };
    expect(await classifyComment(gh, { ...c, login: 'alice', bot: false })).toBe('allow');
    expect(await classifyComment(gh, { ...c, login: 'tri', bot: false })).toBe('denied');
    expect(await classifyComment(gh, { ...c, login: 'alice', bot: true })).toBe('denied');
  });
  it('on a closed pull request is answered once', async () => {
    const posted: string[] = [];
    const gh = {
      prOpen: async () => false, issueComment: async () => ({ id: 3, login: 'alice', body: `/zforge allow ${ID1} x`, bot: false }),
      issueComments: async () => [], listReviewComments: async () => [], permission: async (l: string) => roles[l] ?? null, comment: async (_: number, b: string) => void posted.push(b),
    };
    expect(await runKind(gh, { pr: 7, event: 'issue_comment', comment: () => 3, line: () => true, deploy: false })).toBe('closed');
    expect(posted).toHaveLength(1);
  });
});

describe('readAllows', () => {
  it('two people in one read, in the order of the ids, and the other stays open after a second read', async () => {
    const out = await readAllows([ic(12, 'bob', `/zforge allow ${ID2} not  a\tkey `), ic(11, 'alice', `/zforge allow ${ID1} replaced`)], isPerson, record());
    expect(out.answers).toEqual([]);
    expect(out.record.readTo).toBe(12);
    expect(out.record.keys.map((k) => [k.id, k.state, k.allowed?.by, k.allowed?.reason, k.allowed?.comment])).toEqual([
      [ID1, 'allowed', 'alice', 'replaced', 11], [ID2, 'allowed', 'bob', 'not a key', 12],
    ]);
    expect((await readAllows([ic(11, 'alice', `/zforge allow ${ID1} other`)], isPerson, out.record)).record).toEqual(out.record);
  });
  it('allows a key that is still in the file and a low one', async () => {
    const r = record({ keys: [key(ID1, { confidence: 'low' }), key(ID2)] });
    const out = await readAllows([ic(1, 'alice', `/zforge allow ${ID1} harmless`), ic(2, 'alice', `/zforge allow ${ID2} false alarm`)], isPerson, r);
    expect(out.record.keys.map((k) => k.state)).toEqual(['allowed', 'allowed']);
  });
  it('leaves what was given unchanged', async () => {
    const r = record();
    await readAllows([ic(1, 'alice', `/zforge allow ${ID1} x`)], isPerson, r);
    expect(r).toEqual(record());
  });
  it.each([
    ['an unknown id', ic(5, 'alice', '/zforge allow leak-999999 x'), 'no finding with this id'],
    ['no id', ic(5, 'alice', '/zforge allow'), 'needs an id and a reason: `/zforge allow <id> <reason>`'],
    ['no reason', ic(5, 'alice', `/zforge allow ${ID1}`), 'needs a reason'],
    ['a reason of only control characters', ic(5, 'alice', `/zforge allow ${ID1} \u0007\u001b`), 'needs a reason'],
    ['a too long reason', ic(5, 'alice', `/zforge allow ${ID1} ${'x'.repeat(301)}`), '300 characters'],
    ['an edited comment', ic(5, 'alice', `/zforge allow ${ID1} x`, { updatedAt: '2026-12-31T10:00:01Z' }), 'was edited'],
  ])('%s does not count and is answered once', async (_n, c, why) => {
    const out = await readAllows([c], isPerson, record());
    expect(out.record.keys.every((k) => k.state === 'open')).toBe(true);
    expect(out.record.readTo).toBe(5);
    expect(out.answers).toHaveLength(1);
    expect(out.answers[0]!.comment).toBe(5);
    expect(out.answers[0]!.text).toMatch(/^<!-- zforge:command-answered 5 -->\n\*\*`\/zforge allow` of @alice was not run:\*\* /);
    expect(out.answers[0]!.text).toContain(why);
    expect(out.answers[0]!.text).not.toContain('999999');
  });
  const fake = 'gh' + 'p_' + 'a1B2'.repeat(9);
  it.each([
    ['a token', `old ${fake} gone`],
    ['a token split by a zero-width space', `old ${fake.slice(0, 8)}\u200b${fake.slice(8)} gone`],
    ['a token split by a control character', `old ${fake.slice(0, 8)}\u0001${fake.slice(8)} gone`],
    ['a key of no known shape', `old ${'Zq7' + 'mR2x'.repeat(6)} gone`],
    ['a long key of one case', `old ${'9f3a'.repeat(10)} gone`],
  ])('keeps %s out of the record', async (_n, reason) => {
    const out = await readAllows([ic(5, 'alice', `/zforge allow ${ID1} ${reason}`)], isPerson, record());
    expect(out.record.keys[0]!.allowed?.reason).toBe('old [REDACTED] gone');
  });
  it('keeps a secret value it is given out of the record, and ordinary words and links in it', async () => {
    const word = 'hunter2hunter';
    const out = await readAllows([ic(5, 'alice', `/zforge allow ${ID1} was ${word}`)], isPerson, record(), [word]);
    expect(out.record.keys[0]!.allowed?.reason).toBe('was [REDACTED]');
    const text = 'test data, see https://github.com/o/r/pull/12 and docs/security-scanners-and-their-settings.md';
    const plain = await readAllows([ic(5, 'alice', `/zforge allow ${ID1} ${text}`)], isPerson, record());
    expect(plain.record.keys[0]!.allowed?.reason).toBe(text);
  });
  it('a reason of only invisible characters is no reason', async () => {
    const out = await readAllows([ic(5, 'alice', `/zforge allow ${ID1} \u200b\u2063`)], isPerson, record());
    expect(out.answers[0]!.text).toContain('needs a reason');
  });
  it('a reason of 300 characters counts', async () => {
    const out = await readAllows([ic(5, 'alice', `/zforge allow ${ID1} ${'x'.repeat(300)}`)], isPerson, record());
    expect(out.record.keys[0]!.state).toBe('allowed');
  });
  it('an id that is already allowed is answered, and so is an unknown one with nothing open', async () => {
    const done = (await readAllows([ic(1, 'alice', `/zforge allow ${ID1} x`), ic(2, 'alice', `/zforge allow ${ID2} y`)], isPerson, record())).record;
    const again = await readAllows([ic(3, 'bob', `/zforge allow ${ID1} z`), ic(4, 'bob', '/zforge allow leak-999999 z')], isPerson, done);
    expect(again.answers.map((a) => a.comment)).toEqual([3, 4]);
    expect(again.answers[0]!.text).toContain('already allowed');
    expect(again.record.keys[0]!.allowed?.by).toBe('alice');
  });
  it('a person without write access and a bot get no answer and allow nothing', async () => {
    const out = await readAllows([ic(1, 'tri', `/zforge allow ${ID1} x`), ic(2, 'alice', `/zforge allow ${ID1} x`, { bot: true }), ic(3, 'github-actions[bot]', `/zforge allow ${ID1} x`)], isPerson, record());
    expect(out.answers).toEqual([]);
    expect(out.record.keys.every((k) => k.state === 'open')).toBe(true);
    expect(out.record.readTo).toBe(1);
  });
  it('comments up to readTo are not read again, and other comments leave readTo alone', async () => {
    const out = await readAllows([ic(4, 'alice', `/zforge allow ${ID1} x`), ic(9, 'alice', '/zforge fix'), ic(10, 'alice', 'hello')], isPerson, record({ readTo: 4 }));
    expect(out.record).toEqual(record({ readTo: 4 }));
    expect(out.answers).toEqual([]);
  });
  it('a failed permission lookup stops there and leaves readTo', async () => {
    const strict = strictPerson(async (l) => {
      if (l === 'bob') throw new Error('no answer');
      return roles[l] ?? null;
    });
    const out = await readAllows([ic(1, 'alice', `/zforge allow ${ID1} x`), ic(2, 'bob', `/zforge allow ${ID2} y`), ic(3, 'alice', `/zforge allow ${ID2} z`)], strict, record());
    expect(out.failed).toBe(true);
    expect(out.record.readTo).toBe(1);
    expect(out.record.keys.map((k) => k.state)).toEqual(['allowed', 'open']);
  });
});

describe('an allow is no pending command', () => {
  it('a waiting /zforge fix stays pending next to it', async () => {
    const posted: string[] = [];
    const gh: CommandClient = {
      issueComments: async (n) => (n === 7 ? [ic(1, 'alice', '/zforge fix the null check'), ic(2, 'alice', `/zforge allow ${ID1} x`)] : []),
      permission: async (l) => roles[l] ?? null, comment: async (_p, b) => void posted.push(b),
      listReviewComments: async () => [], listReviewThreads: async () => [], reviewBodies: async () => [], replyToReviewComment: async () => 1,
    };
    const facts: RunFacts = { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false };
    const r = await pendingCommand(gh, { pr: 7, issue: 1, changeId: 'issue-1', stage: 'await-scan', facts, log: '', who: {} });
    expect(r.line).toBe('fix 1');
  });
});

describe('an allow says nothing to the agent', () => {
  it('its reason is no words of a person for the spec approval', async () => {
    const window = { since: '2026-12-31T09:00:00Z', until: '2026-12-31T11:00:00Z' };
    const said = (body: string) => saidInWindow({ comments: [ic(1, 'alice', body)], reviewComments: [] }, window, async (l) => roles[l] ?? null);
    expect(await said(`/zforge allow ${ID1} test data`)).toBe(false);
    expect(await said('/zforge allowed to say this')).toBe(true);
  });
});

describe('readAllows and packages', () => {
  const pkg = (id: string, more: object = {}) => ({
    id, kind: 'problem', level: 'stop', ecosystem: 'npm', name: 'a', version: '1', file: 'package-lock.json', problem: 'GHSA-x', title: 't', severity: 9, fixed: [], state: 'open', ...more,
  });
  const packages = (...found: object[]) => ({ state: 'checked', of: 'f'.repeat(64), failed: null, files: 1, existing: 0, found }) as NonNullable<ScanRecord['packages']>;
  const OPEN = 'pkg-111111';
  const GONE = 'pkg-222222';
  const WARN = 'pkg-333333';
  const r = record({ packages: packages(pkg(OPEN), pkg(GONE, { state: 'gone' }), pkg(WARN, { level: 'warn' })) });

  it('allows a package finding, and leaves what was given unchanged', async () => {
    const out = await readAllows([ic(1, 'alice', `/zforge allow ${OPEN} not used here`)], isPerson, r);
    expect(out.answers).toEqual([]);
    expect(out.record.packages!.found[0]).toMatchObject({ state: 'allowed', allowed: { by: 'alice', reason: 'not used here', comment: 1 } });
    expect(out.record.keys).toEqual(r.keys);
    expect(r.packages!.found[0]!.state).toBe('open');
  });
  it.each([GONE, WARN])('%s does not hold the change, so it is not allowed', async (id) => {
    const out = await readAllows([ic(1, 'alice', `/zforge allow ${id} x`)], isPerson, r);
    expect(out.record.packages).toEqual(r.packages);
    expect(out.answers[0]!.text).toContain('this finding does not hold the change.');
  });
  it('an unknown package id is answered as an unknown id', async () => {
    const out = await readAllows([ic(1, 'alice', '/zforge allow pkg-999999 x')], isPerson, r);
    expect(out.answers[0]!.text).toContain('no finding with this id');
  });
});

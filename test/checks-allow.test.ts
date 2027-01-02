import { describe, expect, it } from 'vitest';
import { readCheckAllows } from '../src/checks/allow.js';
import { checksFact, isOpen, mergePart, type CheckPart, type ChecksRecord } from '../src/checks/record.js';
import type { IssueComment } from '../src/github/client.js';
import { readAllows, runKind } from '../src/github/command.js';
import type { ScanRecord } from '../src/scan/record.js';

const at = '2027-01-02T10:00:00Z';
const ic = (id: number, login: string, body: string, more: Partial<IssueComment> = {}): IssueComment => ({ id, login, body, at, updatedAt: at, ...more });
const roles: Record<string, string> = { alice: 'write', bob: 'admin', tri: 'triage' };
const isPerson = async (l: string): Promise<boolean> => roles[l] === 'write' || roles[l] === 'admin';

const problem = (message: string): CheckPart['new'][number] => ({ file: 'src/a.ts', line: 3, level: 'error', message, rule: null });
const found = (kind: 'lint' | 'types', ...messages: string[]): CheckPart =>
  mergePart(undefined, kind, `npm run ${kind}`, 1, { state: 'compared', new: messages.map(problem), old: 0 }, 'sig');
const record = (o: Partial<ChecksRecord> = {}): ChecksRecord => ({
  version: 1, codeSig: 'sig', tip: 'a'.repeat(40), base: 'b'.repeat(40), fixRounds: 2, restarts: 0, readTo: 0,
  parts: { lint: found('lint', 'one'), types: found('types', 'two') }, bases: {}, switched: { comments: [], more: 0, rules: [] }, ...o,
});
const LINT = found('lint', 'one').id!;
const TYPES = found('types', 'two').id!;
const allow = (id: number, login: string, what: string, more: Partial<IssueComment> = {}): IssueComment => ic(id, login, `/zforge allow ${what}`, more);
const fact = (r: ChecksRecord): string => checksFact(r, { commands: { lint: 'npm run lint', types: 'npm run types' }, codeSig: 'sig' })!.state;

describe('readCheckAllows', () => {
  it('keeps who allowed which list with all its keys', async () => {
    const out = await readCheckAllows([allow(12, 'bob', `${TYPES} fine  as\tit is`), allow(11, 'alice', `${LINT} generated`)], isPerson, record(), []);
    expect(out.answers).toEqual([]);
    expect(out.failed).toBe(false);
    expect(out.record.readTo).toBe(12);
    const keys = record().parts.lint!;
    expect(out.record.parts.lint!.allowed).toEqual({ by: 'alice', at, reason: 'generated', comment: 11, id: LINT, keys: expect.any(Object) });
    expect(Object.values(out.record.parts.lint!.allowed!.keys)).toEqual([1]);
    expect(out.record.parts.lint!.id).toBe(keys.id);
    expect(out.record.parts.types!.allowed!.reason).toBe('fine as it is');
    expect(fact(out.record)).toBe('clean');
  });
  it('allows a check that gave no result', async () => {
    const part = mergePart(undefined, 'lint', 'npm run lint', 127, { state: 'none', new: [], old: null, why: 'gone' }, 'sig');
    const out = await readCheckAllows([allow(1, 'alice', `${part.id} known`)], isPerson, record({ parts: { lint: part, types: found('types') } }), []);
    expect(fact(out.record)).toBe('clean');
  });
  it('an allow of a missing result keeps the list allowed before', async () => {
    const first = await readCheckAllows([allow(1, 'alice', `${LINT} x`)], isPerson, record(), []);
    const gone = mergePart(first.record.parts.lint, 'lint', 'npm run lint', 127, { state: 'none', new: [], old: null, why: 'gone' }, 'sig');
    const second = await readCheckAllows([allow(2, 'alice', `${gone.id} y`)], isPerson, { ...first.record, parts: { lint: gone } }, []);
    expect(second.record.parts.lint!.allowed!.id).toBe(gone.id);
    const back = mergePart(second.record.parts.lint, 'lint', 'npm run lint', 1, { state: 'compared', new: [problem('one')], old: 0 }, 'sig');
    expect(isOpen(back)).toBe(false);
  });
  it('leaves what was given unchanged and does not read a comment twice', async () => {
    const r = record();
    const first = await readCheckAllows([allow(5, 'alice', `${LINT} x`)], isPerson, r, []);
    expect(r).toEqual(record());
    expect((await readCheckAllows([allow(5, 'alice', `${LINT} other`)], isPerson, first.record, [])).record).toEqual(first.record);
  });
  it('says nothing to somebody without write access, and nothing at all about a bot', async () => {
    const out = await readCheckAllows([allow(1, 'tri', `${LINT} x`), allow(2, 'alice', `${LINT} x`, { bot: true })], isPerson, record(), []);
    expect(out).toMatchObject({ answers: [], record: { readTo: 1 } });
    expect(out.record.parts.lint!.allowed).toBeUndefined();
  });
  it('stops when a permission cannot be looked up', async () => {
    const out = await readCheckAllows([allow(1, 'alice', `${LINT} x`)], async () => Promise.reject(new Error('down')), record(), []);
    expect(out.failed).toBe(true);
    expect(out.record.readTo).toBe(0);
  });
  it('scrubs the reason', async () => {
    const out = await readCheckAllows([allow(1, 'alice', `${LINT} see hunter2secret`)], isPerson, record(), ['hunter2secret']);
    expect(out.record.parts.lint!.allowed!.reason).not.toContain('hunter2secret');
  });
  it.each([
    ['an id of an older list', allow(5, 'alice', 'lint-000000000000 x'), 'the list has changed since; the comment of zforge has the new id'],
    ['an unknown id', allow(5, 'alice', 'lint-nope x'), 'there is no finding with this id'],
    ['no reason', allow(5, 'alice', LINT), 'needs a reason'],
    ['a too long reason', allow(5, 'alice', `${LINT} ${'x'.repeat(301)}`), '300 characters'],
    ['an edited comment', allow(5, 'alice', `${LINT} x`, { updatedAt: '2027-01-02T10:00:01Z' }), 'was edited'],
  ])('%s does not count and is answered once', async (_n, c, why) => {
    const out = await readCheckAllows([c], isPerson, record(), []);
    expect(out.answers).toHaveLength(1);
    expect(out.answers[0]!.text).toContain('<!-- zforge:command-answered 5 -->');
    expect(out.answers[0]!.text).toContain('`/zforge allow` of @alice was not run');
    expect(out.answers[0]!.text).toContain(why);
    expect(out.record.parts).toEqual(record().parts);
    expect(out.record.readTo).toBe(5);
  });
  it('an id of a check that finds nothing now is of an older list', async () => {
    const out = await readCheckAllows([allow(5, 'alice', `${LINT} x`)], isPerson, record({ parts: { lint: found('lint') } }), []);
    expect(out.answers[0]!.text).toContain('the list has changed since');
  });
  it('a list allowed already is said so', async () => {
    const first = await readCheckAllows([allow(5, 'alice', `${LINT} x`)], isPerson, record(), []);
    const out = await readCheckAllows([allow(6, 'bob', `${LINT} y`)], isPerson, first.record, []);
    expect(out.answers[0]!.text).toContain('already allowed');
    expect(out.record.parts.lint!.allowed!.comment).toBe(5);
  });
});

describe('the two readers', () => {
  const scan: ScanRecord = {
    version: 1, scannedTip: 'b'.repeat(40), base: 'a'.repeat(40), commits: 1, failed: null, fixRounds: 0, readTo: 0,
    keys: [{ id: 'leak-111111', kind: 'k', title: 't', confidence: 'high', commit: '1'.repeat(40), file: 'a', line: 1, inTip: true, state: 'open' }],
  };
  const comments = [allow(1, 'alice', `${LINT} a`), allow(2, 'alice', 'lint-zzz b'), allow(3, 'alice', 'types-000000000000 c'), allow(4, 'alice', 'leak-111111 d'), allow(5, 'alice', 'leak-999999 e')];

  it('answer each comment once: the scan never a lint or types id, the checks never another', async () => {
    const a = await readAllows(comments, isPerson, scan, []);
    const b = await readCheckAllows(comments, isPerson, record(), []);
    expect(a.answers.map((x) => x.comment)).toEqual([5]);
    expect(b.answers.map((x) => x.comment)).toEqual([2, 3]);
    expect(a.record.keys[0]!.state).toBe('allowed');
    expect(b.record.parts.lint!.allowed!.comment).toBe(1);
  });
});

describe('the run a /zforge allow starts', () => {
  const kind = async (what: string, o: { scanOff?: boolean; checksOff?: boolean }): Promise<{ kind: string; posted: string[] }> => {
    const posted: string[] = [];
    const gh = {
      prOpen: async () => true, issueComment: async () => ({ id: 3, login: 'alice', body: `/zforge allow ${what}`, bot: false }),
      issueComments: async () => [], listReviewComments: async () => [], permission: async (l: string) => roles[l] ?? null, comment: async (_: number, b: string) => void posted.push(b),
    };
    return { kind: await runKind(gh, { pr: 7, event: 'issue_comment', comment: () => 3, line: () => true, deploy: false, scanOff: () => o.scanOff === true, checksOff: () => o.checksOff === true }), posted };
  };

  it('starts for a lint or types id with the scan off', async () => {
    for (const what of [`${LINT} x`, `${TYPES} x`]) expect(await kind(what, { scanOff: true })).toEqual({ kind: 'allow', posted: [] });
  });
  it('is refused for a lint id when no command is set, whatever the scan', async () => {
    for (const scanOff of [true, false]) {
      const out = await kind(`${LINT} x`, { scanOff, checksOff: true });
      expect(out.kind).toBe('scan-off');
      expect(out.posted).toHaveLength(1);
      expect(out.posted[0]).toContain('no lint or type check is set');
    }
  });
  it('another id with the scan off is answered as before while no command is set, and else has no finding', async () => {
    expect((await kind('leak-111111 x', { scanOff: true, checksOff: true })).posted[0]).toContain('the security scan is off');
    const out = await kind('leak-111111 x', { scanOff: true });
    expect(out.kind).toBe('scan-off');
    expect(out.posted[0]).toContain('the security scan is off');
  });
  it('a scan id with the scan on starts a run, with or without a command', async () => {
    for (const checksOff of [true, false]) expect((await kind('leak-111111 x', { checksOff })).kind).toBe('allow');
  });
});

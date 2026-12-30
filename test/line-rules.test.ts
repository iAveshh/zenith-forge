import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bareGit } from '../src/git/branch-update.js';
import type { BranchPush, IssueComment } from '../src/github/client.js';
import { PROTECTED_PATHS } from '../src/install/install.js';
import { requestOf } from '../src/line/request.js';
import { turnScope } from '../src/line/scope.js';
import { nextInLine, parseLine, turnLost, type LineState } from '../src/line/state.js';

const BOT = 'github-actions[bot]';
const at = (s: number): string => new Date(Date.UTC(2026, 11, 24, 10, 0, s)).toISOString().replace('.000Z', 'Z');
const sha = (c: string): string => c.repeat(40);
const say = (id: number, login: string, s: number, body: string, o: Partial<IssueComment> = {}): IssueComment => ({ id, login, at: at(s), updatedAt: at(s), body, ...o });
const push = (actor: string | null, s: number, before: string, after: string): BranchPush => ({ actor, at: at(s), before: sha(before), after: sha(after) });

describe('requestOf', () => {
  /** Newest first, as GitHub lists them. `b` was the tip when the comments at second 10 and later were written. */
  const early = [push(BOT, 5, 'a', 'b'), push(BOT, 1, '0', 'a')];
  const ask = (comments: IssueComment[], after: BranchPush[] = [], o: { tip?: string; sameTree?: (a: string, b: string) => Promise<boolean>; isPerson?: (l: string) => Promise<boolean> } = {}) => {
    const pushes = [...after, ...early];
    return requestOf({ comments, pushes, tip: o.tip ?? pushes[0]!.after, isPerson: o.isPerson ?? (async (l) => l === 'alice' || l === 'bob'), sameTree: o.sameTree ?? (async () => false) });
  };
  const merge = say(10, 'alice', 10, '/zforge merge');

  it('counts for an unedited comment of a person with only bot pushes after it', async () => {
    expect(await ask([merge], [push(BOT, 30, 'c', 'd'), push(BOT, 20, 'b', 'c')])).toEqual({ counts: true, id: 10, login: 'alice', at: at(10), codeAt: sha('b') });
    expect(await ask([merge])).toMatchObject({ counts: true, codeAt: sha('b') });
  });

  it('the newest of merge and merge off decides', async () => {
    expect(await ask([merge, say(11, 'bob', 11, '/zforge merge off')])).toEqual({ counts: false, why: 'off', id: 11 });
    expect(await ask([say(9, 'bob', 9, '/zforge merge off'), merge])).toMatchObject({ counts: true, id: 10 });
    expect(await ask([merge, say(11, 'alice', 11, '/zforge merge')])).toMatchObject({ counts: true, id: 11 });
  });

  it('an edited comment does not count; an edited off still takes the change out', async () => {
    expect(await ask([say(10, 'alice', 10, '/zforge merge', { updatedAt: at(12) })])).toEqual({ counts: false, why: 'edited', id: 10 });
    expect(await ask([merge, say(11, 'alice', 11, '/zforge merge off', { updatedAt: at(12) })])).toMatchObject({ counts: false, why: 'off' });
  });

  it('a bot and a person without write access ask for nothing', async () => {
    for (const c of [say(10, BOT, 10, '/zforge merge'), say(10, 'alice', 10, '/zforge merge', { bot: true }), say(10, 'mallory', 10, '/zforge merge')]) {
      expect(await ask([c])).toEqual({ counts: false, why: 'none' });
    }
    expect(await ask([merge, say(11, 'mallory', 11, '/zforge merge off'), say(12, 'mallory', 12, '/zforge fix')])).toMatchObject({ counts: true, id: 10 });
  });

  it('fix or revise of a person after the merge comment ends it', async () => {
    for (const b of ['/zforge fix the typo', '/zforge revise']) expect(await ask([merge, say(11, 'bob', 11, b)]), b).toEqual({ counts: false, why: 'fix-after', id: 10 });
    expect(await ask([say(9, 'bob', 9, '/zforge fix'), merge])).toMatchObject({ counts: true });
    expect(await ask([say(9, 'bob', 9, '/zforge fix')])).toEqual({ counts: false, why: 'none' });
  });

  it('update renumber after the merge comment ends it, until a new merge; a plain update does not', async () => {
    const renumber = say(11, 'bob', 11, '/zforge update renumber');
    expect(await ask([merge, renumber])).toEqual({ counts: false, why: 'fix-after', id: 10 });
    expect(await ask([merge, renumber, say(12, 'alice', 12, '/zforge merge')])).toMatchObject({ counts: true, id: 12 });
    expect(await ask([say(9, 'bob', 9, '/zforge update renumber'), merge])).toMatchObject({ counts: true, id: 10 });
    expect(await ask([merge, say(11, 'bob', 11, '/zforge update')])).toMatchObject({ counts: true, id: 10 });
    expect(await ask([merge, say(11, 'bob', 11, '/zforge update renumber please')])).toMatchObject({ counts: true, id: 10 });
    expect(await ask([merge, say(11, 'mallory', 11, '/zforge update renumber')])).toMatchObject({ counts: true, id: 10 });
  });

  it('a push of anybody else after the comment ends it, unless it changed no file', async () => {
    const after = [push('carol', 20, 'b', 'c')];
    expect(await ask([merge], after)).toEqual({ counts: false, why: 'pushed-after', id: 10 });
    expect(await ask([merge], [push(BOT, 30, 'c', 'd'), ...after])).toMatchObject({ counts: false, why: 'pushed-after' });
    const seen: string[] = [];
    expect(await ask([merge], after, { sameTree: async (a, b) => (seen.push(a, b), true) })).toMatchObject({ counts: true, codeAt: sha('b') });
    expect(seen).toEqual([sha('b'), sha('c')]);
    expect(await ask([merge], [push(null, 20, 'b', 'c')])).toMatchObject({ counts: false, why: 'pushed-after' });
  });

  it('a comment answered "not finished" is what counts as the last one when the request before it is dead', async () => {
    const run = (comments: IssueComment[], after: BranchPush[]) => requestOf({ comments, pushes: [...after, ...early], tip: after[0]?.after ?? early[0]!.after, isPerson: async () => true, sameTree: async () => false, early: new Set([30]) });
    const again = say(30, 'alice', 30, '/zforge merge');
    expect(await run([merge, again], [push('carol', 20, 'b', 'c')])).toEqual({ counts: false, why: 'early', id: 30 });
    expect(await run([merge, say(11, 'alice', 11, '/zforge fix'), again], [])).toEqual({ counts: false, why: 'early', id: 30 });
    // An older request that still stands goes on counting.
    expect(await run([merge, again], [])).toMatchObject({ counts: true, id: 10 });
  });

  it('what cannot be told does not count', async () => {
    const unreadable = { counts: false, why: 'unreadable', id: 10 };
    expect(await ask([merge], [], { tip: sha('e') })).toEqual(unreadable);
    expect(await ask([merge], [push(BOT, 10, 'b', 'c')])).toEqual(unreadable);
    expect(await requestOf({ comments: [merge], pushes: [], tip: sha('b'), isPerson: async () => true, sameTree: async () => true })).toEqual(unreadable);
    expect(await requestOf({ comments: [merge], pushes: [push(BOT, 20, 'a', 'b')], tip: sha('b'), isPerson: async () => true, sameTree: async () => true })).toEqual(unreadable);
    const fail = async (): Promise<boolean> => { throw new Error('down'); };
    expect(await ask([merge], [], { isPerson: fail })).toEqual({ counts: false, why: 'unreadable' });
    expect(await ask([merge], [push('carol', 20, 'b', 'c')], { sameTree: fail })).toEqual(unreadable);
    expect(await ask([{ login: 'alice', at: at(10), updatedAt: at(10), body: '/zforge merge' }])).toEqual({ counts: false, why: 'unreadable' });
    expect(await ask([merge], [{ actor: BOT, at: 'soon', before: sha('b'), after: sha('c') }])).toEqual(unreadable);
  });
});

describe('the line state', () => {
  const state: LineState = {
    turn: { change: 'issue-1', request: 5, since: '2026-12-24T10:00:00Z', token: 'a'.repeat(32), dispatched: true },
    entries: { 'issue-1': { request: 5, state: 'queued' }, 'ABC-2': { request: 9, state: 'held' } },
  };

  it('reads what it writes; anything else is empty and bad', () => {
    expect(parseLine(null)).toEqual({ state: { turn: null, entries: {} }, bad: false });
    expect(parseLine(JSON.stringify(state))).toEqual({ state, bad: false });
    for (const t of [
      '{', '[]', 'null', '{"turn":null}', '{"turn":null,"entries":{"a":{"request":"1","state":"queued"}}}', '{"turn":null,"entries":{"a":{"request":1,"state":"merged"}}}',
      '{"turn":null,"entries":{"../x":{"request":1,"state":"queued"}}}', '{"turn":{"change":"a b","request":1,"since":"x","token":"t"},"entries":{}}',
    ]) expect(parseLine(t), t).toEqual({ state: { turn: null, entries: {} }, bad: true });
  });

  it('next in line: the oldest queued request, and nobody while there is a turn', () => {
    const entries: LineState['entries'] = { c: { request: 30, state: 'queued' }, a: { request: 10, state: 'held' }, b: { request: 20, state: 'queued' } };
    expect(nextInLine({ turn: null, entries })).toBe('b');
    expect(nextInLine({ turn: state.turn, entries })).toBeNull();
    expect(nextInLine({ turn: null, entries: { a: { request: 1, state: 'held' } } })).toBeNull();
  });

  it('next in line: a change paused by a usage limit comes after the others, the longest paused first', () => {
    const entries: LineState['entries'] = {
      a: { request: 1, state: 'queued', paused: '2026-12-24T11:00:00Z' }, b: { request: 2, state: 'queued', paused: '2026-12-24T10:00:00Z' }, c: { request: 30, state: 'queued' },
    };
    expect(nextInLine({ turn: null, entries })).toBe('c');
    delete entries['c'];
    expect(nextInLine({ turn: null, entries })).toBe('b');
    const file = JSON.stringify({ turn: null, entries });
    expect(parseLine(file)).toEqual({ state: { turn: null, entries }, bad: false });
  });

  it('a turn older than 6 hours is lost, and so is one with a time nobody can read', () => {
    const since = (ms: number): LineState => ({ turn: { ...state.turn!, since: new Date(Date.parse('2026-12-24T10:00:00Z') - ms).toISOString() }, entries: {} });
    const now = new Date('2026-12-24T10:00:00Z');
    expect(turnLost(since(6 * 3600_000 + 1000), now)).toBe(true);
    expect(turnLost(since(5 * 3600_000 + 59 * 60_000), now)).toBe(false);
    expect(turnLost({ turn: { ...state.turn!, since: 'yesterday' }, entries: {} }, now)).toBe(true);
    // A time far ahead would keep the line for ever.
    expect(turnLost(since(-3600_000), now)).toBe(true);
    expect(turnLost({ turn: null, entries: {} }, now)).toBe(false);
  });
});

describe('turnScope: what zforge added during a turn', () => {
  let dir: string;
  let bare: string;
  const env = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' });
  const run = (args: string[]): string => execFileSync('git', args, { cwd: dir, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  function commit(files: Record<string, string>): string {
    for (const [p, t] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), t);
    }
    run(['add', '-A']);
    run(['commit', '-q', '--allow-empty', '-m', 'c']);
    return run(['rev-parse', 'HEAD']);
  }
  const on = (branch: string): void => void run(['switch', '-q', branch]);
  /** Merges main into the change, writing `files` as the result of what conflicted. */
  function mergeMain(files: Record<string, string> = {}): string {
    try {
      run(['merge', '-q', '--no-commit', 'main']);
    } catch {
      /* conflicts: resolved by `files` */
    }
    return commit(files);
  }
  const scope = (codeAt: string, base: string, tip: string) => {
    rmSync(bare, { recursive: true, force: true });
    execFileSync('git', ['clone', '-q', '--bare', dir, bare], { env: env() });
    return turnScope(bareGit(bare), { codeAt, base, tip, changeId: 'issue-1', protectedPaths: PROTECTED_PATHS });
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'line-'));
    bare = `${dir}-fresh.git`;
    run(['init', '-q', '-b', 'main']);
    commit({ 'page.txt': 'one\n', 'other.txt': 'o\n', 'zforge.yaml': 'x: 1\n' });
    run(['switch', '-q', '-c', 'zforge/issue-1']);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bare, { recursive: true, force: true });
  });

  it('a conflicting file that still holds a conflict line neither side has is refused', async () => {
    const codeAt = commit({ 'page.txt': '>>>>>>> an example\nmine\n' });
    on('main');
    const base = commit({ 'page.txt': '>>>>>>> an example\ntheirs\n' });
    on('zforge/issue-1');
    // A marker line that a side already shows is the change's own text.
    const good = mergeMain({ 'page.txt': '>>>>>>> an example\nmine\ntheirs\n' });
    expect(await scope(codeAt, base, good)).toEqual({ ok: true, tree: expect.any(String), from: expect.any(String), solved: ['page.txt'] });
    for (const left of [`<<<<<<< ${codeAt}\nmine\ntheirs\n`, `mine\ntheirs\n>>>>>>> ${base}\n`]) {
      const bad = commit({ 'page.txt': left });
      expect(await scope(codeAt, base, bad), left).toEqual({ ok: false, tree: expect.any(String), from: expect.any(String), solved: expect.any(Array), extra: ['page.txt'], marked: ['page.txt'] });
    }
  });

  it('a clean merge with only evidence of this change on top', async () => {
    const codeAt = commit({ 'mine.txt': 'm\n' });
    on('main');
    const base = commit({ 'theirs.txt': 't\n' });
    on('zforge/issue-1');
    mergeMain();
    const tip = commit({ 'zforge-evidence/issue-1/verify.md': 'ok\n' });
    expect(await scope(codeAt, base, tip)).toEqual({ ok: true, tree: expect.any(String), from: expect.any(String), solved: [] });
    const foreign = commit({ 'zforge-evidence/issue-9/verify.md': 'no\n' });
    expect(await scope(codeAt, base, foreign)).toEqual({ ok: false, tree: expect.any(String), from: expect.any(String), solved: expect.any(Array), extra: ['zforge-evidence/issue-9/verify.md'] });
  });

  it('a solved conflict file is allowed, one more changed file is not', async () => {
    const codeAt = commit({ 'page.txt': 'mine\n' });
    on('main');
    const base = commit({ 'page.txt': 'theirs\n' });
    on('zforge/issue-1');
    const tip = mergeMain({ 'page.txt': 'mine and theirs\n' });
    expect(await scope(codeAt, base, tip)).toEqual({ ok: true, tree: expect.any(String), from: expect.any(String), solved: ['page.txt'] });
    const more = commit({ 'other.txt': 'changed\n' });
    expect(await scope(codeAt, base, more)).toEqual({ ok: false, tree: expect.any(String), from: expect.any(String), solved: expect.any(Array), extra: ['other.txt'] });
  });

  it('a conflict solved against an older default branch, then a newer one merged', async () => {
    const codeAt = commit({ 'page.txt': 'mine\n' });
    on('main');
    commit({ 'page.txt': 'theirs\n' });
    on('zforge/issue-1');
    mergeMain({ 'page.txt': 'mine and theirs\n' });
    on('main');
    const base = commit({ 'later.txt': 'l\n' });
    on('zforge/issue-1');
    const tip = mergeMain();
    expect(await scope(codeAt, base, tip)).toEqual({ ok: true, tree: expect.any(String), from: expect.any(String), solved: ['page.txt'] });
  });

  it('protected paths must be the default branch ones, even when they conflicted', async () => {
    const codeAt = commit({ 'zforge.yaml': 'x: mine\n' });
    on('main');
    const base = commit({ 'zforge.yaml': 'x: theirs\n' });
    on('zforge/issue-1');
    const tip = mergeMain({ 'zforge.yaml': 'x: both\n' });
    expect(await scope(codeAt, base, tip)).toEqual({ ok: false, tree: expect.any(String), from: expect.any(String), solved: expect.any(Array), extra: ['zforge.yaml'], guarded: ['zforge.yaml'] });
  });

  it('rejects when git cannot compare', async () => {
    const codeAt = commit({ 'mine.txt': 'm\n' });
    await expect(scope(codeAt, 'f'.repeat(40), codeAt)).rejects.toThrow();
    await expect(scope('main', codeAt, codeAt)).rejects.toThrow();
  });
});

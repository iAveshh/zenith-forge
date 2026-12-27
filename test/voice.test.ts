// The GitHub client with the App's token (the voice): which token each call has, and what happens when the App's fails.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { GhCliClient, REVOKE_MARKER, type CommandRunner, type ReviewSubmission } from '../src/github/client.js';
import { signed } from '../src/github/signature.js';
import { voiceFromEnv, withoutPostId, type Voice } from '../src/github/voice.js';
import { bodyHash, PostedLog } from '../src/review/post.js';

const BOT_ID = 4242;
const SHA = 'a'.repeat(40);
const DEFAULT_SHA = 'd'.repeat(40);
const ZFORGE = '.github/workflows/zforge.yml';

interface Call { token: 'voice' | 'job'; args: string[]; input?: Record<string, any> }
interface Stored { id: number; user: { id: number; login: string }; body: string; created_at: string; state: string; path: string }
interface World {
  /** What the App's token gets for a write: a status (refused), 'lost' (stored, no answer), 'timeout' (not stored), 'foreign' (no answer, and another account holds a post with the id). */
  voice?: number | 'lost' | 'timeout' | 'foreign';
  /** The workflow files of the branch's tip (name: text; undefined text: cannot be read). */
  workflows?: Record<string, string | undefined>;
  /** The same of the default branch. */
  onDefault?: Record<string, string>;
  listFails?: boolean;
}

function world(w: World = {}) {
  const calls: Call[] = [];
  const stored: Stored[] = [];
  let next = 100;
  const store = (body: string, token: Call['token']): Stored => {
    const c = { id: next++, user: { id: token === 'voice' ? BOT_ID : 41898282, login: token === 'voice' ? 'zforge-acme[bot]' : 'github-actions[bot]' }, body, created_at: '2026-01-01T00:00:00Z', state: 'COMMENTED', path: 'a' };
    stored.push(c);
    return c;
  };
  const ok = (v: unknown): { stdout: string; exitCode: number } => ({ stdout: typeof v === 'string' ? v : JSON.stringify(v), exitCode: 0 });
  const fail = (status: number | string): { stdout: string; exitCode: number } => ({ stdout: JSON.stringify({ message: 'no', status: String(status) }), exitCode: 1 });
  const run = (token: Call['token']): CommandRunner => async (_cmd, args) => {
    const at = args.indexOf('--input');
    const input = at < 0 ? undefined : (JSON.parse(readFileSync(args[at + 1]!, 'utf8')) as Record<string, any>);
    calls.push({ token, args, ...(input === undefined ? {} : { input }) });
    if (args.includes('-X')) {
      if (token === 'voice' && typeof w.voice === 'number') return fail(w.voice);
      if (token === 'voice' && w.voice === 'timeout') return { stdout: '', exitCode: 1 };
      if (args.includes('PATCH')) return ok({ id: 1 });
      const c = store(String(input!['body']), token);
      if (token === 'voice' && w.voice === 'foreign') c.user = { id: 999, login: 'mallory' };
      return token === 'voice' && (w.voice === 'lost' || w.voice === 'foreign') ? { stdout: '', exitCode: 1 } : ok({ id: c.id });
    }
    if (args[0] === 'pr' && args[1] === 'comment') { store(args[args.indexOf('--body') + 1]!, token); return ok(''); }
    if (args[0] === 'pr' && args[1] === 'view') return ok({ headRefOid: SHA });
    const path = args[1]!;
    if (path === 'repos/o/r/commits/HEAD') return ok(DEFAULT_SHA);
    const contents = /^repos\/o\/r\/contents\/([^?]+)(?:\?ref=(.*))?$/.exec(path);
    if (contents !== null) {
      const files: Record<string, string | undefined> = (contents[2] === SHA ? w.workflows : w.onDefault) ?? { 'zforge.yml': 'on: [pull_request_review_comment]\n' };
      if (contents[1] === '.github/workflows') return ok(Object.keys(files).map((name) => ({ name, path: `.github/workflows/${name}`, type: 'file' })));
      const text = files[contents[1]!.slice('.github/workflows/'.length)];
      return text === undefined ? fail(500) : ok(text);
    }
    if (/\/issues\/comments\/\d+$/.test(path)) return ok(stored.find((c) => path.endsWith(`/${c.id}`)) ?? { message: 'Not Found', status: '404' });
    if (w.listFails === true) return fail(500);
    return ok([stored]);
  };
  const voice: Voice = { run: run('voice'), botId: BOT_ID, speaks: () => speaking };
  let speaking = true;
  const client = new GhCliClient(run('job'), 'o/r', voice);
  const writes = (): Call[] => calls.filter((c) => c.args.includes('-X') || (c.args[0] === 'pr' && c.args[1] === 'comment'));
  return { calls, stored, client, voice, run, writes, tokens: () => writes().map((c) => c.token), expire: () => { speaking = false; } };
}

const REVIEW: ReviewSubmission = { commitId: SHA, event: 'COMMENT', body: 'review', comments: [] };
const quiet = (): void => void vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
afterEach(() => vi.restoreAllMocks());

/** Every way the client posts something new. */
const POSTS: [string, (c: GhCliClient, body: string) => Promise<unknown>][] = [
  ['comment', (c, body) => c.comment(1, body)],
  ['postComment', (c, body) => c.postComment(1, body)],
  ['createReview', (c, body) => c.createReview(1, { ...REVIEW, body })],
  ['createFileComment', (c, body) => c.createFileComment(1, { commitId: SHA, path: 'a', body })],
  ['replyToReviewComment', (c, body) => c.replyToReviewComment(1, 5, body)],
];
const REVIEWS = POSTS.slice(2);

describe("the App's token (the voice)", () => {
  it.each(POSTS)('%s: by the App, with its own hidden id, the zforge line first', async (_name, post) => {
    const w = world();
    await post(w.client, 'hello');
    await post(w.client, 'hello');
    expect(w.tokens()).toEqual(['voice', 'voice']);
    const [a, b] = w.stored.map((c) => c.body);
    expect(a).toMatch(/^<img width=16 alt=logo \S+ \*\*zforge\*\*\n\nhello\n\n<!-- zforge:post [0-9a-f]{32} -->$/);
    expect(a).not.toBe(b);
    expect(withoutPostId(a!)).toBe(signed('hello'));
    expect(bodyHash(a!)).toBe(bodyHash(signed('hello')));
    // A post of 2.x carried the id before its last line.
    expect(withoutPostId(`hello\n\n<!-- zforge:post ${'0'.repeat(32)} -->\n\nlast`)).toBe('hello\n\nlast');
  });

  it.each(POSTS)('%s: a record a gate reads goes by the job token', async (_name, post) => {
    for (const body of [`${REVOKE_MARKER}\nx`, '<!-- zforge:stamped spec=none plan=none ticket=none -->\nx', '<!-- zforge:line-place 1 -->\nx', '<!-- zforge:line-state 1 -->']) {
      const w = world();
      await post(w.client, body);
      expect(w.tokens(), body).toEqual(['job']);
    }
  });

  it.each(POSTS)('%s: a client that was given no voice posts as before', async (_name, post) => {
    const w = world();
    await post(new GhCliClient(w.run('job'), 'o/r'), 'hello');
    expect(w.tokens()).toEqual(['job']);
    expect(w.stored[0]!.body).toBe(signed('hello'));
  });

  it.each(POSTS)('%s: past 55 minutes the job token', async (_name, post) => {
    const w = world();
    w.expire();
    await post(w.client, 'hello');
    expect(w.tokens()).toEqual(['job']);
  });

  for (const status of [401, 403, 404, 422]) {
    it.each(POSTS)(`%s: after a ${status} the job token, with no look for the post`, async (_name, post) => {
      quiet();
      const w = world({ voice: status });
      await post(w.client, 'hello');
      expect(w.tokens()).toEqual(['voice', 'job']);
      expect(w.stored).toHaveLength(1);
      expect(w.calls.filter((c) => !c.args.includes('-X') && c.args.join(' ').includes('--paginate'))).toEqual([]);
    });
  }

  it.each(POSTS)('%s: no answer and nothing stored: looked for, then posted by the job token', async (_name, post) => {
    quiet();
    const w = world({ voice: 'timeout' });
    await post(w.client, 'hello');
    expect(w.tokens()).toEqual(['voice', 'job']);
    expect(w.stored).toHaveLength(1);
  });

  it.each(POSTS)('%s: no answer but the post arrived: its number is taken, and nothing is posted again', async (_name, post) => {
    quiet();
    const w = world({ voice: 'lost' });
    const id = await post(w.client, 'hello');
    expect(w.tokens()).toEqual(['voice']);
    expect(w.stored).toHaveLength(1);
    if (id !== undefined) expect(id).toBe(w.stored[0]!.id);
  });

  it('a review found that way is in the posted record with its number and the hash of its body', async () => {
    quiet();
    const w = world({ voice: 'lost' });
    const log = new PostedLog({ appId: BOT_ID });
    const body = signed('review');
    log.review(await w.client.createReview(1, { ...REVIEW, body }), body, []);
    expect(log.ids.reviews).toEqual([w.stored[0]!.id]);
    expect(log.ids.bodies).toContain(bodyHash(w.stored[0]!.body));
  });

  it.each(POSTS)("%s: another account's post with the id is not taken", async (_name, post) => {
    quiet();
    const w = world({ voice: 'foreign' });
    const id = await post(w.client, 'hello');
    expect(w.tokens()).toEqual(['voice', 'job']);
    if (id !== undefined) expect(id).toBe(w.stored[1]!.id);
  });

  it('an unreadable list posts nothing again, and the error names no HTTP status', async () => {
    quiet();
    const w = world({ voice: 'lost', listFails: true });
    await expect(w.client.postComment(1, 'hello')).rejects.toThrow(/^GitHub gave no clear answer.*nothing was posted again$/);
    expect(w.tokens()).toEqual(['voice']);
  });

  describe('reviews and a workflow of the project that would run', () => {
    const listening: [string, string | undefined][] = [
      ['a string', 'on: pull_request_review\n'],
      ['a list', 'on: [push, pull_request_review_comment]\n'],
      ['a map', 'on:\n  pull_request_review:\n    types: [submitted]\n'],
      ['a file that is no YAML', 'on: [\n'],
      ['a file with no on', 'jobs: {}\n'],
      ['a file that cannot be read', undefined],
    ];
    for (const [what, text] of listening) {
      it.each(REVIEWS)(`%s: by the job token when the tip has ${what}`, async (_name, post) => {
        const w = world({ workflows: { 'ci.yaml': text } });
        await post(w.client, 'hello');
        expect(w.tokens()).toEqual(['job']);
      });
    }
    it.each(REVIEWS)('%s: also when only the default branch has one', async (_name, post) => {
      const w = world({ onDefault: { 'x.yml': 'on: pull_request_review\n' } });
      await post(w.client, 'hello');
      expect(w.tokens()).toEqual(['job']);
    });
    it.each(REVIEWS)("%s: by the App when the others listen to other events (zforge's own file is left out)", async (_name, post) => {
      const w = world({ workflows: { 'zforge.yml': 'on: [pull_request_review_comment]\n', 'ci.yml': 'on: [push, pull_request]\n', 'notes.md': 'on: pull_request_review' } });
      await post(w.client, 'hello');
      expect(w.tokens()).toEqual(['voice']);
      expect(w.calls.map((c) => c.args[1])).not.toContain(`repos/o/r/contents/${ZFORGE}?ref=${SHA}`);
    });
    it('a review with 15 replies reads the workflow files once per commit, the tip each time', async () => {
      const w = world({ workflows: { 'ci.yml': 'on: push\n' }, onDefault: { 'x.yml': 'on: push\n' } });
      for (let i = 0; i < 15; i++) await w.client.replyToReviewComment(1, 5, 'hello');
      const read = w.calls.map((c) => c.args.join(' '));
      expect(read.filter((a) => a.startsWith('pr view'))).toHaveLength(15);
      expect(read.filter((a) => a.includes('commits/HEAD'))).toHaveLength(15);
      expect(read.filter((a) => a.includes('/contents/'))).toHaveLength(4);
      expect(w.tokens()).toEqual(Array(15).fill('voice'));
    });
    it('an answer that could not be read is asked again', async () => {
      const files: Record<string, string | undefined> = { 'ci.yml': undefined };
      const w = world({ workflows: files, onDefault: {} });
      await w.client.replyToReviewComment(1, 5, 'hello');
      files['ci.yml'] = 'on: push\n';
      await w.client.replyToReviewComment(1, 5, 'hello');
      expect(w.tokens()).toEqual(['job', 'voice']);
    });
    it('a comment is by the App all the same', async () => {
      const w = world({ workflows: { 'ci.yml': 'on: pull_request_review\n' } });
      await w.client.postComment(1, 'hello');
      expect(w.tokens()).toEqual(['voice']);
    });
  });

  it('an edit uses the token that wrote the comment', async () => {
    const w = world();
    const app = await w.client.postComment(1, 'by the app');
    const job = await new GhCliClient(w.run('job'), 'o/r').postComment(1, 'by the job');
    w.calls.length = 0;
    await w.client.updateComment(app, 'new');
    await w.client.updateComment(job, 'new');
    expect(w.tokens()).toEqual(['voice', 'job']);
  });

  it('an edit of the App\'s comment that cannot be made by the App is left, and says so', async () => {
    for (const how of ['expired', 'refused'] as const) {
      const w = world();
      const id = await w.client.postComment(1, 'by the app');
      if (how === 'expired') w.expire();
      else Object.assign(w.voice, { run: async () => ({ stdout: '{"status":"403"}', exitCode: 1 }) });
      w.calls.length = 0;
      await expect(w.client.updateComment(id, 'new')).rejects.toThrow();
      expect(w.tokens()).not.toContain('job');
    }
  });
});

describe('voiceFromEnv', () => {
  const env = { ZFORGE_GITHUB_VOICE_TOKEN: 'ghs_x', ZFORGE_GITHUB_APP_BOT_ID: '4242', ZFORGE_VOICE_AT: '1000' };
  it('speaks for 55 minutes from the time the token was made', () => {
    let now = 1000_000;
    const v = voiceFromEnv(env, () => now)!;
    expect(v.botId).toBe(4242);
    expect(v.speaks()).toBe(true);
    now = (1000 + 55 * 60 - 1) * 1000;
    expect(v.speaks()).toBe(true);
    now = (1000 + 55 * 60) * 1000;
    expect(v.speaks()).toBe(false);
  });
  it.each(Object.keys(env))('there is none without %s', (name) => {
    expect(voiceFromEnv({ ...env, [name]: '' })).toBeUndefined();
  });
});

describe('a voice call that hangs', () => {
  const env = { ZFORGE_GITHUB_VOICE_TOKEN: 'ghs_x', ZFORGE_GITHUB_APP_BOT_ID: '4242', ZFORGE_VOICE_AT: '1000' };
  let dir: string | undefined;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  });
  /** A gh that writes its process id and then sleeps, for a write and, with `lookup`, for a read too. */
  const sleeper = (lookup: boolean): { pids: () => number[] } => {
    dir = mkdtempSync(join(tmpdir(), 'zforge-voice-'));
    const gh = join(dir, 'gh');
    writeFileSync(gh, `#!/bin/bash\ncase "$*" in *"-X "*) ;; *) ${lookup ? ':' : "echo '[[]]'; exit 0"} ;; esac\necho $$ >> ${dir}/pids\nsleep 30\n`);
    chmodSync(gh, 0o755);
    vi.stubEnv('ZFORGE_GH', gh);
    return { pids: () => readFileSync(join(dir!, 'pids'), 'utf8').trim().split('\n').map(Number) };
  };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const gone = (pids: number[]) => vi.waitFor(() => expect(pids.filter(alive)).toEqual([]), { timeout: 2000 });

  it('is ended at the limit, and the workflow token posts after a look for the post', { timeout: 10_000 }, async () => {
    quiet();
    const s = sleeper(false);
    const w = world();
    const client = new GhCliClient(w.run('job'), 'o/r', voiceFromEnv(env, () => 1000_000, 300));
    await client.postComment(1, 'hello');
    expect(w.tokens()).toEqual(['job']);
    expect(s.pids()).toHaveLength(1);
    await gone(s.pids());
  });

  it('the look for the post has the limit too, and then nothing is posted again', { timeout: 10_000 }, async () => {
    quiet();
    const s = sleeper(true);
    const w = world();
    const client = new GhCliClient(w.run('job'), 'o/r', voiceFromEnv(env, () => 1000_000, 300));
    await expect(client.postComment(1, 'hello')).rejects.toThrow(/nothing was posted again/);
    expect(w.tokens()).toEqual([]);
    expect(s.pids()).toHaveLength(2);
    await gone(s.pids());
  });
});

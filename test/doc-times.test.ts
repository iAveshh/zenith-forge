// `zforge doc-times`: the time an approval has to be later than, from commit dates and GitHub's activity log.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runHarnessScript } from '../src/ci/script.js';
import { docTimesCmd } from '../src/cli/doc-times.js';
import { spawnRunner } from '../src/cli/runner.js';
import type { CommandRunner } from '../src/github/client.js';

const ZERO = '0'.repeat(40);
let dir = '';
/** GitHub's activity log, oldest first; `at` in seconds of the hour. */
let log: { before: string; after: string; at: number | string }[] = [];
/** How many reads of the log do not show its newest entry yet. */
let late = 0;
let reads = 0;
let printed = '';
/** What GitHub answers for a file at a commit that is not in the repository: its blob, or nothing for 404. */
let remote: Record<string, string | 500> = {};
let asked: string[] = [];

const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z' } }).trim();
/** A commit that leaves `files` (null: removed), dated 2000, as a pusher may. */
const commit = (files: Record<string, string | null>): string => {
  for (const [f, text] of Object.entries(files)) {
    const path = join(dir, f === 'code' ? f : `zforge-evidence/issue-1/${f}`);
    mkdirSync(join(path, '..'), { recursive: true });
    if (text === null) rmSync(path);
    else writeFileSync(path, text);
  }
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', 'edit');
  return git('rev-parse', 'HEAD');
};
const at = (s: number): string => `2026-01-01T00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}Z`;
/** Commits and pushes: one entry of the log. */
const push = (s: number, files: Record<string, string | null>): string => {
  const before = log.at(-1)?.after ?? ZERO;
  const after = commit(files);
  log.push({ before, after, at: s });
  return after;
};
const run: CommandRunner = async (cmd, args) => {
  if (cmd !== 'gh') return spawnRunner(cmd, args);
  const file = /contents\/zforge-evidence\/issue-1\/(.+)\?ref=([0-9a-f]{40})$/.exec(args[1] ?? '');
  if (file !== null) {
    const key = `${file[1]!} ${file[2]!}`;
    asked.push(key);
    const sha = remote[key];
    if (typeof sha === 'string') return { exitCode: 0, stdout: JSON.stringify({ sha }) };
    return { exitCode: 1, stdout: JSON.stringify({ message: 'x', status: String(sha ?? 404) }) };
  }
  reads += 1;
  const shown = late > 0 ? (late--, log.slice(0, -1)) : log;
  return { exitCode: 0, stdout: JSON.stringify([[...shown].reverse().map((e) => ({ before: e.before, after: e.after, timestamp: typeof e.at === 'number' ? at(e.at) : e.at }))]) };
};
const times = async (tip = git('rev-parse', 'HEAD'), runner: CommandRunner = run): Promise<string | number> => {
  printed = '';
  const rc = await docTimesCmd(['--change', 'issue-1', '--tip', tip, '--base', base, '--git-dir', join(dir, '.git')], runner, { GITHUB_REPOSITORY: 'o/r' }, async () => {});
  return rc === 0 ? printed.trim().split(',').slice(0, 3).join(',') : rc;
};
/** The commit times of spec.md and plan.md, from the same answer. */
const written = (): string => printed.trim().split(',').slice(3).join(',');
const COMMITTED = '2000-01-01T00:00:00Z';
let base = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doc-times-'));
  git('init', '-q', '-b', 'main');
  base = commit({ code: 'base' });
  log = [];
  late = 0;
  reads = 0;
  remote = {};
  asked = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((printed += String(s)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('zforge doc-times', () => {
  it('each document: the oldest push of the unbroken run with its present text; later pushes do not move it', async () => {
    push(10, { 'ticket.md': 't' });
    push(20, { 'spec.md': 'A' });
    push(30, { 'plan.md': 'p' });
    push(40, { code: 'more' });
    expect(await times()).toBe(`${at(10)},${at(20)},${at(30)}`);
    expect(reads).toBe(1);
  });

  it('no document: nothing is printed and the log is not read', async () => {
    push(10, { code: 'x' });
    expect(await times()).toBe(',,');
    expect(reads).toBe(0);
  });

  it('a first push that creates the branch counts from itself', async () => {
    push(10, { 'spec.md': 'A' });
    expect(await times()).toBe(`,${at(10)},`);
  });

  it('a text changed and put back counts from when it came back', async () => {
    push(10, { 'spec.md': 'A' });
    push(20, { 'spec.md': 'B' });
    push(30, { 'spec.md': 'A' });
    push(40, { code: 'x' });
    expect(await times()).toBe(`,${at(30)},`);
  });

  it('a gap in the log, the end of the log and times that rise give the last good push, never an earlier time', async () => {
    push(10, { 'spec.md': 'A' });
    push(20, { code: '1' });
    push(30, { code: '2' });
    push(40, { code: '3' });
    const all = log;
    log = [all[0]!, all[2]!, all[3]!];
    expect(await times()).toBe(`,${at(30)},`);
    log = all.slice(2);
    expect(await times()).toBe(`,${at(30)},`);
    log = [{ ...all[0]!, at: 35 }, { ...all[1]!, at: 50 }, all[2]!, all[3]!];
    expect(await times()).toBe(`,${at(30)},`);
    log = [all[0]!, { ...all[1]!, at: 'soon' }, all[2]!, all[3]!];
    expect(await times()).toBe(`,${at(30)},`);
  });

  it('a before that cannot be read (a force push): the push that replaced it', async () => {
    push(10, { 'spec.md': 'A' });
    const head = push(20, { code: '1' });
    log[1] = { before: 'd'.repeat(40), after: head, at: 20 };
    expect(await times()).toBe(`,${at(20)},`);
  });

  it('more than 1000 pushes are not looked through', async () => {
    const first = push(10, { 'spec.md': 'A' });
    log.push(...Array.from({ length: 1100 }, (_, i) => ({ before: first, after: first, at: i < 200 ? 20 : 30 })));
    // Newest first: 900 entries of second 30, then 100 of second 20.
    expect(await times()).toBe(`,${at(20)},`);
  }, 120_000);

  it('150 pushes after it do not move the time of the text', async () => {
    const first = push(10, { 'spec.md': 'A' });
    log.push(...Array.from({ length: 150 }, () => ({ before: first, after: first, at: 30 })));
    expect(await times()).toBe(`,${at(10)},`);
  }, 120_000);

  it('the commit times are printed beside them, as the commits say', async () => {
    push(10, { 'spec.md': 'A', 'plan.md': 'p' });
    await times();
    expect(written()).toBe(`${COMMITTED},${COMMITTED}`);
  });

  it('a document that only came with the default branch has no commit time and still a time to approve after', async () => {
    base = push(10, { 'spec.md': 'A' });
    push(20, { code: 'x' });
    expect(await times()).toBe(`,${at(10)},`);
    expect(written()).toBe(',');
  });

  it('the commit date still counts when it is later than the push', async () => {
    push(10, { 'spec.md': 'A' });
    log[0]!.at = '1999-01-01T00:00:00Z';
    expect(await times()).toBe(',2000-01-01T00:00:00Z,');
  });

  it('a log that lags behind commits which leave the documents alone is used at once', async () => {
    push(10, { 'spec.md': 'A' });
    commit({ code: 'x' });
    expect(await times()).toBe(`,${at(10)},`);
    expect(reads).toBe(1);
  });

  /** Each time is between the start of the test and now: the bound a lagging log gives. */
  const sinceStart = (t: string, start: number): void => {
    expect(Date.parse(t)).toBeGreaterThanOrEqual(Math.floor(start / 1000) * 1000);
    expect(Date.parse(t)).toBeLessThanOrEqual(Date.now());
  };

  it('a log that lags behind a change of a document is read again; a later answer dates it', async () => {
    push(10, { 'spec.md': 'A' });
    push(20, { 'spec.md': 'B' });
    late = 1;
    expect(await times()).toBe(`,${at(20)},`);
    expect(reads).toBe(2);
  });

  it('a log that still lags dates the changed document with the time of reading, the others from the log', async () => {
    push(10, { 'spec.md': 'A' });
    push(20, { 'plan.md': 'p' });
    push(30, { 'spec.md': 'B' });
    late = 99;
    const start = Date.now();
    const [, spec, plan] = String(await times()).split(',');
    sinceStart(spec!, start);
    expect(plan).toBe(at(20));
    expect(reads).toBe(5);
  });

  it('a lagging log: a text changed and put back in between is not taken for the old one', async () => {
    push(10, { 'spec.md': 'A' });
    commit({ 'spec.md': 'B' });
    commit({ 'spec.md': 'A' });
    const start = Date.now();
    sinceStart(String(await times()).split(',')[1]!, start);
  });

  it('a lagging log: the newest entry itself must hold the text', async () => {
    push(10, { 'spec.md': 'B' });
    commit({ 'spec.md': 'A' });
    const start = Date.now();
    sinceStart(String(await times()).split(',')[1]!, start);
  });

  /** A was on the branch, a run pushed `dropped` on top and the workflow put the branch back. */
  const rewound = (): { first: string; dropped: string } => {
    const first = push(10, { 'spec.md': 'A' });
    const dropped = 'd'.repeat(40);
    log.push({ before: first, after: dropped, at: 20 }, { before: dropped, after: first, at: 30 });
    return { first, dropped };
  };

  it('a rewind: the dropped commit is read from GitHub, once, and the same text keeps its time', async () => {
    const { first, dropped } = rewound();
    remote[`spec.md ${dropped}`] = git('rev-parse', `${first}:zforge-evidence/issue-1/spec.md`);
    expect(await times()).toBe(`,${at(10)},`);
    expect(asked).toEqual([`spec.md ${dropped}`]);
  });

  it('a rewind over another text, a file that was not there, or a read that fails: the time of the rewind', async () => {
    const { dropped } = rewound();
    for (const answer of ['e'.repeat(40), undefined, 500] as const) {
      if (answer === undefined) delete remote[`spec.md ${dropped}`];
      else remote[`spec.md ${dropped}`] = answer;
      expect(await times(), String(answer)).toBe(`,${at(30)},`);
    }
  });

  it('a log with no entry yet (the push that made the branch) dates every document with the time of reading', async () => {
    push(10, { 'spec.md': 'A' });
    log = [];
    const start = Date.now();
    sinceStart(String(await times()).split(',')[1]!, start);
    expect(reads).toBe(5);
  });

  it('a push of code after the tip does not stop; no time and no answer are refused', async () => {
    const a = push(10, { 'spec.md': 'A' });
    push(20, { code: 'x' });
    expect(await times(a)).toBe(`,${at(10)},`);
    log = [{ before: ZERO, after: git('rev-parse', 'HEAD'), at: 'soon' }];
    expect(await times()).toBe(1);
    expect(await times(undefined, async (cmd, args) => (cmd === 'gh' ? { exitCode: 1, stdout: '' } : spawnRunner(cmd, args)))).toBe(1);
  });

  /** Pushed after the job fetched the tip: a commit that is not in the repository, its files known to GitHub only. */
  const unfetched = (s: number, before: string, files: Record<string, string> = {}, name = 'e'): string => {
    const after = name.repeat(40);
    for (const [f, blob] of Object.entries(files)) remote[`${f} ${after}`] = blob;
    log.push({ before, after, at: s });
    return after;
  };
  const blobOf = (commit: string, f: string): string => git('rev-parse', `${commit}:zforge-evidence/issue-1/${f}`);
  /** What doc-times says on stderr when it stops. */
  const why = (): string => vi.mocked(process.stderr.write).mock.calls.map((c) => String(c[0])).join('');

  it('pushes of code only between the fetch and the log: the times of the tip, read through GitHub, at once', async () => {
    const tip = push(10, { 'spec.md': 'A' });
    const b = unfetched(20, tip, { 'spec.md': blobOf(tip, 'spec.md') }, 'b');
    unfetched(30, b, { 'spec.md': blobOf(tip, 'spec.md') }, 'c');
    expect(await times(tip)).toBe(`,${at(10)},`);
    expect(asked).toContain(`spec.md ${b}`);
    expect(reads).toBe(1);
  });

  it('a push with another, a new or an unreadable document after the tip stops', async () => {
    const tip = push(10, { 'spec.md': 'A', 'plan.md': 'p' });
    const spec = blobOf(tip, 'spec.md');
    const plan = blobOf(tip, 'plan.md');
    const newer: [string, Record<string, string | 500>][] = [
      ['another plan', { 'spec.md': spec, 'plan.md': 'f'.repeat(40) }],
      ['a new ticket', { 'spec.md': spec, 'plan.md': plan, 'ticket.md': 'f'.repeat(40) }],
      ['no plan', { 'spec.md': spec }],
      ['unreadable', { 'spec.md': spec, 'plan.md': 500 }],
    ];
    for (const [name, files] of newer) {
      const b = 'b'.repeat(40);
      log.length = 1;
      log.push({ before: tip, after: b, at: 20 });
      remote = Object.fromEntries(Object.entries(files).map(([f, v]) => [`${f} ${b}`, v]));
      vi.mocked(process.stderr.write).mockClear();
      expect(await times(tip), name).toBe(1);
      expect(why(), name).toContain('a later push of zforge/issue-1 changed a document, or its documents cannot be read');
    }
  });

  it('a gap between the tip and the newest entry stops', async () => {
    const tip = push(10, { 'spec.md': 'A' });
    unfetched(30, 'a'.repeat(40), { 'spec.md': blobOf(tip, 'spec.md') });
    expect(await times(tip)).toBe(1);
    expect(why()).toContain('has a gap after');
  });

  it('a tip that is twice in the log: the newest entry with it, so the time it came back', async () => {
    const tip = push(10, { 'spec.md': 'A' });
    const b = unfetched(20, tip, { 'spec.md': 'f'.repeat(40) }, 'b');
    log.push({ before: b, after: tip, at: 30 });
    unfetched(40, tip, { 'spec.md': blobOf(tip, 'spec.md') }, 'c');
    expect(await times(tip)).toBe(`,${at(30)},`);
  });

  it('a tip the log holds only from before a changed push is read again: the log may not show the way back yet', async () => {
    const tip = push(10, { 'spec.md': 'A' });
    const b = unfetched(20, tip, { 'spec.md': 'f'.repeat(40) }, 'b');
    log.push({ before: b, after: tip, at: 30 });
    late = 1;
    expect(await times(tip)).toBe(`,${at(30)},`);
    expect(reads).toBe(2);
  });
});

describe('evidence_times when doc-times fails', () => {
  it('stops the job, also where a caller has errexit off: an empty time would let any approval count', () => {
    const script = runHarnessScript('cmd');
    const start = script.indexOf('\nevidence_times() {\n');
    const fn = script.slice(start + 1, script.indexOf('\n}\n', start + 1) + 3);
    const stubs = 'fresh_repo() { :; }; own_sha() { echo x; }; fgit() { echo y; }; base_full() { :; }; ticket_snap() { :; }; spec_plan_ok() { :; }; code_sig() { echo s; }; verified_trailer() { :; }; review_commits() { :; }; stopped() { echo "STOPPED $1"; }; try_again() { :; }; tcli() { return 1; }';
    const r = spawnSync('bash', ['-c', `set -euo pipefail\nID=issue-1; ORIGIN_URL=o; BASE_SHA=b; FR=f; RUN_URL=u\n${stubs}\n${fn}evidence_times || true\necho WENT-ON`], { encoding: 'utf8' });
    expect(r.stdout).toContain('STOPPED GitHub did not say when the text of zforge/issue-1 reached it');
    expect(r.stdout).not.toContain('WENT-ON');
  });
});

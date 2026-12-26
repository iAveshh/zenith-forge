// `zforge stale-labels`: who may vouch for a stamp, and whose removal comment counts. The step: workflow-exec-pipeline-stale.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { staleLabelsCmd } from '../src/cli/stale-labels.js';

const AFTER = 'a'.repeat(40);
const BLOB = 'b'.repeat(40);
const STAMP = `<!-- zforge:stamped spec=${BLOB} plan=none -->`;
const TIP = 'd'.repeat(40);
const OLD = 'e'.repeat(40);
const entry = (before: string, after: string, timestamp: string): unknown => ({ before, after, timestamp, actor: { login: 'alice' } });
/** The branch's log, newest first: a push after the label (3 January) on top of the one the label saw. */
const MID = '1'.repeat(40);
const LOG = [entry(MID, TIP, '2026-01-04T00:00:00Z'), entry(OLD, MID, '2026-01-02T00:00:00Z')];
const comment = (login: string, body: string): unknown => ({ body, user: { login }, created_at: '2026-01-01T00:00:00Z' });

const stale = async (comments: unknown[], o: { pushed?: string; committed?: string; tip?: string; events?: unknown[]; logs?: (unknown[] | null)[]; docs?: Record<string, string> } = {}): Promise<{ out: string; posted: string[] }> => {
  const posted: string[] = [];
  let out = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out += String(s); return true; });
  let read = 0;
  const logs = o.logs ?? [LOG];
  const run = async (_c: string, args: string[]): Promise<{ stdout: string; exitCode: number }> => {
    const k = args.join(' ');
    if (k.startsWith('pr comment')) posted.push(args[args.indexOf('--body') + 1]!);
    if (k.includes('/activity?')) {
      const log = logs[Math.min(read++, logs.length - 1)];
      return { stdout: JSON.stringify([log]), exitCode: log === null ? 1 : 0 };
    }
    const ref = /ref=([0-9a-f]{40})$/.exec(k)?.[1];
    const stdout = k.includes('/git/ref/heads/zforge/issue-1') ? JSON.stringify({ object: { sha: TIP } })
      : k.includes('/events') ? JSON.stringify([o.events ?? [{ event: 'labeled', label: { name: 'zforge:spec-approved' }, actor: { login: 'alice' }, created_at: '2026-01-03T00:00:00Z' }]])
      : k.includes('/comments') ? JSON.stringify([comments])
      : k.includes('--json labels') ? '{"labels":[{"name":"zforge:local"}]}'
      : k.includes('/commits?') ? JSON.stringify([{ commit: { committer: { date: o.committed ?? '2026-01-01T00:00:00Z' } } }])
      : k.includes('/contents/') ? JSON.stringify({ sha: k.includes('ref=zforge/') ? (o.tip ?? BLOB) : (o.docs?.[ref ?? ''] ?? BLOB) }) : '';
    return { stdout, exitCode: 0 };
  };
  const event = join(mkdtempSync(join(tmpdir(), 'stale-')), 'event.json');
  writeFileSync(event, JSON.stringify({ pull_request: { updated_at: o.pushed ?? '2026-01-02T00:00:00Z' } }));
  await staleLabelsCmd(['spec'], run, { GITHUB_REPOSITORY: 'o/r', ZFORGE_PR: '5', ZFORGE_CHANGE_ID: 'issue-1', AFTER_SHA: AFTER, GITHUB_EVENT_PATH: event }, async () => {});
  vi.restoreAllMocks();
  return { out, posted };
};

describe('stale-labels', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it("a stamp counts only from zforge's own comment; a person cannot vouch for a document", async () => {
    expect((await stale([comment('github-actions[bot]', STAMP)])).out).toBe('');
    expect((await stale([comment('mallory', STAMP)])).out).toBe('spec\n');
  });
  it('keeps only a label set after the push and after the commit, on the document the branch still holds, stamped before', async () => {
    const ok = [comment('github-actions[bot]', STAMP)];
    for (const o of [{ pushed: '2026-01-03T00:00:00Z' }, { committed: '2026-01-04T00:00:00Z' }, { tip: 'c'.repeat(40) }]) {
      expect((await stale(ok, o)).out, JSON.stringify(o)).toBe('spec\n');
    }
    expect((await stale([comment('github-actions[bot]', STAMP.replace(BLOB, 'c'.repeat(40)))])).out).toBe('spec\n');
  });
  it('keeps the label when the pushes after it left the document alone', async () => {
    expect((await stale([comment('github-actions[bot]', STAMP)])).out).toBe('');
  });
  it("removes it when the branch's log does not show the pushed document at the label and ever since", async () => {
    const ok = [comment('github-actions[bot]', STAMP)];
    const C = 'c'.repeat(40);
    const many = Array.from({ length: 21 }, (_, i) => entry(MID, MID, `2026-01-04T00:00:${String(59 - i).padStart(2, '0')}Z`));
    const cases: Record<string, Parameters<typeof stale>[1]> = {
      'another document before a later push': { docs: { [MID]: C } },
      'another document after a later push': { docs: { [TIP]: C } },
      'a push in the same second as the label': { logs: [[entry(MID, TIP, '2026-01-03T00:00:00Z'), LOG[1]]], docs: { [MID]: C } },
      'unreadable log': { logs: [null] },
      'log without the tip': { logs: [[LOG[1]]] },
      'broken chain': { logs: [[LOG[0], entry(OLD, C, '2026-01-02T00:00:00Z')]] },
      'nothing at or before the label': { logs: [[LOG[0]]] },
      'an unreadable time': { logs: [[...LOG, entry(C, OLD, 'x')]] },
      'times out of order': { logs: [[entry(MID, TIP, '2026-01-02T00:00:00Z'), entry(OLD, MID, '2026-01-04T00:00:00Z'), entry(C, OLD, '2026-01-01T00:00:00Z')]] },
      'more than 20 later pushes': { logs: [[...many, entry(OLD, MID, '2026-01-02T00:00:00Z')]], docs: {} },
    };
    cases['more than 20 later pushes']!.logs = [[entry(MID, TIP, '2026-01-04T00:01:00Z'), ...many, entry(OLD, MID, '2026-01-02T00:00:00Z')]];
    for (const [name, o] of Object.entries(cases)) expect((await stale(ok, o)).out, name).toBe('spec\n');
  });
  it('reads a late log again', async () => {
    expect((await stale([comment('github-actions[bot]', STAMP)], { logs: [[LOG[1]], LOG] })).out).toBe('');
  });
  it('says nothing when no approval label was on', async () => {
    expect((await stale([], { events: [] })).posted).toEqual([]);
  });
  it("a person's copy of the removal marker does not silence the comment", async () => {
    const r = await stale([comment('mallory', `<!-- zforge:approval-removed ${AFTER} -->`)]);
    expect(r.posted).toHaveLength(1);
    expect((await stale([comment('github-actions[bot]', `<!-- zforge:approval-removed ${AFTER} -->`)])).posted).toEqual([]);
  });
});

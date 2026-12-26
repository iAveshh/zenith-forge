// `zforge stamp-times`: when a record's present text reached GitHub. With the stamp: workflow-exec-pipeline-local-stamp.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stampTimesCmd } from '../src/cli/stamp-times.js';

const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((x) => x.repeat(40)) as [string, string, string, string];
const ZERO = '0'.repeat(40);
const T = (d: number): string => `2026-01-0${d}T00:00:00Z`;
const unix = (d: number): number => Date.parse(T(d)) / 1000;
const entry = (before: string, after: string, timestamp: string): unknown => ({ before, after, timestamp, actor: { login: 'alice' } });
/** Newest first; D is the tip. */
const LOG = [entry(C, D, T(4)), entry(B, C, T(3)), entry(A, B, T(2)), entry(ZERO, A, T(1))];
/** The text of spec.md at each commit; absent: no file; null: unreadable commit. */
const DOCS: Record<string, string | null> = { [B]: 'x', [C]: 'x', [D]: 'x' };

const times = async (o: { logs?: (unknown[] | null)[]; docs?: Record<string, string | null>; mode?: string } = {}): Promise<string> => {
  let out = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out += String(s); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  let read = 0;
  const logs = o.logs ?? [LOG];
  const docs = o.docs ?? DOCS;
  const run = async (cmd: string, args: string[]): Promise<{ stdout: string; exitCode: number }> => {
    if (cmd === 'gh') {
      const log = logs[Math.min(read++, logs.length - 1)];
      return { stdout: JSON.stringify([log]), exitCode: log === null ? 1 : 0 };
    }
    const doc = docs[args[2]!];
    return { stdout: doc === undefined ? '' : `${o.mode ?? '100644'} blob ${(doc ?? 'x').charCodeAt(0).toString(16).repeat(20)}\tf\n`, exitCode: doc === null ? 128 : 0 };
  };
  expect(await stampTimesCmd(['--change', 'issue-1', '--tip', D, '--git-dir', '/r', 'spec.md'], run, { GITHUB_REPOSITORY: 'o/r' }, async () => {})).toBe(0);
  vi.restoreAllMocks();
  return out;
};

describe('stamp-times', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it('gives the push that brought the present text', async () => {
    expect(await times()).toBe(`spec.md ${unix(2)}\n`);
    expect(await times({ docs: { ...DOCS, [B]: 'y' } })).toBe(`spec.md ${unix(3)}\n`);
    expect(await times({ docs: { [A]: 'x', ...DOCS } })).toBe(`spec.md ${unix(1)}\n`);
  });
  it('a text changed and put back counts from when it came back', async () => {
    expect(await times({ docs: { [B]: 'x', [C]: 'y', [D]: 'x' } })).toBe(`spec.md ${unix(4)}\n`);
  });
  it('gives no time on any doubt', async () => {
    const same = (n: number): unknown[] => Array.from({ length: n }, () => entry(D, D, T(4)));
    const cases: Record<string, Parameters<typeof times>[0]> = {
      'unreadable log': { logs: [null] },
      'log without the tip': { logs: [LOG.slice(1)] },
      'broken chain': { logs: [[LOG[0], entry(B, B, T(3)), LOG[2]]] },
      'times out of order': { logs: [[LOG[0], entry(B, C, T(5)), LOG[2]]] },
      'an unreadable time': { logs: [[entry(A, D, 'x')]] },
      'a commit that cannot be read': { docs: { ...DOCS, [B]: null } },
      'the log ends inside the run': { logs: [LOG.slice(0, 2)] },
      'the run starts more than 100 pushes back': { logs: [[...same(100), ...LOG]] },
      'not a regular file': { mode: '120000' },
    };
    for (const [name, o] of Object.entries(cases)) expect(await times(o), name).toBe('');
  });
  it('reads a late log again', async () => {
    expect(await times({ logs: [LOG.slice(1), LOG] })).toBe(`spec.md ${unix(2)}\n`);
  });
});

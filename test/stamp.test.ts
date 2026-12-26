// `zforge stamp`: the date of a record is when its present text reached GitHub. In the workflow: workflow-exec-pipeline-local-stamp.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stampCmd } from '../src/cli/stamp.js';

const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((x) => x.repeat(40)) as [string, string, string, string];
const ZERO = '0'.repeat(40);
const T = (d: number): string => `2026-01-0${d}T00:00:00Z`;
const unix = (d: number): number => Date.parse(T(d)) / 1000;
const entry = (before: string, after: string, timestamp: string): unknown => ({ before, after, timestamp, actor: { login: 'alice' } });
/** Newest first; D is the tip. */
const LOG = [entry(C, D, T(4)), entry(B, C, T(3)), entry(A, B, T(2)), entry(ZERO, A, T(1))];
/** The text of spec.md at each commit; absent: no file; null: unreadable commit. */
const DOCS: Record<string, string | null> = { [B]: 'x', [C]: 'x', [D]: 'x' };

/** The commits `zforge stamp` makes for spec.md: `<date or now> <trailer lines>` each. */
const stamp = async (o: { logs?: (unknown[] | null)[]; docs?: Record<string, string | null>; mode?: string } = {}): Promise<string[]> => {
  const made: string[] = [];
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
    if (args.includes('commit-tree')) {
      const date = args.find((a) => a.startsWith('GIT_COMMITTER_DATE='))?.split('=')[1] ?? 'now';
      made.push(`${date} ${args[args.length - 1]}`);
      return { stdout: `${String(made.length).repeat(40)}\n`, exitCode: 0 };
    }
    const doc = docs[args[args.indexOf('ls-tree') + 1]!];
    return { stdout: doc === undefined ? '' : `${o.mode ?? '100644'} blob ${(doc ?? 'x').charCodeAt(0).toString(16).repeat(20)}\tf\n`, exitCode: doc === null ? 128 : 0 };
  };
  expect(await stampCmd(['--change', 'issue-1', '--tip', D, '--git-dir', '/r', '--line', '', 'spec.md'], run, { GITHUB_REPOSITORY: 'o/r' }, async () => {})).toBe(0);
  vi.restoreAllMocks();
  expect(out).toBe(`${'1'.repeat(40)}\n`);
  return made;
};
const dated = (d: number): string[] => [`@${unix(d)} +0000 Zforge-Evidence-Changed: spec.md`];

describe('stamp', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it('gives the push that brought the present text', async () => {
    expect(await stamp()).toEqual(dated(2));
    expect(await stamp({ docs: { ...DOCS, [B]: 'y' } })).toEqual(dated(3));
    expect(await stamp({ docs: { [A]: 'x', ...DOCS } })).toEqual(dated(1));
  });
  it('a text changed and put back counts from when it came back', async () => {
    expect(await stamp({ docs: { [B]: 'x', [C]: 'y', [D]: 'x' } })).toEqual(dated(4));
  });
  it('dates the stamp with the run on any doubt', async () => {
    const same = (n: number): unknown[] => Array.from({ length: n }, () => entry(D, D, T(4)));
    const cases: Record<string, Parameters<typeof stamp>[0]> = {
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
    for (const [name, o] of Object.entries(cases)) expect(await stamp(o), name).toEqual(['now Zforge-Evidence-Changed: spec.md']);
  });
  it('reads a late log again', async () => {
    expect(await stamp({ logs: [LOG.slice(1), LOG] })).toEqual(dated(2));
  });
});

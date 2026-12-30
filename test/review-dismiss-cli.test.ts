import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { reviewAnswers } from '../src/cli/review.js';
import type { IssueComment, ReviewClient } from '../src/github/client.js';
import { DISMISS_HELP } from '../src/review/dismiss.js';
import type { ReviewRecord } from '../src/review/records.js';
import { signed } from '../src/github/signature.js';

const SIG = 'a'.repeat(64);
const rec = (): ReviewRecord => ({
  round: 1, codeSig: SIG, at: '2026-12-20T09:00:00.000Z', depth: 'balanced', restarts: 0,
  findings: [{ id: 'h1', severity: 'high', file: 'src/a.ts', line: 12, title: 'Null dereference', body: 'b', status: 'open', raisedRound: 1 }], bodyOnly: [],
  e2e: { passed: 0, failed: 0 }, green: false,
  history: [{ round: 1, codeSig: SIG, at: '2026-12-20T09:00:00.000Z', open: ['src/a.ts\u0000Null dereference'], serious: ['src/a.ts\u0000Null dereference'], counts: { high: 1, medium: 0, low: 0, decision: 0 } }],
});
const c = (id: number, login: string, body: string): IssueComment => ({ id, login, at: '2026-12-20T10:00:00Z', updatedAt: '2026-12-20T10:00:00Z', url: `https://github.com/o/r/pull/7#issuecomment-${id}`, body });

/** The pull request as review answers needs it when the record has no decision. */
class Gh {
  posted: string[] = [];
  reads = 0;
  failPost = false;
  failRead = false;
  constructor(public comments: IssueComment[]) {}
  async permissionStrict(l: string): Promise<string | null> { return ({ alice: 'write', bob: 'read' } as Record<string, string>)[l] ?? null; }
  async issueComments(): Promise<IssueComment[]> { this.reads++; if (this.failRead) throw new Error('HTTP 502'); return this.comments; }
  async postComment(_pr: number, body: string): Promise<number> {
    if (this.failPost) throw new Error('HTTP 502');
    this.posted.push(body);
    return 900 + this.posted.length;
  }
}
const client = (g: Gh): ReviewClient => g as unknown as ReviewClient;

describe('zforge review answers: /dismiss', () => {
  let base: string;
  let ev: string;
  let cfg: string;
  const ID = 'issue-7';
  const common = (): string[] => ['--change', ID, '--evidence-dir', ev, '--config', cfg];
  const path = (name: string): string => join(ev, ID, name);
  const write = (r: ReviewRecord): void => { mkdirSync(dirname(path('ai-review.json')), { recursive: true }); writeFileSync(path('ai-review.json'), JSON.stringify(r)); };
  const read = (): ReviewRecord => JSON.parse(readFileSync(path('ai-review.json'), 'utf8')) as ReviewRecord;
  const printed = (): string => (process.stdout.write as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((x) => String(x[0])).join('');

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'review-dismiss-'));
    ev = join(base, 'zforge-evidence');
    cfg = join(base, 'zforge.yaml');
    writeFileSync(cfg, 'client: c\nharness: claude-code\nstack: { language: ts, testCommand: npm test }\ncodeHost: { kind: github, defaultBranch: main }\ndeploy: { adapter: command, command: echo, environment: staging }\naiReview: { enabled: true }\n');
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await main(['evidence', 'init', ...common(), '--tier', 'low'])).toBe(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(base, { recursive: true, force: true });
  });

  it('records the dismissal, answers once, records the answer as zforge\'s post, and prints what it did', async () => {
    write(rec());
    const g = new Gh([c(501, 'alice', '/dismiss h1 false alarm')]);
    expect(await reviewAnswers([...common(), '--pr', '7'], client(g))).toBe(0);
    const r = read();
    expect(r.green).toBe(true);
    expect(r.dismissReadTo).toBe(501);
    expect(r.findings[0]).toMatchObject({ id: 'h1', status: 'fixed', closedBy: 'dismissed', closedRound: 1,
      dismissed: { login: 'alice', at: '2026-12-20T10:00:00.000Z', reason: 'false alarm', comment: 501, url: 'https://github.com/o/r/pull/7#issuecomment-501' } });
    expect(g.posted).toEqual([signed('<!-- zforge:dismiss-answered 501 -->\nFinding `h1` (high) is dismissed by @alice (comment 501) and counts as closed.\n\nStill open: 0 high, 0 medium, 0 low. zforge goes on by itself when nothing else holds the change. If no run starts, comment `/zforge`.')]);
    expect((JSON.parse(readFileSync(path('ai-review-posted.json'), 'utf8')) as { issueComments: number[] }).issueComments).toEqual([901]);
    expect(printed()).toContain('no decisions to read\n');
    expect(printed()).toContain('dismissals: 1 applied, 0 refused, 0 ignored\n');
    // The next iteration reads the same comments: nothing is handled or posted again.
    expect(await reviewAnswers([...common(), '--pr', '7'], client(g))).toBe(0);
    expect(g.posted).toHaveLength(1);
    expect(read()).toEqual(r);
  });
  it('reads the comments again after their mark was taken away (W128), and answers none of them twice', async () => {
    const open = rec();
    write(open);
    const g = new Gh([c(501, 'alice', '/dismiss h1 false alarm'), c(502, 'alice', '/dismiss F9 not this one')]);
    expect(await reviewAnswers([...common(), '--pr', '7'], client(g))).toBe(0);
    expect(g.posted).toHaveLength(2);
    // The answers are on the pull request now; the record is without the dismissal and without the mark.
    g.comments = [...g.comments, ...g.posted.map((body, i) => ({ ...c(901 + i, 'github-actions[bot]', body), bot: true }))];
    write(open);
    expect(await reviewAnswers([...common(), '--pr', '7'], client(g))).toBe(0);
    expect(read().findings[0]).toMatchObject({ status: 'fixed', closedBy: 'dismissed' });
    expect(read().dismissReadTo).toBe(502);
    expect(g.posted).toHaveLength(2);
  });
  it('a dismissal that was refused before and applies now is answered', async () => {
    write(rec());
    const g = new Gh([c(501, 'alice', '/dismiss h1 false alarm'), { ...c(901, 'github-actions[bot]', signed('<!-- zforge:dismiss-answered 501 -->\n**Not dismissed.** earlier')), bot: true }]);
    expect(await reviewAnswers([...common(), '--pr', '7'], client(g))).toBe(0);
    expect(g.posted).toHaveLength(1);
  });
  it('answers a refused command and leaves the finding open', async () => {
    write(rec());
    const g = new Gh([c(501, 'alice', '/dismiss F9 not this one')]);
    expect(await reviewAnswers([...common(), '--pr', '7'], client(g))).toBe(0);
    expect(read().findings[0]!.status).toBe('open');
    expect(read().dismissReadTo).toBe(501);
    expect(g.posted).toEqual([signed(`<!-- zforge:dismiss-answered 501 -->\n**Not dismissed.** The \`/dismiss\` of @alice (comment 501) was not applied: the latest review has no finding \`F9\`.\n\n${DISMISS_HELP}`)]);
    expect(printed()).toContain('dismissals: 0 applied, 1 refused, 0 ignored\n');
  });
  it('says nothing to a person without write access', async () => {
    write(rec());
    const g = new Gh([c(501, 'bob', '/dismiss h1 false alarm')]);
    expect(await reviewAnswers([...common(), '--pr', '7'], client(g))).toBe(0);
    expect(g.posted).toEqual([]);
    expect(read().findings[0]!.status).toBe('open');
    expect(printed()).toContain('dismissals: 0 applied, 0 refused, 1 ignored\n');
  });
  it('keeps the dismissal when the answer cannot be posted', async () => {
    write(rec());
    const g = new Gh([c(501, 'alice', '/dismiss h1 false alarm')]);
    g.failPost = true;
    expect(await reviewAnswers([...common(), '--pr', '7'], client(g))).toBe(0);
    expect(read().findings[0]!.closedBy).toBe('dismissed');
  });
  it('writes nothing when no /dismiss comment is new, and reads nothing without a record', async () => {
    const g = new Gh([c(500, 'alice', 'hello')]);
    expect(await reviewAnswers([...common(), '--pr', '7'], client(g))).toBe(0);
    expect(g.reads).toBe(0);
    write(rec());
    const before = readFileSync(path('ai-review.json'), 'utf8');
    expect(await reviewAnswers([...common(), '--pr', '7'], client(g))).toBe(0);
    expect(g.reads).toBe(1);
    expect(readFileSync(path('ai-review.json'), 'utf8')).toBe(before);
    expect(printed()).not.toContain('dismissals:');
  });
  it('a failed comment read warns on stderr, writes nothing and still exits 0', async () => {
    write(rec());
    const before = readFileSync(path('ai-review.json'), 'utf8');
    const g = new Gh([c(501, 'alice', '/dismiss h1 false alarm')]);
    g.failRead = true;
    expect(await reviewAnswers([...common(), '--pr', '7'], client(g))).toBe(0);
    expect(readFileSync(path('ai-review.json'), 'utf8')).toBe(before);
    expect(g.posted).toEqual([]);
    const err = (process.stderr.write as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((x) => String(x[0])).join('');
    expect(err).toBe('dismissals could not be read: HTTP 502; the next run reads them again\n');
    expect(printed().endsWith('no decisions to read\n')).toBe(true);
    expect(printed()).not.toContain('dismissals');
  });
  it('a record without decisions and without a /dismiss comment prints only what it printed before', async () => {
    write(rec());
    const g = new Gh([c(500, 'alice', 'hello')]);
    expect(await reviewAnswers([...common(), '--pr', '7'], client(g))).toBe(0);
    expect(printed().endsWith('no decisions to read\n')).toBe(true);
    expect(printed()).not.toContain('dismissals');
  });
});

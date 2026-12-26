import { describe, expect, it } from 'vitest';
import { GhCliClient, type CommandRunner, type IssueComment } from '../src/github/client.js';
import type { Dismissal, Finding } from '../src/review/findings.js';
import type { ReviewRecord } from '../src/review/records.js';
import {
  applyDismissal, DISMISS_HELP, DISMISS_MAX_PER_READ, dismissable, dismissReply, parseDismiss, readDismissals, type DismissOutcome,
} from '../src/review/dismiss.js';

const SIG = 'a'.repeat(64);
const f = (over: Partial<Finding> = {}): Finding => ({
  id: 'h1', severity: 'high', file: 'src/a.ts', line: 12, title: 'Null dereference', body: 'b', status: 'open', raisedRound: 1, ...over,
});
const hist = (round: number, at: string): ReviewRecord['history'][number] => ({ round, codeSig: SIG, at, open: [], serious: [], counts: { high: 0, medium: 0, low: 0, decision: 0 } });
const rec = (over: Partial<ReviewRecord> = {}): ReviewRecord => ({
  round: 1, codeSig: SIG, at: '2026-12-20T09:00:00.000Z', depth: 'balanced', restarts: 0, findings: [f()], bodyOnly: [],
  e2e: { passed: 0, failed: 0 }, green: false, history: [hist(1, '2026-12-20T09:00:00.000Z')], ...over,
});
const c = (id: number, login: string, body: string, over: Partial<IssueComment> = {}): IssueComment => ({
  id, login, at: '2026-12-20T10:00:00Z', updatedAt: '2026-12-20T10:00:00Z', url: `https://github.com/o/r/pull/7#issuecomment-${id}`, body, ...over,
});
const gh = (comments: IssueComment[], roles: Record<string, string | Error> = { alice: 'write', carol: 'admin', bob: 'read' }) => {
  const lookups: string[] = [];
  return {
    lookups,
    issueComments: async (): Promise<IssueComment[]> => comments,
    permissionStrict: async (l: string): Promise<string | null> => {
      lookups.push(l);
      const r = roles[l];
      if (r instanceof Error) throw r;
      return r ?? null;
    },
  };
};
const D: Dismissal = { login: 'alice', at: '2026-12-20T10:00:00.000Z', reason: 'false alarm', comment: 501, url: 'https://github.com/o/r/pull/7#issuecomment-501' };

describe('parseDismiss (S2)', () => {
  it('reads a command only at the very start of the comment', () => {
    for (const body of ['hello', '/dismissed h1 x', '/Dismiss h1 x', ' /dismiss h1 x', '> /dismiss h1 x', '```\n/dismiss h1 x\n```', 'ok\n/dismiss h1 x', '/zforge\n/dismiss h1 x']) {
      expect(parseDismiss(body), body).toBeNull();
    }
  });
  it('asks for a space after /dismiss, as the workflow trigger does', () => {
    for (const body of ['/dismiss', '/dismiss\n', '/dismiss\th1 x', '/dismiss\nh1 x', '/dismiss\r\nh1 x']) {
      expect(parseDismiss(body), JSON.stringify(body)).toBeNull();
    }
  });
  it('takes the id, then the reason over every following line, as one line', () => {
    expect(parseDismiss('/dismiss h1 false alarm')).toEqual({ ok: true, id: 'h1', reason: 'false alarm' });
    expect(parseDismiss('/dismiss   F-3.a_b   two   spaces ')).toEqual({ ok: true, id: 'F-3.a_b', reason: 'two spaces' });
    expect(parseDismiss('/dismiss h1\r\nfalse alarm,\r\nsee the caller')).toEqual({ ok: true, id: 'h1', reason: 'false alarm, see the caller' });
    expect(parseDismiss('/dismiss h1 a /dismiss h2 b')).toEqual({ ok: true, id: 'h1', reason: 'a /dismiss h2 b' });
  });
  it('refuses no id, an id that is not a plain token, no reason, and a second /dismiss line', () => {
    for (const body of ['/dismiss ', '/dismiss   ', '/dismiss \n', '/dismiss bad$id reason', `/dismiss ${'x'.repeat(65)} reason`]) {
      expect(parseDismiss(body), body).toEqual({ ok: false, why: 'usage' });
    }
    for (const body of ['/dismiss h1', '/dismiss h1 \n  \n']) expect(parseDismiss(body), body).toEqual({ ok: false, why: 'no-reason' });
    for (const body of ['/dismiss h1 a\n/dismiss h2 b', '/dismiss h1 a\n\n  /dismiss h2 b', '/dismiss h1\n/dismiss']) {
      expect(parseDismiss(body), body).toEqual({ ok: false, why: 'several' });
    }
  });
});

describe('dismissable (S3, S5)', () => {
  const AT = '2026-12-20T10:00:00Z';
  it('accepts an open high, medium or low of the reviewer', () => {
    for (const severity of ['high', 'medium', 'low'] as const) {
      expect(dismissable(rec({ findings: [f({ severity })] }), 'h1', AT)).toEqual({ ok: true, finding: f({ severity }) });
    }
    expect(dismissable(rec({ findings: [], bodyOnly: [f({ line: undefined })] }), 'h1', AT).ok).toBe(true);
  });
  it('refuses an unknown id, a zforge-computed id, a decision and a closed finding, in that order', () => {
    expect(dismissable(rec(), 'nope', AT)).toEqual({ ok: false, why: 'unknown' });
    for (const id of ['findings-dropped', 'criteria-unverified', 'criteria-unmet', 'e2e-none-ran', 'e2e-app-start', 'e2e-port-in-use', 'e2e-install-failed', 'reviewer-changed-files']) {
      expect(dismissable(rec({ findings: [f({ id })] }), id, AT), id).toEqual({ ok: false, why: 'trusted' });
    }
    expect(dismissable(rec({ findings: [f({ severity: 'decision' })] }), 'h1', AT)).toEqual({ ok: false, why: 'decision' });
    expect(dismissable(rec({ findings: [f({ status: 'fixed' })] }), 'h1', AT)).toEqual({ ok: false, why: 'closed' });
    expect(dismissable(rec({ findings: [f({ severity: 'low', status: 'accepted' })] }), 'h1', AT)).toEqual({ ok: false, why: 'closed' });
    expect(dismissable(rec({ findings: [f({ status: 'fixed', closedBy: 'dismissed', dismissed: D })] }), 'h1', AT)).toEqual({ ok: false, why: 'closed' });
  });
  it('refuses a comment that is not newer than the round the finding was raised in', () => {
    expect(dismissable(rec(), 'h1', '2026-12-20T09:00:00Z')).toEqual({ ok: false, why: 'older' });
    expect(dismissable(rec(), 'h1', '2026-12-20T08:59:59Z')).toEqual({ ok: false, why: 'older' });
    expect(dismissable(rec(), 'h1', 'not a time')).toEqual({ ok: false, why: 'older' });
    // Raised in round 2: a comment written between round 1 and round 2 is older than the finding.
    const two = rec({ round: 2, at: '2026-12-20T11:00:00.000Z', findings: [f({ raisedRound: 2 })], history: [hist(1, '2026-12-20T09:00:00.000Z'), hist(2, '2026-12-20T11:00:00.000Z')] });
    expect(dismissable(two, 'h1', '2026-12-20T10:00:00Z')).toEqual({ ok: false, why: 'older' });
    expect(dismissable(two, 'h1', '2026-12-20T11:00:01Z').ok).toBe(true);
    // No raisedRound (a record written before the outcome fields): the oldest history entry counts.
    const { raisedRound: _r, ...old } = f();
    expect(dismissable({ ...two, findings: [old] }, 'h1', '2026-12-20T10:00:00Z').ok).toBe(true);
    // No history entry for the round: the record's own time counts.
    expect(dismissable({ ...two, history: [] }, 'h1', '2026-12-20T10:00:00Z')).toEqual({ ok: false, why: 'older' });
  });
});

describe('applyDismissal (S3, S4)', () => {
  it('closes the finding with who, when and why, and computes green again', () => {
    const before = rec({ findings: [f(), f({ id: 'l1', severity: 'low', status: 'accepted' })] });
    const out = applyDismissal(before, 'h1', D);
    expect(out.findings[0]).toEqual({ ...f(), status: 'fixed', closedRound: 1, closedBy: 'dismissed', dismissed: D });
    expect(out.green).toBe(true);
    expect({ ...out, findings: before.findings, green: false }).toEqual(before);
    expect(before.findings[0]!.status).toBe('open');
  });
  it('finds the finding in bodyOnly too, and is not green while another finding blocks', () => {
    const out = applyDismissal(rec({ findings: [f({ id: 'm1', severity: 'medium' })], bodyOnly: [f({ line: undefined })] }), 'h1', D);
    expect(out.bodyOnly[0]!.closedBy).toBe('dismissed');
    expect(out.green).toBe(false);
  });
  it('never turns a record with a decision green (Review Focus 3)', () => {
    const out = applyDismissal(rec({ findings: [f(), f({ id: 'd1', severity: 'decision', title: 'Which?' })] }), 'h1', D);
    expect(out.green).toBe(false);
  });
});

describe('readDismissals (S1, S3, S6)', () => {
  const results = (o: { outcomes: DismissOutcome[] }): [number, string, string | undefined][] => o.outcomes.map((x) => [x.comment, x.result, x.id]);

  it('applies the /dismiss of a person with write access and cleans the reason', async () => {
    const out = await readDismissals(gh([c(500, 'alice', 'looks fine to me'), c(501, 'alice', `/dismiss h1 false alarm @bob \u202esee ${'x'.repeat(600)}`)]), 7, rec(), {});
    expect(out.outcomes).toEqual([{ comment: 501, login: 'alice', result: 'dismissed', id: 'h1' }]);
    const d = out.rec.findings[0]!.dismissed!;
    expect({ ...d, reason: '' }).toEqual({ ...D, reason: '' });
    expect(d.reason.startsWith('false alarm ')).toBe(true);
    expect(d.reason).toHaveLength(500);
    expect(d.reason).not.toMatch(/@bob|\u202e/);
    expect(out.rec.findings[0]).toMatchObject({ status: 'fixed', closedRound: 1, closedBy: 'dismissed' });
    expect(out.rec.green).toBe(true);
    expect(out.rec.dismissReadTo).toBe(501);
  });
  it('scrubs a secret from the reason and leaves the url out when it is not a plain https URL', async () => {
    const out = await readDismissals(gh([c(501, 'alice', '/dismiss h1 the key sk-live-123456 is a test key', { url: 'javascript:alert(1)' })]), 7, rec(), {}, ['sk-live-123456']);
    expect(out.rec.findings[0]!.dismissed!.reason).not.toContain('sk-live-123456');
    expect('url' in out.rec.findings[0]!.dismissed!).toBe(false);
  });
  it('ignores a bot, the workflow\'s own account and a person without write access, with no lookup for a bot (Review Focus 1)', async () => {
    const g = gh([
      c(501, 'github-actions[bot]', '/dismiss h1 the builder says so'),
      c(502, 'helper', '/dismiss h1 an app says so', { bot: true }),
      c(503, 'bob', '/dismiss h1 read access only'),
      c(504, 'mallory', '/dismiss h1 no access at all'),
      c(505, 'not a login', '/dismiss h1 x'),
    ]);
    const out = await readDismissals(g, 7, rec(), {});
    expect(results(out)).toEqual([[501, 'ignored', undefined], [502, 'ignored', undefined], [503, 'ignored', undefined], [504, 'ignored', undefined], [505, 'ignored', undefined]]);
    expect(g.lookups).toEqual(['bob', 'mallory']);
    expect(out.rec).toEqual({ ...rec(), dismissReadTo: 505 });
  });
  it('refuses an edited comment, also one whose update time is missing', async () => {
    const out = await readDismissals(gh([
      c(501, 'alice', '/dismiss h1 was something else before', { updatedAt: '2026-12-20T10:05:00Z' }),
      { id: 502, login: 'alice', at: '2026-12-20T10:00:00Z', body: '/dismiss h1 no update time' },
    ]), 7, rec(), {});
    expect(results(out)).toEqual([[501, 'edited', undefined], [502, 'edited', undefined]]);
    expect(out.rec.findings[0]!.status).toBe('open');
  });
  it('refuses each bad command with its reason and changes no finding', async () => {
    const r = rec({ findings: [f(), f({ id: 'fx', status: 'fixed' }), f({ id: 'd1', severity: 'decision', title: 'Which?' }), f({ id: 'criteria-unmet' }), f({ id: 'late', raisedRound: 2 })],
      round: 2, at: '2026-12-20T11:00:00.000Z', history: [hist(1, '2026-12-20T09:00:00.000Z'), hist(2, '2026-12-20T11:00:00.000Z')] });
    const out = await readDismissals(gh([
      c(501, 'alice', '/dismiss bad$id x'),
      c(502, 'alice', '/dismiss h1'),
      c(503, 'alice', '/dismiss h1 a\n/dismiss fx b'),
      c(504, 'alice', '/dismiss nope not there'),
      c(505, 'alice', '/dismiss fx already fixed'),
      c(506, 'alice', '/dismiss d1 just decide'),
      c(507, 'alice', '/dismiss criteria-unmet not needed'),
      c(508, 'alice', '/dismiss late written before round 2'),
      // A reason of invisible characters only is empty after cleaning.
      c(509, 'alice', '/dismiss h1 \u200b\u200b'),
      c(510, 'alice', '/dismiss h1 <!-- -->'),
    ]), 7, r, {});
    expect(results(out)).toEqual([
      [501, 'usage', undefined], [502, 'no-reason', undefined], [503, 'several', undefined], [504, 'unknown', 'nope'], [505, 'closed', 'fx'],
      [506, 'decision', 'd1'], [507, 'trusted', 'criteria-unmet'], [508, 'older', 'late'], [509, 'no-reason', 'h1'], [510, 'dismissed', 'h1'],
    ]);
    expect(out.rec.findings[0]!.dismissed).toMatchObject({ comment: 510, reason: '&lt;!-- -->' });
    expect(out.rec.findings.map((x) => x.status)).toEqual(['fixed', 'fixed', 'open', 'open', 'open']);
  });
  it('handles comments in id order: two findings in one read, and a second /dismiss of the same finding is closed', async () => {
    const out = await readDismissals(gh([c(503, 'alice', '/dismiss h1 again'), c(502, 'carol', '/dismiss l1 style only'), c(501, 'alice', '/dismiss h1 false alarm')]), 7,
      rec({ findings: [f(), f({ id: 'l1', severity: 'low', title: 'Naming' })] }), {});
    expect(results(out)).toEqual([[501, 'dismissed', 'h1'], [502, 'dismissed', 'l1'], [503, 'closed', 'h1']]);
    expect(out.rec.findings.map((x) => x.dismissed?.login)).toEqual(['alice', 'carol']);
    expect(out.rec.green).toBe(true);
  });
  it('handles each comment once: nothing at or below the read mark is read again (Review Focus 2)', async () => {
    const comments = [c(501, 'alice', '/dismiss h1 it is fixed already'), c(502, 'alice', 'thanks')];
    const first = await readDismissals(gh(comments), 7, rec({ findings: [f({ status: 'fixed' })] }), {});
    expect(results(first)).toEqual([[501, 'closed', 'h1']]);
    // The finding is open again in a later round: the refused comment must not dismiss it now.
    const later = await readDismissals(gh(comments), 7, { ...first.rec, findings: [f()] }, {});
    expect(later.outcomes).toEqual([]);
    expect(later.rec.findings[0]!.status).toBe('open');
  });
  it('stops at a permission lookup that fails and leaves that comment for the next read', async () => {
    const before = rec();
    const out = await readDismissals(gh([c(501, 'carol', '/dismiss h1 false alarm'), c(502, 'alice', '/dismiss h1 false alarm')], { carol: new Error('HTTP 502'), alice: 'write' }), 7, before, {});
    expect(out.outcomes).toEqual([]);
    expect(out.rec).toBe(before);
  });
  it('handles at most DISMISS_MAX_PER_READ comments that need a permission lookup in one read', async () => {
    const many = Array.from({ length: 25 }, (_, i) => c(501 + i, 'alice', `/dismiss nope${i} x`));
    const out = await readDismissals(gh(many), 7, rec(), {});
    expect(out.outcomes).toHaveLength(DISMISS_MAX_PER_READ);
    expect(out.rec.dismissReadTo).toBe(520);
  });
  it('drops bot comments before the cap: 25 /dismiss comments of a bot, then a person\'s, which is handled in the same read', async () => {
    const bots = Array.from({ length: 25 }, (_, i) => c(501 + i, 'github-actions[bot]', `/dismiss h1 the builder says so ${i}`));
    const g = gh([...bots, c(526, 'alice', '/dismiss h1 false alarm')]);
    const out = await readDismissals(g, 7, rec(), {});
    expect(out.outcomes).toHaveLength(26);
    expect(out.outcomes.slice(0, 25).every((o) => o.result === 'ignored')).toBe(true);
    expect(out.outcomes[25]).toEqual({ comment: 526, login: 'alice', result: 'dismissed', id: 'h1' });
    expect(g.lookups).toEqual(['alice']);
    expect(out.rec.findings[0]!.closedBy).toBe('dismissed');
    expect(out.rec.dismissReadTo).toBe(526);
  });
  it('moves the read mark over bot comments for free, and stops before the first comment over the cap', async () => {
    const people = Array.from({ length: DISMISS_MAX_PER_READ }, (_, i) => c(501 + i, 'alice', `/dismiss nope${i} x`));
    const bots = Array.from({ length: 5 }, (_, i) => c(521 + i, 'helper', '/dismiss h1 an app says so', { bot: true }));
    const out = await readDismissals(gh([...people, ...bots, c(526, 'alice', '/dismiss h1 false alarm'), c(527, 'not a login', '/dismiss h1 x')]), 7, rec(), {});
    expect(out.outcomes).toHaveLength(DISMISS_MAX_PER_READ + 5);
    expect(out.rec.dismissReadTo).toBe(525);
    expect(out.rec.findings[0]!.status).toBe('open');
    // The next read starts at the person's comment.
    const next = await readDismissals(gh([...people, ...bots, c(526, 'alice', '/dismiss h1 false alarm'), c(527, 'not a login', '/dismiss h1 x')]), 7, out.rec, {});
    expect(next.outcomes.map((o) => [o.comment, o.result])).toEqual([[526, 'dismissed'], [527, 'ignored']]);
    expect(next.rec.dismissReadTo).toBe(527);
  });
  it('returns the record as it was when no /dismiss comment is new, and ignores a comment without an id', async () => {
    const before = rec();
    const out = await readDismissals(gh([c(500, 'alice', 'hello'), { login: 'alice', at: '2026-12-20T10:00:00Z', updatedAt: '2026-12-20T10:00:00Z', body: '/dismiss h1 x' }]), 7, before, {});
    expect(out).toEqual({ rec: before, outcomes: [] });
    expect(out.rec).toBe(before);
  });
});

describe('dismissReply (S6)', () => {
  const r = rec({ findings: [f({ status: 'fixed', closedRound: 1, closedBy: 'dismissed', dismissed: D }), f({ id: 'm1', severity: 'medium' }), f({ id: 'l1', severity: 'low' }), f({ id: 'l2', severity: 'low' })] });
  const refused = (why: string): string => `<!-- zforge:dismiss-answered 501 -->\n**Not dismissed.** The \`/dismiss\` of @alice (comment 501) was not applied: ${why}\n\n${DISMISS_HELP}`;
  it('says who dismissed what, and what is still open', () => {
    expect(dismissReply({ comment: 501, login: 'alice', result: 'dismissed', id: 'h1' }, r))
      .toBe('<!-- zforge:dismiss-answered 501 -->\nFinding `h1` (high) is dismissed by @alice (comment 501) and counts as closed.\n\nStill open: 0 high, 1 medium, 2 low. Comment `/zforge` if the change should go on now.');
  });
  it('says zforge goes on by itself only when no finding of any level is open', () => {
    const say = (open: ReviewRecord['findings']): string => dismissReply({ comment: 501, login: 'alice', result: 'dismissed', id: 'h1' },
      rec({ findings: [f({ status: 'fixed', closedRound: 1, closedBy: 'dismissed', dismissed: D }), ...open] }))!;
    expect(say([])).toContain('zforge goes on by itself when nothing else holds the change.');
    expect(say([f({ id: 'l1', severity: 'low' })])).not.toContain('goes on by itself');
    expect(say([f({ id: 'l1', severity: 'low' })])).toContain('1 low. Comment `/zforge` if the change should go on now.');
  });
  it('gives each refusal its reason and the help', () => {
    expect(DISMISS_HELP).toBe('To dismiss a finding of the AI reviewer, a person with write access writes `/dismiss <id> <reason>` as a new comment on the pull request, one finding per comment. The id is shown under each finding.');
    const o = (result: DismissOutcome['result'], id?: string): DismissOutcome => ({ comment: 501, login: 'alice', result, ...(id === undefined ? {} : { id }) });
    expect(dismissReply(o('usage'), r)).toBe(refused('it names no finding id.'));
    expect(dismissReply(o('no-reason', 'h1'), r)).toBe(refused('it gives no reason.'));
    expect(dismissReply(o('several'), r)).toBe(refused('it holds more than one /dismiss line.'));
    expect(dismissReply(o('edited'), r)).toBe(refused('the comment was edited; write it again as a new comment.'));
    expect(dismissReply(o('unknown', 'F9'), r)).toBe(refused('the latest review has no finding `F9`.'));
    expect(dismissReply(o('older', 'h1'), r)).toBe(refused('finding `h1` was raised after this comment was written; comment again if you mean it.'));
    expect(dismissReply(o('closed', 'h1'), r)).toBe(refused('finding `h1` is already closed.'));
    expect(dismissReply(o('decision', 'd1'), r)).toBe(refused('`d1` is a decision; answer it as its comment says.'));
    expect(dismissReply(o('trusted', 'criteria-unmet'), r)).toBe(refused('`criteria-unmet` is a check zforge makes itself; a person with write access can add the label `zforge:ai-review-override` to accept the review as it is.'));
  });
  it('says nothing to an ignored author', () => {
    expect(dismissReply({ comment: 501, login: 'bob', result: 'ignored' }, r)).toBeNull();
  });
});

describe('readDismissals with the real GhCliClient (S6)', () => {
  const results = (o: { outcomes: DismissOutcome[] }): [number, string, string | undefined][] => o.outcomes.map((x) => [x.comment, x.result, x.id]);
  const page = [{ id: 501, body: '/dismiss h1 false alarm', user: { login: 'carol', type: 'User' }, created_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-20T10:00:00Z', html_url: 'https://github.com/o/r/pull/7#issuecomment-501' }];
  const runner = (perm: { stdout: string; exitCode: number }): CommandRunner => async (_cmd, args) =>
    args.some((a) => a.endsWith('/permission')) ? perm : { stdout: JSON.stringify([page]), exitCode: 0 };
  const WRITE = { stdout: JSON.stringify({ permission: 'write', role_name: 'write' }), exitCode: 0 };

  it('a lookup that fails (not a 404) does not use up the comment; the next read dismisses it', async () => {
    const before = rec();
    const bad = await readDismissals(new GhCliClient(runner({ stdout: '{"message":"Server Error","status":"502"}', exitCode: 1 }), 'o/r'), 7, before, {});
    expect(bad.outcomes).toEqual([]);
    expect(bad.rec).toBe(before);
    expect(bad.rec.dismissReadTo).toBeUndefined();
    const good = await readDismissals(new GhCliClient(runner(WRITE), 'o/r'), 7, bad.rec, {});
    expect(results(good)).toEqual([[501, 'dismissed', 'h1']]);
    expect(good.rec.dismissReadTo).toBe(501);
  });
  it('a 404 means no access: the comment is ignored and the mark moves', async () => {
    const out = await readDismissals(new GhCliClient(runner({ stdout: '{"message":"Not Found","status":"404"}', exitCode: 1 }), 'o/r'), 7, rec(), {});
    expect(results(out)).toEqual([[501, 'ignored', undefined]]);
    expect(out.rec.dismissReadTo).toBe(501);
    expect(out.rec.findings[0]!.status).toBe('open');
  });
});

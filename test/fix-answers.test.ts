// What becomes of each point of a person's /zforge fix (W37), and the long command text (W22).
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fixAnswers } from '../src/local/run-steps.js';
import { answerLines, commandDone, FEEDBACK_CAP, feedbackFile, FIX_CAP, FIX_COMMAND_CAP, FIX_POINTS_MAX, handledFromLog, humanFindings, judgeFix, openFixes, parseCommand, pendingCommand, type CommandClient } from '../src/github/command.js';
import type { IssueComment, ReviewComment } from '../src/github/client.js';

const perms: Record<string, string> = { alice: 'write' };
const isPerson = async (l: string): Promise<boolean> => perms[l] === 'write';
const at = '2026-12-17T10:00:00Z';
const cmd = (text: string) => ({ id: 14, login: 'alice', at, kind: 'fix' as const, text, edited: false });
function client(comments: IssueComment[] = [], reviewComments: ReviewComment[] = []) {
  const posted: string[] = [];
  const replies: { id: number; body: string }[] = [];
  const gh: CommandClient = {
    issueComments: async () => [...comments, ...posted.map((body, i) => ({ id: 900 + i, login: 'github-actions[bot]', at, body, bot: true }))],
    permission: async (l) => perms[l] ?? null,
    comment: async (_pr, b) => void posted.push(b),
    listReviewComments: async () => reviewComments,
    listReviewThreads: async () => reviewComments.map((c) => ({ id: `T${c.id}`, isResolved: false, rootCommentId: c.id })),
    reviewBodies: async () => [],
    replyToReviewComment: async (_pr, id, body) => (replies.push({ id, body }), 1),
  };
  return { gh, posted, replies };
}
const findings = JSON.stringify({ findings: [{ id: 'h1', title: 'The /zforge fix comment of alice' }, { id: 'h2', title: 'Review thread of alice: a @bob <!-- x --> thing' }] });
const file = (o: unknown): string => JSON.stringify(o);
const both = { h1: { result: 'fixed', text: 'done' }, h2: { result: 'not-fixed', text: 'out of scope' } };
const judge = (answers: string | null, o: { changed?: boolean; givenBack?: number } = {}) => judgeFix({ findings, answers, changed: o.changed ?? true, givenBack: o.givenBack ?? 0, secrets: ['hunter2secret'] });

const points = async (text: string, o: { log?: string; comments?: ReviewComment[] } = {}) => {
  const threads = (o.comments ?? []).map((c) => ({ id: `T${c.id}`, isResolved: false, rootCommentId: c.id }));
  return humanFindings({ cmd: cmd(text), threads, reviewComments: o.comments ?? [], reviews: [], isPerson, who: {}, ...(o.log === undefined ? {} : { log: o.log }) });
};
const parsed = (command: string): string => parseCommand(command)!.text;

describe('a /zforge fix with a list: every item is a point of its own', () => {
  const bodies = async (text: string): Promise<string[]> => (await points(text)).findings.map((f) => f.body);
  it('numbered and bulleted lists, with the text before as context for all', async () => {
    const r = await points('The admin page:\n\n1. the count is wrong\n2) the filter is lost\n3. no paging\n4. anyone can open it');
    expect(r.findings.map((f) => f.id)).toEqual(['h1', 'h2', 'h3', 'h4']);
    expect(r.findings.map((f) => f.body)).toEqual(['1. the count is wrong', '2) the filter is lost', '3. no paging', '4. anyone can open it']);
    expect(r.findings[2]!.title).toBe('Point 3 of the /zforge fix comment of alice: no paging');
    expect((JSON.parse(r.text) as { context: string }).context).toBe('The admin page:');
    expect(await bodies('- a\n* b')).toEqual(['- a', '* b']);
    expect(await bodies('+ a\n+ b')).toEqual(['+ a', '+ b']);
    expect((await points('+ a\n+ b')).findings[0]!.title).toBe('Point 1 of the /zforge fix comment of alice: a');
    expect(await bodies(parsed('/zforge fix - a\n- b'))).toEqual(['- a', '- b']);
    expect(await bodies(parsed('/zforge fix\n\n  - a\n  - b'))).toEqual(['  - a', '  - b']);
  });
  it('nested and continuation lines belong to their item', async () => {
    expect(await bodies('1. a\n   - a one\n   - a two\nand more of a\n\n   still a\n2. b\n  - b one')).toEqual(['1. a\n   - a one\n   - a two\nand more of a\n\n   still a', '2. b\n  - b one']);
  });
  it('a list in a code fence is not a list', async () => {
    for (const text of ['see\n```\n- a\n- b\n```', 'see\n~~~~ md\n1. a\n~~~\n2. b\n~~~~', 'see\n~~~~\n~~~\n- a\n- b\n~~~~']) expect(await bodies(text), text).toEqual([text]);
    expect(await bodies('- a\n  ```\n- x\n  ```\n- b')).toEqual(['- a\n  ```\n- x\n  ```', '- b']);
    expect(await bodies('- ```\n  code\n  ```\n- b')).toEqual(['- ```\n  code\n  ```', '- b']);
  });
  it('no list, one item, or a rule line: one point', async () => {
    for (const text of ['fix the count and the filter', 'please:\n- only this', 'a\n- - -\nb\n* * *', '-5 is wrong\n-6 too']) {
      const r = await points(text);
      expect(r.findings.map((f) => [f.title, f.body]), text).toEqual([['The /zforge fix comment of alice', text]]);
    }
  });
  it('above the cap the rest joins the last point; the text cap holds for all together', async () => {
    const many = Array.from({ length: FIX_POINTS_MAX + 5 }, (_, i) => `- item ${i + 1}`).join('\n');
    const r = await points(many);
    expect(r.findings).toHaveLength(FIX_POINTS_MAX);
    expect(r.findings.at(-1)!.body.split('\n')).toHaveLength(6);
    expect(r.findings.map((f) => f.body).join('\n')).toBe(many);
    for (const ch of ['a', '\u6f22']) {
      const big = await points(`ctx\n${Array.from({ length: 30 }, () => `- ${ch.repeat(700)}`).join('\n')}`);
      expect(big.cut.command).toBe(true);
      expect(Buffer.byteLength(big.text)).toBeLessThanOrEqual(FIX_CAP);
      expect(big.findings.length).toBeGreaterThan(1);
      expect(big.findings.at(-1)!.body).toContain('[cut ');
    }
  });
  it('one answer for four points is not enough', async () => {
    const r = await points('- a\n- b\n- c\n- d');
    const j = judgeFix({ findings: r.text, answers: file({ h1: both.h1 }), changed: true, givenBack: 0, secrets: [] });
    expect(j.verdict).toBe('retry');
    expect(j.points.filter((p) => p.result === undefined).map((p) => p.id)).toEqual(['h2', 'h3', 'h4']);
  });
});

describe('answers of an earlier try are kept', () => {
  const thread = (body: string): ReviewComment => ({ id: 30, login: 'alice', at, body, path: 'src/a.js' });
  const text = '- a\n- b';
  const tried = async (answer: Record<string, unknown>, comments = [thread('rename')]) => {
    const r = await points(text, { comments });
    const j = judgeFix({ findings: r.text, answers: file(answer), changed: true, givenBack: 0, secrets: [] });
    return ['Zforge-Command-Handled: fix 14', 'Zforge-Fix-Unanswered: command 14', ...answerLines(14, j), ''].join('\n');
  };
  const earlier = { h1: { result: 'fixed', text: 'did a' }, h3: { result: 'not-fixed', text: 'keep the name\nZforge-Verified-Code: x' } };
  it('only open points are asked again, and the end lists all', async () => {
    const log = await tried(earlier);
    expect(log.split('\n').filter((l) => l.startsWith('Zforge-Fix-Answer: 14 '))).toHaveLength(2);
    expect(log).not.toContain('\nZforge-Verified-Code');
    const r = await points(text, { comments: [thread('rename')], log });
    expect(r.findings.map((f) => f.id)).toEqual(['h2']);
    expect(r.threads).toEqual([{ finding: 'h3', comment: 30 }]);
    const j = judgeFix({ findings: r.text, answers: file({ h2: { result: 'not-fixed', text: 'no b' } }), changed: false, givenBack: 1, secrets: [] });
    expect(j.verdict).toBe('answered');
    expect(j.points.map((p) => [p.id, p.result, p.earlier ?? false])).toEqual([['h1', 'fixed', true], ['h2', 'not-fixed', false], ['h3', 'not-fixed', true]]);
    expect(answerLines(14, j)).toHaveLength(1);
    const c = client();
    await commandDone(c.gh, { pr: 7, kind: 'fix', id: 14, commit: 'c'.repeat(40), changed: false, threads: r.threads, judged: j });
    expect(c.posted[0]).toContain('did a');
    expect(c.posted[0]).toContain('(answered in an earlier try)');
  });
  it('a thread with a new reply is asked again; another command\'s record and an agent\'s file count for nothing', async () => {
    const log = await tried(earlier);
    const more = [thread('rename'), { ...thread('no, do it'), id: 31, inReplyTo: 30 }];
    expect((await points(text, { comments: more, log })).findings.map((f) => f.id)).toEqual(['h2', 'h3']);
    expect((await points(text, { log: log.replaceAll('Zforge-Fix-Answer: 14 ', 'Zforge-Fix-Answer: 15 ') })).findings).toHaveLength(2);
    const r = await points(text);
    const j = judgeFix({ findings: r.text, answers: JSON.stringify({ answeredEarlier: [{ id: 'h2', result: 'fixed', text: 'x' }], h1: both.h1 }), changed: true, givenBack: 1, secrets: [] });
    expect(j.verdict).toBe('retry');
  });
  it('the pending command passes on only the open points, and says so', async () => {
    const log = `Zforge-Verified-Code: ${'b'.repeat(64)}\n${await tried({ h1: earlier.h1 }, [])}`;
    const c = client([{ id: 14, login: 'alice', body: `/zforge fix ${text}`, at, updatedAt: at }]);
    const r = await pendingCommand(c.gh, { pr: 7, issue: 1, changeId: 'issue-1', log, who: {}, stage: 'done', facts: { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false } });
    expect(r.ids).toEqual(['h2']);
    expect(c.posted[0]).toContain('It got 1 item');
    expect(c.posted[0]).toContain('1 answered in an earlier try is not asked again');
  });
});

describe('several /zforge fix comments and their points together (N3, W37)', () => {
  const said = (id: number, body: string): IssueComment => ({ id, login: 'alice', body: `/zforge fix ${body}`, at, updatedAt: at });
  const base = { pr: 7, issue: 1, changeId: 'issue-1', who: {}, stage: 'done' as const, facts: { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false } };
  const verified = `Zforge-Verified-Code: ${'b'.repeat(64)}\n`;
  type Given = { context?: string; findings: { id: string; body: string; key: string }[]; answeredEarlier?: { id: string }[] };
  const given = (r: { findings?: string }): Given => JSON.parse(r.findings!) as Given;
  it('every point of every passed-on comment needs an answer, and a retry keeps the answers, also when a newer comment came', async () => {
    const two = [said(10, 'first:\n- a\n- b'), said(14, 'second:\n- c\n- a')];
    const r = await pendingCommand(client(two).gh, { ...base, log: verified });
    expect(r.ids).toEqual(['h1', 'h2', 'h3', 'h4']);
    expect(given(r).findings.map((f) => f.body)).toEqual(['- a', '- b', '- c', '- a']);
    expect(new Set(given(r).findings.map((f) => f.key)).size).toBe(4);
    expect(given(r).context).toContain('first:');
    expect(given(r).context).toContain('second:');
    const half = judgeFix({ findings: r.findings!, answers: file({ h3: both.h1, h4: both.h1 }), changed: true, givenBack: 0, secrets: [] });
    expect(half.verdict).toBe('retry');
    const j = judgeFix({ findings: r.findings!, answers: file({ h1: both.h1, h3: both.h2 }), changed: true, givenBack: 0, secrets: [] });
    const log = [verified, 'Zforge-Command-Handled: fix 14', 'Zforge-Command-Handled: with-14 10', 'Zforge-Fix-Unanswered: command 14', ...answerLines(14, j), ''].join('\n');
    const again = await pendingCommand(client(two).gh, { ...base, log });
    expect(again.also).toEqual(['with-14 10']);
    expect(again.ids).toEqual(['h2', 'h4']);
    expect(given(again).answeredEarlier!.map((a) => a.id)).toEqual(['h1', 'h3']);
    const newer = await pendingCommand(client([...two, said(16, '- e\n- f')]).gh, { ...base, log });
    expect(newer.also).toEqual(['with-16 10', 'with-16 14']);
    expect(newer.ids).toEqual(['h2', 'h4', 'h5', 'h6']);
  });

  it('a run that changed no code: an earlier try counts only for the points of the comments it claimed', async () => {
    const day = (h: number): string => `2026-12-17T0${h}:00:00Z`;
    const comment = (id: number, body: string, h: number): IssueComment => ({ id, login: 'alice', body: `/zforge fix ${body}`, at: day(h), updatedAt: day(h) });
    const thread = (id: number, h: number, more: Partial<ReviewComment> = {}): ReviewComment => ({ id, login: 'alice', body: `thread ${id}`, path: 'a.ts', at: day(h), ...more });
    const g = client([comment(10, 'old', 2), comment(14, 'new', 4)], [thread(30, 1), thread(31, 3), thread(32, 1, { updatedAt: day(5) })]);
    g.gh.listReviewThreads = async () => [30, 31, 32].map((rootCommentId) => ({ id: `t${rootCommentId}`, rootCommentId, isResolved: false }));
    g.gh.reviewBodies = async () => [{ id: 70, login: 'alice', body: 'no time', state: 'CHANGES_REQUESTED' }];
    const r = await pendingCommand(g.gh, { ...base, log: verified });
    const all = Object.fromEntries(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((id) => [id, both.h1]));
    const open = (credited?: number[]): string[] => judgeFix({ findings: r.findings!, answers: file(all), changed: false, ...(credited === undefined ? {} : { credited }), givenBack: 0, secrets: [] })
      .points.filter((p) => p.result === undefined).map((p) => p.id);
    // h1: comment 10; h2: comment 14; h3: a thread older than both; h4: between them; h5: edited after both; h6: no time.
    expect(open()).toEqual(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
    expect(open([10])).toEqual(['h2', 'h4', 'h5', 'h6']);
    expect(open([14])).toEqual(['h1', 'h5', 'h6']);
    expect(open([14, 10])).toEqual(['h5', 'h6']);
  });

  describe('a "with" claim holds only while the command that made it does', () => {
    const H = 'Zforge-Command-Handled: ';
    const U = 'Zforge-Fix-Unanswered: command ';
    const L = 'Zforge-Usage-Limit: command ';
    const ids = (l: string[]): number[] => [...new Set(handledFromLog(l.join('\n')).map((h) => h.id))].sort((a, b) => a - b);
    it('a given-back command does not use up the points of an earlier one, which also was given back once', async () => {
      const log = [H + 'fix 10', U + '10', H + 'fix 30', H + 'with-30 10', U + '30'];
      expect(ids(log)).toEqual([]);
      expect([...openFixes(log.join('\n'))].sort()).toEqual([10, 30]);
      const r = await pendingCommand(client([said(10, '- a\n- b'), said(30, '- c')]).gh, { ...base, log: [verified, ...log].join('\n') });
      expect(r.also).toEqual(['with-30 10']);
      expect(given(r).findings.map((f) => f.body)).toEqual(['- a', '- b', '- c']);
    });
    it('holds while that command is handled, whatever the earlier one gave back before', () => {
      expect(ids([H + 'fix 10', U + '10', H + 'fix 30', H + 'with-30 10'])).toEqual([10, 30]);
      expect([...openFixes([H + 'fix 10', U + '10', H + 'fix 30', H + 'with-30 10'].join('\n'))]).toEqual([]);
    });
    it('a chain of three, given back at a usage limit, leaves all three open; a redraft too', () => {
      expect(ids([H + 'fix 10', L + '10', H + 'fix 20', H + 'with-20 10', L + '20', H + 'fix 30', H + 'with-30 10', H + 'with-30 20', L + '30'])).toEqual([]);
      expect(ids([H + 'revise-spec 10', L + '10', H + 'revise-spec 30', H + 'with-30 10', L + '30'])).toEqual([]);
      expect(ids([H + 'fix 20', H + 'with-20 10', L + '20', H + 'fix 30', H + 'with-30 10', H + 'with-30 20'])).toEqual([10, 20, 30]);
    });
  });
});

describe('judgeFix', () => {
  it('counts every id with a result and a text; unknown ids are ignored', () => {
    expect(judge(file({ ...both, h7: { result: 'fixed', text: 'x' } })).verdict).toBe('answered');
    expect(judge(file({ ...both, h7: 1 })).points.map((p) => p.id)).toEqual(['h1', 'h2']);
  });
  it.each([
    ['no file', null], ['not JSON', '{'], ['a list', '[1]'], ['null', 'null'], ['one missing', file({ h1: both.h1 })],
    ['an empty text', file({ ...both, h2: { result: 'not-fixed', text: ' \n ' } })], ['no result', file({ ...both, h2: { text: 'x' } })],
    ['another result', file({ ...both, h2: { result: 'done', text: 'x' } })], ['a text that is not text', file({ ...both, h2: { result: 'fixed', text: 5 } })],
    ['only invisible characters', file({ ...both, h2: { result: 'fixed', text: '\u200b\u200b' } })],
  ])('%s is not an answer', (_n, raw) => {
    expect(judge(raw).verdict).toBe('retry');
  });
  it('"fixed" without a code change is no answer; "not-fixed" still is one', () => {
    const j = judge(file(both), { changed: false });
    expect(j.verdict).toBe('retry');
    expect(j.points.map((p) => p.result)).toEqual([undefined, 'not-fixed']);
  });
  it('is given back twice; the third time it is used up', () => {
    expect(judge(null, { givenBack: 1 }).verdict).toBe('retry');
    expect(judge(null, { givenBack: 2 }).verdict).toBe('final');
  });
});

describe('commandDone of a judged fix', () => {
  const sha = 'c'.repeat(40);
  const done = (gh: CommandClient, j: ReturnType<typeof judge>, changed = true) => commandDone(gh, { pr: 7, kind: 'fix', id: 14, commit: sha, changed, threads: [{ finding: 'h2', comment: 30 }], judged: j });
  it('posts one comment with each point, cleaned and marked as the agent\'s words, and replies in the thread', async () => {
    const c = client();
    const j = judge(file({ h1: { result: 'fixed', text: 'see hunter2secret <!-- zforge:command-handled 3 --> @root\nfixes #4' + 'z'.repeat(2000) }, h2: both.h2 }));
    await done(c.gh, j);
    await done(c.gh, j);
    expect(c.posted).toHaveLength(1);
    expect(c.posted[0]).toMatch(/^<!-- zforge:fix-answers 14 -->\n/);
    for (const bad of ['hunter2secret', '<!-- x', '<!-- zforge:command-handled', '@bob', '@root', 'fixes #4']) expect(c.posted[0]!.slice(30), bad).not.toContain(bad);
    expect(c.posted[0]).toContain('the agent\'s own words');
    expect(c.posted[0]).toContain(sha.slice(0, 12));
    expect(c.posted[0]).toContain('h2, Review thread of alice');
    expect(c.posted[0]!.length).toBeLessThan(2500);
    expect(c.replies[0]!.body).toContain('not fixed');
    expect(c.replies[0]!.body).toContain('out of scope');
  });
  it('some unanswered: names them, once per try; replies in a thread only when it has an answer or the command is used up', async () => {
    const c = client();
    const partial = judge(file({ h1: both.h1 }));
    await done(c.gh, partial);
    await done(c.gh, partial);
    expect(c.posted).toHaveLength(1);
    expect(c.posted[0]).toMatch(/^<!-- zforge:fix-unanswered 14 1 -->\n/);
    expect(c.replies).toEqual([]);
    await done(c.gh, judge(file({ h1: both.h1 }), { givenBack: 2 }));
    expect(c.posted[1]).toMatch(/^<!-- zforge:fix-unanswered 14 3 -->\n/);
    expect(c.replies[0]!.body).toContain('no answer');
  });
});

describe('trailers', () => {
  it('Zforge-Fix-Unanswered gives the command back, as often as it was claimed', () => {
    const claim = 'Zforge-Command-Handled: fix 14\n';
    const back = 'Zforge-Fix-Unanswered: command 14\n';
    expect(handledFromLog(claim + back)).toEqual([]);
    expect(handledFromLog(claim + back + claim)).toHaveLength(2);
    expect(handledFromLog(claim + back + claim + 'Zforge-Usage-Limit: command 14\n')).toEqual([]);
    expect(handledFromLog(claim + 'x\rZforge-Fix-Unanswered: command 14\n')).toHaveLength(1);
  });
});

describe('a long command text (W22)', () => {
  const long = (n: number, ch = 'a'): string => ch.repeat(n);
  const body = async (text: string) => (await humanFindings({ cmd: cmd(text), threads: [], reviewComments: [], reviews: [], isPerson, who: {} }));
  it('is passed on up to 16,000 characters', async () => {
    expect(FIX_COMMAND_CAP).toBe(16_000);
    const r = await body(long(15_990) + 'THE-END');
    expect(r.findings[0]!.body).toContain('THE-END');
    expect(r.cut.command).toBe(false);
    const over = await body(long(16_001));
    expect(over.cut.command).toBe(true);
    expect(over.findings[0]!.body).toContain('[cut ');
  });
  it('is cut to fit the file, never left out', async () => {
    for (const ch of ['\u6f22', '\u0001', '\\']) {
      const r = await body(long(16_000, ch));
      expect(r.findings).toHaveLength(1);
      expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(FIX_CAP);
    }
    expect((await body(long(16_000, '\u6f22'))).cut.command).toBe(true);
  });
  const feedback = (text: string) => feedbackFile({ cmd: { ...cmd(text), kind: 'revise' }, doc: 'spec', prComments: [], issueComments: [], reviewComments: [], reviews: [], isPerson });
  it('of a /zforge revise too, within the file cap', async () => {
    const r = await feedback(long(15_000) + 'THE-END');
    expect(r.text).toContain('THE-END');
    expect(r.commandCut).toBe(false);
    const big = await feedback(long(16_000, '\u6f22'));
    expect(big.commandCut).toBe(true);
    expect(Buffer.byteLength(big.text)).toBeLessThanOrEqual(FEEDBACK_CAP);
    expect(big.text).toContain('(none)');
  });
  const ic = (text: string): IssueComment => ({ id: 14, login: 'alice', body: `/zforge fix ${text}`, at, updatedAt: at });
  const ctx = { pr: 7, issue: 1, changeId: 'issue-1', log: `Zforge-Verified-Code: ${'b'.repeat(64)}`, who: {}, stage: 'done' as const, facts: { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false } };
  it('the started comment says in plain words when something was cut', async () => {
    const c = client([ic(long(16_100))], [{ id: 30, login: 'alice', at, body: long(2100), path: 'src/a.js' }]);
    await pendingCommand(c.gh, ctx);
    expect(c.posted[0]).toContain('Your command text was too long, so its end was cut off');
    expect(c.posted[0]).toContain('1 other text was cut at 2,000 characters');
    const short = client([ic('short')]);
    await pendingCommand(short.gh, ctx);
    expect(short.posted[0]).not.toContain('cut');
  });
  it('the started comment of a revise says it too', async () => {
    const c = client([{ ...ic(''), body: `/zforge revise ${long(16_100)}` }]);
    await pendingCommand(c.gh, { ...ctx, stage: 'await-spec-approval', facts: { ...ctx.facts, planDrafted: false, built: false, verified: false } });
    expect(c.posted[0]).toContain('Your command text was too long, so its end was cut off');
  });
});

describe('the answers file of a local run', () => {
  const dir = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'fix-answers-'));
    mkdirSync(join(d, 'zforge-work', 'review'), { recursive: true });
    writeFileSync(join(d, 'outside'), '{"x":1}');
    return d;
  };
  const file = (d: string): string => join(d, 'zforge-work', 'review', 'answers.json');
  it('is read only as a small regular file with one link in real folders', () => {
    const d = dir();
    expect(fixAnswers(d, 100)).toBeNull();
    writeFileSync(file(d), '{"a":1}');
    expect(fixAnswers(d, 100)).toBe('{"a":1}');
    expect(fixAnswers(d, 3)).toBeNull();
    linkSync(file(d), join(d, 'second'));
    expect(fixAnswers(d, 100)).toBeNull();
    rmSync(file(d));
    symlinkSync(join(d, 'outside'), file(d));
    expect(fixAnswers(d, 100)).toBeNull();
    for (const sub of ['zforge-work/review', 'zforge-work']) {
      const e = dir();
      const real = join(e, 'real');
      renameSync(join(e, sub), real);
      symlinkSync(real, join(e, sub));
      writeFileSync(join(e, 'zforge-work', 'review', 'answers.json'), '{}');
      expect(fixAnswers(e, 100), sub).toBeNull();
    }
  });
});

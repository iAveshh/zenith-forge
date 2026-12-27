import { describe, expect, it } from 'vitest';
import { GhCliClient, type CommandRunner, type HeadPr } from '../src/github/client.js';
import {
  blockedStop, factTitle, featureContext, FEATURE_CAP, FEATURE_HEADER, featureFile, PART_CAP, partsStop, postOnce, readRelations, relationFacts, relationLines,
  type Relations, type RelationsClient, type RelIssue,
} from '../src/github/relations.js';
import { changeSummary, parentUnreadStop, parseSnapshot, readTicket, recordHasParent, snapshotOf, snapshotRecord, ticketSig } from '../src/github/ticket.js';
import { buildPrText } from '../src/cli/pr-body.js';
import { zforgeConfigSchema } from '../src/config/schema.js';

const iss = (number: number, title: string, o: Partial<RelIssue> = {}): RelIssue => ({ number, title, body: '', state: 'open', reason: null, sameRepo: true, ...o });
const pr = (number: number, state: 'open' | 'closed', merged = false, headRepo = 'o/r'): HeadPr => ({ number, state, merged, headRepo });

/** A relations client: the parent's parts 51..54 (52 is the ticket), 51 merged in #57, 54 with an open PR #61. */
function fake(o: { blockers?: RelIssue[]; own?: RelIssue[]; parts?: RelIssue[] | null; prs?: Record<number, HeadPr[]>; fail?: boolean } = {}): RelationsClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    issueParent: async () => iss(50, 'Big feature'),
    issueRelations: async (n) => {
      calls.push(`relations ${n}`);
      if (o.fail) throw new Error('graphql failed');
      return {
        ownParts: o.own ?? [],
        blockers: o.blockers ?? [],
        parentParts: o.parts === undefined ? [iss(51, 'Part one', { state: 'closed', reason: 'completed' }), iss(52, 'Part two'), iss(53, 'Part three'), iss(54, 'Part four')] : o.parts,
      };
    },
    pullsByHead: async (b) => {
      calls.push(`pulls ${b}`);
      const m = Number(/issue-(\d+)$/.exec(b)![1]);
      return o.prs?.[m] ?? (m === 51 ? [pr(57, 'closed', true), pr(70, 'closed', true, 'fork/r')] : m === 54 ? [pr(61, 'open'), pr(99, 'open', false, 'evil/r')] : []);
    },
  };
}

describe('relations (item 5)', () => {
  it('facts lines: part of, depends on, siblings; numbers only from the API, titles defanged', async () => {
    const gh = fake({ blockers: [iss(51, 'Part one', { state: 'closed', reason: 'completed' })] });
    const r = await readRelations(gh, 52, iss(50, 'Big feature'), 'o/r');
    expect(relationLines(r)).toEqual([
      'Part of #50: Big feature (part 2 of 4)',
      'Depends on: #51 (merged in #57)',
      'Siblings: #51 merged (#57) · #52 this change · #53 open, not started · #54 open, PR #61',
    ]);
    // The ticket's own pull request is never looked up; fork pull requests never count (M8).
    expect(gh.calls).not.toContain('pulls zforge/issue-52');
  });

  it('a title is one line of at most 80 characters, without mentions, links, closing keywords or HTML', () => {
    const t = factTitle(`Fixes #12 for @alice <!-- x -->\nsee o/r#3 ${'y'.repeat(100)}`);
    expect(t).not.toMatch(/#\d|@[a-z]|<!--|\n/);
    expect(t).not.toMatch(/\bFixes\b/);
    expect(t.replace(/​/g, '').length).toBeLessThanOrEqual(80 + 4);
  });

  it('another repository: the parent is not read, a blocker shows no number or title, and its state counts for the stop', async () => {
    const other = await readRelations(fake(), 52, iss(50, 'Elsewhere', { sameRepo: false }), 'o/r');
    expect(relationLines(other)).toEqual(['Part of an issue in another repository (not read)']);
    expect(featureFile(other, new Map(), 'main')).toBeNull();
    const r = await readRelations(fake({ blockers: [iss(9, 'Secret title', { sameRepo: false })] }), 52, null, 'o/r');
    expect(relationLines(r)).toEqual(['Depends on: an issue in another repository (open)']);
    const stop = blockedStop(r)!;
    expect(stop).toContain('blocked by an issue in another repository');
    expect(stop).not.toContain('Secret');
  });

  it('a blocker not closed stops with one comment saying to re-add the label; closed (even not planned) does not', async () => {
    const r = await readRelations(fake({ blockers: [iss(55, 'One'), iss(53, 'Three', { state: 'closed', reason: 'not_planned' })] }), 52, iss(50, 'F'), 'o/r');
    expect(relationLines(r)).toContain('Depends on: #55 (open), #53 (closed, not planned)');
    expect(blockedStop(r)).toBe('<!-- zforge:blocked 55 -->\n**zforge stopped: this ticket is blocked by #55, not closed yet.**\n\n> [!WARNING]\n> **What to do:** when the blocking issue is closed (merged), remove the label `zforge` from this ticket and add it again.\n\nThe agent was not run.');
    // c5: the marker names the label event, so a re-label of a still-blocked ticket is answered again.
    expect(blockedStop(r, '123')!.split('\n')[0]).toBe('<!-- zforge:blocked 55 label 123 -->');
    expect(blockedStop(r, '456')!.split('\n')[0]).not.toBe(blockedStop(r, '123')!.split('\n')[0]);
    const done = await readRelations(fake({ blockers: [iss(53, 'Three', { state: 'closed', reason: 'not_planned' })] }), 52, iss(50, 'F'), 'o/r');
    expect(blockedStop(done)).toBeNull();
  });

  it('the zforge label on an issue with open parts in this repository is refused; all parts closed: an ordinary ticket', async () => {
    const parent = await readRelations(fake({ own: [iss(60, 'a'), iss(61, 'b', { state: 'closed' }), iss(62, 'c', { sameRepo: false })], parts: null }), 59, null, 'o/r');
    expect(partsStop(parent)).toContain('this ticket is a feature split into parts, with 1 open sub-issue.**\n\n> [!WARNING]\n> **What to do:** add the label `zforge` to the parts');
    const closed = await readRelations(fake({ own: [iss(61, 'b', { state: 'closed' })], parts: null }), 59, null, 'o/r');
    expect(partsStop(closed)).toBeNull();
  });

  it('a relation read that fails says "not read" and stops nothing (never invents relations)', async () => {
    const r = await readRelations(fake({ fail: true, blockers: [iss(51, 'x')] }), 52, iss(50, 'Big feature'), 'o/r');
    expect(relationLines(r)).toEqual(['Part of #50: Big feature', 'Relations: not read (the sub-issues and dependencies could not be read from GitHub)']);
    expect(blockedStop(r)).toBeNull();
    expect(partsStop(r)).toBeNull();
    // A client without the reads (a test double) reads none; a failing parent read says not read too.
    expect(await relationFacts({}, 52, 'o/r')).toEqual(['Relations: not read (the sub-issues and dependencies could not be read from GitHub)']);
    expect(await relationFacts({ ...fake(), issueParent: async () => { throw new Error('x'); } }, 52, 'o/r')).toHaveLength(1);
  });

  it('feature.md: header, the parts, the merged parts\' spec and pr sections from the default branch, the parent last; capped', async () => {
    const blobs: string[] = [];
    const spec = '# Spec\n\n## Problem\nP\n\n## Goals\nShow sizes.\n\n## Design\nA helper.\n\n## Acceptance criteria\n- shows TB\n\n## Open questions\nNone\n';
    const prmd = '# PR\n\n## Why\nW\n\n## What changed\nAdded fmt().\n\n## Out of scope\nPB.\n';
    const f = await featureContext(fake(), {
      n: 52, parent: iss(50, 'Big feature', { body: 'The whole feature. @bob please' }), repo: 'o/r', defaultBranch: 'main',
      blob: async (m, name) => (blobs.push(`${m}/${name}`), name === 'spec.md' ? spec : prmd),
    });
    expect(blobs).toEqual(['51/spec.md', '51/pr.md']);
    const t = f.feature!;
    expect(t.startsWith(`${FEATURE_HEADER}\n`)).toBe(true);
    expect(t).toContain('part 2 of 4 of a feature');
    expect(t).toContain('- issue 51 (merged (#57)): Part one');
    expect(t).toContain('### Its spec: Goals\n\nShow sizes.');
    expect(t).toContain('### Its spec: Acceptance criteria\n\n- shows TB');
    expect(t).toContain('### Its pull request: What changed\n\nAdded fmt().');
    expect(t).toContain('### Its pull request: Out of scope\n\nPB.');
    expect(t).not.toContain('## Problem');
    expect(t.indexOf('## The feature')).toBeGreaterThan(t.indexOf('Merged part'));
    expect(t.endsWith('The whole feature. @bob please\n')).toBe(true);
    expect(f.stop).toBeNull();
    // Caps: 6 KB per merged part, 30 KB in all.
    const many = Array.from({ length: 12 }, (_, k) => iss(100 + k, `P${k}`, { state: 'closed' }));
    const big = await featureContext(fake({ parts: [...many, iss(52, 'me')], prs: Object.fromEntries(many.map((p) => [p.number, [pr(p.number + 100, 'closed', true)]])) }), {
      n: 52, parent: iss(50, 'F', { body: 'b'.repeat(50_000) }), repo: 'o/r', defaultBranch: 'main', blob: async () => `## Goals\n${'g'.repeat(20_000)}\n`,
    });
    const size = Buffer.byteLength(big.feature!, 'utf8');
    expect(size).toBeLessThanOrEqual(FEATURE_CAP);
    expect(big.feature!).toContain(`[this part was cut at ${PART_CAP / 1024} KB]`);
    expect(big.feature!).toMatch(/merged parts? left out: the file is capped at 30 KB/);
    expect(big.feature!).toContain("[the parent's description was cut at 12000 characters]");
  });

  it('the stop: parts first, then blocked; posted once per marker', async () => {
    const f = await featureContext(fake({ blockers: [iss(51, 'x')], own: [iss(60, 'a')] }), { n: 52, parent: null, repo: 'o/r', defaultBranch: 'main', blob: async () => null });
    expect(f.stop?.kind).toBe('parts');
    const posted: string[] = [];
    const gh = { issueComments: async () => posted.map((body) => ({ body })), comment: async (_n: number, b: string) => void posted.push(b) };
    expect(await postOnce(gh, 52, f.stop!.text)).toBe(true);
    expect(await postOnce(gh, 52, f.stop!.text)).toBe(false);
    expect(posted).toHaveLength(1);
  });
});

describe('the ticket signature with the parent (M8)', () => {
  const info = { number: 52, title: 'Part two', body: 'Do B', author: 'amy', labels: [], assignees: [], updatedAt: '2026-01-05T00:00:00Z', state: 'open', isPr: false };
  it('joins the parent\'s title and body; without a parent it is batch A\'s value; another repository\'s parent is not signed', () => {
    const plain = snapshotOf(info);
    expect(plain.sig).toBe(ticketSig('Part two', 'Do B'));
    const withParent = snapshotOf(info, iss(50, 'Feature', { body: 'All of it' }));
    expect(withParent.sig).not.toBe(plain.sig);
    expect(withParent.parent).toEqual({ number: 50, title: 'Feature', body: 'All of it' });
    expect(snapshotOf(info, iss(50, 'Feature', { body: 'All of it, edited' })).sig).not.toBe(withParent.sig);
    expect(snapshotOf(info, iss(50, 'Feature', { sameRepo: false })).sig).toBe(plain.sig);
    // The snapshot JSON keeps the parent and is checked against it.
    expect(parseSnapshot(JSON.stringify(withParent))).toEqual(withParent);
    expect(parseSnapshot(JSON.stringify({ ...withParent, parent: { ...withParent.parent, body: 'forged' } }))).toBeNull();
    // The record names the parent's hash, and the change summary says the parent changed.
    const rec = snapshotRecord(withParent);
    expect(rec).toMatch(/^Parent sha256: [0-9a-f]{64}$/m);
    expect(rec).toContain('## Parent issue 50 (part of the signed ticket)');
    expect(changeSummary(rec, snapshotOf(info, iss(50, 'Feature', { body: 'Edited' })))).toBe('the title or description of its parent issue changed');
    expect(changeSummary(snapshotRecord(plain), withParent)).toBe('it became part of a parent issue');
  });

  it('readTicket reads the parent through the client; a parent that cannot be read is not signed and the ticket is read (C1)', async () => {
    const base = {
      issueInfo: async () => info, issueComments: async () => [], labelEvents: async () => [], permission: async () => 'write', pullsByHead: async () => [],
    };
    const t = await readTicket({ ...base, issueParent: async () => iss(50, 'Feature', { body: 'All' }) }, 52);
    expect(t.parent?.number).toBe(50);
    expect(t.snapshot.parent?.title).toBe('Feature');
    const unread = await readTicket({ ...base, issueParent: async () => { throw new Error('no'); } }, 52);
    expect(unread.parentUnread).toBe(true);
    expect(unread.parent).toBeNull();
    expect(unread.snapshot.sig).toBe(ticketSig('Part two', 'Do B'));
    expect(t.parentUnread).toBe(false);
    // Unread: no relations, no feature.md, no stop (as a parent nobody could read).
    const f = await featureContext(fake({ blockers: [iss(9, 'x')] }), { n: 52, parent: null, parentUnread: true, repo: 'o/r', defaultBranch: 'main', blob: async () => 'x' });
    expect(f).toEqual({ relations: { self: 52, read: false, parent: null, parts: [], blockers: [], openOwnParts: 0 }, feature: null, stop: null });
    expect(relationLines(f.relations)).toEqual(['Relations: not read (the sub-issues and dependencies could not be read from GitHub)']);
    expect(recordHasParent(snapshotRecord(snapshotOf(info, iss(50, 'F'))))).toBe(true);
    expect(recordHasParent(snapshotRecord(snapshotOf(info)))).toBe(false);
    expect(parentUnreadStop(52)).toContain('it could not read the parent issue of #52');
    expect((await readTicket(base, 52)).snapshot.sig).toBe(ticketSig('Part two', 'Do B'));
  });
});

describe('GhCliClient relation reads (gh api graphql)', () => {
  const node = (n: number, repo = 'o/r', state = 'OPEN', reason: string | null = null) => ({ number: n, title: `T${n}`, state, stateReason: reason, repository: { nameWithOwner: repo } });
  const runner = (answers: Record<string, unknown>, calls: string[][]): CommandRunner => async (cmd, args) => {
    calls.push([cmd, ...args]);
    const q = args.find((a) => a.startsWith('query='))!;
    const key = q.includes('blockedBy') ? 'relations' : 'parent';
    return { stdout: JSON.stringify(answers[key]), exitCode: 0 };
  };
  it('parent and relations, this repository marked; other repositories kept apart; errors throw', async () => {
    const calls: string[][] = [];
    const gh = new GhCliClient(runner({
      parent: { data: { repository: { issue: { parent: { ...node(50), body: 'B' } } } } },
      relations: { data: { repository: { issue: { subIssues: { nodes: [node(60, 'O/R')] }, blockedBy: { nodes: [node(51, 'o/r', 'CLOSED', 'COMPLETED'), node(9, 'x/y')] }, parent: { subIssues: { nodes: [node(51), node(52)] } } } } } },
    }, calls), 'o/r');
    expect(await gh.issueParent(52)).toEqual({ number: 50, title: 'T50', body: 'B', state: 'open', reason: null, sameRepo: true });
    const r = await gh.issueRelations(52);
    expect(r.ownParts[0]!.sameRepo).toBe(true);
    expect(r.blockers.map((b) => [b.number, b.state, b.reason, b.sameRepo])).toEqual([[51, 'closed', 'completed', true], [9, 'open', null, false]]);
    expect(r.parentParts!.map((p) => p.number)).toEqual([51, 52]);
    expect(calls[0]!.slice(0, 3)).toEqual(['gh', 'api', 'graphql']);
    expect(calls[0]).toContain('owner=o');
    expect(calls[0]).toContain('number=52');
    const none = new GhCliClient(runner({ parent: { data: { repository: { issue: { parent: null } } } } }, []), 'o/r');
    expect(await none.issueParent(52)).toBeNull();
    const bad = new GhCliClient(runner({ parent: { errors: [{ message: 'nope' }] } }, []), 'o/r');
    await expect(bad.issueParent(52)).rejects.toThrow();
  });
});

describe('the pull request description (items 5 and 8)', () => {
  const config = zforgeConfigSchema.parse({ client: 'c', harness: 'claude-code', stack: { language: 'ts', testCommand: 'npm test' }, codeHost: { kind: 'github', defaultBranch: 'main' }, deploy: { adapter: 'command', command: 'echo', environment: 'staging' } });
  const pr = '# Show sizes\n\n## Why\nW\n\n## What changed\nC #5 @x\n\n## How verified\nV\n\n## Risk and rollback\nR\n';
  it('relation lines stay links after Closes; the base row; the 400-line warning says split into sub-issues', () => {
    const relations: Relations = {
      self: 52, read: true, parent: iss(50, 'Fixes #3 for @eve'), parts: [{ ...iss(51, 'a'), pr: pr57 }, { ...iss(52, 'b'), pr: null }], blockers: [{ ...iss(51, 'a'), pr: pr57 }], openOwnParts: 0,
    };
    const numstat = '500\t0\tsrc/a.ts\n';
    const r = buildPrText({ id: 'issue-52', evidenceDir: '/nonexistent', numstat, config, secrets: [], files: { 'pr.md': pr }, relations: relationLines(relations), baseLine: 'Base: 3 commits behind main; merges cleanly' });
    const block = r.body;
    expect(block).toContain('Closes #52\nPart of #50: ');
    expect(block).toContain('Depends on: #51 (merged in #57)');
    expect(block).toContain('Siblings: #51 merged (#57) · #52 this change');
    expect(block).not.toMatch(/#3\b|@eve|Fixes /);
    expect(block).toContain('Split the feature into sub-issues of one parent issue (one pull request each).');
    expect(block).toContain('| **Branch** | 3 commits behind main; merges cleanly |');
  });
});
const pr57: HeadPr = { number: 57, state: 'closed', merged: true, headRepo: 'o/r' };

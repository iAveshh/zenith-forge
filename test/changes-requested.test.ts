// F12: a deploy waits while a person with write access requests changes, also on the low and medium tier.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { deriveFacts } from '../src/gates/facts.js';
import { nextStage, type RunFacts } from '../src/gates/gates.js';
import type { GithubClient, Review } from '../src/github/client.js';
import { postGate, type GateClient } from '../src/github/gate.js';

const facts: RunFacts = { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false, deployUpdatedAt: '2026-12-20T10:00:00Z' };
const review = (login: string, state: string, submittedAt: string): Review => ({ login, state, submittedAt, commitId: 'a'.repeat(40) });
const gh = (reviews: Review[]): GithubClient => ({ reviews: async () => reviews, revocations: async () => [], permission: async (l: string) => (l === 'eve' ? 'read' : 'write') }) as unknown as GithubClient;
const derive = async (reviews: Review[]): Promise<RunFacts> => {
  const config = loadConfig(resolve('test/fixtures/zforge.valid.yaml'));
  const folder = { root: mkdtempSync(resolve(tmpdir(), 'f12-')), changeId: 'issue-1' };
  return deriveFacts({ folder, tier: 'low', config, codeVerified: true, review: { gh: gh(reviews), pr: 7, currentCommits: new Set() } });
};

describe('an open "Request changes" holds the deploy (F12)', () => {
  it('the facts name each person with write access whose latest decisive review requests changes', async () => {
    const f = await derive([review('bob', 'CHANGES_REQUESTED', '2026-12-20T11:00:00Z'), review('eve', 'CHANGES_REQUESTED', '2026-12-20T11:00:00Z'),
      review('amy', 'CHANGES_REQUESTED', '2026-12-20T11:00:00Z'), review('amy', 'APPROVED', '2026-12-20T12:00:00Z'), review('some[bot]', 'CHANGES_REQUESTED', '2026-12-20T11:00:00Z')]);
    expect(f.changesRequested).toEqual(['bob']);
    expect((await derive([review('bob', 'DISMISSED', '2026-12-20T11:00:00Z')])).changesRequested).toBeUndefined();
  });
  it('a role lookup that fails stops the run: nobody\'s request is dropped for it (fail closed)', async () => {
    const config = loadConfig(resolve('test/fixtures/zforge.valid.yaml'));
    const folder = { root: mkdtempSync(resolve(tmpdir(), 'f12-')), changeId: 'issue-1' };
    // As GhCliClient: permission() reads a failed lookup as no access, permissionStrict() throws.
    const client = { ...gh([review('bob', 'CHANGES_REQUESTED', '2026-12-20T11:00:00Z')]), permission: async () => null, permissionStrict: async () => { throw new Error('the permission lookup failed'); } } as unknown as GithubClient;
    await expect(deriveFacts({ folder, tier: 'low', config, codeVerified: true, review: { gh: client, pr: 7, currentCommits: new Set() } })).rejects.toThrow('the permission lookup failed');
  });
  it('the stage is a wait instead of the deploy; without a deploy nothing changes', () => {
    const held = { ...facts, changesRequested: ['bob'] };
    for (const tier of ['low', 'medium'] as const) {
      expect(nextStage(['deploy'], [], [], held, tier)).toBe('await-review');
      expect(nextStage(['deploy'], [], [], held, tier, 'label')).toBe('await-review');
      expect(nextStage(['deploy'], [], [], facts, tier)).toBe('deploy');
      expect(nextStage(['spec'], [{ gate: 'spec', actor: 'amy' }], [], { ...held, specUpdatedAt: undefined }, tier)).toBe('done');
    }
  });
  it('one comment says why, and no reviewer is asked', async () => {
    const bodies: string[] = [];
    const asked: string[][] = [];
    const client = { issueComments: async () => bodies.map((body) => ({ body, bot: true, login: 'github-actions[bot]', at: '' })), comment: async (_n: number, b: string) => void bodies.push(b), requestReviewers: async (_n: number, l: string[]) => void asked.push(l) } as unknown as GateClient;
    const g = { kind: 'await-review' as const, pr: 7, requesters: [], code: 'c'.repeat(64), reviewers: ['amy'], changes: ['bob'] };
    expect(await postGate(client, g)).toBe('posted');
    expect(await postGate(client, g)).toBe('skipped');
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('**zforge holds the deploy: `bob` requests changes.**');
    expect(bodies[0]).not.toContain('High-risk');
    expect(asked).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { zforgeConfigSchema } from '../src/config/schema.js';
import {
  humanReviewerRequired,
  nextStage,
  requiredGates,
  type RunFacts,
  type CiFacts,
} from '../src/gates/gates.js';

const path = fileURLToPath(new URL('./fixtures/zforge.valid.yaml', import.meta.url));
const config = zforgeConfigSchema.parse(parse(readFileSync(path, 'utf8')));

const fresh: RunFacts = {
  specDrafted: false,
  planDrafted: false,
  built: false,
  verified: false,
  deployed: false,
};
const bots = ['zforge-bot'];
const human = { gate: 'spec' as const, actor: 'alice' };
const planHuman = { gate: 'plan' as const, actor: 'alice' };

describe('requiredGates', () => {
  it('returns the config table', () => {
    expect(requiredGates(config, 'low')).toEqual(['spec']);
    expect(requiredGates(config, 'medium')).toEqual(['spec', 'plan', 'deploy']);
    expect(requiredGates(config, 'high')).toEqual(['spec', 'plan', 'deploy']);
  });
  it('humanReviewerRequired only for high', () => {
    expect(humanReviewerRequired('high')).toBe(true);
    expect(humanReviewerRequired('medium')).toBe(false);
    expect(humanReviewerRequired('low')).toBe(false);
  });
});

describe('nextStage', () => {
  const med = ['spec', 'plan', 'deploy'] as const;
  const low = ['spec'] as const;

  it('fresh run => draft-spec', () => {
    expect(nextStage([...med], [], bots, fresh)).toBe('draft-spec');
  });
  it('spec drafted, no approval => await-spec-approval', () => {
    expect(nextStage([...med], [], bots, { ...fresh, specDrafted: true })).toBe('await-spec-approval');
  });
  it('bot approvals are ignored', () => {
    expect(
      nextStage([...med], [{ gate: 'spec', actor: 'zforge-bot' }], bots, { ...fresh, specDrafted: true }),
    ).toBe('await-spec-approval');
  });
  it('spec approved by human => draft-plan', () => {
    expect(nextStage([...med], [human], bots, { ...fresh, specDrafted: true })).toBe('draft-plan');
  });
  it('low tier: draft-plan then build, skipping plan approval', () => {
    const f = { ...fresh, specDrafted: true };
    expect(nextStage([...low], [human], bots, f)).toBe('draft-plan');
    expect(nextStage([...low], [human], bots, { ...f, planDrafted: true })).toBe('build');
  });
  it('medium waits at await-plan-approval until plan approved', () => {
    const f = { ...fresh, specDrafted: true, planDrafted: true };
    expect(nextStage([...med], [human], bots, f)).toBe('await-plan-approval');
    expect(nextStage([...med], [human, { gate: 'plan', actor: 'zforge-bot' }], bots, f)).toBe('await-plan-approval');
    expect(nextStage([...med], [human, planHuman], bots, f)).toBe('build');
  });
  it('idempotency: re-trigger with specDrafted and approved returns draft-plan, never draft-spec', () => {
    const stage = nextStage([...med], [human], bots, { ...fresh, specDrafted: true });
    expect(stage).toBe('draft-plan');
    expect(stage).not.toBe('draft-spec');
  });
  it('built but not verified => verify', () => {
    const f = { ...fresh, specDrafted: true, planDrafted: true, built: true };
    expect(nextStage([...med], [human, planHuman], bots, f)).toBe('verify');
  });
  it('verified + medium => deploy', () => {
    const f = { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false };
    expect(nextStage([...med], [human, planHuman], bots, f)).toBe('deploy');
  });
  it('verified + low => done', () => {
    const f = { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false };
    expect(nextStage([...low], [human], bots, f)).toBe('done');
  });
  it('deployed => done', () => {
    const f = { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: true };
    expect(nextStage([...med], [human, planHuman], bots, f)).toBe('done');
  });

  it('bot comparison is case-insensitive', () => {
    expect(
      nextStage([...med], [{ gate: 'spec', actor: 'Zforge-Bot' }], bots, { ...fresh, specDrafted: true }),
    ).toBe('await-spec-approval');
  });
  it('deployed but not verified => verify', () => {
    const f = { specDrafted: true, planDrafted: true, built: true, verified: false, deployed: true };
    expect(nextStage([...med], [human, planHuman], bots, f)).toBe('verify');
  });
  it('config where low requires plan => await-plan-approval', () => {
    const c = zforgeConfigSchema.parse({
      ...parse(readFileSync(path, 'utf8')),
      gates: { low: ['spec', 'plan'] },
    });
    const f = { ...fresh, specDrafted: true, planDrafted: true };
    expect(nextStage(requiredGates(c, 'low'), [human], bots, f)).toBe('await-plan-approval');
  });
  it('plan approval before spec approval => await-spec-approval', () => {
    const f = { ...fresh, specDrafted: true, planDrafted: true };
    expect(nextStage([...med], [planHuman], bots, f)).toBe('await-spec-approval');
  });
});

describe('approvals vs redraft', () => {
  const med = ['spec', 'plan', 'deploy'] as const;
  const f = { ...fresh, specDrafted: true };
  it('approval older than specUpdatedAt stays at await-spec-approval', () => {
    const a = { ...human, at: '2026-01-01T00:00:00Z' };
    expect(nextStage([...med], [a], bots, { ...f, specUpdatedAt: '2026-01-02T00:00:00Z' })).toBe('await-spec-approval');
  });
  it('approval newer than specUpdatedAt proceeds', () => {
    const a = { ...human, at: '2026-01-03T00:00:00Z' };
    expect(nextStage([...med], [a], bots, { ...f, specUpdatedAt: '2026-01-02T00:00:00Z' })).toBe('draft-plan');
  });
  it('missing at with updatedAt present is stale', () => {
    expect(nextStage([...med], [human], bots, { ...f, specUpdatedAt: '2026-01-02T00:00:00Z' })).toBe('await-spec-approval');
  });
  it('no updatedAt leaves behaviour unchanged', () => {
    expect(nextStage([...med], [human], bots, f)).toBe('draft-plan');
  });
  it('stale plan approval stays at await-plan-approval', () => {
    const g = { ...f, planDrafted: true, planUpdatedAt: '2026-01-02T00:00:00Z' };
    const p = { ...planHuman, at: '2026-01-01T00:00:00Z' };
    expect(nextStage([...med], [human, p], bots, g)).toBe('await-plan-approval');
    // Same second as the redraft: the order is unknowable at second resolution, so fail closed (stale).
    expect(nextStage([...med], [human, { ...p, at: '2026-01-02T00:00:00Z' }], bots, g)).toBe('await-plan-approval');
    expect(nextStage([...med], [human, { ...p, at: '2026-01-02T00:00:01Z' }], bots, g)).toBe('build');
  });
  it('an approval in the same second as the spec redraft is stale (fail closed)', () => {
    expect(nextStage([...med], [{ ...human, at: '2026-01-02T00:00:00Z' }], bots, { ...f, specUpdatedAt: '2026-01-02T00:00:00Z' })).toBe('await-spec-approval');
    expect(nextStage([...med], [{ ...human, at: '2026-01-02T00:00:00Z' }], bots, { ...f, specUpdatedAt: '2026-01-02T00:00:00.500Z' })).toBe('await-spec-approval');
  });
});

describe('ticket changed after the spec (ticketChangedAt)', () => {
  const med = ['spec', 'plan', 'deploy'] as const;
  const f = { ...fresh, specDrafted: true, specUpdatedAt: '2026-01-01T00:00:00Z' };
  it('a spec approval older than the ticket change is stale, also past the plan and the build', () => {
    const a = { ...human, at: '2026-01-02T00:00:00Z' };
    const changed = { ...f, ticketChangedAt: '2026-01-03T00:00:00Z' };
    expect(nextStage([...med], [a], bots, changed)).toBe('await-spec-approval');
    expect(nextStage([...med], [a, { ...planHuman, at: '2026-01-02T00:00:00Z' }], bots, { ...changed, planDrafted: true, built: true, verified: true })).toBe('await-spec-approval');
    // Same second: stale (strictly later only).
    expect(nextStage([...med], [{ ...human, at: '2026-01-03T00:00:00Z' }], bots, changed)).toBe('await-spec-approval');
  });
  it('a spec approval after the ticket change counts; without the fact nothing changes', () => {
    expect(nextStage([...med], [{ ...human, at: '2026-01-03T00:00:01Z' }], bots, { ...f, ticketChangedAt: '2026-01-03T00:00:00Z' })).toBe('draft-plan');
    expect(nextStage([...med], [{ ...human, at: '2026-01-02T00:00:00Z' }], bots, f)).toBe('draft-plan');
  });
  it('the plan approval is not affected', () => {
    const g = { ...f, planDrafted: true, ticketChangedAt: '2026-01-03T00:00:00Z' };
    expect(nextStage([...med], [{ ...human, at: '2026-01-04T00:00:00Z' }, { ...planHuman, at: '2026-01-02T00:00:00Z' }], bots, g)).toBe('build');
  });
});

describe('deploy approval (label mode)', () => {
  const med = ['spec', 'plan', 'deploy'] as const;
  const T = '2026-01-02T00:00:00Z';
  const ready: RunFacts = { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false, deployUpdatedAt: T };
  const dep = (at?: string, actor = 'alice') => ({ gate: 'deploy' as const, actor, ...(at === undefined ? {} : { at }) });
  const stage = (deploy: ReturnType<typeof dep>[], f: RunFacts = ready, mode: 'environment' | 'label' = 'label') =>
    nextStage([...med], [human, planHuman, ...deploy], bots, f, 'medium', mode);

  it('no deploy approval => await-deploy-approval', () => {
    expect(stage([])).toBe('await-deploy-approval');
  });
  it('approval later than deployUpdatedAt => deploy', () => {
    expect(stage([dep('2026-01-02T00:00:01Z')])).toBe('deploy');
  });
  it('same second or earlier, undated or unparseable approval waits', () => {
    expect(stage([dep(T)])).toBe('await-deploy-approval');
    expect(stage([dep('2026-01-01T00:00:00Z')])).toBe('await-deploy-approval');
    expect(stage([dep()])).toBe('await-deploy-approval');
    expect(stage([dep('nonsense')])).toBe('await-deploy-approval');
  });
  it('absent or unparseable deployUpdatedAt waits', () => {
    const { deployUpdatedAt: _, ...noTime } = ready;
    expect(stage([dep('2030-01-01T00:00:00Z')], noTime)).toBe('await-deploy-approval');
    expect(stage([dep('2030-01-01T00:00:00Z')], { ...ready, deployUpdatedAt: 'nonsense' })).toBe('await-deploy-approval');
  });
  it('a bot approval waits', () => {
    expect(stage([dep('2026-01-03T00:00:00Z', 'zforge-bot')])).toBe('await-deploy-approval');
    expect(stage([dep('2026-01-03T00:00:00Z', 'other[bot]')])).toBe('await-deploy-approval');
  });
  it('a high tier still needs review first', () => {
    const a = [human, planHuman, dep('2026-01-03T00:00:00Z')];
    expect(nextStage([...med], a, bots, ready, 'high', 'label')).toBe('await-review');
    expect(nextStage([...med], a, bots, { ...ready, reviewApproved: true }, 'high', 'label')).toBe('deploy');
  });
  it('a deploy approval does not skip verification', () => {
    expect(stage([dep('2026-01-03T00:00:00Z')], { ...ready, verified: false })).toBe('verify');
  });
  it('environment mode (also the default) ignores the approval: deploy', () => {
    expect(stage([], ready, 'environment')).toBe('deploy');
    expect(nextStage([...med], [human, planHuman], bots, ready, 'medium')).toBe('deploy');
  });
  it('gates without deploy => done, and a deployed change => done', () => {
    expect(nextStage(['spec'], [human], bots, ready, 'low', 'label')).toBe('done');
    expect(stage([], { ...ready, deployed: true })).toBe('done');
  });
});

describe('ai review stages', () => {
  const med = ['spec', 'plan', 'deploy'] as const;
  const T = '2026-01-02T00:00:00Z';
  const GREEN_AT = '2026-01-03T00:00:00Z';
  const ready: RunFacts = { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false, deployUpdatedAt: T };
  const off: NonNullable<RunFacts['aiReview']> = {
    enabled: true, reviewedCode: false, green: false, repliesNewer: false, onlyDecisionsOpen: false, onlyAnsweredDecisions: false, fixNoop: false,
    resumeRequested: false, paused: false, overridden: false,
  };
  const dep = (at: string) => ({ gate: 'deploy' as const, actor: 'alice', at });
  const stage = (ai: Partial<NonNullable<RunFacts['aiReview']>>, deploy: ReturnType<typeof dep>[] = [], f: RunFacts = ready, tier: 'medium' | 'high' = 'medium') =>
    nextStage([...med], [human, planHuman, ...deploy], bots, { ...f, aiReview: { ...off, ...ai } }, tier, 'label');

  it('off (absent or enabled: false) leaves every stage unchanged', () => {
    const later = [dep('2026-01-02T00:00:01Z')];
    expect(nextStage([...med], [human, planHuman, ...later], bots, ready, 'medium', 'label')).toBe('deploy');
    expect(nextStage([...med], [human, planHuman, ...later], bots, { ...ready, aiReview: { ...off, enabled: false } }, 'medium', 'label')).toBe('deploy');
    expect(nextStage([...med], [human, planHuman], bots, { ...ready, aiReview: { ...off, enabled: false } }, 'medium')).toBe('deploy');
  });
  it('never comes before verification', () => {
    expect(stage({}, [], { ...ready, verified: false })).toBe('verify');
  });
  it('verified and no record => ai-review', () => {
    expect(stage({})).toBe('ai-review');
  });
  it('a record for the current code that is not green => ai-fix', () => {
    expect(stage({ reviewedCode: true })).toBe('ai-fix');
  });
  it('only an unanswered decision open => await-decision', () => {
    expect(stage({ reviewedCode: true, onlyDecisionsOpen: true })).toBe('await-decision');
  });
  it('a newer reply or decision answer => ai-review', () => {
    expect(stage({ reviewedCode: true, onlyDecisionsOpen: true, repliesNewer: true })).toBe('ai-review');
    expect(stage({ reviewedCode: true, repliesNewer: true })).toBe('ai-review');
  });
  it('every decision answered after the record, nothing else open => ai-review, never ai-fix', () => {
    expect(stage({ reviewedCode: true, onlyAnsweredDecisions: true })).toBe('ai-review');
    expect(stage({ reviewedCode: true, onlyAnsweredDecisions: true, paused: true })).toBe('ai-review');
  });
  it('a fix that changed nothing => await-ai-review-help, never another ai-fix', () => {
    expect(stage({ reviewedCode: true, fixNoop: true })).toBe('await-ai-review-help');
    // A push, or a reply or answer, goes back to a review; a person's /zforge asks for one more fix.
    expect(stage({ reviewedCode: false, fixNoop: true })).toBe('ai-review');
    expect(stage({ reviewedCode: true, fixNoop: true, repliesNewer: true })).toBe('ai-review');
    expect(stage({ reviewedCode: true, fixNoop: true, resumeRequested: true })).toBe('ai-fix');
    expect(stage({ reviewedCode: true, fixNoop: true, overridden: true })).toBe('await-deploy-approval');
  });
  it('only reviewer-owed findings open => await-ai-review-help at once; /zforge runs the reviewer again, never the builder', () => {
    expect(stage({ reviewedCode: true, reviewerOwed: true })).toBe('await-ai-review-help');
    expect(stage({ reviewedCode: true, reviewerOwed: true, resumeRequested: true })).toBe('ai-review');
    expect(stage({ reviewedCode: true, reviewerOwed: true, paused: true, resumeRequested: true })).toBe('ai-review');
    expect(stage({ reviewedCode: true, reviewerOwed: true, fixNoop: true })).toBe('await-ai-review-help');
    expect(stage({ reviewedCode: true, reviewerOwed: true, fixNoop: true, resumeRequested: true })).toBe('ai-review');
    expect(stage({ reviewedCode: true, reviewerOwed: true, repliesNewer: true })).toBe('ai-review');
    expect(stage({ reviewedCode: false, reviewerOwed: true })).toBe('ai-review');
    expect(stage({ reviewedCode: true, reviewerOwed: true, overridden: true })).toBe('await-deploy-approval');
    expect(stage({ reviewedCode: true, reviewerOwed: false })).toBe('ai-fix');
  });
  it('a mixed round (reviewerOwed false) still goes to ai-fix; a green round is unaffected by reviewerOwed', () => {
    // aiReviewFactsOf never sets reviewerOwed with a real high open, so the fact is false and the builder runs.
    expect(stage({ reviewedCode: true, reviewerOwed: false })).toBe('ai-fix');
    expect(stage({ reviewedCode: true, reviewerOwed: false, resumeRequested: true, paused: true })).toBe('ai-fix');
    // Green comes first: reviewerOwed never holds or skips a gate.
    expect(stage({ reviewedCode: true, green: true, greenAt: GREEN_AT, reviewerOwed: true })).toBe('await-deploy-approval');
    expect(stage({ reviewedCode: true, green: true, greenAt: GREEN_AT, reviewerOwed: true }, [], ready, 'high')).toBe('await-review');
  });
  it('only start findings (and reviewer-owed ones) at the pause: /zforge runs the reviewer again, not the builder', () => {
    // The first step is unchanged: an open start finding goes to ai-fix once.
    expect(stage({ reviewedCode: true })).toBe('ai-fix');
    for (const pause of [{ fixNoop: true }, { paused: true }]) {
      expect(stage({ reviewedCode: true, ...pause, rerunReviewOnResume: true })).toBe('await-ai-review-help');
    }
    expect(stage({ reviewedCode: true, fixNoop: true, rerunReviewOnResume: true, resumeRequested: true })).toBe('ai-review');
    // A resume ends a no-progress pause (paused is false again): the reviewer still runs.
    expect(stage({ reviewedCode: true, rerunReviewOnResume: true, resumeRequested: true })).toBe('ai-review');
    expect(stage({ reviewedCode: true, fixNoop: true, rerunReviewOnResume: false, resumeRequested: true })).toBe('ai-fix');
    expect(stage({ reviewedCode: true, green: true, greenAt: GREEN_AT, rerunReviewOnResume: true, resumeRequested: true })).toBe('await-deploy-approval');
  });
  it('paused => await-ai-review-help, before await-decision and ai-fix', () => {
    expect(stage({ reviewedCode: true, paused: true })).toBe('await-ai-review-help');
    expect(stage({ reviewedCode: true, paused: true, onlyDecisionsOpen: true })).toBe('await-ai-review-help');
  });
  it('a paused review resumes on a code push or a reply or answer (a review), or a person\'s /zforge (one more fix)', () => {
    expect(stage({ reviewedCode: false, paused: true })).toBe('ai-review');
    expect(stage({ reviewedCode: true, repliesNewer: true, paused: true })).toBe('ai-review');
    expect(stage({ reviewedCode: true, resumeRequested: true, paused: true })).toBe('ai-fix');
  });
  it('outside a pause /zforge changes nothing: the stage is the one the records give', () => {
    expect(stage({ reviewedCode: true, resumeRequested: true })).toBe('ai-fix');
    expect(stage({ reviewedCode: true, resumeRequested: true, onlyDecisionsOpen: true })).toBe('await-decision');
    expect(stage({ reviewedCode: false, resumeRequested: true })).toBe('ai-review');
    expect(stage({ reviewedCode: true, green: true, greenAt: GREEN_AT, resumeRequested: true })).toBe('await-deploy-approval');
  });
  it('green => await-deploy-approval (label mode), deploy with an approval after greenAt', () => {
    expect(stage({ reviewedCode: true, green: true, greenAt: GREEN_AT })).toBe('await-deploy-approval');
    expect(stage({ reviewedCode: true, green: true, greenAt: GREEN_AT }, [dep('2026-01-03T00:00:01Z')])).toBe('deploy');
  });
  it('a deploy label before greenAt (but after verification) stays at await-deploy-approval', () => {
    expect(stage({ reviewedCode: true, green: true, greenAt: GREEN_AT }, [dep('2026-01-02T12:00:00Z')])).toBe('await-deploy-approval');
    expect(stage({ reviewedCode: true, green: true, greenAt: GREEN_AT }, [dep(GREEN_AT)])).toBe('await-deploy-approval');
  });
  it('green with a high tier still needs the human review first', () => {
    expect(stage({ reviewedCode: true, green: true, greenAt: GREEN_AT }, [], ready, 'high')).toBe('await-review');
    expect(stage({ reviewedCode: true, green: true, greenAt: GREEN_AT }, [dep('2026-01-04T00:00:00Z')], { ...ready, reviewApproved: true }, 'high')).toBe('deploy');
  });
  it('green for an older code is not green: ai-review (stale)', () => {
    // deriveFacts never reports green without reviewedCode; the stage machine re-reviews regardless.
    expect(stage({ reviewedCode: false, green: false })).toBe('ai-review');
  });
  it('overridden => goes on to the deploy gate, compared against the verification time', () => {
    expect(stage({ overridden: true })).toBe('await-deploy-approval');
    expect(stage({ overridden: true }, [dep('2026-01-02T00:00:01Z')])).toBe('deploy');
    expect(stage({ overridden: true, paused: true }, [dep('2026-01-02T00:00:01Z')])).toBe('deploy');
  });
  it('environment mode: green goes on to deploy', () => {
    expect(nextStage([...med], [human, planHuman], bots, { ...ready, aiReview: { ...off, reviewedCode: true, green: true, greenAt: GREEN_AT } }, 'medium')).toBe('deploy');
  });
  it('low tier without a deploy gate: green => done', () => {
    expect(nextStage(['spec'], [human], bots, { ...ready, aiReview: { ...off, reviewedCode: true, green: true, greenAt: GREEN_AT } }, 'low')).toBe('done');
    expect(nextStage(['spec'], [human], bots, { ...ready, aiReview: off }, 'low')).toBe('ai-review');
  });
});

describe('nextStage ci', () => {
  const done: RunFacts = { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false };
  const ciOf = (state: CiFacts['state'], over: Partial<CiFacts> = {}): CiFacts => ({ enabled: true, state, fixRounds: 0, waited: false, ...over });
  const stage = (f: Partial<RunFacts>, tier: 'low' | 'medium' | 'high' = 'low') =>
    nextStage(requiredGates(config, tier), [{ gate: 'spec', actor: 'alice', at: '2026-12-20T10:00:00Z' }, { gate: 'plan', actor: 'alice', at: '2026-12-20T10:00:00Z' }], bots, { ...done, specUpdatedAt: '2026-12-20T09:00:00Z', planUpdatedAt: '2026-12-20T09:00:00Z', ...f }, tier);
  it('no ci fact: as today', () => expect(stage({})).toBe('done'));
  it('ci disabled: as today', () => expect(stage({ ci: ciOf('failed', { enabled: false }) })).toBe('done'));
  it('green: the stage it would be without it', () => expect(stage({ ci: ciOf('green') })).toBe('done'));
  it('pending and not waited: ci', () => expect(stage({ ci: ciOf('pending') })).toBe('ci'));
  it('pending or missing after the wait: await-ci', () => {
    expect(stage({ ci: ciOf('pending', { waited: true }) })).toBe('await-ci');
    expect(stage({ ci: ciOf('missing', { waited: true }) })).toBe('await-ci');
    expect(stage({ ci: ciOf('missing') })).toBe('ci');
  });
  it('failed: ci-fix for rounds 0 and 1, await-ci at 2', () => {
    expect(stage({ ci: ciOf('failed', { fixRounds: 0 }) })).toBe('ci-fix');
    expect(stage({ ci: ciOf('failed', { fixRounds: 1 }) })).toBe('ci-fix');
    expect(stage({ ci: ciOf('failed', { fixRounds: 2 }) })).toBe('await-ci');
  });
  it('unknown: await-ci, never green', () => expect(stage({ ci: ciOf('unknown') })).toBe('await-ci'));
  it('the AI review comes before ci', () => {
    const ai = { enabled: true, reviewedCode: false, green: false, repliesNewer: false, onlyDecisionsOpen: false, onlyAnsweredDecisions: false, fixNoop: false, resumeRequested: false, paused: false, overridden: false };
    expect(stage({ ci: ciOf('pending'), aiReview: ai })).toBe('ai-review');
  });
  it('high tier: green goes to await-review, pending to ci', () => {
    expect(stage({ ci: ciOf('green') }, 'high')).toBe('await-review');
    expect(stage({ ci: ciOf('pending') }, 'high')).toBe('ci');
  });
  it('never before verify', () => expect(stage({ verified: false, ci: ciOf('failed') })).toBe('verify'));
});

describe('nextStage on the roads', () => {
  const all = ['spec', 'plan', 'deploy'] as const;
  const spec = { gate: 'spec' as const, actor: 'alice', at: '2026-01-02T00:00:00Z' };
  const roadOf = (road: 'normal' | 'short' | 'over' | 'full') => ({ road, maxLines: 25, maxFiles: 3 });
  const ai = {
    enabled: true, reviewedCode: true, green: true, greenAt: '2026-01-03T00:00:00Z', repliesNewer: false, onlyDecisionsOpen: false,
    onlyAnsweredDecisions: false, fixNoop: false, resumeRequested: false, paused: false, overridden: false,
  };
  const drafted = { ...fresh, specDrafted: true };
  const built = { ...drafted, built: true };
  const verified = { ...built, verified: true, deployUpdatedAt: '2026-01-02T00:00:00Z', aiReview: ai };
  const at = (road: 'normal' | 'short' | 'over' | 'full', facts: RunFacts, approvals: Parameters<typeof nextStage>[1] = [spec], deployApproval: 'environment' | 'label' = 'environment') =>
    nextStage([...all], approvals, bots, { ...facts, road: roadOf(road) }, 'medium', deployApproval);

  it.each(['normal', 'short', 'over', 'full'] as const)('%s: the spec is drafted and approved first', (road) => {
    expect(at(road, fresh, [])).toBe('draft-spec');
    expect(at(road, verified, [])).toBe('await-spec-approval');
  });
  it.each([
    ['nothing after the spec', drafted, 'draft-plan', 'build', 'await-plan-approval', 'build'],
    ['built', built, 'draft-plan', 'verify', 'await-plan-approval', 'verify'],
    ['verified, review not green', { ...verified, aiReview: { ...ai, green: false, reviewedCode: false } }, 'draft-plan', 'ai-review', 'await-plan-approval', 'ai-review'],
    ['review green', verified, 'draft-plan', 'deploy', 'await-plan-approval', 'deploy'],
    ['deployed', { ...verified, deployed: true }, 'draft-plan', 'done', 'await-plan-approval', 'done'],
  ])('%s', (_n, facts, normal, short, over, full) => {
    expect(at('normal', facts)).toBe(normal);
    expect(at('short', facts)).toBe(short);
    expect(at('over', facts)).toBe(over);
    expect(at('full', facts)).toBe(full);
  });
  it('a plan that exists waits for its approval on normal only', () => {
    const planned = { ...drafted, planDrafted: true };
    expect(at('normal', planned)).toBe('await-plan-approval');
    expect(at('short', planned)).toBe('build');
    expect(at('full', planned)).toBe('build');
  });
  it('over waits for the plan approval although one is there, and on a tier without that gate', () => {
    const both = [spec, { gate: 'plan' as const, actor: 'alice', at: '2026-01-09T00:00:00Z' }];
    expect(at('over', { ...verified, planDrafted: true }, both)).toBe('await-plan-approval');
    expect(nextStage(['spec'], [spec], bots, { ...verified, road: roadOf('over') }, 'low')).toBe('await-plan-approval');
  });
  it('the override of the AI review does not count on short', () => {
    const facts = { ...verified, aiReview: { ...ai, green: false, greenAt: undefined, reviewedCode: false, overridden: true } };
    expect(at('short', facts)).toBe('ai-review');
    expect(at('full', facts)).toBe('deploy');
    expect(at('normal', { ...facts, planDrafted: true }, [spec, { gate: 'plan', actor: 'alice' }])).toBe('deploy');
  });
  it('on short a deploy approval must still be later than the green review', () => {
    const facts = { ...verified, aiReview: { ...ai, overridden: true } };
    const early = [spec, { gate: 'deploy' as const, actor: 'alice', at: '2026-01-02T12:00:00Z' }];
    expect(at('short', facts, early, 'label')).toBe('await-deploy-approval');
    expect(at('full', facts, early, 'label')).toBe('deploy');
  });
  it.each(['short', 'full'] as const)('%s: ci, the human review and the deploy approval as today', (road) => {
    expect(at(road, { ...verified, ci: { enabled: true, state: 'pending', fixRounds: 0, waited: false } })).toBe('ci');
    expect(nextStage([...all], [spec], bots, { ...verified, road: roadOf(road) }, 'high')).toBe('await-review');
    expect(at(road, verified, [spec], 'label')).toBe('await-deploy-approval');
  });
});

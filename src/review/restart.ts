import type { Stage } from '../gates/gates.js';

/** How the run job ended, as `needs.run.result` gives it to the restart job (`skipped` never reaches the decision). */
export type JobOutcome = 'success' | 'failure' | 'cancelled';

/**
 * Whether the restart job starts the next run of the change itself (workflow_dispatch). Only when the AI reviewer is on,
 * the run job succeeded, the review round is still open (`stage` is `ai-review` or `ai-fix`) and the loop stopped
 * because it ran out of iterations or of time. Never at a human wait, after a failed or cancelled job, or when off.
 */
export function shouldRestart(o: {
  stage: Stage; jobOutcome: JobOutcome; aiReviewEnabled: boolean; iterationsUsed: number; maxIterations: number; outOfTime?: boolean;
}): boolean {
  if (!o.aiReviewEnabled || o.jobOutcome !== 'success') return false;
  if (o.stage !== 'ai-review' && o.stage !== 'ai-fix') return false;
  return o.iterationsUsed >= o.maxIterations || o.outOfTime === true;
}

/** What `--verified` carries: the code a run verified, `+green` for its green AI review, `+accepted:<n,...>` for one with only unchecked criteria. */
export const VERIFIED_RE = /^[0-9a-f]{64}(\+green|\+accepted:[0-9]{1,3}(,[0-9]{1,3}){0,19})?$/;

/**
 * `gh` arguments of the restart: the zforge workflow from the DEFAULT branch (`ref`), so the restarted run's workflow
 * file always comes from the protected default branch; the change id travels only in the `change` input.
 */
export function dispatchArgs(change: string, ref: string, turn?: string, verified?: string): string[] {
  return ['workflow', 'run', 'zforge.yml', '-f', `change=${change}`, ...(turn === undefined ? [] : ['-f', `turn=${turn}`]), ...(verified === undefined ? [] : ['-f', `verified=${verified}`]), '--ref', ref];
}

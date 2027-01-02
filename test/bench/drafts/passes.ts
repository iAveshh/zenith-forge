// The loop of one write job: its runs, the money for each, and one extra run in place of a failed one. Kept apart from
// write.bench.ts so that it can be tested without a model or a pipeline.
import { costUnknown, MAX_SHARE_USD, spentSoFar } from '../budget.js';
import type { DraftEnd } from './save.js';

export const MIN_SHARE_USD = 0.05;

/**
 * Half of what is left, at most 1 USD, rounded down to cents; 0 below MIN_SHARE_USD. Half, because one draft has two
 * agent runs: the job's ceiling holds, and a draft that needs more than an average share is not cut.
 */
export function draftShare(leftUsd: number): number {
  // The small addend keeps float noise from taking a cent away (as in budget.ts).
  const each = Math.floor(Math.min(MAX_SHARE_USD, leftUsd / 2) * 100 + 1e-9) / 100;
  return each >= MIN_SHARE_USD ? each : 0;
}

export function runDrafts(o: {
  runs: number;
  ceilingUsd: number;
  runOne: (run: number, shareUsd: number) => { end: DraftEnd; resultFiles: string[] };
}): { done: { run: number; end: DraftEnd }[]; spentUsd: number; complete: boolean; why: string } {
  const done: { run: number; end: DraftEnd }[] = [];
  let spent = 0;
  let stop = '';
  let last = o.runs;
  for (let run = 1; run <= last && stop === ''; run++) {
    const share = draftShare(o.ceilingUsd - spent);
    if (share === 0) {
      stop = `the money left is too small for run ${run}`;
      break;
    }
    const r = o.runOne(run, share);
    done.push({ run, end: r.end });
    spent += spentSoFar(r.resultFiles, share);
    if (r.end === 'cut') stop = `run ${run} was cut by its budget`;
    // What such a run spent is not known, so no further run starts on a guess (as in pass.ts).
    else if (r.resultFiles.some(costUnknown)) stop = `the cost of run ${run} is unknown`;
    // One extra run for the failed ones, never more.
    else if (run === o.runs && done.some((d) => d.end === 'failed')) last = o.runs + 1;
  }
  const good = done.filter((d) => d.end === 'draft' || d.end === 'question').length;
  const why = stop !== '' ? stop : good < o.runs ? `only ${good} of ${o.runs} runs ended with a draft or a question` : '';
  return { done, spentUsd: spent, complete: why === '', why };
}

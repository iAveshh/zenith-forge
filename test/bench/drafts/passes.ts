// The loop of one write job: its runs, the money for each, and one extra run in place of a failed one. Kept apart from
// write.bench.ts so that it can be tested without a model or a pipeline.
import { costUnknown, MAX_SHARE_USD, spentSoFar } from '../budget.js';
import type { DraftEnd } from './save.js';

export function runDrafts(o: {
  runs: number;
  ceilingUsd: number;
  /**
   * DRAFTS_SHARE_USD: what each agent run may spend, the same for every run on both sides, so that neither version gets
   * more room to think than the other.
   */
  shareUsd: number;
  runOne: (run: number, shareUsd: number) => { end: DraftEnd; resultFiles: string[] };
}): { done: { run: number; end: DraftEnd }[]; spentUsd: number; complete: boolean; why: string } {
  const done: { run: number; end: DraftEnd }[] = [];
  let spent = 0;
  let stop = '';
  let last = o.runs;
  // Under a cent the wrapper would be given 0.00, and above the largest share it would give the run less than said.
  if (!(o.shareUsd >= 0.01 && o.shareUsd <= MAX_SHARE_USD)) throw new Error(`drafts: DRAFTS_SHARE_USD must be from 0.01 to ${MAX_SHARE_USD}`);
  for (let run = 1; run <= last && stop === ''; run++) {
    // One draft has two agent runs. The small addend keeps float noise from stopping a run that just fits (as in budget.ts).
    if (o.ceilingUsd - spent + 1e-9 < 2 * o.shareUsd) {
      stop = `the money left is too small for run ${run}`;
      break;
    }
    const r = o.runOne(run, o.shareUsd);
    done.push({ run, end: r.end });
    spent += spentSoFar(r.resultFiles, o.shareUsd);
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

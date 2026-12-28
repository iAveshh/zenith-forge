import { missingCheckpoints, requiredCheckpointsBefore } from '../checkpoints/checkpoints.js';
import type { EvidenceFolder } from '../evidence/folder.js';
import { roadFromEnv, stopRoadFromEnv } from '../road/road.js';
import { tierFromMeta, UsageError } from './context.js';

/** Missing `checkpoint:<id>` items required before `stage`, using the tier recorded in meta.json. */
export function missingBefore(stage: unknown, folder: EvidenceFolder): string[] {
  if (stage !== 'plan' && stage !== 'build' && stage !== 'done' && stage !== 'deploy') {
    throw new UsageError('--before must be plan, build, done or deploy');
  }
  // The agent of `/zforge fix` at the stop is told that it is on the short road, so its check before building asks for
  // the same. Everything else of that run still reads the change as not finished.
  const road = stage === 'build' && process.env['ZFORGE_STAGE'] === 'ai-fix' && stopRoadFromEnv() === 'over' ? 'short' : roadFromEnv();
  const required = requiredCheckpointsBefore(stage, tierFromMeta(folder), road);
  return missingCheckpoints(folder, required, stage === 'done' || stage === 'deploy', road).map((id) => `checkpoint:${id}`);
}

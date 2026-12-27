import { missingCheckpoints, requiredCheckpointsBefore } from '../checkpoints/checkpoints.js';
import type { EvidenceFolder } from '../evidence/folder.js';
import { roadFromEnv } from '../road/road.js';
import { tierFromMeta, UsageError } from './context.js';

/** Missing `checkpoint:<id>` items required before `stage`, using the tier recorded in meta.json. */
export function missingBefore(stage: unknown, folder: EvidenceFolder): string[] {
  if (stage !== 'plan' && stage !== 'build' && stage !== 'done' && stage !== 'deploy') {
    throw new UsageError('--before must be plan, build, done or deploy');
  }
  const road = roadFromEnv();
  const required = requiredCheckpointsBefore(stage, tierFromMeta(folder), road);
  return missingCheckpoints(folder, required, stage === 'done' || stage === 'deploy', road).map((id) => `checkpoint:${id}`);
}

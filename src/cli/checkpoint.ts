import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  blockingStops, CHECKPOINT_IDS, dropCheckpoint, loadCheckpoints, recordCheckpoint, recordSmallDeploy, requiredCheckpointsBefore, saveCheckpoints,
  stopsInForce, VERDICTS, type CheckpointId, type CheckpointRecord, type Verdict,
} from '../checkpoints/checkpoints.js';
import { confirmRecords, refreshStops, stopMarker, stopNote } from '../checkpoints/confirm.js';
import { overruleStops } from '../checkpoints/overrule.js';
import { getAdapter } from '../harness/index.js';
import { isZforge } from '../github/identity.js';
import { signed } from '../github/signature.js';
import type { ReviewClient } from '../github/client.js';
import { scrubSecrets } from '../evidence/scrub.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { missingBefore } from './checkpoints-shared.js';
import { roadFromEnv, stopRoadFromEnv } from '../road/road.js';
import { MAX_RUN_OUTPUT, readFromFile } from './input.js';
import { ghClient } from './stage.js';
import { Blocked, COMMON_OPTS, config, folderFor, identityFrom, parse, parsePr, required, requireInitialised, tierFromMeta, UsageError } from './context.js';

export async function checkpointRecord(argv: string[]): Promise<number> {
  const v = parse(argv, {
    ...COMMON_OPTS,
    id: { type: 'string' },
    source: { type: 'string' },
    'advisor-error': { type: 'string' },
    summary: { type: 'string' },
    verdict: { type: 'string' },
  });
  const folder = folderFor(v);
  const id = required(v, 'id');
  if (!(CHECKPOINT_IDS as readonly string[]).includes(id)) throw new UsageError(`--id must be one of ${CHECKPOINT_IDS.join(', ')}`);
  const source = required(v, 'source');
  if (source !== 'advisor' && source !== 'reviewer-subagent') throw new UsageError('--source must be advisor or reviewer-subagent');
  const advErr = v['advisor-error'];
  if (advErr !== undefined) {
    if (typeof advErr !== 'string' || advErr.trim() === '') throw new UsageError('--advisor-error must be non-empty');
    if (source !== 'advisor') throw new UsageError('--advisor-error is only valid with --source advisor');
  }
  const summaryRaw = v['summary'];
  if (summaryRaw === undefined && advErr === undefined) throw new UsageError('--summary is required');
  const verdict = typeof v['verdict'] === 'string' ? v['verdict'].toLowerCase() : undefined;
  if (verdict !== undefined && !(VERDICTS as readonly string[]).includes(verdict)) throw new UsageError(`--verdict must be one of ${VERDICTS.join(', ')}`);
  const secrets = secretValuesFrom();
  const rec: CheckpointRecord = {
    id: id as CheckpointId,
    source,
    summary: scrubSecrets(typeof summaryRaw === 'string' ? summaryRaw : '', secrets),
    at: new Date().toISOString(),
  };
  if (verdict !== undefined) rec.verdict = verdict as Verdict;
  if (typeof advErr === 'string') rec.advisorError = scrubSecrets(advErr, secrets);
  requireInitialised(folder);
  tierFromMeta(folder); // meta.json must also be readable
  recordCheckpoint(folder, rec);
  process.stdout.write(`recorded ${id}${rec.advisorError !== undefined ? ' (advisor error: still missing)' : ''}${rec.verdict === 'stop' ? ' (STOP: nothing goes on; end the run)' : ''}\n`);
  return 0;
}

export async function checkpointCheck(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, before: { type: 'string' } });
  const folder = folderFor(v);
  const missing = missingBefore(required(v, 'before'), folder);
  if (missing.length > 0) throw new Blocked('checkpoints missing', missing);
  process.stdout.write('ok\n');
  return 0;
}

/**
 * Trusted, workflow only: before a verify run the earlier pre-deploy records go. Verify runs only for code that is not
 * verified, so what they said was about other code; a later STOP (which records nothing) must not be covered by them.
 * pre-done goes when a change that grew past the short road is accepted as built: its full check needs a new one.
 */
export async function checkpointDrop(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, id: { type: 'string' } });
  const id = required(v, 'id');
  if (id !== 'pre-deploy' && id !== 'pre-done') throw new UsageError('--id must be pre-deploy or pre-done');
  process.stdout.write(dropCheckpoint(folderFor(v), id) ? `dropped ${id}\n` : 'none\n');
  return 0;
}

/**
 * Trusted, workflow only: the pre-deploy record of the short road (recordSmallDeploy). The caller says that the tests and
 * the AI review of --code are green. Not a command of the agent (AGENT_CLI_SUBCOMMANDS).
 */
export async function checkpointSmallDeploy(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, code: { type: 'string' } });
  const code = required(v, 'code');
  if (!/^[0-9a-f]{64}$/.test(code)) throw new UsageError('--code must be a CODE SIG (64 lowercase hex characters)');
  if (roadFromEnv() !== 'short') {
    const m = 'refused: this record is for the short road only (ZFORGE_ROAD=short)';
    throw new Blocked(m, [m]);
  }
  const folder = folderFor(v);
  requireInitialised(folder);
  recordSmallDeploy(folder, code, new Date());
  process.stdout.write('recorded pre-deploy\n');
  return 0;
}

/**
 * Trusted, workflow only: what the records this run added are worth, judged by the run's output (--from) and the records
 * from before it (--before, absent file: none). Prints `ok`, `stop` or `unconfirmed`; --note-out gets the comment.
 */
export async function checkpointConfirm(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, from: { type: 'string' }, before: { type: 'string' }, stage: { type: 'string' }, code: { type: 'string' }, 'note-out': { type: 'string' } });
  const folder = folderFor(v);
  const cfg = config(v);
  requireInitialised(folder);
  const runnerTemp = process.env['RUNNER_TEMP'];
  const roots = runnerTemp ? [runnerTemp] : [];
  const read = (path: string): string => readFromFile(path, resolve(folder.root, '..'), roots, MAX_RUN_OUTPUT);
  const before = typeof v['before'] === 'string' && existsSync(v['before']) ? read(v['before']) : null;
  const r = confirmRecords({
    folder, before, output: read(required(v, 'from')), confirmable: getAdapter(cfg.harness).showsToolCalls === true, stage: required(v, 'stage'),
    tier: tierFromMeta(folder), road: stopRoadFromEnv(), code: required(v, 'code'), now: new Date(), secrets: secretValuesFrom(),
  });
  if (typeof v['note-out'] === 'string' && r.note !== '') writeFileSync(v['note-out'], r.note, { mode: 0o600 });
  process.stdout.write(`${r.status}\n`);
  return 0;
}

const BEFORE = ['plan', 'build', 'done'] as const;

/**
 * Trusted, workflow only: which STOPs hold for the present code (--code). With --pr, a person's `/dismiss stop` is read.
 * With --before, exit 3 when one holds that step back, and --note-out gets the comment (empty when it is already on the
 * pull request). `gh` is for tests.
 */
export async function checkpointStops(argv: string[], gh?: ReviewClient): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, code: { type: 'string' }, before: { type: 'string' }, pr: { type: 'string' }, repo: { type: 'string' }, 'note-out': { type: 'string' } });
  const folder = folderFor(v);
  const code = required(v, 'code');
  const before = v['before'];
  if (before !== undefined && !(BEFORE as readonly unknown[]).includes(before)) throw new UsageError(`--before must be ${BEFORE.join(', ')}`);
  requireInitialised(folder);
  const list = loadCheckpoints(folder);
  const was = JSON.stringify(list);
  const road = stopRoadFromEnv();
  refreshStops(folder, list, code, road);
  const secrets = secretValuesFrom();
  const pr = typeof v['pr'] === 'string' ? parsePr(v['pr']) : null;
  const who = identityFrom(v);
  let client = gh;
  const api = (): ReviewClient => (client ??= ghClient(v));
  const held = stopsInForce(folder, list);
  const overruled = pr !== null && held.length > 0 ? await overruleStops(api(), pr, held, who, secrets) : [];
  if (JSON.stringify(list) !== was) saveCheckpoints(folder, list);
  for (const o of overruled) {
    await api().postComment(pr!, signed(`The STOP is overruled by @${o.login} (comment ${o.comment}), for what it was given for. A change to that gets its own answer.`));
  }
  if (before === undefined) return 0;
  const tier = tierFromMeta(folder);
  const blocking = blockingStops(folder, requiredCheckpointsBefore(before as (typeof BEFORE)[number], tier, road), list, before === 'done', road);
  if (blocking.length === 0) return 0;
  const marker = stopMarker(blocking);
  const posted = pr !== null && (await api().issueComments(pr)).some((c) => isZforge(c, who) && c.body.includes(marker));
  if (typeof v['note-out'] === 'string') writeFileSync(v['note-out'], posted ? '' : stopNote(blocking, secrets, config(v).codeHost.defaultBranch), { mode: 0o600 });
  process.stdout.write(`stop: ${blocking.map((s) => s.id).join(', ')}\n`);
  return 3;
}

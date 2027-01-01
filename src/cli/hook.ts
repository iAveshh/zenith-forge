import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { seenIn, unansweredIn } from '../checkpoints/answers.js';
import { agentCheckpointsBefore, unaskedCheckpoints, type CheckpointId } from '../checkpoints/checkpoints.js';
import { loadConfig } from '../config/load.js';
import type { EvidenceFolder } from '../evidence/folder.js';
import { verifyEvidence } from '../evidence/verify.js';
import { requiredGates } from '../gates/gates.js';
import { roadFromEnv } from '../road/road.js';
import { preCommit } from '../scan/precommit.js';
import { missingBefore } from './checkpoints-shared.js';
import { parseChangeId, tierFromMeta } from './context.js';

// Claude Code hook contract: exit 2 + stderr blocks, exit 0 allows. Exit 1 is non-blocking, so it is never used.
const ALLOW = 0;
const BLOCK = 2;
const MAX_BLOCKS = 2;
const MAX_STDIN = 1024 * 1024;

async function readHookJson(): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of process.stdin) {
    n += (c as Buffer).length;
    if (n > MAX_STDIN) throw new Error('hook input exceeds 1 MiB');
    chunks.push(c as Buffer);
  }
  let v: unknown;
  try {
    v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (e) {
    throw new Error(`hook input is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('hook input must be a JSON object');
  return v as Record<string, unknown>;
}

function folderFromEnv(changeId: string): EvidenceFolder {
  parseChangeId(changeId);
  const base = process.env['ZFORGE_EVIDENCE_DIR'] || 'zforge-evidence';
  return { root: resolve(base, changeId), changeId };
}

/** Runs a hook body: unset ZFORGE_CHANGE_ID allows; any error fails closed with exit 2. */
async function guarded(body: (folder: EvidenceFolder, input: Record<string, unknown>) => Promise<string[]>): Promise<number> {
  const changeId = process.env['ZFORGE_CHANGE_ID'];
  if (!changeId) return ALLOW;
  try {
    const input = await readHookJson();
    const reasons = await body(folderFromEnv(changeId), input);
    if (reasons.length === 0) return ALLOW;
    process.stderr.write(`zforge: blocked\n${reasons.join('\n')}\n`);
    return BLOCK;
  } catch (e) {
    const lines = (e as { lines?: unknown }).lines;
    const detail = Array.isArray(lines) && lines.length > 0 ? lines.join('\n') : (e as Error).message;
    process.stderr.write(`zforge: hook failed closed: ${detail}\n`);
    return BLOCK;
  }
}

const MAX_TRANSCRIPT = 64 * 1024 * 1024;

/**
 * The checkpoints whose record in this session has no answer behind it, from the transcript the hook input names. A
 * transcript that cannot be read, or has a shape zforge does not know, gives none: `checkpoint confirm` decides later.
 */
function unanswered(input: Record<string, unknown>): string[] {
  const path = input['transcript_path'];
  if (typeof path !== 'string' || path === '') return [];
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_TRANSCRIPT) return [];
    const seen = seenIn(readFileSync(path, 'utf8'));
    return seen.conversation ? unansweredIn(seen) : [];
  } catch {
    return [];
  }
}

const STAGE_BEFORE = { 'draft-spec': 'plan', 'draft-plan': 'build', verify: 'done', deploy: 'deploy' } as const;

/** Stages that need no checkpoints at stop. */
const NO_CHECKPOINT_STAGES = new Set(['build', 'ai-review', 'ai-fix', 'resolve']);

function readCounter(path: string): number {
  try {
    const n = Number.parseInt(readFileSync(path, 'utf8').trim(), 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

export async function hookStop(_argv: string[]): Promise<number> {
  return guarded(async (folder, input) => {
    const stage = process.env['ZFORGE_STAGE'];
    if (stage === undefined || !(NO_CHECKPOINT_STAGES.has(stage) || Object.hasOwn(STAGE_BEFORE, stage))) {
      throw new Error(`ZFORGE_STAGE must be draft-spec, draft-plan, build, verify, deploy, ai-review, ai-fix or resolve (got ${stage ?? 'unset'})`);
    }
    if (input['stop_hook_active'] === true) return [];
    if (NO_CHECKPOINT_STAGES.has(stage)) return [];
    const before = STAGE_BEFORE[stage as keyof typeof STAGE_BEFORE];
    const road = roadFromEnv();
    const required: CheckpointId[] = agentCheckpointsBefore(before, tierFromMeta(folder), road);
    const unseen = unanswered(input).filter((id) => (required as string[]).includes(id));
    const missing = unaskedCheckpoints(folder, required, road).filter((id) => !unseen.includes(id)).map((id) => `checkpoint:${id}`);
    // Loop-guard state lives outside the evidence folder (which is committed and agent-writable), one file per stage.
    const counter = join(process.env['ZFORGE_STATE_DIR'] || tmpdir(), 'zforge-stop-blocks', folder.changeId, stage);
    if (missing.length === 0 && unseen.length === 0) {
      // A counter that cannot be deleted never blocks a stop.
      try {
        rmSync(counter, { force: true });
      } catch { /* left behind */ }
      return [];
    }
    const blocks = readCounter(counter);
    if (blocks >= MAX_BLOCKS) return [];
    // The agent's account may not write the state folder: block all the same, with the true reasons. stop_hook_active (above)
    // still ends the loop at the second stop.
    try {
      mkdirSync(join(counter, '..'), { recursive: true });
      writeFileSync(counter, String(blocks + 1));
    } catch { /* not counted */ }
    return [
      ...unseen.map((id) => `zforge saw no answer of the advisor or the reviewer for ${id}: ask the reviewer subagent and record its answer with checkpoint record`),
      ...(missing.length === 0 ? [] : [`cannot stop at stage ${stage}: missing checkpoints (record them with checkpoint record):`, ...missing]),
    ];
  });
}

/**
 * True when any segment of the command may invoke the zforge `deploy` subcommand. Deliberately over-approximate:
 * a false positive only demands the checkpoint, a false negative would skip it. A segment counts when it has the
 * word `deploy` and either mentions "zforge" anywhere (path, bin name, quoted or not) or has a `$VAR`/`${VAR}`
 * or script (`.mjs`/`.js`/`.cjs`) token before it (indirection such as `node $F deploy`).
 */
export function invokesDeploy(command: string): boolean {
  // A backslash-newline is a line continuation, not a command separator: join it before splitting.
  return command
    .replace(/\\\r?\n/g, ' ')
    .split(/&&|\|\||\$\(|[;&|\n\r`()]/)
    .some((seg) => {
      const tokens = seg.replace(/["'{}]/g, ' ').split(/\s+/).filter(Boolean);
      const at = tokens.indexOf('deploy');
      if (at < 0) return false;
      if (/zforge/i.test(seg)) return true;
      return tokens.slice(0, at).some((t) => t.startsWith('$') || /\.(mjs|cjs|js)$/.test(t));
    });
}

export async function hookPreDeploy(_argv: string[]): Promise<number> {
  return guarded(async (folder, input) => {
    const toolInput = input['tool_input'];
    const command = typeof toolInput === 'object' && toolInput !== null ? (toolInput as Record<string, unknown>)['command'] : undefined;
    if (typeof command !== 'string' || !invokesDeploy(command)) return [];
    const cfg = loadConfig(process.env['ZFORGE_CONFIG'] || './zforge.yaml');
    const tier = tierFromMeta(folder);
    const ev = verifyEvidence(folder, tier, requiredGates(cfg, tier), { exclude: ['deploy.json'], jiraKey: cfg.jira?.projectKey, jiraTickets: cfg.jira?.tickets === true, road: roadFromEnv() });
    const cks = missingBefore('deploy', folder);
    const reasons = [...ev.missing, ...cks.filter((c) => !ev.missing.includes(c))];
    return reasons.length > 0 ? ['deploy refused: evidence or checkpoints missing:', ...reasons] : [];
  });
}

/** Well under the 60 seconds of the hook's own limit (claude-code.ts), after which nothing here could clean up. */
const PRE_COMMIT_MS = 45_000;

/** Unlike the other hooks it allows when anything fails: the scan of the branch decides. */
export async function hookPreCommit(_argv: string[]): Promise<number> {
  const changeId = process.env['ZFORGE_CHANGE_ID'];
  if (!changeId) return ALLOW;
  // At the time limit, and when told to end: git and the scanner are killed and the scan's folder is removed.
  const end = new AbortController();
  const stop = (): void => end.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    parseChangeId(changeId);
    // The variable can only shorten the limit.
    const ms = Math.min(Number(process.env['ZFORGE_SCAN_COMMIT_MS']) || PRE_COMMIT_MS, PRE_COMMIT_MS);
    const signal = AbortSignal.any([end.signal, AbortSignal.timeout(ms)]);
    // An input that is never closed must not keep the hook.
    const close = (): void => void process.stdin.destroy();
    signal.addEventListener('abort', close);
    const input = await readHookJson();
    signal.removeEventListener('abort', close);
    const command = (input['tool_input'] as { command?: unknown } | undefined)?.command;
    if (typeof command !== 'string') return ALLOW;
    const cwd = typeof input['cwd'] === 'string' ? input['cwd'] : process.cwd();
    const reasons = await preCommit({ command, cwd, changeId, env: process.env, signal });
    if (signal.aborted || reasons.length === 0) return ALLOW;
    process.stderr.write(`zforge: ${reasons.join('\n')}\n`);
    return BLOCK;
  } catch {
    return ALLOW;
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}

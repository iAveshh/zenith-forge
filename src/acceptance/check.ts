import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ZforgeConfig, Gate, Tier } from '../config/schema.js';
import { missingCheckpoints, requiredCheckpointsBefore, type CheckpointRecord } from '../checkpoints/checkpoints.js';
import { requiredEvidence, verifyEvidence } from '../evidence/verify.js';
import { requiredGates } from '../gates/gates.js';
import { getAdapter } from '../harness/index.js';
import type { Road } from '../road/road.js';

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface AcceptanceInput {
  /** Path of the change's evidence folder, e.g. zforge-evidence/issue-7. */
  folder: string;
  config: ZforgeConfig;
  /** The road of a small ticket, as the person who runs the check knows it from the pull request; absent: normal. */
  road?: Road;
}

const GATE_NAMES: Gate[] = ['spec', 'plan', 'deploy'];

function readText(folder: string, name: string): string | undefined {
  const p = join(folder, name);
  try {
    if (!existsSync(p) || statSync(p).size === 0) return undefined;
    const t = readFileSync(p, 'utf8');
    return t.trim() === '' ? undefined : t;
  } catch {
    return undefined;
  }
}

function json(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The tier comes from meta.json ONLY. Returns undefined when unreadable. */
function readMeta(folder: string): { tier: Tier; gates?: Gate[]; harness?: string } | undefined {
  const m = json(readText(folder, 'meta.json')) as { tier?: unknown; gates?: unknown; harness?: unknown; localRun?: { harness?: unknown } | null } | null | undefined;
  const t = m?.tier;
  if (t !== 'low' && t !== 'medium' && t !== 'high') return undefined;
  const g = m?.gates;
  // With no CI agent meta.json records harness null; a local run records its own harness under localRun.
  const h = typeof m?.harness === 'string' ? m.harness : typeof m?.localRun?.harness === 'string' ? m.localRun.harness : undefined;
  const harness = h === undefined ? {} : { harness: h };
  if (g === undefined) return { tier: t, ...harness };
  if (!Array.isArray(g) || !g.every((x): x is Gate => GATE_NAMES.includes(x as Gate))) return undefined;
  return { tier: t, gates: g, ...harness };
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x)) && b.every((x) => a.includes(x));

export function checkAcceptance(input: AcceptanceInput): CheckResult[] {
  const { folder, config } = input;
  const road = input.road ?? 'normal';
  // As verifyEvidence: what the road does not ask for. On the short road the AI review is the only review.
  const waived = road === 'short' ? ['plan.md', 'review.md', 'security.md'] : road === 'full' ? ['plan.md'] : [];
  const out: CheckResult[] = [];
  const add = (name: string, ok: boolean, detail: string) => out.push({ name, ok, detail });

  const meta = readMeta(folder);
  // Unreadable meta: fail, and verify against the strictest tier so nothing is waived.
  const tier: Tier = meta?.tier ?? 'high';
  const cfgGates = requiredGates(config, tier);
  if (meta === undefined) {
    add('meta.json tier/gates', false, 'meta.json missing, empty or unreadable');
  } else if (meta.gates === undefined) {
    add('meta.json tier/gates', false, `tier ${tier}; meta.json records no gates`);
  } else if (!same(meta.gates, cfgGates)) {
    add('meta.json tier/gates', false, `tier ${tier}; meta.json gates [${meta.gates.join(', ')}] differ from config gates [${cfgGates.join(', ')}]`);
  } else {
    add('meta.json tier/gates', true, `tier ${tier}; gates [${cfgGates.join(', ')}]`);
  }
  // Never let a tampered meta.json shrink the requirements: union of config and recorded gates.
  const gates = [...new Set<Gate>([...cfgGates, ...(meta?.gates ?? [])])];

  for (const f of [...requiredEvidence(tier, gates), ...(road === 'short' ? ['ai-review.json'] : [])]) {
    if (f === 'meta.json' || waived.includes(f)) continue;
    const present = readText(folder, f) !== undefined;
    add(`evidence ${f}`, present, present ? 'present' : 'missing or empty');
  }

  // It is the only review of a small change, so that it is there is not enough.
  if (road === 'short' && readText(folder, 'ai-review.json') !== undefined) {
    const ok = (json(readText(folder, 'ai-review.json')) as { green?: unknown } | null | undefined)?.green === true;
    add('AI review green', ok, ok ? 'green' : 'ai-review.json is unreadable or not green');
  }

  const records = ((): CheckpointRecord[] | undefined => {
    const v = json(readText(folder, 'checkpoints.json'));
    return Array.isArray(v) ? (v as CheckpointRecord[]) : undefined;
  })();
  const deployApplies = gates.includes('deploy');
  const required = requiredCheckpointsBefore(deployApplies ? 'deploy' : 'done', tier, road);
  let missingIds: string[];
  try {
    missingIds = missingCheckpoints({ root: folder, changeId: '' }, required, undefined, road);
  } catch {
    missingIds = [...required];
  }
  for (const id of required) {
    const mine = (records ?? []).filter((r) => r?.id === id);
    const errors = mine.filter((r) => r.advisorError !== undefined).map((r) => r.advisorError as string);
    // missingCheckpoints knows that on the short road only zforge's own record counts before the deploy.
    const good = missingIds.includes(id) ? undefined : mine.find((r) => r.source === 'zforge' || r.source === 'reviewer-subagent' || (r.source === 'advisor' && r.advisorError === undefined));
    const errText = errors.length > 0 ? `; advisor error: ${errors.join(' | ')}` : '';
    if (good !== undefined) add(`checkpoint ${id}`, true, `source ${good.source}${errText}`);
    else add(`checkpoint ${id}`, false, `${records === undefined ? 'checkpoints.json missing or unreadable' : 'not recorded (or advisor error without fallback)'}${errText}`);
  }

  if (deployApplies) {
    const d = json(readText(folder, 'deploy.json')) as { success?: unknown } | null | undefined;
    const ok = d?.success === true;
    add('deploy.json success', ok, ok ? 'success: true' : 'deploy.json missing, unreadable or success is not true');
  }

  // The trusted run-tests result (written by the workflow after build and verify): the commands must have passed.
  const tr = json(readText(folder, 'test-result.json')) as { exitCode?: unknown; command?: unknown } | null | undefined;
  const testsOk = tr?.exitCode === 0;
  add('test-result.json exitCode 0', testsOk, testsOk ? `${String(tr?.command ?? 'tests')} passed` : 'test-result.json missing, unreadable or exitCode is not 0');

  const costJson = json(readText(folder, 'cost.json')) as { costUsd?: unknown; reported?: unknown } | null | undefined;
  const c = costJson?.costUsd;
  // The harness comes from meta.json; unknown, missing or unimplemented harnesses are treated as cost-reporting (stricter).
  const harness = meta?.harness;
  const reports = ((): boolean => {
    try {
      return harness === undefined || getAdapter(harness as ZforgeConfig['harness']).costReporting;
    } catch {
      return true;
    }
  })();
  if (reports) {
    const costOk = typeof c === 'number' && Number.isFinite(c) && c > 0;
    add('cost.json > 0', costOk, costOk ? `costUsd ${c}` : `costUsd is ${typeof c === 'number' ? c : 'missing or not a number'}; a real run must have spent money`);
  } else {
    const ok = typeof c === 'number' && Number.isFinite(c) && c >= 0 && costJson?.reported === false;
    add('cost.json > 0', ok, ok ? `cost not reported by ${harness}; record usage from the provider billing UI` : `cost.json must be a finite costUsd >= 0 with reported:false for ${harness}`);
  }

  const v = verifyEvidence({ root: folder, changeId: '' }, tier, gates, { jiraKey: config.jira?.projectKey, road });
  add('verifyEvidence', v.complete, v.complete ? 'complete' : `missing: ${v.missing.join(', ')}`);
  return out;
}

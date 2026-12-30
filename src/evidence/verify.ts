import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Gate, Tier } from '../config/schema.js';
import { docStandardOf, type DocStandard, type EvidenceFolder } from './folder.js';
import { parseCost } from './cost.js';
import { checkDocument, docOpts, missingCriteria } from './document.js';
import { missingCheckpoints, requiredCheckpointsBefore, unaskedCheckpoints } from '../checkpoints/checkpoints.js';
import type { DeployRecord } from '../deploy/adapter.js';
import type { Road } from '../road/road.js';

const RANK: Record<Tier, number> = { low: 0, medium: 1, high: 2 };

/** What a road does not ask for: the short one has no plan and no own check, a change accepted as built has no plan. */
const WAIVED: Partial<Record<Road, readonly string[]>> = { short: ['plan.md', 'review.md', 'security.md'], full: ['plan.md'] };

export function requiredEvidence(tier: Tier, gates: Gate[]): string[] {
  const out = ['meta.json', 'spec.md', 'plan.md', 'test-output.txt', 'test-result.json', 'review.md', 'cost.json', 'checkpoints.json'];
  if (tier !== 'low') out.push('security.md');
  if (gates.includes('deploy')) out.push('deploy.json');
  return out;
}

/** Returns file text, or undefined when absent, unreadable, or empty (0 bytes). */
function readNonEmpty(folder: EvidenceFolder, name: string): string | undefined {
  const p = join(folder.root, name);
  try {
    if (!existsSync(p) || statSync(p).size === 0) return undefined;
    const text = readFileSync(p, 'utf8');
    return text.trim() === '' ? undefined : text;
  } catch {
    return undefined;
  }
}

/** The shape `parseCost` accepts. `{ "costUsd": null }` (cost unknown) is incomplete, as is any other shape. */
function costOk(text: string): boolean {
  try {
    parseCost(text);
    return true;
  } catch {
    return false;
  }
}

export function verifyEvidence(
  folder: EvidenceFolder,
  tier: Tier,
  gates: Gate[],
  opts?: { exclude?: string[]; jiraKey?: string | undefined; jiraTickets?: boolean; /** A STOP counts as answered (the gate facts; `checkpoint stops` holds it back). */ stopsAnswer?: boolean; /** The road of the change (trusted); absent: normal. */ road?: Road },
): { complete: boolean; missing: string[] } {
  const exclude = new Set(opts?.exclude ?? []);
  for (const n of exclude) {
    if (n !== 'deploy.json') throw new Error(`verifyEvidence: only 'deploy.json' may be excluded, got '${n}'`);
  }
  const missing = new Set<string>();

  // Never trust the caller's tier alone: meta.json records the tier the change
  // was created with. Verify against the stricter of the two.
  let allGates: Gate[] = gates;
  let docStandard: DocStandard = 0;
  const metaText = readNonEmpty(folder, 'meta.json');
  if (metaText !== undefined) {
    let metaTier: Tier | undefined;
    try {
      const parsed = JSON.parse(metaText) as { tier?: unknown; gates?: unknown } | null;
      docStandard = docStandardOf(parsed);
      const t = parsed?.tier;
      const g = parsed?.gates;
      if (g !== undefined) {
        const valid = (x: unknown): x is Gate => x === 'spec' || x === 'plan' || x === 'deploy';
        if (!Array.isArray(g) || !g.every(valid)) {
          metaTier = undefined;
          throw new Error('malformed meta.gates'); // fail closed: reported as unreadable below
        }
        // Gates recorded at init can never be dropped by the caller: require the union.
        if (g.some((x) => !gates.includes(x))) missing.add('meta.json (gates mismatch)');
        allGates = [...new Set([...gates, ...g])];
      }
      if (t === 'low' || t === 'medium' || t === 'high') metaTier = t;
    } catch {
      /* fall through */
    }
    if (metaTier === undefined) {
      missing.add('meta.json (unreadable)');
    } else if (metaTier !== tier) {
      missing.add('meta.json (tier mismatch)');
      if (RANK[metaTier] > RANK[tier]) tier = metaTier;
    }
  }

  const road = opts?.road ?? 'normal';
  for (const name of requiredEvidence(tier, allGates)) {
    if (exclude.has(name) || WAIVED[road]?.includes(name) === true) continue;
    const text = readNonEmpty(folder, name);
    if (text === undefined) {
      missing.add(name);
      continue;
    }
    if (name === 'cost.json' && !costOk(text)) missing.add(name);
    if (name === 'test-result.json') {
      // Written only by the trusted `run-tests`: the test (and build) command must have exited 0.
      try {
        const rec = JSON.parse(text) as { exitCode?: unknown } | null;
        if (rec?.exitCode !== 0) missing.add('test-result.json (failed)');
      } catch {
        missing.add('test-result.json (unreadable)');
      }
    }
    if (name === 'deploy.json') {
      try {
        const rec = JSON.parse(text) as Partial<DeployRecord> | null;
        if (rec?.success !== true) missing.add('deploy.json (failed)');
      } catch {
        missing.add('deploy.json (unreadable)');
      }
    }
  }

  // The documentation standard, only for changes opened under it (meta.json docStandard: 1 or later): pr.md is required,
  // and spec.md and pr.md must be well-formed. Problems are reported as "<name> (<problem>)". From standard 2 it also asks
  // "How verified" for a line per listed acceptance criterion (a record of the agent's claim, not a control).
  if (docStandard >= 1) {
    const jiraKey = opts?.jiraKey;
    const docs: Partial<Record<'spec' | 'pr', string>> = {};
    let wellFormed = true;
    for (const [name, kind] of [['spec.md', 'spec'], ['pr.md', 'pr']] as const) {
      const text = readNonEmpty(folder, name);
      if (text === undefined) {
        missing.add(name);
        wellFormed = false;
        continue;
      }
      docs[kind] = text;
      const problems = checkDocument(kind, text, kind === 'spec' ? docOpts(jiraKey, folder.changeId, opts?.jiraTickets === true) : jiraKey === undefined ? {} : { jiraKey });
      if (problems.length > 0) wellFormed = false;
      for (const p of problems) missing.add(`${name} (${p})`);
    }
    // The forms of the open questions (standard 3) are not checked here: a hand-edited spec is not written again.
    if (docStandard >= 2 && wellFormed) {
      for (const n of missingCriteria(docs.spec!, docs.pr!)) missing.add(`pr.md (How verified: no line for AC${n})`);
    }
  }

  if (!exclude.has('checkpoints.json') && readNonEmpty(folder, 'checkpoints.json') !== undefined) {
    try {
      const required = requiredCheckpointsBefore('done', tier, road);
      for (const id of opts?.stopsAnswer === true ? unaskedCheckpoints(folder, required, road) : missingCheckpoints(folder, required, true, road)) {
        missing.add(`checkpoint:${id}`);
      }
    } catch {
      missing.add('checkpoints.json (unreadable)');
    }
  } else if (!exclude.has('checkpoints.json')) {
    for (const id of requiredCheckpointsBefore('done', tier, road)) missing.add(`checkpoint:${id}`);
  }

  const list = [...missing].sort();
  return { complete: list.length === 0, missing: list };
}

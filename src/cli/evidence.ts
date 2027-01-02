import { existsSync, readFileSync } from 'node:fs';
import { hasCiAgent, type AuthKind, type ZforgeConfig, type Harness } from '../config/schema.js';
import { readFromFile, readStdin } from './input.js';
import { answeredProblems, checkDocument, docOpts, questionFormProblems } from '../evidence/document.js';
import { createEvidenceFolder, docStandardOf, folderDocStandard, writeEvidence } from '../evidence/folder.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { verifyEvidence } from '../evidence/verify.js';
import { requiredGates } from '../gates/gates.js';
import { raiseOnly } from '../risk/tier.js';
import { roadFromEnv } from '../road/road.js';
import { ZFORGE_VERSION } from '../version.js';
import { Blocked, COMMON_OPTS, config, folderFor, parse, parseTier, required, requireInitialised, tierFromMeta, UsageError } from './context.js';
import { resolve } from 'node:path';

const FLAT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const RESERVED = new Set([
  'meta.json', 'checkpoints.json', 'deploy.json', 'test-result.json', 'ai-review.json', 'ai-review-replies.json', 'ai-review-decisions.json',
  'ai-review-posted.json', 'ticket.md', 'baseline.json', 'network.json', 'security-scan.json', 'checks.json',
]);

/** Evidence names are flat file names; reserved trust-anchor files are written only by their own commands. */
export function validateEvidenceName(name: string): string {
  if (!FLAT_NAME.test(name) || name.endsWith('.') || name.includes('..')) {
    throw new Blocked(`invalid evidence name "${name}": use a flat file name such as spec.md`);
  }
  if (RESERVED.has(name.toLowerCase())) {
    throw new Blocked(`${name} is reserved: written only by evidence init/raise-tier, checkpoint record, deploy, run-tests, ticket or review`);
  }
  return name;
}

/**
 * The agent that runs and how it signs in, as meta.json records it (never a secret name or URL). With no CI agent the
 * CI-written meta.json records harness and auth as null (a local run writes its own). `model` is the model at the
 * change's start; the model of each run is in cost.json's `runs`.
 */
export function metaSignIn(cfg: ZforgeConfig): { harness: Harness | null; auth: AuthKind | null; model?: string } {
  if (!hasCiAgent(cfg)) return { harness: null, auth: null };
  const a = cfg.agents[0]!;
  return { harness: a.harness, auth: a.auth, ...(a.model === undefined ? {} : { model: a.model }) };
}

export async function evidenceInit(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, tier: { type: 'string' } });
  const folder = folderFor(v);
  const tier = parseTier(required(v, 'tier'));
  const cfg = config(v);
  const base = typeof v['evidence-dir'] === 'string' ? v['evidence-dir'] : 'zforge-evidence';
  if (existsSync(resolve(folder.root, 'meta.json'))) {
    throw new Blocked(`change id ${folder.changeId} is already initialised`, [`change id ${folder.changeId} is already initialised`]);
  }
  createEvidenceFolder(resolve(base), folder.changeId, {
    zforgeVersion: ZFORGE_VERSION,
    ...metaSignIn(cfg),
    tier,
    gates: requiredGates(cfg, tier),
    docStandard: 3,
  });
  process.stdout.write(`${folder.root}\n`);
  return 0;
}

export async function evidenceWrite(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, name: { type: 'string' }, from: { type: 'string' } });
  const folder = folderFor(v);
  const rawName = required(v, 'name');
  const name = validateEvidenceName(rawName);
  requireInitialised(folder);
  const content =
    typeof v['from'] === 'string' ? readFromFile(v['from'], resolve(folder.root, '..')) : await readStdin();
  // The documentation standard (changes opened under it only): refuse a malformed spec or pull-request description.
  if ((name === 'spec.md' || name === 'pr.md') && folderDocStandard(folder) >= 1) {
    const jiraKey = name === 'spec.md' ? config(v).jira?.projectKey : undefined;
    const problems = [
      ...checkDocument(name === 'spec.md' ? 'spec' : 'pr', content, docOpts(jiraKey, folder.changeId, config(v).jira?.tickets === true)),
      // Only here: a spec that a person edits by hand is not refused later, its formless question is asked by the review.
      ...(name === 'spec.md' && folderDocStandard(folder) >= 3 ? [...questionFormProblems(content), ...answeredProblems(content)] : []),
    ];
    if (problems.length > 0) throw new Blocked(`${name} does not meet the documentation standard`, problems.map((p) => `${name}: ${p}`));
  }
  const path = writeEvidence(folder, name, content, secretValuesFrom());
  process.stdout.write(path + '\n');
  return 0;
}

export async function evidenceVerify(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, exclude: { type: 'string' } });
  const folder = folderFor(v);
  const cfg = config(v);
  const tier = tierFromMeta(folder);
  const ex = v['exclude'];
  if (ex !== undefined && ex !== 'deploy.json') throw new UsageError('--exclude only accepts deploy.json');
  const r = verifyEvidence(folder, tier, requiredGates(cfg, tier), { ...(ex ? { exclude: ['deploy.json'] } : {}), jiraKey: cfg.jira?.projectKey, jiraTickets: cfg.jira?.tickets === true, road: roadFromEnv() });
  if (!r.complete) throw new Blocked('evidence incomplete', r.missing);
  process.stdout.write('complete\n');
  return 0;
}

/**
 * Raise-only rewrite of meta.json's tier and gates (gates = requiredGates(config, newTier)). The only writer of
 * meta.json after `evidence init`; called by the trusted workflow when the re-derived effective tier is higher.
 * Refuses lowering and equal tiers. An unreadable meta.json counts as the lowest tier (it is rewritten).
 */
export async function evidenceRaiseTier(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, tier: { type: 'string' } });
  const folder = folderFor(v);
  const tier = parseTier(required(v, 'tier'));
  const cfg = config(v);
  requireInitialised(folder);
  let old: Record<string, unknown> = {};
  let current: 'low' | 'medium' | 'high' | undefined;
  try {
    old = JSON.parse(readFileSync(resolve(folder.root, 'meta.json'), 'utf8')) as Record<string, unknown>;
    current = tierFromMeta(folder);
  } catch {
    current = undefined;
  }
  if (current !== undefined && raiseOnly(current, tier) === current) {
    throw new Blocked(`refusing to change tier ${current} to ${tier}: raise-tier only raises`, [`tier ${current} not raised to ${tier}`]);
  }
  const meta = {
    zforgeVersion: typeof old['zforgeVersion'] === 'string' ? old['zforgeVersion'] : ZFORGE_VERSION,
    ...metaSignIn(cfg),
    tier,
    gates: requiredGates(cfg, tier),
    ...(docStandardOf(old) === 0 ? {} : { docStandard: docStandardOf(old) }),
  };
  writeEvidence(folder, 'meta.json', JSON.stringify(meta, null, 2));
  process.stdout.write(`${tier}\n`);
  return 0;
}

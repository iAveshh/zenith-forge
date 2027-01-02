// What the draft test takes out of one trial, and what it asks of a seed and a ticket before one starts. Test support
// only, never bundled.
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseConfig } from '../../../src/config/load.js';
import type { ZforgeConfig } from '../../../src/config/schema.js';
import { scrubSecrets } from '../../../src/evidence/scrub.js';
import { SMALL_LABEL } from '../../../src/road/road.js';
import { readRunResult, type RunResult } from '../budget.js';
import type { TrialRun } from '../trial.js';

export type DraftEnd = 'draft' | 'question' | 'failed' | 'cut';
export interface DraftRun { ticket: string; run: number; end: DraftEnd; stage: string; ended: string; costUsd: number | null; turns: number; models: string[] }

const TEXTS = ['spec.md', 'pr.md', 'plan.md'] as const;
type TextName = (typeof TEXTS)[number];

const kind = (path: string): 'file' | 'dir' | 'other' => {
  try {
    const s = lstatSync(path);
    return s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other';
  } catch {
    return 'other';
  }
};

/**
 * One text of the branch tip. The agent wrote the branch, so a link is never followed, neither for the file nor for a
 * folder above it. null: no regular file, or nothing but white space.
 */
function textOf(tipDir: string, name: TextName): string | null {
  const parts = ['zforge-evidence', 'issue-1'];
  let dir = tipDir;
  for (const p of parts) {
    dir = join(dir, p);
    if (kind(dir) !== 'dir') return null;
  }
  const file = join(dir, name);
  if (kind(file) !== 'file') return null;
  const text = readFileSync(file, 'utf8');
  return text.trim() === '' ? null : text;
}

/** Writes <out>/<ticket>/<run>/run.json and, for a draft, spec.md, pr.md, plan.md (regular files only, scrubbed of secrets). */
export function saveDraft(out: string, ticket: string, run: number, r: TrialRun, secrets: string[]): DraftRun {
  // A result file that is a link or is gone gives no numbers, and so an unknown cost.
  const results = r.resultFiles.map((f): RunResult | null => (kind(f) === 'file' ? readRunResult(readFileSync(f, 'utf8')) : null));
  const texts = new Map<TextName, string>();
  for (const name of TEXTS) {
    const text = textOf(r.tipDir, name);
    if (text !== null) texts.set(name, text);
  }
  const end: DraftEnd = r.ended === 'ceiling' || results.some((x) => x?.subtype === 'error_max_budget_usd') ? 'cut'
    : r.stage === 'await-plan-approval' && texts.size === TEXTS.length ? 'draft'
    : r.stage === 'await-spec-answer' && texts.has('spec.md') ? 'question'
    : 'failed';
  const saved: DraftRun = {
    ticket, run, end,
    stage: scrubSecrets(r.stage, secrets),
    ended: r.ended,
    costUsd: results.some((x) => x === null || x.cost === null) ? null : results.reduce((sum, x) => sum + x!.cost!, 0),
    turns: results.reduce((sum, x) => sum + (x?.turns ?? 0), 0),
    models: [...new Set(results.flatMap((x) => x?.models?.map((m) => m.model) ?? []))].sort(),
  };
  const dir = join(out, ticket, String(run));
  mkdirSync(dir, { recursive: true });
  if (end === 'draft') for (const [name, text] of texts) writeFileSync(join(dir, name), scrubSecrets(text, secrets));
  writeFileSync(join(dir, 'run.json'), JSON.stringify(saved, null, 2));
  return saved;
}

/**
 * What is wrong with a seed's zforge.yaml for the draft test, one line each; [] when it has the fixed form. Read as zforge
 * reads it, so a setting that is left out counts with its default (the AI reviewer and the advisor are then on).
 */
export function fixedForm(yaml: string): string[] {
  let c: ZforgeConfig;
  try {
    c = parseConfig(yaml, 'zforge.yaml');
  } catch (e) {
    return [(e as Error).message.replace(/\s*\n\s*/g, ' ')];
  }
  const wrong: string[] = [];
  if (c.tiers.default !== 'medium') wrong.push(`tiers.default must be medium, not ${c.tiers.default}`);
  if (c.tiers.rules.some((r) => r.tier === 'low')) wrong.push('tiers.rules must give no change the tier low');
  if (!c.gates.medium.includes('spec') || !c.gates.medium.includes('plan')) wrong.push('gates.medium must ask for spec and plan');
  if (c.aiReview.enabled) wrong.push('aiReview.enabled must be false');
  if (c.advisor.enabled) wrong.push('advisor.enabled must be false');
  return wrong;
}

/** True when the ticket's front matter names the label of a small ticket, which would take the plan away. */
export function labelledSmall(ticket: string): boolean {
  return /^---\n([\s\S]*?)\n---\n/.exec(ticket)?.[1]?.includes(SMALL_LABEL) === true;
}

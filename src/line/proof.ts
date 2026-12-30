/**
 * Whether the run that finishes a change should make the missing proof of a small repair (rule 1 of
 * docs/superpowers/specs/2026-12-30-repairs-without-asking-design.md). It only decides what is spent: every merge is
 * decided again by line/step.ts.
 */
import type { Tier, ZforgeConfig } from '../config/schema.js';
import type { RunGit } from '../git/branch-update.js';
import { otherChanges, planOf } from '../numbers/git.js';
import { changeNumbers, comparedFrom, judgeRepair, testCodeOnly } from './judge.js';
import type { Repaired } from './repair.js';
import { patient, readAgain, readRequest, type LineClient } from './step.js';

export interface Proof { files: Repaired[]; compare: string }

export interface ProofInput {
  change: string;
  pr: number;
  tier: Tier;
  /** The change's branch and the default branch as the run has them: both must still be there. */
  tip: string;
  base: string;
  protectedPaths: readonly string[];
  config: ZforgeConfig;
  /** The repository's page, for the link. */
  url: string;
  /** The review is not green, only accepted by a person. */
  accepted?: boolean;
}

/** Null: no proof to make. Rejects when something cannot be read. */
export async function proofNeeded(d: { gh: LineClient; git: RunGit; sleep: (ms: number) => Promise<void>; warn?: (m: string) => void }, o: ProofInput): Promise<Proof | null> {
  const { config, change, pr, tip, base } = o;
  if (!config.mergeLine.enabled || config.mergeLine.repairLines === 0 || !config.aiReview.enabled || o.tier === 'high') return null;
  const git = patient(d.git, d.sleep);
  const warn = d.warn ?? ((): void => {});
  const found = await readAgain(d.sleep, () => readRequest({ gh: d.gh, git }, change, pr), (x) => !x.request.counts && x.request.why === 'unreadable');
  if (!found.request.counts) {
    if (found.request.why === 'unreadable') warn('the merge request could not be read');
    return null;
  }
  // The present default branch, whatever its name.
  const head = await git(['fetch', '-q', '--no-tags', 'origin', '+HEAD:refs/zforge-line-head']);
  const present = await git(['rev-parse', '--verify', '-q', 'refs/zforge-line-head^{commit}']);
  if (head.code !== 0 || present.code !== 0) throw new Error('the default branch could not be read');
  if (found.tip !== tip || present.stdout.trim() !== base) return null;
  const held = await git(['merge-base', '--is-ancestor', base, tip]);
  if (held.code !== 0) return null;

  const { codeAt } = found.request;
  const rules = config.numberedFiles;
  let numbers;
  if (rules.length > 0) {
    const of = (at: string) => changeNumbers(
      { gh: d.gh, git, others: () => otherChanges(git, d.gh, { self: '', base, rules }) },
      { change, pr, tip: at, base, rules },
    );
    const atTip = await of(tip);
    // The merge would hold or give a turn before it looks at the repair.
    if (planOf(atTip, { yes: false }).kind !== 'free') return null;
    numbers = { atRequest: await of(codeAt), atTip };
  }
  const judged = await judgeRepair(git, {
    codeAt, base, tip, changeId: change, protectedPaths: o.protectedPaths, config, log: warn, ...(numbers === undefined ? {} : { numbers }),
  });
  if (judged.kind !== 'small') return null;
  // The merge would ask anyway.
  if (o.accepted === true && !testCodeOnly(judged.files)) return null;
  const from = await comparedFrom(git, { codeAt, tree: judged.scope.tree, tip, repaired: judged.files });
  return { files: judged.files, compare: `${o.url}/compare/${from}...${tip}` };
}

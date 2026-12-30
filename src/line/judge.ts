/**
 * The judgement of what a turn added to a change, shared by the check before a merge (line/step.ts) and by the run
 * that asks whether to make the missing proof (line/proof.ts).
 */
import type { ZforgeConfig } from '../config/schema.js';
import { isTestPath } from '../evidence/test-integrity.js';
import type { RunGit } from '../git/branch-update.js';
import type { GhCliClient } from '../github/client.js';
import { noNumbers, numberFacts, type NumberFacts, type OtherChange } from '../numbers/git.js';
import { askedByOf } from '../numbers/update.js';
import { isCodeFile } from '../review/test-name.js';
import { smallRepair, type Repaired } from './repair.js';
import { turnScope, type ScopeNumbers } from './scope.js';

const SHA = /^[0-9a-f]{40}$/;

/** The change's numbered files at `tip`. The others are read only when it has one. */
export async function changeNumbers(
  d: { gh: Pick<GhCliClient, 'issueComments' | 'permissionStrict'>; git: RunGit; others: () => Promise<OtherChange[]> },
  o: { change: string; pr: number; tip: string; base: string; rules: ZforgeConfig['numberedFiles'] },
): Promise<NumberFacts> {
  const facts = await numberFacts(d.git, { tip: o.tip, base: o.base, changeId: o.change, rules: o.rules, others: [], askedBy: askedByOf(d.gh, o.pr) });
  if (!noNumbers(facts)) facts.others = (await d.others()).filter((c) => c.change !== o.change);
  return facts;
}

/**
 * What a repair may touch beside an accepted criterion: only source files that are tests by their path. A page, a
 * document or a config file in a test folder could change what the person looked at.
 */
export const testCodeOnly = (files: readonly Repaired[]): boolean => files.every((f) => isTestPath(f.file) && isCodeFile(f.file));

type Scope = Awaited<ReturnType<typeof turnScope>>;

/**
 * `none`: nothing beyond solved conflicts. `small`: a repair within the limits. `ask`: a person has to look; `why` is
 * absent when the scope comment says it itself.
 */
export type Judged = { scope: Scope } & ({ kind: 'none' } | { kind: 'small'; files: Repaired[] } | { kind: 'ask'; why?: string });

/** `unproven`: why no repair can count, so it is not judged. Rejects when git cannot tell the scope. */
export async function judgeRepair(
  git: RunGit,
  o: {
    codeAt: string; base: string; tip: string; changeId: string; protectedPaths: readonly string[]; config: ZforgeConfig;
    numbers?: ScopeNumbers; unproven?: string; log: (m: string) => void;
  },
): Promise<Judged> {
  const { codeAt, base, tip, changeId, protectedPaths, numbers } = o;
  const scope = await turnScope(git, { codeAt, base, tip, changeId, protectedPaths, ...(numbers === undefined ? {} : { numbers }) });
  if (scope.ok) return { kind: 'none', scope };
  // New numbers that need a person are no repair.
  if (scope.numbers !== undefined) return { kind: 'ask', scope, why: scope.numbers };
  if (scope.marked !== undefined || scope.guarded !== undefined) return { kind: 'ask', scope };
  if (o.unproven !== undefined) return { kind: 'ask', scope, why: o.unproven };
  try {
    const judged = await smallRepair(git, { tree: scope.tree, codeAt: scope.from, base, tip, changeId, files: scope.extra, protectedPaths, config: o.config });
    return judged.ok ? { kind: 'small', scope, files: judged.files } : { kind: 'ask', scope, why: judged.why };
  } catch (e) {
    // For example a Git older than 2.41: the person still gets the files to look at.
    o.log(`${changeId}: the repair could not be judged (${(e as Error).message.split('\n')[0]})`);
    return { kind: 'ask', scope, why: 'the repair could not be judged' };
  }
}

/**
 * Where the link to a repair starts: the newest merge since the request that holds every repaired file as the merge
 * result `tree` does, so the link hides no part of the repair; else the code of the request.
 */
export async function comparedFrom(git: RunGit, o: { codeAt: string; tree: string; tip: string; repaired: readonly Repaired[] }): Promise<string> {
  const list = await git(['rev-list', '--first-parent', '--merges', `${o.codeAt}..${o.tip}`]);
  for (const commit of list.stdout.split('\n').filter((c) => SHA.test(c))) {
    const diff = await git(['diff', '--name-only', '-z', '--no-renames', commit, o.tree]);
    const differs = diff.stdout.split('\0');
    if (diff.code === 0 && o.repaired.every((f) => !differs.includes(f.file))) return commit;
  }
  return o.codeAt;
}

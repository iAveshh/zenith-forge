/**
 * The look at numbered files right before a deploy (part 1 of
 * docs/superpowers/specs/2026-12-27-changes-that-meet-design.md, sections 2 to 4): for the job that checks a deploy
 * before a person is asked (`zforge deploy-waiting`) and for the deploy step (`zforge numbers deploy`). A failed read
 * rejects.
 */
import type { ZforgeConfig } from '../config/schema.js';
import type { RunGit } from '../git/branch-update.js';
import type { GhCliClient } from '../github/client.js';
import { askNumbersComment, problemNumbersComment, updateNumbersComment } from './comments.js';
import { numberFacts, otherChanges, planOf } from './git.js';
import { askedByOf } from './update.js';

/** `none`: the change added no numbered file. `stop`: nothing may be deployed, and `text` says why. */
export type DeployNumbers = { kind: 'none' } | { kind: 'free' } | { kind: 'stop'; text: string };

export async function deployNumbers(
  d: { git: RunGit; gh: Pick<GhCliClient, 'openPullRequests' | 'issueComments' | 'permissionStrict'> },
  o: { tip: string; base: string; changeId: string; config: ZforgeConfig; pr: number; defaultBranch: string },
): Promise<DeployNumbers> {
  const rules = o.config.numberedFiles;
  if (rules.length === 0) return { kind: 'none' };
  const facts = await numberFacts(d.git, { tip: o.tip, base: o.base, changeId: o.changeId, rules, others: [], askedBy: askedByOf(d.gh, o.pr) });
  // A change without a numbered file costs no call to GitHub.
  if (facts.own.length === 0 && facts.deployed.length === 0) return { kind: 'none' };
  facts.others = await otherChanges(d.git, d.gh, { self: o.changeId, base: o.base, rules });
  const plan = planOf(facts, { yes: false });
  if (plan.kind === 'free') return { kind: 'free' };
  const said = { changeId: o.changeId, tip: o.tip, defaultBranch: o.defaultBranch };
  const text = plan.kind === 'rename'
    ? updateNumbersComment({ ...said, files: plan.renames.map((r) => r.from) })
    : plan.kind === 'ask'
      ? askNumbersComment({ ...said, files: plan.files.map((f) => ({ from: f.path, to: f.to })), environment: o.config.deploy.environment, inTurn: false, mergeLine: o.config.mergeLine.enabled })
      : problemNumbersComment({ ...said, why: plan.why });
  return { kind: 'stop', text };
}

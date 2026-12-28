/**
 * The road of a change the merge line is about to merge, worked out again from GitHub, the change's own commits and the
 * default branch's settings, by the functions the run job uses. A read that fails rejects: nothing is merged then.
 */
import { issueNumberOf } from '../change-id.js';
import { specPlanApprovers, type ZforgeConfig } from '../config/schema.js';
import { requiredGates } from '../gates/gates.js';
import type { RunGit } from '../git/branch-update.js';
import { approvalsFromEvents, type LabelEvent } from '../github/client.js';
import { effectiveTier, metaTier, readRoad, type Git } from '../local/trusted-facts.js';
import { acceptedAsBuilt, authorisedOrThrow, decideRoad, measureChange, smallLabel } from '../road/road.js';
import type { ReviewClientOfLine } from './reviews.js';

/** True when the change was built on the short road and no longer fits it. */
export async function offShortRoad(
  d: { gh: ReviewClientOfLine; git: RunGit },
  o: { pr: number; change: string; tip: string; base: string; config: ZforgeConfig },
): Promise<boolean> {
  const git: Git = async (args) => {
    const r = await d.git(args);
    if (r.code !== 0) throw new Error(`git ${args[0] ?? ''} failed (exit ${r.code})`);
    return r.stdout;
  };
  const road = await readRoad(git, { tip: o.tip, base: o.base, changeId: o.change });
  if (!road.lines.includes('short')) return false;
  const pr: LabelEvent[] = await d.gh.labelEvents(o.pr);
  // A change accepted as built is on the normal road for good.
  if (road.lines.includes('full') && acceptedAsBuilt({ lines: road.lines, stopAt: road.fullStopAt, events: pr, comments: await d.gh.issueComments(o.pr) })) return false;
  const issue = issueNumberOf(o.change);
  const ticket = issue === null ? [] : await d.gh.labelEvents(issue);
  const permission = (login: string): Promise<string | null> => d.gh.permissionStrict(login);
  const approvers = specPlanApprovers(o.config);
  const label = await smallLabel([pr, ticket], permission, approvers);
  const spec = (await authorisedOrThrow(approvalsFromEvents(pr).filter((a) => a.gate === 'spec'), permission, approvers))[0];
  const meta = await d.git(['cat-file', 'blob', `${o.tip}:zforge-evidence/${o.change}/meta.json`]);
  const tier = await effectiveTier({ git, gh: d.gh, tip: o.tip, base: '' /* only read without a pull request */, changeId: o.change, pr: o.pr, config: o.config, meta: metaTier(() => meta.stdout) });
  const change = measureChange(road.diff, o.config.smallTickets, o.change);
  return decideRoad({
    config: o.config.smallTickets, aiReview: o.config.aiReview.enabled, tier, gates: requiredGates(o.config, tier), lines: ['short'],
    label, approval: spec, planDrafted: false, change, planApprovedAt: [],
  }).road !== 'short';
}

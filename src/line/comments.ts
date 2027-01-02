/**
 * The merge line's comments on a pull request. zforge's own text: numbers, commit ids and fixed sentences; file names
 * and GitHub's message only in a fence. The first line is the marker each is posted once by.
 */
import { inert } from '../checks/results.js';
import { fenced } from '../git/branch-update.js';
import { STAGES } from '../gates/gates.js';
import { box } from '../github/layout.js';
import type { Repaired } from './repair.js';
import { acceptedText, AI_REVIEW_OVERRIDE } from '../review/accepted.js';

const marker = (what: string, key: string | number): string => `<!-- zforge:line-${what} ${key} -->`;
const short = (sha: string): string => sha.slice(0, 12);
/** A comment with this marker by the workflow's bot: the merge comment of that id was written too early to count. */
export const notFinishedMarker = (id: number): string => marker('not-finished', id);

const AGAIN = 'comment `/zforge merge` again';

/** The marker, what happened, what the reader does (when something is needed), then the facts. */
const say = (mark: string, head: string, todo: string | null, ...more: string[]): string =>
  [`${mark}\n${head}`, ...(todo === null ? [] : [box('IMPORTANT', `**Your turn: ${todo}`)]), ...more].join('\n\n');

export function placeComment(o: { id: number; place: number; of: number; defaultBranch: string }): string {
  return say(marker('place', o.id), `**This change is in the merge line: place ${o.place} of ${o.of}.** Nothing is needed from you.`, null,
    `At its turn zforge merges ${o.defaultBranch} in, tests and reviews the result again, and merges the pull request. To take it out, comment \`/zforge merge off\`.`);
}

/** A stage a run may name: the stage machine's, and the run loop's own stops (conflicts, numbers, the short road). */
const named = (stage: string): string => (stage === 'await-conflict-help' || stage === 'await-numbers' || stage === 'await-road' || (STAGES as readonly string[]).includes(stage) ? stage : 'unknown');

export function notFinishedComment(o: { id: number; stage: string }): string {
  const stage = named(o.stage);
  return say(notFinishedMarker(o.id), `**Nothing was put in the merge line: this change is not finished yet** (zforge's current step: \`${stage}\`).`, `${nextStep(stage)}.**`,
    `When zforge says the change is ready (and deployed, where it deploys), ${AGAIN}.`);
}

/** What a person does for a change that waits at `stage`: a push or an old run starts nothing by itself. */
function nextStep(stage: string): string {
  switch (stage) {
    case 'await-spec-approval': return 'a person approves the spec with the label `zforge:spec-approved`';
    case 'await-spec-answer': return "answer the spec's question with `/zforge revise <answer>` (with a plan or code there already: in the spec on the branch, then comment `/zforge`)";
    case 'await-plan-approval': return 'a person approves the plan with the label `zforge:plan-approved`';
    case 'await-decision': return 'answer the open questions of the AI review (`/decide`)';
    case 'await-review': return 'a named reviewer approves this pull request, then comment `/zforge`';
    case 'await-deploy-approval': return 'a person with write access adds the label `zforge:deploy-approved`';
    case 'await-conflict-help': return 'solve the conflicts and push, then comment `/zforge`';
    case 'await-scan': return 'comment `/zforge`, which scans the newest commits and says what is left to do';
    case 'await-checks': return 'comment `/zforge`, which says what is left to do';
    case 'await-numbers':
    case 'await-road':
    case 'await-ai-review-help':
    case 'unknown': return "do what zforge's last comment asks";
    default: return 'comment `/zforge`, which goes on from there';
  }
}

/** Told once, when the change is finished, to a merge comment that came too early. */
export function earlyComment(o: { id: number }): string {
  return say(marker('early', o.id), '**Your `/zforge merge` does not count: you wrote it before this change was finished.**', `${AGAIN}.** It is finished now.`);
}

/** Why a request no longer counts, told once per comment (per branch tip when no comment can be named). */
export function outComment(o: { why: 'off' | 'edited' | 'fix-after' | 'fix-open' | 'pushed-after' | 'unreadable'; id?: number; tip: string; changeId: string }): string {
  const [what, head, todo, more] = ({
    off: ['off', '**This change was taken out of the merge line.**', null, null],
    edited: ['edited', '**Your `/zforge merge` does not count: the comment was edited after it was written.**', 'write `/zforge merge` again as a new comment.**', null],
    'fix-after': ['fix', '**This change was taken out of the merge line:** a `/zforge fix`, `/zforge revise` or `/zforge update renumber` came after the request.', null, `When it is finished again, ${AGAIN}.`],
    'pushed-after': ['pushed', `**This change was taken out of the merge line:** somebody pushed to \`zforge/${o.changeId}\` after the \`/zforge merge\` comment, which does not cover that code.`, `look at the new code, then ${AGAIN}.**`, 'If zforge has not said since the push that the change is ready, comment `/zforge` before that: a push alone may start no run.'],
    'fix-open': ['fix-open', '**This change was taken out of the merge line:** a `/zforge fix` still has points without an answer.', 'comment `/zforge` to try them again, or write a new `/zforge fix`.**', `When it is finished again, ${AGAIN}.`],
    unreadable: ['unreadable', '**Nothing was merged:** GitHub did not show what is needed (who pushed, and when), so zforge cannot tell that the `/zforge merge` comment covers this code.', `${AGAIN}.**`, null],
  } as const)[o.why];
  return say(marker(what, o.id ?? o.tip), head, todo, ...(more === null ? [] : [more]));
}

export function roadComment(o: { id: number; tip: string; changeId: string }): string {
  return say(marker('road', `${o.tip} ${o.id}`), '**This change was not merged: it no longer fits the short road.**',
    'comment `/zforge`. zforge then says why and what you can choose. When it is finished again, comment `/zforge merge` again.**');
}

/** The turn's run did not get the change finished with the default branch in it. */
export function gaveUpComment(o: {
  token: string; changeId: string; outcome: string; stage: string; defaultBranch: string; unverified?: boolean;
  /** The numbered files whose numbers were still not free when the turn's run ended. */
  numbers?: string[];
}): string {
  const stage = named(o.stage);
  const mark = marker('held', o.token);
  const head = `**\`zforge/${o.changeId}\` gave up its turn in the merge line:**`;
  if (o.numbers !== undefined) {
    return say(mark, `${head} its run did not give its numbered files free numbers.`, 'comment `/zforge update`.** zforge then renames them, and tests and reviews the change again. When it is finished, it goes back to its place by itself.',
      fenced(o.numbers), 'The other changes go on.');
  }
  // Another finished run would not change this one: only a new request covers the code without a verification.
  if (o.unverified === true) {
    return say(mark, `${head} its run did not verify the code it finished with.`, `check the code, then ${AGAIN}.** The new comment covers the code as it is then.`,
      'That code may never have been tested by zforge: look at what changed since the `/zforge merge` comment. The other changes go on.');
  }
  const why = o.outcome !== 'success' ? `its run ${o.outcome === 'cancelled' ? 'was cancelled' : 'failed'}` : stage === 'done' ? `its run did not take ${o.defaultBranch} in` : `its run stopped at zforge's step \`${stage}\``;
  const review = o.outcome === 'success' && stage === 'await-review';
  return say(mark, `${head} ${why}.`, review ? `${nextStep(stage)}.**` : null,
    ...(review ? [`The code as it is now has no approval of a named reviewer: merging ${o.defaultBranch} or a push changes the code.`] : []),
    ...(stage === 'await-ai-review-help' ? [`If you accept the AI review with the label \`${AI_REVIEW_OVERRIDE}\` (it does not count on the short road): after you add the label, comment \`/zforge merge\` again. For criteria that the reviewer could not check, the label then also counts for code that zforge makes at later turns.`] : []),
    ...(stage === 'await-numbers' ? ["zforge's comment about the numbered files says what to do."] : []),
    `The other changes go on. When it is finished again it goes back to its place by itself. After a push by a person, or a \`/zforge fix\`, \`/zforge revise\` or \`/zforge update renumber\`, it does not: ${AGAIN} then.`);
}

export function scopeComment(o: {
  id: number; tip: string; changeId: string; files: string[]; marked?: string[]; guarded?: string[]; why?: string; defaultBranch: string;
  /** The files whose new numbers need a person, when `files` is empty. */
  renumbered?: string[];
}): string {
  const accept = `comment on this pull request: \`/zforge merge\` accepts exactly this code, and lands at once if ${o.defaultBranch} has not moved.`;
  if (o.files.length === 0) {
    return say(marker('scope', `${o.tip} ${o.id}`), `**\`zforge/${o.changeId}\` was not merged:** numbered files got new names after your \`/zforge merge\` comment, and zforge cannot accept that by itself.`,
      `look at the files below.** When their numbers are right, ${accept}`,
      ...(o.why === undefined ? [] : [`Why: ${o.why}.`]), fenced(o.renumbered ?? []));
  }
  // A new request takes the code as it is: not offered for code with markers, and it would not help a protected file.
  const fix = o.guarded === undefined && o.marked === undefined ? null
    : `${[...(o.marked === undefined ? [] : ['Remove the markers']), ...(o.guarded === undefined ? [] : [`Protected files (${o.guarded.length} of the list) must be as on ${o.defaultBranch}`])].join('. ')}${o.marked !== undefined && o.guarded === undefined ? ' and push' : '. Change that and push'}, comment \`/zforge\` so zforge verifies it, then ${AGAIN}.`;
  return say(
    marker('scope', `${o.tip} ${o.id}`),
    o.marked === undefined
      ? `**\`zforge/${o.changeId}\` was not merged:** files changed after your \`/zforge merge\` comment, and not because of a conflict.`
      : `**\`zforge/${o.changeId}\` was not merged:** conflict markers are left in, or files changed after your \`/zforge merge\` comment, and not because of a conflict.`,
    fix === null
      ? `look at the files below.** When they are right, ${accept}`
      : `fix the files below.** ${fix}`,
    ...(o.why === undefined ? [] : [`zforge did not land this by itself: ${o.why}.`]),
    fenced(o.files),
  );
}

export function mergingComment(o: { id: number; tip: string; changeId: string; defaultBranch: string; base: string; commits: string[]; solved: string[]; deployed: string | null; repaired?: Repaired[]; compare?: string; accepted?: number[] }): string {
  const shown = o.commits.slice(0, 20).map(short);
  const more = o.commits.length - shown.length;
  return say(
    marker('merging', `${o.tip} ${o.id}`),
    `**zforge is merging \`zforge/${o.changeId}\` into ${o.defaultBranch}.** Nothing is needed from you.`,
    null,
    [
      `It merges commit ${short(o.tip)}, tested with ${o.defaultBranch} at ${short(o.base)}.`,
      o.commits.length === 0 ? `${o.defaultBranch} had not moved since the request.` : `Merged in since the request: ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}.`,
      ...(o.solved.length === 0 ? [] : ['Files with solved conflicts:', fenced(o.solved)]),
      ...(o.repaired === undefined ? [] : [
        'zforge also lands these repairs, which came after the request. This run tested them and its AI review read them, but no person did:',
        fenced(o.repaired.map((f) => `${f.file} (${f.lines} line${f.lines === 1 ? '' : 's'})`)),
        `[Compare the code](${o.compare})`,
      ]),
      ...(o.accepted === undefined || o.accepted.length === 0 ? [] : [acceptedText(o.accepted)]),
      ...(o.deployed === null || o.deployed === o.tip ? [] : [`The last deploy was of commit ${short(o.deployed)}: it did not have what came after.`]),
    ].join('\n\n'),
  );
}

export function refusedMergeComment(o: { id: number; tip: string; changeId: string; reasons: string[] }): string {
  return say(
    marker('refused', `${o.tip} ${o.id}`),
    `**\`zforge/${o.changeId}\` was not merged: GitHub refused the merge.**`,
    `sort out what GitHub answered below, then ${AGAIN}.**`,
    'What GitHub answered, by merge method:',
    fenced(o.reasons.map((r) => inert(r, [], 320))),
    'The other changes go on.',
  );
}

export function failedMergeComment(o: { id: number; tip: string; changeId: string }): string {
  return say(marker('error', `${o.tip} ${o.id}`), `**\`zforge/${o.changeId}\` was not merged: it could not be checked or merged** (see the workflow logs).`, `${AGAIN} to retry.**`, 'The other changes go on.');
}

/** `token`: from the line's state, which an agent can write: only one that zforge makes is shown. */
export function lostTurnComment(o: { token: string; changeId: string }): string {
  return say(marker('lost', /^[0-9a-f]{32}$/.test(o.token) ? o.token : 'turn'), `**The turn of \`zforge/${o.changeId}\` in the merge line was lost:** its run did not report back. Nothing is needed from you.`, null,
    'It keeps its place, and zforge gives it a turn again.');
}

export function reviewComment(o: { id: number; tip: string; changeId: string; objection: { why: 'changes'; logins: string[] } | { why: 'approval' } }): string {
  const [why, todo] = o.objection.why === 'changes'
    ? [`${o.objection.logins.map((l) => `\`${l}\``).join(', ')} requested changes, and that is still open`, `resolve it with them (they approve or dismiss their review), then ${AGAIN}.**`]
    : ['this change needs the approval of a named reviewer, and there is none for its code (it may have been dismissed)', `when a reviewer has approved it, ${AGAIN}.**`];
  return say(marker('review', `${o.tip} ${o.id}`), `**\`zforge/${o.changeId}\` was not merged:** ${why}.`, todo);
}

export function labelComment(o: { id: number; tip: string; changeId: string }): string {
  return say(marker('label', `${o.tip} ${o.id}`), `**\`zforge/${o.changeId}\` was not merged:** the AI review of this code is not green, and the label \`${AI_REVIEW_OVERRIDE}\` is not on this pull request (it was taken off, or never added), so the AI review is not accepted.`,
    'add the label again or resolve the findings, then comment `/zforge merge` again.**');
}

export function movedComment(o: { merge: string; defaultBranch: string; base: string }): string {
  return say(marker('moved', o.merge), `**This pull request was merged, but something else was merged into ${o.defaultBranch} in the same moment.**`, `check ${o.defaultBranch}.**`,
    `The merge (commit ${short(o.merge)}) was not tested with that other change. It was tested with ${o.defaultBranch} at ${short(o.base)}.`);
}

export function byHandComment(o: { merge: string; defaultBranch: string; commits: string[] }): string {
  const more = o.commits.length - 20;
  return say(marker('by-hand', o.merge), `**This change was merged without a test together with the newest ${o.defaultBranch}.**`, `run the tests of ${o.defaultBranch} now.**`,
    `It was not tested with these commits of ${o.defaultBranch}: ${o.commits.slice(0, 20).map(short).join(', ')}${more > 0 ? ` and ${more} more` : ''}.`,
    '`/zforge merge` would have tested them together before the merge.');
}

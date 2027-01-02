/**
 * The top of the pull request's description: what the reader must do now, from the stage the run ended with. It claims
 * only what the facts hold, and whatever was checked is named with its commit, so a later push is not covered.
 */
import { answerByHand } from '../evidence/document.js';
import { approverWords, specPlanApprovers, type ZforgeConfig } from '../config/schema.js';
import { box, stopText } from '../github/layout.js';
import { requiredChecksNote } from '../github/required-checks-note.js';

export interface PrState {
  /** The stage the run stopped at ('' or unknown: no box, unless it failed; `none`: it can name none, and says so). */
  stage: string;
  failed: boolean;
  /** The commit the description is built from. */
  tip?: string;
  /** Agent stages of this change run on a person's computer. */
  local?: boolean;
  /** The change has its turn in the merge line: nobody is asked to merge it. */
  inTurn?: boolean;
  /** At done: the default branch, when it requires status checks that zforge's push starts none of (W72). */
  checksOn?: string;
}

export interface StateFacts {
  id: string;
  /** The trusted test run of the commit passed. */
  tested: boolean;
  /** The AI review of exactly this code is green. */
  reviewed: boolean;
  /** A low or medium risk change: it waits for a review only while one requests changes. */
  lowerRisk?: boolean;
  /** `yes`: exactly this code was deployed; `older`: other code was. */
  deployed: 'yes' | 'older' | 'no';
  /** A plan exists, and code is built: neither is written again. */
  planned?: boolean;
  built?: boolean;
  /** A link to a record file, or null (the file or the repository is unknown). */
  link: (file: string) => string | null;
}

const WORKING = new Set(['draft-spec', 'draft-plan', 'build', 'verify', 'ai-review', 'ai-fix', 'ci-fix', 'scan-fix', 'checks-fix', 'resolve']);
const NEWEST = 'The newest zforge comment below';
/** The deploy job can stop before the deploy without writing the description again. */
const STOPPED = 'If a newer comment below says zforge stopped, follow that comment first.';

/** "a", "a and b", "a, b and c". */
const and = (words: string[]): string => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)!}`);

/** How a person merges a finished change; `/zforge merge` only while the merge line is on. */
export const mergeHow = (mergeLine: boolean): string =>
  mergeLine ? 'Comment `/zforge merge`, or use GitHub\'s merge button.' : 'Use GitHub\'s merge button.';

export function stateBox(state: PrState, config: ZforgeConfig, facts: StateFacts): string {
  const short = state.tip !== undefined && /^[0-9a-f]{40}$/.test(state.tip) ? state.tip.slice(0, 7) : null;
  const asOf = short === null ? '' : `, as of commit \`${short}\``;
  const main = config.codeHost.defaultBranch;
  const you = (text: string): string => box('IMPORTANT', text);
  /** "It is built and tested, as of commit `x`.", or nothing without a commit to name. */
  const done = (): string => (short === null ? '' : ` It is ${and(['built', ...(facts.tested ? ['tested'] : []), ...(facts.reviewed ? ['reviewed'] : []), ...(facts.deployed === 'yes' ? ['deployed'] : [])])}${asOf}.`);
  if (state.failed) {
    return stopText({ why: 'the last run did not finish', todo: `read ${NEWEST.toLowerCase()}. It says what went wrong and how to go on.` });
  }
  if (WORKING.has(state.stage)) {
    return state.local === true
      ? `**The next step runs on a person's computer.** Run \`node .zforge/zforge.mjs run ${facts.id}\` there.`
      : '**zforge is working on this.** Nothing is needed from you. If a newer comment below says it stopped, follow that comment.';
  }
  switch (state.stage) {
    case 'await-spec-approval':
    case 'await-plan-approval': {
      const doc = state.stage === 'await-spec-approval' ? 'spec' : 'plan';
      const approvers = specPlanApprovers(config);
      const url = facts.link(`${doc}.md`);
      return you([
        `**Your turn: approve the ${doc}.** Read ${url === null ? `the ${doc}` : `[the ${doc}](${url})`}, then add the label \`zforge:${doc}-approved\`.${approvers === undefined ? '' : ` Only ${approverWords(approvers)} can approve it.`} A pull request review does not count.`,
        `If the label is already there, it is too old: remove it and add it again.`,
        (doc === 'spec' ? facts.planned === true || facts.built === true : facts.built === true)
          ? `To change it, edit the ${doc} on the branch. ${NEWEST} has the details.`
          : `To have it written again, comment \`/zforge revise\` and say what to change. ${NEWEST} has the details.`,
      ].join('\n'));
    }
    case 'await-spec-answer': {
      const url = facts.link('spec.md');
      return you([
        "**Your turn: answer the spec's question.** zforge cannot go on without it.",
        `${facts.planned === true || facts.built === true
          ? answerByHand(url === null ? 'the spec' : `[the spec](${url})`)
          : 'Comment `/zforge revise` and write your answer.'} ${NEWEST} shows the question.`,
        ...(state.local === true ? [`Then run \`node .zforge/zforge.mjs run ${facts.id}\` where this change runs.`] : []),
      ].join('\n'));
    }
    case 'await-road':
      return you(`**Your turn: this change no longer fits the short road.** ${NEWEST} says why and what you can choose.${done()}`);
    case 'await-decision':
      return you(`**To answer: the AI reviewer's questions.** Write \`/decide <id> <answer>\` as a new comment for each one. The zforge comments below show each question and its id.`);
    case 'await-ai-review-help':
      return stopText({ why: 'the AI review is paused', todo: `comment \`/zforge\` to try again, close one finding with \`/dismiss <id> <reason>\`, or add the label \`zforge:ai-review-override\`. ${NEWEST} says why it paused.` });
    case 'await-ci':
      // Also while they run or have not started: only the comment knows which.
      return you(`**Your turn: comment \`/zforge\` when your own checks have finished.** zforge waits for them. If ${NEWEST.toLowerCase()} says something else, do that.`);
    case 'await-scan':
      return stopText({ why: 'the security scan holds this change', todo: `read ${NEWEST.toLowerCase()} about it and do what it asks.` });
    case 'await-checks':
      return stopText({ why: 'the lint or type check holds this change', todo: `read ${NEWEST.toLowerCase()} about it and do what it asks.` });
    case 'ci':
      return `**zforge is waiting for your own checks${short === null ? '' : ` on commit \`${short}\``}.** Nothing is needed from you yet.`;
    case 'await-review':
      if (facts.lowerRisk === true) return you(`**Your turn: when the requested changes are dealt with, comment \`/zforge\`.** zforge holds the deploy until the review that requests changes is dismissed or replaced by an approval. ${NEWEST} says who asks for them.${done()}`);
      return you(`**Your turn: review this high-risk change.** A configured reviewer approves the pull request. Then comment \`/zforge\`.${done()} ${NEWEST} lists the steps.`);
    case 'await-deploy-approval':
      return you(`**Your turn: approve the deploy.** Add the label \`zforge:deploy-approved\`.${done()}\nA label added before the code was last tested does not count: remove it and add it again.`);
    case 'deploy':
      // With a protected environment GitHub holds the deploy job until a person approves it, so the description asks for that.
      return config.deploy.approval === 'environment'
        ? you(`**Your turn: approve the deploy.** Open the waiting workflow run in the Actions tab, choose "Review deployments" and approve \`${config.deploy.environment}\`.${done()}\nA comment says when the deploy is done. Then you can merge. ${STOPPED}`)
        : `**The deploy comes next.** Nothing is needed from you, unless the GitHub environment asks for an approval. ${NEWEST} says so.${done()} A comment says when the deploy is done. Then you can merge. ${STOPPED}`;
    case 'await-numbers':
      return stopText({ why: "this change's number needs a person", todo: `read ${NEWEST.toLowerCase()} and do what it asks.` });
    case 'await-conflict-help':
      return stopText({ why: `the branch conflicts with \`${main}\``, todo: `read ${NEWEST.toLowerCase()} and solve the conflicts as it says.` });
    case 'done': {
      const older = `${facts.deployed === 'older' ? '\nAn older version of this code is deployed, not this one.' : ''}${state.checksOn === undefined ? '' : `\n${requiredChecksNote(state.checksOn)}`}`;
      if (state.inTurn === true) return `**This change is in the merge line, and zforge merges it in its turn.** Nothing is needed from you, unless a zforge comment below says it was not merged.${done()}${older}`;
      // The run cannot know whether a merge request is waiting.
      const asked = config.mergeLine.enabled ? '\nIf you already commented `/zforge merge`, nothing more is needed unless a newer zforge comment below says so.' : '';
      return you(`**Your turn: merge this change.**${done()} ${mergeHow(config.mergeLine.enabled)}${asked}${older}`);
    }
    // A checkpoint's STOP holds the change: nothing is deployed or merged, whatever stage the run stood at.
    case 'stopped-by-reviewer':
      return stopText({ why: 'a reviewer said STOP', todo: `read the newest zforge comment below that says STOP. Change what it is about with \`/zforge fix <what to do>\` (\`/zforge revise\` for the spec or the plan), or a person with write access overrules it with \`/dismiss stop <reason>\`, then \`/zforge\`.` });
    // The verification was not recorded, so the run ended at verify (checkpoint confirm).
    case 'unrecorded-check':
      return you('**Your turn: comment `/zforge` to run verify again.** A check record did not count, so the verification is not recorded. The newest zforge comment below says which.');
    case 'none':
      // A run that can name no stage (a blocked ticket, protected files that differ): no box, and no claim.
      return `${NEWEST} says where this change stands.`;
    default:
      return '';
  }
}

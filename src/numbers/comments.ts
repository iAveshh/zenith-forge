/**
 * The texts of numbered files: zforge's comments on a pull request and its sentences for the agents' prompts. File names
 * come from the repository: in a comment only in a fence, in a prompt only when they are plain.
 */
import { fenced } from '../git/branch-update.js';
import { stopText } from '../github/layout.js';

/** `to` null: the file is gone. */
export interface Renamed { from: string; to: string | null }

const marker = (what: string, key: string, command: number | undefined): string =>
  `<!-- zforge:${what} ${key} -->${command === undefined ? '' : `\n<!-- zforge:command-handled ${command} -->`}`;

/** The one comment after a renaming was pushed. `merge`: the default branch was merged in with it. */
export function renumberedComment(o: { changeId: string; commit: string; renames: readonly Renamed[]; verified: boolean; merge?: { defaultBranch: string; behind: number } }): string {
  return [
    `${marker('renumbered', o.commit, undefined)}\nzforge gave numbered files of \`zforge/${o.changeId}\` new names, so that their numbers are free: commit ${o.commit}. The code is tested and verified again before it can deploy.`,
    fenced(o.renames.map((r) => (r.to === null ? `${r.from} is gone` : `${r.from} is now ${r.to}`))),
    ...(o.merge === undefined ? [] : [`With it, zforge merged ${o.merge.defaultBranch} (${o.merge.behind} commit${o.merge.behind === 1 ? '' : 's'}) into the branch.`]),
    ...(o.verified ? ['**The change was verified before.** A review or deploy approval given for the earlier code no longer counts: it is given again once the new code is verified. Spec and plan approvals stay.'] : []),
  ].join('\n\n');
}

/** A deployed file needs a new number: the question to a person. */
export function askNumbersComment(o: {
  changeId: string; tip: string; defaultBranch: string; files: readonly Renamed[]; environment: string; inTurn: boolean; mergeLine: boolean; command?: number;
}): string {
  const env = `\`${o.environment}\``;
  return [
    marker('numbers-ask', o.tip, o.command),
    stopText({
      why: `a numbered file that was deployed to ${env} needs a person`,
      todo: 'choose one of the two ways below.',
      more: [
        fenced(o.files.map((f) => (f.to === null ? `${f.from} is gone` : `${f.from} would become ${f.to}`))),
        `These files were deployed, so zforge does not rename them by itself: a database of ${env} that ran a file under its old name would run it again under a new one. A number must be free, and higher than what ${o.defaultBranch} has.`,
        `1. Rename the entry in the migration table of ${env} to the new name (or reset that database, which is then empty until the next deploy). Then comment \`/zforge update renumber\`.\n2. ${o.mergeLine ? 'Leave it out of the line with `/zforge merge off` and sort it out by hand.' : `Sort it out by hand on \`zforge/${o.changeId}\` and push.`}`,
        ...(o.inTurn ? ['The change gives up its turn. The others go on.'] : []),
      ].join('\n\n'),
    }),
  ].join('\n');
}

/** Numbers were taken meanwhile and nothing was deployed: an update renames. */
export function updateNumbersComment(o: { changeId: string; tip: string; defaultBranch: string; files: readonly string[] }): string {
  return [
    marker('numbers-update', o.tip, undefined),
    stopText({
      why: 'numbered files of this change need a new number',
      todo: 'comment `/zforge update`. zforge then renames them, and tests and reviews the change again.',
      more: `Nothing was deployed. ${o.defaultBranch} or another change has taken these numbers, or ${o.defaultBranch} has higher ones by now:\n\n${fenced([...o.files])}`,
    }),
  ].join('\n');
}

/** zforge cannot rename: a person has to. */
export function problemNumbersComment(o: { changeId: string; tip: string; defaultBranch: string; why: string; command?: number }): string {
  return [
    marker('numbers-problem', o.tip, o.command),
    stopText({
      why: 'zforge cannot give a numbered file of this change a free number',
      todo: `rename the file by hand on \`zforge/${o.changeId}\`, to a number higher than what ${o.defaultBranch} has, and push. Then comment \`/zforge\`.`,
      more: `Why:\n\n${fenced([o.why])}\n\nNothing was merged or deployed.`,
    }),
  ].join('\n');
}

/** A path that may stand in a prompt: every part of it is a plain name. */
export const plainPath = (path: string): boolean => path.length <= 300 && path.split('/').every((s) => /^[A-Za-z0-9._-]{1,100}$/.test(s));

/** `next`: per folder ('' is the top one), the next free number as a new file would write it. */
export function hintNote(o: { next: Record<string, string> }): string {
  const said = Object.entries(o.next).flatMap(([folder, number]) =>
    (folder === '' || plainPath(folder)) && /^V?[0-9]+$/.test(number) ? [`The next free number in ${folder === '' ? 'the top folder' : `\`${folder}\``} is ${number}.`] : []);
  return said.length === 0 ? '' : ` ${said.join(' ')} It goes before a number in the spec or the plan.`;
}

export function renamedNote(renames: readonly Renamed[]): string {
  const said = renames.flatMap((r) => (r.to !== null && plainPath(r.from) && plainPath(r.to) ? [`\`${r.from}\` is now \`${r.to}\``] : []));
  return said.length === 0 ? '' : ` zforge renamed numbered files of this change: ${said.slice(0, 20).join(', ')}. A spec or plan that names the old file is no deviation.`;
}

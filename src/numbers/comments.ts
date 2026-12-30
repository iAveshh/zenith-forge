/**
 * The texts of numbered files: zforge's comments on a pull request and its sentences for the agents' prompts. File names
 * come from the repository: in a comment only in a fence, in a prompt only when they are plain.
 */
import { createHash } from 'node:crypto';
import { fenced } from '../git/branch-update.js';
import { stopText } from '../github/layout.js';

/** `to` null: the file is gone. */
export interface Renamed {
  from: string;
  to: string | null;
  /** No longer there under `from`. */
  lost?: true;
  /** The environment whose migration table still names `from`: a person corrects it before the next deploy. */
  entry?: string;
}

/** What a question shows, in short: a yes counts only for the list it answers. */
export function shownHash(files: readonly { from: string; to: string | null }[]): string {
  return createHash('sha256').update(JSON.stringify(files.map((f) => [f.from, f.to]).sort())).digest('hex').slice(0, 16);
}

/** The hash in the marker of a question (askNumbersComment). */
export const ASKED = /^<!-- zforge:numbers-ask [0-9a-f]{40}(?: [0-9]+)? ([0-9a-f]{16}) -->/;

const marker = (what: string, key: string, command: number | undefined): string =>
  `<!-- zforge:${what} ${key} -->${command === undefined ? '' : `\n<!-- zforge:command-handled ${command} -->`}`;

/** The one comment after a renaming was pushed. `merge`: the default branch was merged in with it. */
export function renumberedComment(o: { changeId: string; commit: string; renames: readonly Renamed[]; verified: boolean; merge?: { defaultBranch: string; behind: number } }): string {
  return [
    `${marker('renumbered', o.commit, undefined)}\nzforge gave numbered files of \`zforge/${o.changeId}\` new names, so that their numbers are free: commit ${o.commit}. The code is tested and verified again before it can deploy.`,
    fenced(o.renames.map((r) => (r.to === null ? `${r.from} is gone` : `${r.from} is now ${r.to}`))),
    ...(o.merge === undefined ? [] : [`With it, zforge merged ${o.merge.defaultBranch} (${o.merge.behind} commit${o.merge.behind === 1 ? '' : 's'}) into the branch.`]),
    ...entries(o.renames),
    ...(o.verified ? ['**The change was verified before.** A review or deploy approval given for the earlier code no longer counts: it is given again once the new code is verified. Spec and plan approvals stay.'] : []),
  ].join('\n\n');
}

/** The entries of the migration table that a person corrects after a renaming of deployed files. */
function entries(renames: readonly Renamed[]): string[] {
  const found = renames.filter((r) => r.entry !== undefined);
  if (found.length === 0) return [];
  return [
    `**Before the next deploy to \`${found[0]!.entry}\`,** correct these entries in its migration table, unless you already did:`,
    fenced(found.map((r) => (r.to === null ? `${r.from} is gone` : `${r.from} is now ${r.to}`))),
  ];
}

const shown = (f: Renamed): string => {
  if (f.lost) return f.to === null ? `${f.from} is gone` : `${f.from} is gone and would be recorded as ${f.to}`;
  return f.to === null ? `${f.from} is gone` : `${f.from} would become ${f.to}`;
};

/**
 * A deployed file needs a new number: the question to a person. `again`: a `/zforge update renumber` renamed nothing,
 * because zforge had not asked yet or the names are no longer those it asked about. No files: none needs a new name now.
 */
export function askNumbersComment(o: {
  changeId: string; tip: string; defaultBranch: string; files: readonly Renamed[]; environment: string; inTurn: boolean; mergeLine: boolean; command?: number;
  again?: 'first' | 'changed';
}): string {
  const env = `\`${o.environment}\``;
  const head = marker('numbers-ask', `${o.tip} ${shownHash(o.files)}`, o.command);
  if (o.files.length === 0) {
    return [head, stopText({
      why: 'nothing was renamed: No deployed file needs a new name any more',
      todo: `if you already changed an entry in the migration table of ${env}, change it back. Then comment \`/zforge update renumber\`.`,
      more: 'The names that zforge asked about before no longer count.',
    })].join('\n');
  }
  const again = o.again === undefined ? []
    : [o.again === 'first'
      ? 'Nothing was renamed: zforge asks before it renames a deployed file. Check the names, then comment `/zforge update renumber` again.'
      : 'Nothing was renamed: the names have changed since zforge asked. Use the names below, then comment `/zforge update renumber` again.'];
  return [
    head,
    stopText({
      why: `a numbered file that was deployed to ${env} needs a person`,
      todo: 'choose one of the two ways below.',
      more: [
        ...again,
        fenced(o.files.map(shown)),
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

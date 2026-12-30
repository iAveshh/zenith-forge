/**
 * The merge line's second rule, checked right before a merge: what zforge added to a change during its turns. The
 * default branch is merged into the branch as it was at the request (`git merge-tree`); the tip may differ from that
 * result only in the files that conflicted and in this change's evidence, and no conflicting file may still hold a
 * conflict line neither side has. Anything else needs a person's eyes.
 */
import { linesOf, newMarkerLines, type RunGit } from '../git/branch-update.js';
import { planInput, planOf, renumberCommit, type NumberFacts } from '../numbers/git.js';
import { highestStart, type Numbered } from '../numbers/names.js';

const SHA = /^[0-9a-f]{40}$/;

const names = async (git: RunGit, args: string[]): Promise<string[]> => {
  const r = await git(['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', ...args]);
  if (r.code !== 0) throw new Error(`git diff failed (exit ${r.code})`);
  return r.stdout.split('\0').filter(Boolean);
};

/** The two commits hold the same code: nothing differs outside the change's own evidence folder. Rejects when git cannot tell. */
export async function sameCode(git: RunGit, a: string, b: string, changeId: string): Promise<boolean> {
  return (await names(git, [a, b])).every((n) => n.startsWith(`zforge-evidence/${changeId}/`));
}

/** The numbered files of the change as it was at the request and as it is at the tip, both against `base`. */
export interface ScopeNumbers { atRequest: NumberFacts; atTip: NumberFacts }

interface Redone {
  /** What the comparison starts from: the requested code, or zforge's renaming on top of it. */
  from: string;
  /** Why the numbers need a person; `renumbered`: the files that are meant. */
  numbers?: string;
  renumbered?: string[];
}

/**
 * The first rule of "How zforge checks its own renaming": does the renaming that the tip holds again on `codeAt`, and
 * accepts it only when part 1 allows it now. Nothing is taken from the tip but the number each folder starts at.
 */
async function redoRenaming(
  git: RunGit, o: { codeAt: string; base: string; tip: string; changeId: string; protectedPaths: readonly string[]; numbers: ScopeNumbers },
): Promise<Redone> {
  const { atRequest, atTip } = o.numbers;
  if (atRequest.tip !== o.codeAt || atTip.tip !== o.tip || atRequest.base !== o.base || atTip.base !== o.base) throw new Error('the numbered files were read of other commits');
  const input = planInput(atRequest, false);
  const due = planOf(atRequest, { yes: false });
  const moves = (f: Numbered): boolean => f.afterDeploy === 'renumber' || !input.deployed.has(f.path);
  const starts: Record<string, number> = {};
  for (const folder of new Set(atRequest.own.map((f) => f.folder))) {
    const own = atRequest.own.filter((f) => f.folder === folder).sort((a, b) => a.number - b.number);
    const first = own.find((f) => own.every((g) => g.number !== f.number || moves(g)));
    if (first === undefined) continue;
    const group = own.filter((f) => f.number === first.number);
    const found = atTip.own.filter((f) => f.folder === folder && group.some((g) => g.prefix === f.prefix && g.rest === f.rest)).sort((a, b) => a.number - b.number)[0];
    if (found !== undefined && found.number !== first.number) Object.defineProperty(starts, folder, { value: found.number, enumerable: true });
  }

  const reasons: string[] = [];
  const meant = new Set<string>();
  const refuse = (why: string, files: readonly string[]): void => {
    if (!reasons.includes(why)) reasons.push(why);
    for (const f of files) meant.add(f);
  };
  // What the request needed and the tip does not show: a solved conflict must not stand in for it.
  if (due.kind === 'ask') refuse('a numbered file that was deployed needs a person', due.files.map((f) => f.path));
  else if (due.kind === 'problem') refuse('zforge cannot give a numbered file of the requested code a free number', atRequest.own.map((f) => f.path));
  else if (due.kind === 'rename') {
    const missing = due.renames.filter((r) => !Object.keys(starts).some((folder) => atRequest.own.some((f) => f.path === r.from && f.folder === folder)));
    if (missing.length > 0) refuse('a numbered file that needed a new number does not have one', missing.map((r) => r.from));
  }
  if (Object.keys(starts).length === 0) return { from: o.codeAt, ...verdict(reasons, meant) };

  for (const [folder, start] of Object.entries(starts)) {
    const files = atTip.own.filter((f) => f.folder === folder).map((f) => f.path);
    if (!atRequest.main.every((f) => f.folder !== folder || f.number < start)) refuse("a new number is not above the default branch's highest", files);
    if (start > highestStart(input, folder)) refuse('a new number is higher than the next free number', files);
    if (due.kind !== 'rename' || !Object.hasOwn(due.starts, folder)) refuse('files got new numbers though their number was free', files);
  }

  let from = o.codeAt;
  const redo = planOf(atRequest, { yes: false, starts });
  if (redo.kind === 'rename') {
    const made = await renumberCommit(git, {
      tip: o.codeAt, base: o.base, changeId: o.changeId, renames: redo.renames, deployed: input.deployed, protectedPaths: o.protectedPaths,
    });
    // Without it the renamed files of the tip show as files that must not differ.
    if ('commit' in made) from = made.commit;
  }
  return { from, ...verdict(reasons, meant) };
}

const verdict = (reasons: string[], meant: Set<string>): { numbers?: string; renumbered?: string[] } =>
  (reasons.length === 0 ? {} : { numbers: reasons.join(', and '), renumbered: [...meant].sort() });

/**
 * `codeAt`: the tip when the request was written; `base`: the default branch tip the change is about to land on.
 * `numbers` (only with `numberedFiles`): zforge's renaming is done again on `codeAt` first, and `from` is that commit
 * (else `codeAt`). `solved`: the conflicting files the tip changed. `extra`: files that must not differ, or (also in
 * `marked`) that still hold a conflict line, or (also in `guarded`) are protected and differ from the default branch.
 * `numbers` in the result: why the new numbers need a person, with the files in `renumbered`. `tree`: what the merge
 * gives. Rejects when git cannot tell.
 */
export async function turnScope(
  git: RunGit,
  o: { codeAt: string; base: string; tip: string; changeId: string; protectedPaths: readonly string[]; numbers?: ScopeNumbers },
): Promise<{ tree: string; solved: string[]; from: string }
  & ({ ok: true } | { ok: false; extra: string[]; marked?: string[]; guarded?: string[]; numbers?: string; renumbered?: string[] })> {
  if (![o.codeAt, o.base, o.tip].every((s) => SHA.test(s))) throw new Error('codeAt, base and tip must be full commit ids');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(o.changeId)) throw new Error('invalid change id');
  const { numbers } = o;
  const redone: Redone = numbers === undefined ? { from: o.codeAt } : await redoRenaming(git, { ...o, numbers });
  const { from } = redone;
  const m = await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', from, o.base]);
  const [tree = '', ...rest] = m.stdout.split('\0');
  if ((m.code !== 0 && m.code !== 1) || !SHA.test(tree)) throw new Error(`git merge-tree failed (exit ${m.code})`);
  const conflicts = new Set(m.code === 1 ? rest.filter(Boolean) : []);
  const own = `zforge-evidence/${o.changeId}/`;
  const changed = (await names(git, [tree, o.tip])).filter((n) => !n.startsWith(own));
  // Protected files are the default branch's, conflict or not.
  const guarded = await names(git, [o.base, o.tip, '--', ...o.protectedPaths]);
  const marked: string[] = [];
  for (const file of conflicts) {
    if (newMarkerLines(await linesOf(git, o.tip, file), await linesOf(git, from, file), await linesOf(git, o.base, file))) marked.push(file);
  }
  const extra = [...new Set([...changed.filter((n) => !conflicts.has(n)), ...guarded, ...marked])].sort();
  const solved = changed.filter((n) => conflicts.has(n)).sort();
  if (extra.length === 0 && redone.numbers === undefined) return { ok: true, tree, solved, from };
  return {
    ok: false, tree, solved, extra, ...redone, ...(marked.length > 0 ? { marked: marked.sort() } : {}), ...(guarded.length > 0 ? { guarded: guarded.sort() } : {}),
  };
}

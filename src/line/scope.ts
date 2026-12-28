/**
 * The merge line's second rule, checked right before a merge: what zforge added to a change during its turns. The
 * default branch is merged into the branch as it was at the request (`git merge-tree`); the tip may differ from that
 * result only in the files that conflicted and in this change's evidence, and no conflicting file may still hold a
 * conflict line neither side has. Anything else needs a person's eyes.
 */
import { linesOf, newMarkerLines, type RunGit } from '../git/branch-update.js';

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

/**
 * `codeAt`: the tip when the request was written; `base`: the default branch tip the change is about to land on.
 * `solved`: the conflicting files the tip changed. `extra`: files that must not differ, or (also in `marked`) that still
 * hold a conflict line, or (also in `guarded`) are protected and differ from the default branch. `tree`: what the merge
 * gives. Rejects when git cannot tell.
 */
export async function turnScope(
  git: RunGit,
  o: { codeAt: string; base: string; tip: string; changeId: string; protectedPaths: readonly string[] },
): Promise<{ tree: string; solved: string[] } & ({ ok: true } | { ok: false; extra: string[]; marked?: string[]; guarded?: string[] })> {
  if (![o.codeAt, o.base, o.tip].every((s) => SHA.test(s))) throw new Error('codeAt, base and tip must be full commit ids');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(o.changeId)) throw new Error('invalid change id');
  const m = await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', o.codeAt, o.base]);
  const [tree = '', ...rest] = m.stdout.split('\0');
  if ((m.code !== 0 && m.code !== 1) || !SHA.test(tree)) throw new Error(`git merge-tree failed (exit ${m.code})`);
  const conflicts = new Set(m.code === 1 ? rest.filter(Boolean) : []);
  const own = `zforge-evidence/${o.changeId}/`;
  const changed = (await names(git, [tree, o.tip])).filter((n) => !n.startsWith(own));
  // Protected files are the default branch's, conflict or not.
  const guarded = await names(git, [o.base, o.tip, '--', ...o.protectedPaths]);
  const marked: string[] = [];
  for (const file of conflicts) {
    if (newMarkerLines(await linesOf(git, o.tip, file), await linesOf(git, o.codeAt, file), await linesOf(git, o.base, file))) marked.push(file);
  }
  const extra = [...new Set([...changed.filter((n) => !conflicts.has(n)), ...guarded, ...marked])].sort();
  const solved = changed.filter((n) => conflicts.has(n)).sort();
  if (extra.length === 0) return { ok: true, tree, solved };
  return { ok: false, tree, solved, extra, ...(marked.length > 0 ? { marked: marked.sort() } : {}), ...(guarded.length > 0 ? { guarded: guarded.sort() } : {}) };
}

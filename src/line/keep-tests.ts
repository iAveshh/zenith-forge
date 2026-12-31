/**
 * The step that solves conflicts may not change existing tests outside a conflict
 * (docs/superpowers/specs/2026-12-31-approved-tests-in-conflicts-design.md): what it changed there is put back by a
 * commit on top of its solution, and a test that a side added may not be gone. The branch can be written by an agent:
 * what cannot be read rejects.
 */
import { isTestPath, TEST_START } from '../evidence/test-integrity.js';
import type { RunGit } from '../git/branch-update.js';
import { remove, writeBlob } from '../numbers/git.js';
import { hunks } from './repair.js';

export interface KeptTests {
  /** The commit on `result` that puts the lines back; null when nothing went back or a test is lost. */
  commit: string | null;
  /** The files whose lines went back. */
  files: string[];
  lost: { file: string; test: string }[];
}

const SHA = /^[0-9a-f]{40}$/;
/** A start line that names no test (`@Test`, `[Fact]`, `#[test]`): every test has the same one. */
const NAMELESS = /^(?:@[\w.]+(?:\([^()]*\))?|#?\[[^[\]]*\])$/;

const out = async (git: RunGit, args: string[]): Promise<string> => {
  const r = await git(args);
  if (r.code !== 0) throw new Error(`git ${args.find((a) => !a.startsWith('-')) ?? ''} failed (exit ${r.code})`);
  return r.stdout;
};

interface Entry { mode: string; sha: string }

/** The file of `commit`; null when it has none. */
async function entry(git: RunGit, commit: string, file: string): Promise<Entry | null> {
  const e = /^(\d{6}) [a-z]+ ([0-9a-f]{40})\t/.exec(await out(git, ['--literal-pathspecs', 'ls-tree', '-z', commit, '--', file]));
  return e === null ? null : { mode: e[1]!, sha: e[2]! };
}

/** A blob's text; null when writing it again would not give the same bytes (binary, or not UTF-8). */
async function textOf(git: RunGit, sha: string): Promise<string | null> {
  const size = Number((await out(git, ['cat-file', '-s', sha])).trim());
  const text = await out(git, ['cat-file', 'blob', sha]);
  return text.includes('\0') || text.includes('\uFFFD') || Buffer.byteLength(text, 'utf8') !== size ? null : text;
}

/** The lines with their line breaks, so that joining them gives the text back. */
const split = (text: string): string[] => (text === '' ? [] : text.split(/(?<=\n)/));

/** The first and last line number of each conflict block in the marker's file. */
function blocks(lines: readonly string[], tip: string, base: string): [number, number][] {
  const found: [number, number][] = [];
  let start = 0;
  lines.forEach((l, i) => {
    if (start === 0 && l.startsWith(`<<<<<<< ${tip}`)) start = i + 1;
    else if (start !== 0 && l.startsWith(`>>>>>>> ${base}`)) {
      found.push([start, i + 1]);
      start = 0;
    }
  });
  return found;
}

/**
 * The builder's text of a file with a conflict, with every change undone that removes lines outside the blocks only; a
 * hunk that touches a block is part of its solution. Added lines stay.
 */
async function undone(git: RunGit, o: { marker: string; tip: string; base: string; result: string }, file: string, marked: string, solved: string): Promise<string> {
  const inside = blocks(split(marked), o.tip, o.base);
  const was = split(marked);
  const now = split(solved);
  // From the end, so that the line numbers of the hunks before stay.
  for (const h of (await hunks(git, o.marker, o.result, file)).at.reverse()) {
    const touches = inside.some(([first, last]) => h.from <= last && h.from + h.removed - 1 >= first);
    if (h.removed === 0 || touches) continue;
    // A hunk that only removes names the line it comes after.
    now.splice(h.added === 0 ? h.to : h.to - 1, h.added, ...was.slice(h.from - 1, h.from - 1 + h.removed));
  }
  return now.join('');
}

/** How often each line that starts a test is there, by its trimmed text. */
function starts(text: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (!TEST_START.test(line)) continue;
    const key = line.trim();
    found.set(key, (found.get(key) ?? 0) + 1);
  }
  return found;
}

/**
 * The tests of a file with a conflict that are gone: what a side added, or both have, must be in `result`. A test that
 * both sides renamed may have a third name, so each such pair excuses one missing line.
 */
function lostTests(o: string, tip: string, base: string, result: string): string[] {
  const [was, mine, theirs, now] = [starts(o), starts(tip), starts(base), starts(result)];
  const lines: string[] = [];
  let missing = 0;
  let renamed = 0;
  let needed = 0;
  for (const key of new Set([...was.keys(), ...mine.keys(), ...theirs.keys()])) {
    const before = was.get(key) ?? 0;
    const dt = (mine.get(key) ?? 0) - before;
    const db = (theirs.get(key) ?? 0) - before;
    // The same title on both sides is the same test; the same nameless line is two tests.
    const same = !NAMELESS.test(key);
    const need = same && dt > 0 && db > 0 ? before + Math.max(dt, db) : same && dt < 0 && db < 0 ? before + Math.min(dt, db) : Math.max(0, before + dt + db);
    if (same && dt < 0 && db < 0) renamed += Math.min(-dt, -db);
    needed += need;
    const short = need - (now.get(key) ?? 0);
    if (short > 0) {
      missing += short;
      lines.push(key);
    }
  }
  const total = [...now.values()].reduce((n, c) => n + c, 0);
  return missing > 2 * renamed || total < needed - renamed ? lines : [];
}

/** `files`: the conflicting files. `result` has passed resolveProblem. `tip` and `base`: the two sides of `marker`. */
export async function keepTests(git: RunGit, o: { marker: string; tip: string; base: string; result: string; files: readonly string[]; changeId: string }): Promise<KeptTests> {
  const changed = (await out(git, ['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', o.marker, o.result])).split('\0').filter(Boolean);
  const candidates = changed.filter((f) => !f.startsWith('zforge-evidence/') && isTestPath(f));
  if (candidates.some((f) => f.includes('\uFFFD'))) throw new Error('a test file has a name that is not UTF-8');
  const mergeBase = (await out(git, ['merge-base', o.tip, o.base])).trim();
  /** By file: what goes back into the tree; null removes it. */
  const back = new Map<string, Entry | null>();
  const lost: KeptTests['lost'] = [];
  for (const file of candidates) {
    const marked = await entry(git, o.marker, file);
    const solved = await entry(git, o.result, file);
    if (!o.files.includes(file)) {
      const h = await hunks(git, o.marker, o.result, file);
      const onlyAdds = solved !== null && (marked === null || marked.mode === solved.mode) && h.added.length > 0 && h.removed.length === 0 && !/^Binary files /m.test(h.patch);
      if (!onlyAdds) back.set(file, marked);
      continue;
    }
    if (marked === null || solved === null) continue;
    const markedText = await textOf(git, marked.sha);
    const solvedText = await textOf(git, solved.sha);
    if (markedText === null || solvedText === null) continue;
    const text = await undone(git, o, file, markedText, solvedText);
    if (text !== solvedText) back.set(file, { mode: solved.mode, sha: await writeBlob(git, text) });
    const at = async (commit: string): Promise<string> => {
      const e = await entry(git, commit, file);
      return e === null ? '' : ((await textOf(git, e.sha)) ?? '');
    };
    for (const test of lostTests(await at(mergeBase), await at(o.tip), await at(o.base), text)) lost.push({ file, test });
  }
  const files = [...back.keys()].sort();
  if (files.length === 0 || lost.length > 0) return { commit: null, files, lost };

  // In the fresh repository's index, never a checkout.
  await out(git, ['read-tree', o.result]);
  const gone = files.filter((f) => back.get(f) === null);
  if (gone.length > 0) await remove(git, gone);
  for (const file of files) {
    const e = back.get(file);
    if (e !== null && e !== undefined) await out(git, ['update-index', '--add', '--cacheinfo', `${e.mode},${e.sha},${file}`]);
  }
  const tree = (await out(git, ['write-tree'])).trim();
  const message = `zforge: keep the tests of zforge/${o.changeId}\n\nThe step that solved the conflicts had changed existing tests outside them; those lines are put back.`;
  const commit = (await out(git, ['commit-tree', tree, '-p', o.result, '-m', message])).trim();
  if (!SHA.test(commit)) throw new Error('commit-tree gave no commit');
  return { commit, files, lost };
}

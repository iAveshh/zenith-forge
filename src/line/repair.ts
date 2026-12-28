/**
 * Whether what a change's tip has on top of the merge of the default branch into the requested code is a small repair
 * that zforge may land without a new `/zforge merge` (part 2 of
 * docs/superpowers/specs/2026-12-27-changes-that-meet-design.md). The branch can be written by an agent: what cannot be
 * judged is refused, and what cannot be read rejects.
 */
import picomatch from 'picomatch';
import { MIGRATION_PATTERNS, PACKAGE_PATTERNS, type ZforgeConfig } from '../config/schema.js';
import { isTestPath, testIntegrity } from '../evidence/test-integrity.js';
import type { RunGit } from '../git/branch-update.js';
import { classifyRisk } from '../risk/tier.js';
import { ROAD_DIFF_ARGS } from '../road/road.js';

export interface Repaired { file: string; lines: number }

const CHARS_PER_LINE = 100;

const out = async (git: RunGit, args: string[]): Promise<string> => {
  const r = await git(args);
  if (r.code !== 0) throw new Error(`git failed (exit ${r.code})`);
  return r.stdout;
};

const names = async (git: RunGit, from: string, to: string): Promise<string[]> =>
  (await out(git, ['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', from, to])).split('\0').filter(Boolean);

/** The files either side changed since their merge base, without `zforge-evidence/`. */
export async function touchedByEither(git: RunGit, one: string, two: string): Promise<Set<string>> {
  const bases = (await out(git, ['merge-base', '--all', one, two])).split('\n').filter(Boolean);
  const changed: Set<string>[] = [];
  for (const base of bases) changed.push(new Set([...(await names(git, base, one)), ...(await names(git, base, two))].filter((n) => !n.startsWith('zforge-evidence/'))));
  const [first, ...more] = changed;
  if (first === undefined) throw new Error('no merge base');
  // More than one merge base: only what counts from each of them.
  return new Set([...first].filter((n) => more.every((files) => files.has(n))));
}

interface Hunks {
  /** The line numbers, in the old and the new file, that the diff removes and adds. */
  removed: number[];
  added: number[];
  /** The characters of all those lines. */
  chars: number;
  patch: string;
}

async function hunks(git: RunGit, from: string, to: string, file: string): Promise<Hunks> {
  const patch = await out(git, ['--literal-pathspecs', '-c', 'core.quotePath=false', ROAD_DIFF_ARGS[0]!, 'diff', '-U0', '--no-color', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', from, to, '--', file]);
  const h: Hunks = { removed: [], added: [], chars: 0, patch };
  let inHunk = false;
  let before = 0;
  let after = 0;
  for (const l of patch.split('\n')) {
    const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (at !== null) {
      inHunk = true;
      before = Number(at[1]);
      after = Number(at[2]);
    } else if (l.startsWith('diff --git ')) inHunk = false;
    else if (inHunk && (l.startsWith('-') || l.startsWith('+'))) {
      if (l.startsWith('-')) h.removed.push(before++);
      else h.added.push(after++);
      h.chars += l.length - 1;
    }
  }
  return h;
}

/**
 * No line of a test that the default branch has is changed or removed: by line numbers of its file. A test that the
 * default branch does not have under this name may be a renamed one, so what the merge brought into it stays too.
 */
async function keepsTests(git: RunGit, o: { tree: string; codeAt: string; base: string; tip: string }, file: string, repair: Hunks): Promise<boolean> {
  const brought = new Set((await hunks(git, o.codeAt, o.tree, file)).added);
  if (repair.removed.some((n) => brought.has(n))) return false;
  if ((await out(git, ['--literal-pathspecs', 'ls-tree', '-z', o.base, '--', file])) === '') return true;
  const atRequest = new Set((await hunks(git, o.base, o.tree, file)).removed);
  return (await hunks(git, o.base, o.tip, file)).removed.every((n) => atRequest.has(n));
}

/** As measureChange matches: dot files too, upper and lower case alike, a line break in a name as any character. */
const matches = (path: string, patterns: readonly string[]): boolean =>
  picomatch.isMatch(path.replace(/[\n\r\u2028\u2029]/g, '_'), [...patterns], { dot: true, nocase: true });

/**
 * `files`: the differing files outside conflicts and this change's evidence (turnScope's `extra`); `tree`: what merging
 * `base` into `codeAt` gives. `why` finishes "zforge did not land this by itself: ...". Rejects when git cannot tell.
 */
export async function smallRepair(git: RunGit, o: {
  tree: string; codeAt: string; base: string; tip: string; changeId: string; files: readonly string[];
  protectedPaths: readonly string[]; config: ZforgeConfig;
}): Promise<{ ok: true; files: Repaired[] } | { ok: false; why: string }> {
  const no = (why: string): { ok: false; why: string } => ({ ok: false, why });
  const max = o.config.mergeLine.repairLines;
  const allowed = `at most ${max} are allowed (mergeLine.repairLines)`;
  if (max === 0) return no('small repairs are off (mergeLine.repairLines: 0)');
  if (o.files.length === 0) return no('it found no file to judge');
  if (o.files.length > max) return no(`it changes ${o.files.length} files, and at most ${max} lines are allowed (mergeLine.repairLines)`);
  if (o.files.some((f) => f.includes('\uFFFD'))) return no('it changes a file whose name is not UTF-8');
  if (o.files.some((f) => f.startsWith('zforge-evidence/'))) return no("it changes zforge's records");
  const touched = await touchedByEither(git, o.codeAt, o.base);
  if (!o.files.every((f) => touched.has(f))) return no('it changes a file that neither this change nor the default branch had changed');
  const guarded = (await out(git, ['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', o.tree, o.tip, '--', ...o.protectedPaths])).split('\0');
  if (o.files.some((f) => guarded.includes(f))) return no('it changes a protected file');
  if (o.files.some((f) => matches(f, ['.github/**']))) return no('it changes a file under .github/');
  if (o.files.some((f) => matches(f, PACKAGE_PATTERNS))) return no('it changes a package, lock or Docker file');

  const tokens = (await out(git, ['--literal-pathspecs', ...ROAD_DIFF_ARGS, o.tree, o.tip, '--', ...o.files])).split('\0');
  const plain = new Set<string>();
  const counts = new Map<string, number | null>();
  for (let i = 0; i < tokens.length; i++) {
    const raw = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])$/.exec(tokens[i]!);
    if (raw !== null) {
      const path = tokens[++i]!;
      if (raw[3] !== 'M' || raw[1] !== raw[2] || (raw[1] !== '100644' && raw[1] !== '100755')) return no('it adds, deletes or renames a file, or changes its type or mode');
      plain.add(path);
      continue;
    }
    const num = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(tokens[i]!);
    if (num !== null) counts.set(num[3]!, num[1] === '-' || num[2] === '-' ? null : Number(num[1]) + Number(num[2]));
    else if (tokens[i] !== '') throw new Error('the diff could not be read');
  }
  if (plain.size !== o.files.length || counts.size !== o.files.length || !o.files.every((f) => plain.has(f) && counts.has(f))) return no('its files could not all be compared');
  if ([...counts.values()].includes(null)) return no('it changes a file that is not text');
  const files = o.files.map((file) => ({ file, lines: counts.get(file)! }));
  const total = files.reduce((n, f) => n + f.lines, 0);
  if (total > max) return no(`it changes ${total} lines, and ${allowed}`);

  const migration = o.files.some((f) => matches(f, MIGRATION_PATTERNS) || classifyRisk(o.config, { changedPaths: [f], labels: [] }) === 'high');
  // Deployed: a commit of the branch held the deploy record, also when it is gone again.
  if (migration && (await out(git, ['--literal-pathspecs', 'rev-list', '--full-history', '--max-count=1', o.tip, '--', `zforge-evidence/${o.changeId}/deploy.json`])).trim() !== '') {
    return no('it changes a migration or a high-risk file of a change that was deployed');
  }

  let chars = 0;
  for (const file of o.files) {
    const repair = await hunks(git, o.tree, o.tip, file);
    chars += repair.chars;
    if (repair.patch.includes('\uFFFD')) return no('it changes a file that is not text in UTF-8');
    const tests = testIntegrity(repair.patch);
    if (tests === null || tests.skips.length > 0 || tests.binary.length > 0) return no('it skips or focuses a test');
    if (isTestPath(file) && !(await keepsTests(git, o, file, repair))) return no('it changes or removes a line of a test that came from the default branch');
  }
  if (chars > max * CHARS_PER_LINE) return no(`it changes ${chars} characters, and at most ${max * CHARS_PER_LINE} are allowed (100 for each line of mergeLine.repairLines)`);
  return { ok: true, files };
}

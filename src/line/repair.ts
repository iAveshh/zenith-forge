/**
 * Whether what a change's tip has on top of the merge of the default branch into the requested code is a small repair
 * that zforge may land without a new `/zforge merge` (part 2 of
 * docs/superpowers/specs/2026-12-27-changes-that-meet-design.md). The branch can be written by an agent: what cannot be
 * judged is refused, and what cannot be read rejects.
 */
import picomatch from 'picomatch';
import { MIGRATION_PATTERNS, PACKAGE_PATTERNS, STEERING_PATTERNS, type ZforgeConfig } from '../config/schema.js';
import { isTestPath, TEST_START, testIntegrity } from '../evidence/test-integrity.js';
import { touchedByEither, type RunGit } from '../git/branch-update.js';
import { readNumbered, unsupported } from '../numbers/names.js';
import { classifyRisk } from '../risk/tier.js';
import { ROAD_DIFF_ARGS } from '../road/road.js';

export { touchedByEither };

export interface Repaired { file: string; lines: number }

const CHARS_PER_LINE = 100;
/** Files that steer the agents or zforge, in any folder. */
const STEERING: readonly string[] = [...STEERING_PATTERNS, '**/.gitattributes', '**/.github/**', '**/.mcp.json', '**/CLAUDE.local.md'];
/** A source file that holds tests inside it: Rust's test attributes, vitest's in-source tests. */
const TESTS_INSIDE = /#\[(?:tokio::)?test(?=[\](])|#\[cfg\(test\)|import\.meta\.vitest/;

const out = async (git: RunGit, args: string[]): Promise<string> => {
  const r = await git(args);
  if (r.code !== 0) throw new Error(`git failed (exit ${r.code})`);
  return r.stdout;
};

export interface Hunks {
  /** Each hunk's first line and count in the old and in the new file, as its header gives them. */
  at: { from: number; removed: number; to: number; added: number }[];
  /** The line numbers, in the old and the new file, that the diff removes and adds. */
  removed: number[];
  added: number[];
  /** The characters of all those lines. */
  chars: number;
  /** The text of those lines. */
  text: { removed: string[]; added: string[] };
  patch: string;
}

export async function hunks(git: RunGit, from: string, to: string, file: string): Promise<Hunks> {
  const patch = await out(git, ['--literal-pathspecs', '-c', 'core.quotePath=false', ROAD_DIFF_ARGS[0]!, 'diff', '-U0', '--no-color', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', from, to, '--', file]);
  const h: Hunks = { at: [], removed: [], added: [], chars: 0, text: { removed: [], added: [] }, patch };
  let inHunk = false;
  let before = 0;
  let after = 0;
  for (const l of patch.split('\n')) {
    const at = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (at !== null) {
      inHunk = true;
      before = Number(at[1]);
      after = Number(at[3]);
      h.at.push({ from: before, removed: Number(at[2] ?? 1), to: after, added: Number(at[4] ?? 1) });
    } else if (l.startsWith('diff --git ')) inHunk = false;
    else if (inHunk && (l.startsWith('-') || l.startsWith('+'))) {
      if (l.startsWith('-')) h.removed.push(before++);
      else h.added.push(after++);
      h.text[l.startsWith('-') ? 'removed' : 'added'].push(l.slice(1));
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

/** A commit of the branch held the deploy record (also when it is gone again), or recorded that a deploy began. */
async function deployed(git: RunGit, o: { base: string; tip: string; changeId: string }): Promise<boolean> {
  if ((await out(git, ['--literal-pathspecs', 'rev-list', '--full-history', '--max-count=1', o.tip, '--', `zforge-evidence/${o.changeId}/deploy.json`])).trim() !== '') return true;
  return (await out(git, ['rev-list', '--max-count=1', '-E', '--grep=^Zforge-Deploy-Began: [0-9a-f]{40}$', o.tip, '--not', o.base])).trim() !== '';
}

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
  if (o.files.some((f) => matches(f, STEERING))) return no('it changes a file that steers the agents or zforge');
  // A file whose number zforge cannot read is one of them: it is a migration all the same.
  const rules = o.config.numberedFiles;
  if (o.files.some((f) => readNumbered(f, rules) !== null || unsupported(f, rules))) return no('it changes a numbered file');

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

  // A numbered file was refused above. With numberedFiles a high-risk path alone is no migration.
  if (o.files.some((f) => matches(f, MIGRATION_PATTERNS) || (rules.length === 0 && classifyRisk(o.config, { changedPaths: [f], labels: [] }) === 'high'))
    && (await deployed(git, o))) {
    return no('it changes a migration or a high-risk file of a change that was deployed');
  }

  const repairs: [string, Hunks][] = [];
  for (const file of o.files) {
    const repair = await hunks(git, o.tree, o.tip, file);
    if (repair.patch.includes('\uFFFD')) return no('it changes a file that is not text in UTF-8');
    repairs.push([file, repair]);
  }
  // Before any line is looked into: what is read below is bounded by this.
  const chars = repairs.reduce((n, [, r]) => n + r.chars, 0);
  if (chars > max * CHARS_PER_LINE) return no(`it changes ${chars} characters, and at most ${max * CHARS_PER_LINE} are allowed (100 for each line of mergeLine.repairLines)`);
  const starts = (lines: string[]): number => lines.filter((l) => TEST_START.test(l)).length;
  for (const [file, repair] of repairs) {
    const inside = async (commit: string): Promise<boolean> => TESTS_INSIDE.test(await out(git, ['cat-file', 'blob', `${commit}:${file}`]));
    const isTest = isTestPath(file) || (await inside(o.tree)) || (await inside(o.tip));
    const tests = testIntegrity(repair.patch, () => isTest);
    if (tests === null || tests.skips.length > 0 || tests.binary.length > 0) return no('it skips or focuses a test');
    if (isTest && !(await keepsTests(git, o, file, repair))) return no('it changes or removes a line of a test that came from the default branch');
    if (isTest && starts(repair.text.added) < starts(repair.text.removed)) return no('it removes a test');
  }
  return { ok: true, files };
}

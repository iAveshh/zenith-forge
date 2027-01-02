/**
 * Tells the problems a change brings in from the old ones, by the lint or type output of the change and of the commit it
 * left from (the base). A doubt never reads as "nothing new".
 */
import { sliceSafe } from '../github/safe-text.js';
import { ANSI, parseLint, problemKey, type Parsed, type Problem } from './lint-output.js';

export type Kind = 'lint' | 'types';

/** One run of a check command. `root`: the copy's folder, `cut`: the output was cut. */
export interface SideRun { exit: number | null; timedOut: boolean; output: string; cut: boolean; root: string }

export type Base =
  | { state: 'passed'; exit: 0 }
  /** `keys`: of all its problems, errors and warnings. `count`: its errors, or its warnings when it has no error. */
  | { state: 'failed'; exit: number; count: number; keys: Record<string, number> }
  | { state: 'unreadable'; exit: number }
  /** Install, build or the command could not run. */
  | { state: 'broken'; why: string };

export interface Result {
  state: 'passed' | 'compared' | 'uncompared' | 'none';
  new: Problem[];
  old: number | null;
  why?: string;
  /** Of a `none`: the change breaks what passes on the default branch, so the builder can repair it. */
  fixable?: true;
  /** With `fixable`: the end of what failed, for the builder. Data, never shown to people. */
  output?: string;
}

export const CHECKS_WHY_MAX = 300;
export const TIMEOUT_WHY = 'the command did not finish in time';
export const CHECK_FAILS_WHY = 'the command fails on this change and passes on the default branch';
export const BUILD_FAILS_WHY = 'the build fails on this change and passes on the default branch';

/**
 * A script header of npm, pnpm or yarn 1, also with the package in front, over a chain of commands. Going into a folder
 * first is no chain: `cd` does not stop over problems. No pattern here can backtrack far.
 */
const chained = (line: string): boolean => {
  const header = /^(?:> |(?:[^\s:]+ \S+)?\$ )/.exec(line);
  if (header === null) return false;
  let script = line.slice(header[0].length).trimStart();
  for (let cd = /^cd [^&;|]*&&/.exec(script); cd !== null; cd = /^cd [^&;|]*&&/.exec(script)) script = script.slice(cd[0].length).trimStart();
  return script.includes('&&');
};

/** What a tool or a script prints when it stopped before every part of the command ran. */
const STOPPED_EARLY: [{ test: (printed: string) => boolean }, string][] = [
  [/could not compile/, 'cargo stops at the first crate with a problem'],
  [/ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL/, 'pnpm stops at the first package with a problem; add --no-bail'],
  [{ test: (printed) => printed.split(/\r\n?|\n/).some(chained) }, 'the script stops at its first failing command'],
];

/** Why a run says nothing about the code; null when it ran to its end. */
function noResult(run: SideRun): string | null {
  if (run.timedOut) return TIMEOUT_WHY;
  if (run.exit === null) return 'the command ended without an exit code';
  if (run.exit === 126) return 'the command could not be run (exit code 126)';
  if (run.exit === 127) return 'the command was not found (exit code 127)';
  return null;
}

const read = (run: SideRun): Parsed => parseLint(run.output, { root: run.root, cut: run.cut });

/** How often each key stands in a list. */
export function countKeys(keys: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of keys) out[k] = (out[k] ?? 0) + 1;
  return out;
}

/** The problems that `known` does not cover: one of `known` covers one problem, so a second of the same kind is left. */
export function without(problems: readonly Problem[], known: Record<string, number>, keyOf: (p: Problem) => string): Problem[] {
  const left = { ...known };
  return problems.filter((p) => {
    const key = keyOf(p);
    if (!left[key]) return true;
    left[key]--;
    return false;
  });
}

/** What counts of one output: its errors, or its warnings when it has no error (a command can fail on warnings alone). */
function counting(problems: Problem[]): Problem[] {
  const errors = problems.filter((p) => p.level === 'error');
  return errors.length > 0 ? errors : problems;
}

export function readBase(run: SideRun): Base {
  const why = noResult(run);
  if (why !== null) return { state: 'broken', why };
  const exit = run.exit!;
  if (exit === 0) return { state: 'passed', exit };
  const parsed = read(run);
  if (!parsed.readable) return { state: 'unreadable', exit };
  return { state: 'failed', exit, count: counting(parsed.problems).length, keys: countKeys(parsed.problems.map((p) => problemKey(p))) };
}

const result = (state: Result['state'], why?: string): Result => ({ state, new: [], old: null, ...(why === undefined ? {} : { why: sliceSafe(why, CHECKS_WHY_MAX) }) });

/**
 * New is what counts on the change and the base does not have at the same level: so a change that repairs the last error
 * and still fails on old warnings has nothing new. `renames`: new name to old name. `base` undefined: the change passed.
 */
export function compare(change: SideRun, base: Base | undefined, renames: ReadonlyMap<string, string>): Result {
  const why = noResult(change);
  if (why !== null) return result('none', why);
  if (change.exit === 0) return result('passed');
  // A failed change whose base nobody looked at is not clean.
  if (base === undefined) return result('none', 'the default branch was not checked');
  if (base.state === 'broken') return result('uncompared', `the default branch could not be checked: ${base.why}`);
  if (base.state === 'unreadable') return result('uncompared', 'the output on the default branch could not be read');

  const parsed = read(change);
  // The cause is certain without reading: the change broke what passes there.
  if (!parsed.readable && base.state === 'passed') return { ...result('none', CHECK_FAILS_WHY), fixable: true };
  // Else a change could turn a stop into a warning with a new output format.
  if (!parsed.readable) return result('none', `the output could not be read: ${parsed.why}`);
  const counted = counting(parsed.problems);
  if (base.state === 'passed') return { state: 'compared', new: counted, old: 0 };
  const added = without(counted, base.keys, (p) => problemKey(p, renames.get(p.file) ?? p.file));
  // One tool of the script may fail for old problems while another crashes on the change.
  if (added.length === 0 && change.exit !== base.exit) {
    return result('none', `nothing new was read, but the command ended with exit code ${change.exit}, and with ${base.exit} on the default branch`);
  }
  const printed = change.output.replace(ANSI, '');
  const stopped = added.length === 0 ? STOPPED_EARLY.find(([sign]) => sign.test(printed)) : undefined;
  // A part that never ran may hold new problems.
  if (stopped !== undefined) return result('uncompared', `nothing new was read, but not every part of the command ran: ${stopped[1]}`);
  return { state: 'compared', new: added, old: base.count };
}

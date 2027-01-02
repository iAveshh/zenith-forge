/**
 * Tells the problems a change brings in from the old ones, by the lint or type output of the change and of the commit it
 * left from (the base). A doubt never reads as "nothing new".
 */
import { sliceSafe } from '../github/safe-text.js';
import { parseLint, problemKey, type Parsed, type Problem } from './lint-output.js';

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

export interface Result { state: 'passed' | 'compared' | 'uncompared' | 'none'; new: Problem[]; old: number | null; why?: string }

export const CHECKS_WHY_MAX = 300;

/** Why a run says nothing about the code; null when it ran to its end. */
function noResult(run: SideRun): string | null {
  if (run.timedOut) return 'the command did not finish in time';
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
  // Else a change could turn a stop into a warning with a new output format.
  if (!parsed.readable) return result('none', `the output could not be read: ${parsed.why}`);
  const counted = counting(parsed.problems);
  if (base.state === 'passed') return { state: 'compared', new: counted, old: 0 };
  const added = without(counted, base.keys, (p) => problemKey(p, renames.get(p.file) ?? p.file));
  // One tool of the script may fail for old problems while another crashes on the change.
  if (added.length === 0 && change.exit !== base.exit) {
    return result('none', `nothing new was read, but the command ended with exit code ${change.exit}, and with ${base.exit} on the default branch`);
  }
  return { state: 'compared', new: added, old: base.count };
}

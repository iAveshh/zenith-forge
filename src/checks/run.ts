/**
 * Runs the lint and type commands on a change, each side in a fresh copy: the change first, and the commit it left from
 * only for a check that failed and has no stored result. Install and build come before the checks, as type checks often
 * read generated files.
 */
import { resolve } from 'node:path';
import { childEnv, forwardedEnv, runOne, TIMEOUT_MS, type RunAs } from '../cli/run-tests.js';
import { READ_MAX } from '../cli/pr-body.js';
import { hardenedGit, type Git } from '../scan/keys.js';
import { stackEnv } from '../stack/env.js';
import { scrubSecrets } from '../evidence/scrub.js';
import { BUILD_FAILS_WHY, compare, readBase, CHECKS_WHY_MAX, type Base, type Kind, type Result, type SideRun } from './compare.js';
import { copyOf, killAll, type Copy } from './copy.js';
import { ANSI } from './lint-output.js';
import { CHECKS_FIX_ROUNDS, CHECKS_OUTPUT_MAX, isOpen, mergePart, type ChecksCommands, type ChecksRecord } from './record.js';
import { switchedOff, type Switched } from './switched-off.js';

export const KINDS: readonly Kind[] = ['lint', 'types'];
/** The limit of one check. Install and build have the tests' own. */
const CHECK_MS = 10 * 60 * 1000;
const OUTPUT_MAX = 4 * 1024 * 1024;
/** What of a failed command is printed to the log of the run. */
const LOG_MAX = 8000;
const SETTING: Record<Kind, string> = { lint: 'lintCommand', types: 'typeCommand' };
const TAIL_LINES = 20;
/** git follows renames of edited files among at most this many; above it only of files that moved unchanged. */
const RENAME_MAX = 1000;
const EXACT_ONLY = 'too many files changed to follow renames: only files that moved unchanged keep their old problems';
/** Room that `compare` needs in front of the reason why the base could not be run. */
const BASE_WHY_MAX = CHECKS_WHY_MAX - 50;
/** A disk the other side or the runner filled says nothing about the default branch. */
const NO_SPACE = /No space left on device|ENOSPC/;
const NO_SPACE_WHY = 'no space left while the default branch was checked: ';

export interface Limits { checkMs?: number; stepMs?: number }

export interface ChecksInput {
  /** A trusted bare copy that holds both commits. */
  gitDir: string;
  tip: string;
  /** The commit the change left the default branch from. */
  base: string;
  codeSig: string;
  commands: ChecksCommands;
  install?: string | undefined;
  build?: string | undefined;
  prev: ChecksRecord | null;
  /** Run again a check that gave no result for this code. */
  retry: boolean;
  /** When the time of this run ends (ms since 1970). */
  deadline: number;
  secrets: string[];
  as?: RunAs | undefined;
  limits?: Limits;
  /** Called after each check. */
  save: (record: ChecksRecord) => void;
}

type Ran = Awaited<ReturnType<typeof runOne>>;

/** Only the scripts of package.json in the root folder; none when it cannot be read. */
async function scriptsOf(git: Git, commit: string): Promise<Record<string, string>> {
  try {
    const blob = `${commit}:package.json`;
    if (Number((await git(['cat-file', '-s', blob])).toString()) > READ_MAX) return {};
    const { scripts } = JSON.parse((await git(['cat-file', 'blob', blob])).toString('utf8')) as { scripts?: unknown };
    return Object.fromEntries(Object.entries(scripts ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
}

/** New name to old name of every renamed file, and the rules the change switches off; zforge-evidence is left out. */
async function diffFacts(git: Git, o: ChecksInput): Promise<{ renames: Map<string, string>; exactOnly: boolean; switched: Switched }> {
  const isOwn = (path: string): boolean => path === 'zforge-evidence' || path.startsWith('zforge-evidence/');
  const find = ['-M', `-l${RENAME_MAX}`];
  const fields = (await git(['diff-tree', '-r', '-z', ...find, '--name-status', o.base, o.tip])).toString('utf8').split('\0');
  const renames = new Map<string, string>();
  const changed: string[] = [];
  let [added, deleted] = [0, 0];
  for (let i = 0; i + 1 < fields.length; ) {
    const status = fields[i++]!;
    const old = status.startsWith('R') ? fields[i++]! : undefined;
    const file = fields[i++]!;
    if (status === 'A') added++;
    if (status === 'D') deleted++;
    if (isOwn(file)) continue;
    changed.push(file);
    if (old !== undefined && !isOwn(old)) renames.set(file, old);
  }
  // git's own test: it gave up when the added and removed files left over are more than this.
  const exactOnly = added * deleted > RENAME_MAX * RENAME_MAX;
  const rules = { commands: Object.values(o.commands).filter((c) => c !== undefined), scripts: { before: await scriptsOf(git, o.base), after: await scriptsOf(git, o.tip) } };
  // The top folders and files that differ, as literal paths: this way zforge-evidence is not read at all.
  const top = (await git(['diff-tree', '-z', '--name-only', o.base, o.tip])).toString('utf8').split('\0').filter((p) => p !== '' && !isOwn(p));
  if (top.length === 0) return { renames, exactOnly, switched: switchedOff('', rules) };
  // A patch that git cannot hand over is as too large as one over the limit.
  const patch = await git(['diff-tree', '-r', '-p', ...find, '--no-color', '--no-ext-diff', '--no-textconv', '--diff-algorithm=myers', '--src-prefix=a/', '--dst-prefix=b/', o.base, o.tip, '--', ...top]).catch(() => null);
  if (patch !== null && patch.length < READ_MAX) return { renames, exactOnly, switched: switchedOff(patch.toString('utf8'), rules) };
  // Too large to read: the changed rule files are still named, and `more` says that comments may be missing.
  const headers = changed.map((p) => `diff --git a/${p} b/${p}`).join('\n');
  return { renames, exactOnly, switched: { ...switchedOff(headers, rules), more: 1 } };
}

/** Why a step failed, with the end of its output; at most `max` characters. */
function failure(name: string, r: Ran, root: string, max: number): string {
  const what = r.timedOut ? 'did not finish in time' : `failed (exit code ${r.exitCode ?? 'none'})`;
  const head = `stack.${name} ${what}. The output ends:\n`;
  const lines = r.output.replaceAll(`${root}/`, '').replace(/\u001b\[[0-9;]*m/g, '').trimEnd().split('\n').slice(-TAIL_LINES);
  // From the end, without half a character.
  return head + lines.join('\n').slice(-(max - head.length)).replace(/^[\udc00-\udfff]/, '');
}

/** The end of an output: paths of the copy cut off, secrets masked, no colour and no control character but new lines. */
function endOf(output: string, root: string, secrets: string[], max: number): string {
  // More than is kept, so that no secret is cut in half before it is masked.
  const near = output.slice(-4 * max).replace(ANSI, '').replaceAll(`${root}/`, '').replace(/\r\n?/g, '\n');
  const clean = scrubSecrets(near, secrets).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trimEnd();
  return clean.slice(-max).replace(/^[\udc00-\udfff]/, '');
}

/** The only place a person can read what a failed command printed. No line of it reads as a command of the workflow. */
function say(side: string, name: string, r: Ran, root: string, secrets: string[]): void {
  const what = r.timedOut ? 'did not finish in time' : `failed (exit code ${r.exitCode ?? 'none'})`;
  const lines = [`${side}: stack.${name} ${what}`, ...endOf(r.output, root, secrets, LOG_MAX).split('\n')];
  process.stderr.write(lines.map((l) => `checks: ${l.replace(/##\[|::/g, ' ')}\n`).join(''));
}

/** Why nothing is said of the change when the default branch met a full disk. */
const noSpace = (name: string, r: Ran, root: string): string => NO_SPACE_WHY + failure(name, r, root, CHECKS_WHY_MAX - NO_SPACE_WHY.length);

/** One side: a copy of a commit and a way to run a command in it. Undefined from `run`: cut by the time of this run. */
async function side(o: ChecksInput, commit: string): Promise<{ copy: Copy; run: (name: string, command: string, limit: number, env?: Record<string, string>) => Promise<Ran | undefined> }> {
  const copy = await copyOf({ gitDir: o.gitDir, commit, as: o.as });
  // The account cannot be started in its home by the runner's user, so the command goes there itself.
  const enter = `cd -- '${copy.root.replaceAll("'", `'\\''`)}' && `;
  const run = async (name: string, command: string, limit: number, more: Record<string, string> = {}): Promise<Ran | undefined> => {
    const left = o.deadline - Date.now();
    if (left <= 0) return undefined;
    const env = { ...childEnv(copy.home, o.as), ...stackEnv(process.env, undefined, copy.home), ...more };
    const r = await runOne(o.as === undefined ? command : `${enter}{ ${command}\n}`, env, o.secrets, Math.min(limit, left), o.as, { cwd: o.as === undefined ? copy.root : '/', maxOutput: OUTPUT_MAX, wrap: copy.namespace?.wrap });
    const cut = r.timedOut && left < limit;
    // Before the result counts: a process that survived could have had a hand in it.
    if (o.as !== undefined) {
      const started = copy.namespace!.started();
      await killAll(o.as.account);
      // Never the result of the change or of the default branch: their command did not run.
      if (!started && !cut) throw new Error(`the command could not be started in a namespace of its own (unshare or a mount failed): ${r.output.trim().slice(-300)}`);
    }
    if (cut) return undefined;
    if (r.exitCode !== 0 || r.timedOut) say(commit === o.base ? 'the default branch' : 'the change', name, r, copy.root, o.secrets);
    return r;
  };
  return { copy, run };
}

const sideRun = (r: Ran, root: string): SideRun => ({ exit: r.exitCode, timedOut: r.timedOut, output: r.output, cut: r.cut, root });

/** True while `p` is the part of an earlier run of this code that still stands. */
const stands = (o: ChecksInput, kind: Kind): boolean => {
  const p = o.prev?.parts[kind];
  if (o.prev?.codeSig !== o.codeSig || p === undefined || p.command !== o.commands[kind]) return false;
  // A missing result that a person allowed for this code is not open, and is not run again. One the builder can repair
  // stands like a list of problems while a fix round is left: else a slow project runs both sides again and again.
  return !(o.retry && p.state === 'none' && isOpen(p) && (!p.fixable || o.prev.fixRounds >= CHECKS_FIX_ROUNDS));
};

/**
 * The record for this code, saved after each check. `cut`: the time of this run ended before the last check. `ran`
 * false: nothing was left to run, and the record is the one of before.
 */
export async function runChecks(input: ChecksInput): Promise<{ record: ChecksRecord; cut: boolean; ran: boolean }> {
  const o = { ...input, gitDir: resolve(input.gitDir) };
  const prev = o.prev;
  const set = KINDS.filter((kind) => o.commands[kind] !== undefined);
  const pending = set.filter((kind) => !stands(o, kind));
  if (prev !== null && pending.length === 0) {
    const { unfinished: _, late: __, ...record } = prev;
    return { record, cut: false, ran: false };
  }

  const sameCode = prev?.codeSig === o.codeSig;
  const parts: ChecksRecord['parts'] = {};
  for (const kind of set) {
    const p = prev?.parts[kind];
    // A part still to run keeps what a person allowed and what was repaired; without a command it counts as not checked.
    if (p !== undefined) parts[kind] = pending.includes(kind) ? { ...p, command: '' } : p;
  }
  const record: ChecksRecord = {
    version: 1, codeSig: o.codeSig, tip: o.tip, base: o.base, fixRounds: prev?.fixRounds ?? 0, ...(prev?.fixFrom === undefined ? {} : { fixFrom: prev.fixFrom }),
    // The count of restarts holds across changes of the code: only a run that a person or a push started resets it.
    restarts: prev?.restarts ?? 0, readTo: prev?.readTo ?? 0, parts, bases: { ...prev?.bases },
    switched: sameCode ? prev.switched : { comments: [], more: 0, rules: [] },
  };
  const put = (kind: Kind, exit: number | null, result: Result): void => {
    record.parts[kind] = mergePart(record.parts[kind], kind, o.commands[kind]!, exit, result, o.codeSig);
    // Always in the same order, so that the same record has the same text.
    record.parts = Object.fromEntries(KINDS.flatMap((k) => (record.parts[k] === undefined ? [] : [[k, record.parts[k]]])));
    o.save(record);
  };
  const stepMs = o.limits?.stepMs ?? TIMEOUT_MS;
  const checkMs = o.limits?.checkMs ?? CHECK_MS;
  const steps = [['installCommand', o.install], ['buildCommand', o.build]] as const;
  const done = (cut: boolean) => ({ record, cut, ran: true });
  const late = (): boolean => Date.now() >= o.deadline - 50;
  if (late()) return done(true);
  let facts: Awaited<ReturnType<typeof diffFacts>>;
  try {
    facts = await diffFacts(hardenedGit(o.gitDir, o.deadline), o);
  } catch (e) {
    if (late()) return done(true);
    throw e;
  }
  // A call that was stopped can also have read as an empty answer.
  if (late()) return done(true);
  const { renames, exactOnly } = facts;
  record.switched = facts.switched;
  const judge = (run: SideRun, base: Base | undefined): Result => {
    const result = compare(run, base, renames);
    if (result.fixable) return { ...result, output: endOf(run.output, run.root, o.secrets, CHECKS_OUTPUT_MAX) };
    return exactOnly && result.state === 'compared' && result.new.length > 0 ? { ...result, why: EXACT_ONLY } : result;
  };

  /** The failed checks whose base has to run. */
  const waiting: { kind: Kind; run: SideRun }[] = [];
  const noneForAll = (kinds: Kind[], why: string, more: Partial<Result> = {}): void => {
    for (const kind of kinds) put(kind, null, { state: 'none', new: [], old: null, why, ...more });
  };
  /** The end of the change's failed build: the default branch says whether the change broke it. */
  let brokenBuild: string | undefined;
  const change = await side(o, o.tip);
  try {
    for (const [name, command] of steps) {
      if (command === undefined) continue;
      // The install gets no local resources, as the normal install does not.
      const r = await change.run(name, command, stepMs, name === 'buildCommand' ? forwardedEnv() : {});
      if (r === undefined) return done(true);
      if (r.exitCode === 0) continue;
      // A build that ran to its end and said no. A full disk is not the change's code.
      if (name === 'buildCommand' && !r.timedOut && r.exitCode !== null && r.exitCode !== 126 && r.exitCode !== 127 && !NO_SPACE.test(r.output)) {
        brokenBuild = endOf(r.output, change.copy.root, o.secrets, CHECKS_OUTPUT_MAX);
        break;
      }
      noneForAll(pending, failure(name, r, change.copy.root, CHECKS_WHY_MAX));
      return done(false);
    }
    for (const kind of brokenBuild === undefined ? pending : []) {
      const r = await change.run(SETTING[kind], o.commands[kind]!, checkMs, forwardedEnv());
      if (r === undefined) return done(true);
      const run = sideRun(r, change.copy.root);
      const stored = record.bases[kind];
      // Any base that cannot be read gives `uncompared` exactly when the base matters.
      if (compare(run, { state: 'unreadable', exit: 1 }, renames).state !== 'uncompared') put(kind, run.exit, judge(run, undefined));
      else if (stored?.commit === o.base && stored.command === o.commands[kind]) put(kind, run.exit, judge(run, stored.result));
      else waiting.push({ kind, run });
    }
  } finally {
    await change.copy.done();
  }
  if (waiting.length === 0 && brokenBuild === undefined) return done(false);

  const base = await side(o, o.base);
  try {
    const compared = (kind: Kind, run: SideRun, result: Base): void => {
      // A base that could not be run is not kept: new code tries it again.
      if (result.state === 'broken') delete record.bases[kind];
      else record.bases[kind] = { commit: o.base, command: o.commands[kind]!, result };
      put(kind, run.exit, judge(run, result));
    };
    for (const [name, command] of steps) {
      if (command === undefined) continue;
      const r = await base.run(name, command, stepMs, name === 'buildCommand' ? forwardedEnv() : {});
      if (r === undefined) return done(true);
      if (r.exitCode === 0) continue;
      if (NO_SPACE.test(r.output)) {
        // No result for the change, as when its own install fails: a later run tries again.
        noneForAll(brokenBuild === undefined ? waiting.map((w) => w.kind) : pending, noSpace(name, r, base.copy.root));
        return done(false);
      }
      const why = failure(name, r, base.copy.root, BASE_WHY_MAX);
      for (const w of waiting) compared(w.kind, w.run, { state: 'broken', why });
      if (brokenBuild !== undefined) for (const kind of pending) put(kind, null, { state: 'uncompared', new: [], old: null, why: `the default branch could not be checked: ${why}` });
      return done(false);
    }
    // The default branch builds, so the change broke it.
    if (brokenBuild !== undefined) noneForAll(pending, BUILD_FAILS_WHY, { fixable: true, output: brokenBuild });
    for (const { kind, run } of waiting) {
      const r = await base.run(SETTING[kind], o.commands[kind]!, checkMs, forwardedEnv());
      if (r === undefined) return done(true);
      const result = readBase(sideRun(r, base.copy.root));
      // A full disk can end a command in any way but with a list that reads.
      if (r.exitCode !== 0 && result.state !== 'failed' && NO_SPACE.test(r.output)) noneForAll([kind], noSpace(SETTING[kind], r, base.copy.root));
      else compared(kind, run, result);
    }
  } finally {
    await base.copy.done();
  }
  return done(false);
}

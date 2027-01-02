/**
 * The workflow's trusted facts (src/ci/script.ts: code_sig, verified_trailer, verified_since,
 * effective_tier, evidence_times, review_commits, compute_facts) in TypeScript, for a local run that must pick the
 * same stage CI would. The shell stays the CI source of truth; test/local-trusted-facts.test.ts pins parity by running
 * the shell functions on the same repository.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { CiCommit } from '../checks/state.js';
import { readAgain } from '../line/step.js';
import { specPlanApprovers, type ZforgeConfig, type Tier } from '../config/schema.js';
import type { EvidenceFolder } from '../evidence/folder.js';
import { nextStage, requiredGates, type RunFacts, type Stage } from '../gates/gates.js';
import { approvalsFromEvents, authorisedApprovals, WORKFLOW_BOT, type BranchPush, type GithubClient, type Review } from '../github/client.js';
import { classifyRisk, raiseOnly } from '../risk/tier.js';
import { deriveFacts, scanRecord, type RoadInput } from '../gates/facts.js';
import { scanCovered } from '../scan/covered.js';
import { issueNumberOf } from '../change-id.js';
import { MAX_INPUT } from '../cli/input.js';
import { DIFF_TOO_LARGE, ROAD_DIFF_ARGS } from '../road/road.js';
import { RECORD_NAMES, RECORD_PATTERNS } from '../evidence/record-names.js';

/** Runs git with these arguments in the repository; resolves to stdout, rejects on a non-zero exit. `extra`: variables for this call. */
export type Git = (args: string[], extra?: NodeJS.ProcessEnv) => Promise<string>;

export { RECORD_NAMES, RECORD_PATTERNS };

/** codeSig cannot reproduce the shell's bytes: a path name of the commit is not UTF-8. */
class UndecodablePaths extends Error {
  constructor(commit: string) {
    super(`${commit}: a path name is not UTF-8; its code signature cannot be computed`);
  }
}

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * CODE SIG of a commit (as code_sig): sha256 hex of `git ls-tree -r -z <commit>` without the records of regular
 * non-executable files named in RECORD_NAMES (or matching RECORD_PATTERNS) directly in zforge-evidence/<changeId>/.
 * Throws when the commit is not readable, and when the listing holds U+FFFD: the Git callback decodes stdout as UTF-8,
 * so a path name that is not UTF-8 could not be hashed byte-for-byte as the shell does (verifiedAt treats it as not
 * verified).
 */
export async function codeSig(git: Git, commit: string, changeId: string): Promise<string> {
  await git(['cat-file', '-e', `${commit}^{commit}`]);
  const out = await git(['ls-tree', '-r', '-z', commit]);
  if (out.includes('\uFFFD')) throw new UndecodablePaths(commit);
  const record = new RegExp(`^100644 blob [0-9a-f]+\\tzforge-evidence/${reEscape(changeId)}/(${[...RECORD_NAMES.map(reEscape), ...RECORD_PATTERNS].join('|')})$`);
  const records = out.split('\0');
  if (records[records.length - 1] === '') records.pop();
  const kept = records.filter((r) => !record.test(r)).map((r) => r + '\0').join('');
  return createHash('sha256').update(kept, 'utf8').digest('hex');
}

/**
 * A commit zforge made (as the workflow's ci_commits): a `Zforge-*` trailer line anywhere in its message, or a subject
 * starting "zforge: " or "format: ". Every claim, evidence and fix commit of both paths carries a trailer or such a subject.
 */
export function isZforgeMessage(message: string): boolean {
  return /^Zforge-[A-Za-z-]+: /m.test(message) || /^(zforge|format): /.test(message);
}

/**
 * The commits whose checks count for the client's CI (as the workflow's ci_commits): the first-parent commits of `tip`
 * (newest first, not those of `base`, at most 50) that carry the tip's CODE SIG, up to the first commit with other code.
 * `zforge` marks the commits zforge made: their green run never clears a failure (src/checks/state.ts).
 */
export async function ciCommits(git: Git, tip: string, base: string, changeId: string): Promise<CiCommit[]> {
  const tipSig = await codeSig(git, tip, changeId);
  const list = (await git(['rev-list', '--first-parent', '--max-count=50', tip, '--not', base])).split('\n').map((l) => l.trim()).filter((l) => /^[0-9a-f]{40}$/.test(l));
  const out: CiCommit[] = [];
  for (const sha of list) {
    let sig: string;
    try {
      sig = await codeSig(git, sha, changeId);
    } catch {
      break;
    }
    if (sig !== tipSig) break;
    out.push({ sha, ...(isZforgeMessage(await git(['log', '-1', '--format=%B', sha])) ? { zforge: true } : {}) });
  }
  return out;
}

const TRAILER = /^Zforge-Verified-Code: ([0-9a-f]{64}|none)$/;

/** Value of one commit's Zforge-Verified-Code trailer (the last valid line, else none); null when it has none. */
function trailerOf(body: string): string | null {
  const lines = body.split('\n');
  if (!lines.some((l) => l.startsWith('Zforge-Verified-Code: '))) return null;
  const v = lines.map((l) => TRAILER.exec(l)).filter((m): m is RegExpExecArray => m !== null);
  return v.length > 0 ? v[v.length - 1]![1]! : 'none';
}

/**
 * verified_trailer: the newest Zforge-Verified-Code value on the change's own commits up to tip (tip --not base, M1:
 * a commit merged in from the default branch never counts; topological order), or none.
 */
export async function verifiedTrailer(git: Git, tip: string, base: string): Promise<string> {
  let body = '';
  try {
    body = await git(['log', '--topo-order', '-1', '--format=%B', '--grep=^Zforge-Verified-Code: ', tip, '--not', base]);
  } catch {
    /* none */
  }
  const v = body.split('\n').map((l) => TRAILER.exec(l)).filter((m): m is RegExpExecArray => m !== null);
  return v.length > 0 ? v[v.length - 1]![1]! : 'none';
}

const isoSeconds = (unix: number): string => new Date(unix * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** verified_since: when CODE SIG `sig` became verified on tip (oldest commit of the unbroken run, hardened; own commits only, M1); null when not. */
async function verifiedSince(git: Git, tip: string, sig: string, base: string): Promise<string | null> {
  let log = '';
  try {
    log = await git(['log', '--topo-order', '-z', '--format=%ct%n%B', tip, '--not', base]);
  } catch {
    /* fail closed: empty */
  }
  let inRun = false;
  let mx = 0;
  let bad = false;
  for (const r of log.split('\0')) {
    if (r.trim() === '') continue;
    const i = r.indexOf('\n');
    const ct = Number(i < 0 ? r : r.slice(0, i));
    if (!Number.isFinite(ct) || ct <= 0) {
      bad = true;
      break;
    }
    const t = trailerOf(i < 0 ? '' : r.slice(i + 1));
    if (t === null) {
      if (inRun) mx = Math.max(mx, ct);
      continue;
    }
    if (t !== sig) {
      if (inRun) mx = Math.max(mx, ct);
      break;
    }
    inRun = true;
    mx = ct;
  }
  return inRun && !bad && /^[0-9a-f]{64}$/.test(sig) ? isoSeconds(mx) : null;
}

/**
 * As verified_trailer + verified_since: verified iff the newest Zforge-Verified-Code trailer on tip's history equals
 * codeSig(tip); `at` is when that code became verified (null when not verified or unknown).
 */
export async function verifiedAt(git: Git, tip: string, changeId: string, base: string): Promise<{ verified: boolean; at: string | null }> {
  let sig: string;
  try {
    sig = await codeSig(git, tip, changeId);
  } catch (e) {
    if (e instanceof UndecodablePaths) return { verified: false, at: null };
    throw e;
  }
  if ((await verifiedTrailer(git, tip, base)) !== sig) return { verified: false, at: null };
  return { verified: true, at: await verifiedSince(git, tip, sig, base) };
}

/**
 * As own_re: matches the subject of the commits zforge makes for this change. Another open change merged into the branch
 * brings its own such commits, which are not on the default branch: its records must never count for this one.
 */
export const ownSubject = (changeId: string): string =>
  `^zforge: ([a-z][a-z ]* for |update zforge/)${reEscape(changeId)}( |$)`;

/**
 * As path_time: the newest committer date (ISO, seconds, Z) among the commits on tip that touched
 * zforge-evidence/<id>/<file> or that name the file in a Zforge-Evidence-Changed trailer; null when none. The workflow
 * always passes `--not BASE_SHA` (M1: only this change's own commits), and localStage passes `notBase`.
 */
export async function pathTime(git: Git, tip: string, changeId: string, file: 'spec.md' | 'plan.md' | 'ticket.md', notBase?: string): Promise<string | null> {
  // notBase: only this change's own commits (path_time ticket.md --not "$BASE_SHA").
  const range = notBase === undefined ? [tip] : [tip, '--not', notBase];
  const touched = await git(['log', '--format=%ct', ...range, '--', `zforge-evidence/${changeId}/${file}`]);
  const named = await git(['log', '-E', '--all-match', '--format=%ct', `--grep=^Zforge-Evidence-Changed:.* ${file}( |$)`, `--grep=${ownSubject(changeId)}`, ...range]);
  const times = `${touched}\n${named}`.split('\n').filter((l) => l.trim() !== '').map(Number);
  return times.length > 0 ? isoSeconds(Math.max(...times)) : null;
}

/**
 * The unbroken run of one file text back from the newest entry `pushes[0]` of GitHub's activity log (its `after` must
 * hold that text), at most `cap` entries: each entry follows on the one before and the times do not rise. `same` says
 * whether the file has the text at a commit. `at` is the time (ms) of the oldest entry of the run, by which the text was
 * certainly on GitHub; `started`: the entry found the text missing or different before it. Undefined when pushes[0] has
 * no readable time.
 */
export async function runStart(pushes: readonly BranchPush[], cap: number, same: (commit: string) => Promise<boolean>):
  Promise<{ at: number; started: boolean; error?: Error } | undefined> {
  let at: number | undefined;
  for (let i = 0; i < Math.min(pushes.length, cap); i++) {
    const p = pushes[i]!;
    const t = Date.parse(p.at);
    // Newest first, each push following on the one before.
    if (!(t <= (at ?? Infinity)) || (i > 0 && p.after !== pushes[i - 1]!.before)) break;
    at = t;
    try {
      if (/^0{40}$/.test(p.before) || !(await same(p.before))) return { at, started: true };
    } catch (e) {
      return { at, started: false, error: e as Error };
    }
  }
  return at === undefined ? undefined : { at, started: false };
}

/** More entries of the log than this are not looked through. */
const ARRIVAL_PUSHES = 1000;
const DOC_FILES = ['ticket.md', 'spec.md', 'plan.md'] as const;
type DocFile = (typeof DOC_FILES)[number];
type ActivityClient = {
  branchActivity(branch: string): Promise<BranchPush[]>;
  /** The blob of a file at a commit, as GitHub has it; '' when it is not there, rejects when it cannot say. */
  fileSha(path: string, ref: string): Promise<string>;
};
type Times = Record<DocFile, string | null>;

/**
 * The times of each document of `tip`. `written` is path_time: commit dates, which a pusher writes, so it approves
 * nothing; it says which comments are newer than the document, and marks the ready comment (both need a time that does
 * not move). `at` is what an approval must be later than: the later of `written` and the time the present text reached
 * GitHub (the activity log of zforge/<id>, see runStart; a run that cannot be followed back gives a later time, never an
 * earlier one). A commit of the log that is not in this repository (a rewind dropped it) is read from GitHub. The log
 * may lag: its newest entry dates a document when it is `tip`, or a commit behind it that has the text, as every commit
 * from it to `tip` does; after the retries a document changed since then (all of them when the log has no entry yet)
 * is dated now, when it was certainly on GitHub. When the log has `tip` and pushes after it (made since the fetch), the
 * newest entry with `tip` is used as the newest one, if every later push leaves the three documents as `tip` has them.
 * Every document that `tip` has gets an `at`. Throws when the log cannot be read, when a later push changed a document or
 * cannot be followed, or when the log does not have `tip` and its newest entry is not behind `tip`.
 */
export async function docTimes(o: { git: Git; gh: ActivityClient; tip: string; base: string; changeId: string; sleep?: (ms: number) => Promise<void> }):
  Promise<{ at: Times; written: Times }> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const read = new Map<string, Promise<string>>();
  const blobAt = (file: DocFile, commit: string): Promise<string> => {
    const key = `${file} ${commit}`;
    const path = `zforge-evidence/${o.changeId}/${file}`;
    if (!read.has(key)) {
      read.set(key, o.git(['cat-file', '-e', `${commit}^{commit}`]).then(
        async () => (await o.git(['ls-tree', commit, '--', path])).split('\t')[0]!.split(' ')[2] ?? '',
        () => readAgain(sleep, () => o.gh.fileSha(path, commit), () => false),
      ));
    }
    return read.get(key)!;
  };
  const written = {} as Times;
  const present: [DocFile, string][] = [];
  for (const f of DOC_FILES) {
    written[f] = await pathTime(o.git, o.tip, o.changeId, f, o.base);
    const blob = await blobAt(f, o.tip);
    if (blob !== '') present.push([f, blob]);
  }
  const at: Times = { ...written };
  if (present.length === 0) return { at, written };
  /** `after` and every commit from it to the tip; null when it is not behind the tip. */
  const since = async (after: string): Promise<string[] | null> => {
    try {
      await o.git(['merge-base', '--is-ancestor', after, o.tip]);
      return [after, ...(await o.git(['rev-list', '--ancestry-path', `${after}..${o.tip}`])).split('\n').filter(Boolean)];
    } catch {
      return null;
    }
  };
  /** The blobs of all three documents at a commit, '' for one that is not there. */
  const docsAt = async (commit: string): Promise<string> => (await Promise.all(DOC_FILES.map((f) => blobAt(f, commit)))).join();
  /**
   * Why the entries newer than pushes[k] (the tip's) stop the run; null when none does. Each follows on the one before
   * and leaves every document as the tip has it, so no approval can be for another text.
   */
  const newer = async (pushes: BranchPush[], k: number): Promise<string | null> => {
    for (let i = k - 1; i >= 0; i--) {
      if (pushes[i]!.before !== pushes[i + 1]!.after) return `the activity log of zforge/${o.changeId} has a gap after this run's commit`;
      const same = await docsAt(pushes[i]!.after).then(async (d) => d === await docsAt(o.tip), () => false);
      if (!same) return `a later push of zforge/${o.changeId} changed a document, or its documents cannot be read`;
    }
    return null;
  };
  const log = await readAgain(sleep, async () => {
    const pushes = await o.gh.branchActivity(`zforge/${o.changeId}`);
    // Pushes since the fetch: walk from the newest entry of the tip. A stop is read again, as the log may not show
    // the way back to the tip yet.
    const k = pushes.findIndex((p) => p.after === o.tip);
    if (k >= 0) return { pushes: pushes.slice(k), commits: [] as string[], late: new Set<DocFile>(), stop: await newer(pushes, k) };
    // No entry: the push that made the branch is not listed yet.
    const commits = pushes[0] === undefined ? [] : await since(pushes[0].after);
    /** The documents that are not the same from the newest entry to the tip: the log does not show their text yet. */
    const late = new Set<DocFile>();
    if (pushes[0] === undefined) for (const [f] of present) late.add(f);
    for (const c of commits ?? []) for (const [f, blob] of present) if ((await blobAt(f, c)) !== blob) late.add(f);
    return { pushes, commits, late, stop: null };
  }, (l) => l.stop !== null || l.commits === null || l.late.size > 0).catch((e: unknown) => {
    throw new Error(`when the documents reached GitHub could not be read from the activity log of zforge/${o.changeId}: ${(e as Error).message.split('\n', 1)[0]}`);
  });
  if (log.stop !== null) throw new Error(log.stop);
  if (log.commits === null) throw new Error(`the activity log of zforge/${o.changeId} does not show its present documents yet`);
  for (const [f, blob] of present) {
    // A text the log does not show yet was fetched before now.
    const run = log.late.has(f) ? { at: Date.now() } : await runStart(log.pushes, ARRIVAL_PUSHES, async (c) => (await blobAt(f, c)) === blob);
    if (run === undefined) throw new Error(`the activity log of zforge/${o.changeId} gives no time for its newest entry`);
    const arrived = isoSeconds(Math.floor(run.at / 1000));
    if (at[f] === null || arrived > at[f]!) at[f] = arrived;
  }
  return { at, written };
}

/**
 * As ticket_snap: the newest Zforge-Ticket-Sig on this change's own commits (tip --not base, and ownSubject), or null.
 */
export async function ticketSnap(git: Git, tip: string, base: string, changeId: string): Promise<string | null> {
  let body = '';
  try {
    body = await git(['log', '-E', '--all-match', '--topo-order', '-1', '--format=%B', '--grep=^Zforge-Ticket-Sig: ', `--grep=${ownSubject(changeId)}`, tip, '--not', base]);
  } catch {
    /* none */
  }
  const v = body.split('\n').map((l) => /^Zforge-Ticket-Sig: ([0-9a-f]{64})$/.exec(l)).filter((m): m is RegExpExecArray => m !== null);
  return v.length > 0 ? v[v.length - 1]![1]! : null;
}

/** What the road of a small ticket is read from on the branch (the flags that road_read gives `zforge facts`). */
export interface RoadRecords {
  /** A commit of the change ever touched its plan.md. */
  planned: boolean;
  lines: ('short' | 'full')[];
  /** With the line full: the time of the stop record before it. */
  fullStopAt?: string | undefined;
  /** The time of the record of the stop for the present code. */
  stopAt?: string | undefined;
  /** The diff of a change that was built short; null for any other. */
  diff: string | null;
}

/**
 * The size is that of the commits: no setting and no attribute file of this computer may change the count. So it is
 * measured in a new bare repository that only borrows the objects, as the workflow measures in one.
 */
async function roadDiff(git: Git, from: string, to: string): Promise<string> {
  const common = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
  const bare = mkdtempSync(join(tmpdir(), 'zforge-road-'));
  try {
    // A clone without all files fetches the missing ones here: the new repository cannot.
    await git(['--no-replace-objects', 'diff', '--numstat', '--no-renames', '--no-ext-diff', '--no-textconv', '-O/dev/null', from, to]);
    await git(['init', '-q', '--bare', '--template=', bare]);
    mkdirSync(join(bare, 'objects', 'info'), { recursive: true });
    writeFileSync(join(bare, 'objects', 'info', 'alternates'), `${join(common, 'objects')}\n`);
    // Also not the attributes file that git's installation has for the whole system.
    const diff = await git([`--git-dir=${bare}`, '-c', 'core.attributesFile=/dev/null', '-c', 'core.bigFileThreshold=512m', ...ROAD_DIFF_ARGS, '--diff-algorithm=myers', '-O/dev/null', from, to], { GIT_ATTR_NOSYSTEM: '1' });
    return Buffer.byteLength(diff) > MAX_INPUT ? DIFF_TOO_LARGE : diff;
  } catch (e) {
    if (!/unknown option[^\n]*attr-source/.test((e as Error).message)) throw e;
    throw new Error('This change is on the short road, and zforge needs Git 2.41 or later to measure it. Update Git and run again.');
  } finally {
    rmSync(bare, { recursive: true, force: true });
  }
}

/** The merge base; in a shallow clone, where it may be missing, says how to fetch the rest. */
async function mergeBase(git: Git, a: string, b: string): Promise<string> {
  try {
    return (await git(['merge-base', a, b])).trim();
  } catch (e) {
    if ((await git(['rev-parse', '--is-shallow-repository'])).trim() !== 'true') throw e;
    throw new Error('This clone is shallow, so zforge cannot measure the change. Run git fetch --unshallow, then run again.');
  }
}

const STOPPED = '^Zforge-Road: stopped [0-9a-f]{64}$';

/**
 * As the workflow's road_read, for a laptop run and the merge line. `base` is the default branch as it is now: the
 * change is measured against it as it was merged into the branch. A read that fails rejects.
 */
export async function readRoad(git: Git, o: { tip: string; base: string; changeId: string }): Promise<RoadRecords> {
  const own = `--grep=${ownSubject(o.changeId)}`;
  const log = await git(['log', '-E', own, '--format=%B', o.tip, '--not', o.base]);
  const newest = async (from: string, line: string, format: string): Promise<string> =>
    (await git(['log', '-E', '--all-match', '--topo-order', '-1', `--format=${format}`, own, `--grep=${line}`, from, '--not', o.base])).trim();
  const planned = (await git(['log', '--full-history', '-1', '--format=%H', o.tip, '--not', o.base, '--', `zforge-evidence/${o.changeId}/plan.md`])).trim() !== '';
  const out: RoadRecords = { planned, lines: [], diff: null };
  if (/^Zforge-Road: full$/m.test(log)) {
    out.lines.push('full');
    out.fullStopAt = (await newest(await newest(o.tip, '^Zforge-Road: full$', '%H'), STOPPED, '%cI')) || undefined;
  }
  if (/^Zforge-Road: short$/m.test(log)) {
    out.lines.push('short');
    out.diff = await roadDiff(git, await mergeBase(git, o.base, o.tip), o.tip);
  }
  const stop = await newest(o.tip, STOPPED, '%H');
  if (stop === '') return out;
  // The stop counts only for the code it was said of, and only while no other code stood on the branch since.
  let code: string;
  try {
    code = await codeSig(git, o.tip, o.changeId);
  } catch (e) {
    if (e instanceof UndecodablePaths) return out;
    throw e;
  }
  if (!(await git(['log', '-1', '--format=%B', stop])).split('\n').includes(`Zforge-Road: stopped ${code}`)) return out;
  for (const c of (await git(['rev-list', '--first-parent', `${stop}..${o.tip}`])).split('\n').filter(Boolean)) {
    if ((await codeSig(git, c, o.changeId)) !== code) return out;
  }
  out.stopAt = (await git(['log', '-1', '--format=%cI', stop])).trim() || undefined;
  return out;
}

/** meta.json's tier, or low when it is missing or unreadable (as meta_tier: only ever a floor). */
export function metaTier(read: () => string): Tier {
  try {
    const t = (JSON.parse(read()) as { tier?: unknown } | null)?.tier;
    if (t === 'low' || t === 'medium' || t === 'high') return t;
  } catch {
    /* low */
  }
  return 'low';
}

/**
 * As effective_tier (`classify --pr --issue --floor <meta tier>`): the PR's changed paths, its current and ever-added
 * labels, and the issue's labels. Without a PR the branch's own changed paths (base...tip) stand in for the PR diff
 * (the workflow has no paths then; the diff only ever raises the tier over the no-paths result). Does not rewrite
 * meta.json.
 */
export async function effectiveTier(o: {
  git: Git; gh: Pick<GithubClient, 'changedPaths' | 'labels' | 'labelEvents' | 'issueLabels'>; tip: string; base: string; changeId: string; pr: number | null; config: ZforgeConfig;
  /** meta.json's tier: only ever a floor. */
  meta: Tier;
}): Promise<Tier> {
  let changedPaths: string[] | null = [];
  let labels: string[] = [];
  if (o.pr !== null) {
    changedPaths = await o.gh.changedPaths(o.pr);
    const added = (await o.gh.labelEvents(o.pr)).filter((e) => e.action === 'labeled').map((e) => e.label);
    labels = [...new Set([...(await o.gh.labels(o.pr)), ...added])];
  }
  const issueNo = issueNumberOf(o.changeId);
  if (issueNo !== null) labels = [...new Set([...labels, ...(await o.gh.issueLabels(issueNo))])];
  let tier = classifyRisk(o.config, { changedPaths, labels });
  if (o.pr === null) {
    // The workflow's classify has no paths here; the diff paths may only raise that (a low rule must not lower it).
    const diff = (await o.git(['diff', '--name-only', '-z', '--no-renames', `${o.base}...${o.tip}`])).split('\0').filter(Boolean);
    tier = raiseOnly(tier, classifyRisk(o.config, { changedPaths: diff, labels }));
  }
  return raiseOnly(tier, o.meta);
}

/** As review_commits: the PR review commits that are readable here and whose CODE SIG equals the tip's. */
export async function reviewCommits(git: Git, reviews: Review[], tipSig: string | null, changeId: string): Promise<Set<string>> {
  const out = new Set<string>();
  if (tipSig === null) return out;
  const ids = new Set(reviews.map((r) => r.commitId).filter((c): c is string => typeof c === 'string' && /^[0-9a-f]{40}$/.test(c)));
  for (const c of ids) {
    try {
      if ((await codeSig(git, c, changeId)) === tipSig) out.add(c);
    } catch {
      /* unreadable commit: does not count */
    }
  }
  return out;
}

const MAX_SPEC_PLAN = 5242880;

/** As spec_plan_ok: spec.md / plan.md on tip, when present, are regular files (100644/100755 blobs) of at most 5 MiB. */
async function specPlanOk(git: Git, tip: string, changeId: string): Promise<void> {
  for (const n of ['spec.md', 'plan.md']) {
    const meta = (await git(['ls-tree', tip, '--', `zforge-evidence/${changeId}/${n}`])).trim();
    if (meta === '') continue;
    const [mode, type, blob] = meta.split('\t')[0]!.split(' ');
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) throw new Error(`${n} on ${tip} is not a regular file`);
    if (Number((await git(['cat-file', '-s', blob!])).trim()) > MAX_SPEC_PLAN) throw new Error(`${n} on ${tip} is larger than 5 MiB`);
  }
}

/** The evidence is read from the work tree but its times from commits: the work tree must be tip, unmodified. */
async function atTip(git: Git, tip: string, changeId: string): Promise<void> {
  const head = (await git(['rev-parse', 'HEAD'])).trim();
  const want = (await git(['rev-parse', `${tip}^{commit}`])).trim();
  if (head !== want) throw new Error(`the work tree is not at ${tip} (HEAD is ${head})`);
  if ((await git(['status', '--porcelain', '--', `zforge-evidence/${changeId}`])).trim() !== '') {
    throw new Error(`zforge-evidence/${changeId} has uncommitted changes`);
  }
}

/**
 * The stage CI would run next for this change at `tip`: the effective tier, the trusted facts (as compute_facts, with
 * the code verification, spec/plan and verification times from git) and the authorised gate approvals of the PR
 * (none without a PR), fed to nextStage. `evidenceDir` is the zforge-evidence folder of the work tree `git` runs in,
 * which must be checked out at `tip` with no uncommitted evidence changes (throws otherwise, and when spec.md or
 * plan.md on tip is not a regular file of at most 5 MiB, as the workflow stops).
 */
export async function localStage(o: {
  git: Git;
  gh: GithubClient & ActivityClient & NonNullable<RoadInput['gh']>;
  tip: string;
  base: string;
  changeId: string;
  pr: number | null;
  config: ZforgeConfig;
  evidenceDir: string;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ stage: Stage; tier: Tier; facts: RunFacts; road: RoadRecords }> {
  const folder: EvidenceFolder = { root: join(o.evidenceDir, o.changeId), changeId: o.changeId };
  await atTip(o.git, o.tip, o.changeId);
  await specPlanOk(o.git, o.tip, o.changeId);
  const tier = await effectiveTier({ ...o, meta: metaTier(() => readFileSync(join(folder.root, 'meta.json'), 'utf8')) });
  const code = await verifiedAt(o.git, o.tip, o.changeId, o.base);
  // As the workflow's facts --code: an AI review record counts only for the tip's code (null: never reviewed).
  const tipSig = await codeSig(o.git, o.tip, o.changeId).catch((e: unknown) => {
    if (e instanceof UndecodablePaths) return null;
    throw e;
  });
  // As evidence_times. Without a pull request there is no approval to date, so GitHub's log is not read.
  let times: { at: Times; written: Times };
  if (o.pr !== null) times = await docTimes(o);
  else {
    const written = {} as Times;
    for (const f of DOC_FILES) written[f] = await pathTime(o.git, o.tip, o.changeId, f, o.base);
    times = { at: written, written };
  }
  const road = await readRoad(o.git, o);
  // The ticket's label can change the road only where the road is open or the change was built short; elsewhere CI
  // alone words a comment from it, so a failed read must not stop this run.
  const labelMatters = o.config.smallTickets.enabled && o.config.aiReview.enabled
    && (road.lines.includes('short') || (!road.planned && !existsSync(join(folder.root, 'plan.md'))));
  const issue = labelMatters ? issueNumberOf(o.changeId) ?? undefined : undefined;
  // The key scan is CI's. Its record counts while it covers the tip; else CI scans first and nothing is held here.
  const record = join(folder.root, 'security-scan.json');
  const scanned = existsSync(record) && await scanCovered(scanRecord(record), {
    gitDir: resolve(dirname(o.evidenceDir), (await o.git(['rev-parse', '--git-common-dir'])).trim()), tip: (await o.git(['rev-parse', `${o.tip}^{commit}`])).trim(), change: o.changeId,
  });
  const facts = await deriveFacts({
    // CI runs the lint and type checks, never this computer: its record counts for the code it names. Else the change waits.
    checks: { record: join(folder.root, 'checks.json'), code: tipSig ?? '' },
    ...(scanned ? { scan: { record, covered: true, presentOnly: true } } : {}),
    road: {
      lines: road.lines, stopAt: road.stopAt, fullStopAt: road.fullStopAt, planned: road.planned, diff: road.diff,
      // Without a pull request nothing is approved yet, so no label can change the next step.
      ...(o.pr === null ? {} : { gh: o.gh, pr: o.pr, issue }),
    },
    ticketChangedAt: times.at['ticket.md'] ?? undefined,
    folder,
    tier,
    config: o.config,
    codeVerified: code.verified,
    specUpdatedAt: times.at['spec.md'] ?? undefined,
    planUpdatedAt: times.at['plan.md'] ?? undefined,
    specWrittenAt: times.written['spec.md'] ?? undefined,
    planWrittenAt: times.written['plan.md'] ?? undefined,
    codeVerifiedAt: code.at ?? undefined,
    code: tipSig ?? undefined,
    branch: {
      git: async (args) => o.git(args).then((stdout) => ({ code: 0, stdout }), () => ({ code: 1, stdout: '' })),
      tip: o.tip, sleep: o.sleep,
    },
    review: o.pr === null ? undefined : await (async () => {
      const reviews = await o.gh.reviews(o.pr!);
      return { gh: o.gh, pr: o.pr!, reviews, currentCommits: await reviewCommits(o.git, reviews, tipSig, o.changeId) };
    })(),
  });
  // A local run never gates on the client's CI (no ci input here would read as unknown, so always await-ci): CI does.
  delete facts.ci;
  const approvals = o.pr === null ? [] : await authorisedApprovals(approvalsFromEvents(await o.gh.labelEvents(o.pr)), (l) => o.gh.permission(l), [], specPlanApprovers(o.config));
  const stage = nextStage(requiredGates(o.config, tier), approvals, [WORKFLOW_BOT], facts, tier, o.config.deploy.approval);
  return { stage, tier, facts, road };
}

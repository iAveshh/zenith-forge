/**
 * `zforge settle --change <id> --job run|deploy --repo o/r --run <run id> --attempt <n> --git-dir <repo> --tip <sha>
 * --base <sha>` (W128): after a job that did not end with success, what was pushed during it does not count as verified
 * or reviewed. Makes one commit on top of `tip` in <repo> and prints it, or prints nothing when nothing has to change;
 * the workflow pushes it. The old tip is what GitHub's activity log of zforge/<id> held when the job began (the job's
 * `started_at`: neither can be written by an agent). The `Zforge-Verified-Code` trailer stays only when the old tip
 * already held it for the present code, the trusted records go back to those of the old tip, and spec.md, plan.md and
 * ticket.md stay, named in Zforge-Evidence-Changed when they differ. In doubt (no old tip): not verified, not reviewed,
 * every text named; so too when a settle commit pushed since the job
 * began is off the branch again. A run job's deploy.json goes back too. env: GH_TOKEN.
 * `zforge settle --held <file> --was <file> --left <file>` is the run job's side of the race: see src/review/settled.ts.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { BOT_EMAIL, BOT_NAME } from '../bot.js';
import { CHECKS_FIX_ROUNDS, CHECKS_RECORD_MAX, CHECKS_RESTARTS, checksText, parseChecksRecord, type ChecksRecord } from '../checks/record.js';
import { GhCliClient, type CommandRunner } from '../github/client.js';
import { readAgain } from '../line/step.js';
import { codeSig, verifiedTrailer, type Git } from '../local/trusted-facts.js';
import { heldAfterSettle } from '../review/settled.js';
import { parseScanRecord, recordText, SCAN_FIX_ROUNDS, SCAN_RECORD_MAX, type ScanRecord } from '../scan/record.js';
import { parseChangeId, required, UsageError } from './context.js';
import { spawnRunner } from './runner.js';
import { gitDirRunner } from './stamp.js';

const TEXTS = ['spec.md', 'plan.md', 'ticket.md'];
/**
 * The trusted records that go back. ai-review-posted.json too: it says which posts are zforge's, so a forged one could
 * make an agent's own post count (a question a person then answers). Taken back, a post of the dead job is made again.
 * checkpoints.json keeps every STOP. cost.json stays: that money was spent.
 * security-scan.json keeps the higher count of fix rounds, checks.json that of fix rounds and of restarts.
 */
const RECORDS = ['ai-review.json', 'ai-review-replies.json', 'ai-review-decisions.json', 'ai-review-posted.json', 'baseline.json', 'network.json', 'security-scan.json', 'checks.json', 'checkpoints.json'];
const CHECKPOINTS = 'checkpoints.json';
const SCAN = 'security-scan.json';
const CHECKS = 'checks.json';
/** As the run job's persist: a larger evidence file is not saved, so none is read. */
const READ_MAX = 5 * 1024 * 1024;
const SHA = /^[0-9a-f]{40}$/;
/** More versions of a record than this are not read one by one. */
const VERSIONS_MAX = 500;
/** How many commits off the branch are looked up for a dropped settle commit. */
const DROPPED_LOOKUPS = 30;

interface Job { name?: unknown; started_at?: unknown; runner_id?: unknown; steps?: unknown; conclusion?: unknown }

export async function settleCmd(argv: string[], run: CommandRunner = spawnRunner, _env: NodeJS.ProcessEnv = process.env,
  sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))): Promise<number> {
  const { values } = parseArgs({ args: argv, options: {
    change: { type: 'string' }, job: { type: 'string' }, repo: { type: 'string' }, run: { type: 'string' }, attempt: { type: 'string' },
    'git-dir': { type: 'string' }, tip: { type: 'string' }, base: { type: 'string' }, held: { type: 'string' }, was: { type: 'string' }, left: { type: 'string' },
  } });
  if (values.held !== undefined) return heldCmd(values.held, required(values, 'was'), required(values, 'left'));
  const id = parseChangeId(required(values, 'change'));
  const [job, repo, runId, attempt, dir, tip, base] = ['job', 'repo', 'run', 'attempt', 'git-dir', 'tip', 'base'].map((n) => required(values, n)) as [string, string, string, string, string, string, string];
  if (job !== 'run' && job !== 'deploy') throw new UsageError('--job must be run or deploy');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !/^[0-9]+$/.test(runId) || !/^[0-9]+$/.test(attempt)) throw new UsageError('--repo must be owner/name, --run and --attempt numbers');
  if (!SHA.test(tip) || !SHA.test(base)) throw new UsageError('--tip and --base must be commit shas');
  const warn = (why: string): void => void process.stderr.write(`::warning::${why}\n`);
  const git = gitDirRunner(run, dir);
  const out = async (args: string[], set: string[] = []): Promise<string> => {
    const r = await git(args, set);
    if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed`);
    return r.stdout;
  };
  const read: Git = (args) => out(args);

  /** When the job began, in whole seconds; 'never' when no runner took it (no agent ran); undefined: not known. */
  const jobStart = async (): Promise<number | 'never' | undefined> => {
    try {
      const r = await run('gh', ['api', `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`]);
      if (r.exitCode !== 0) throw new Error('gh api failed');
      const found = (JSON.parse(r.stdout) as { jobs: Job[] }).jobs.find((j) => j.name === job);
      if (found === undefined) return undefined;
      // No runner took it. Cancelled while it waited (its "start" can be long before the runs ahead of it ended): no
      // agent ran. Any other such job may have run: doubt.
      if (!found.runner_id && (!Array.isArray(found.steps) || found.steps.length === 0)) return found.conclusion === 'cancelled' ? 'never' : undefined;
      const at = typeof found.started_at === 'string' ? Date.parse(found.started_at) : NaN;
      return Number.isNaN(at) ? undefined : Math.floor(at / 1000);
    } catch (e) {
      warn(`the jobs of this run could not be read: ${(e as Error).message.split('\n', 1)[0]}`);
      return undefined;
    }
  };
  const start = await jobStart();
  if (start === 'never') return 0;

  const inTip = async (commit: string): Promise<boolean> => (await git(['merge-base', '--is-ancestor', commit, tip])).exitCode === 0;

  /**
   * Whether a settle commit was pushed since the job began and is off the branch again (a rewind to what the job began
   * on, or a force push): the job may have started on a dead job's records, and nothing on the branch says so. The
   * pushes' commits that the tip does not hold are looked up, newest first; one that cannot be read, or more than
   * DROPPED_LOOKUPS of them, is doubt. A run whose agent pushes were rewound costs one lookup for each such push.
   */
  const droppedSettle = async (since: string[]): Promise<boolean> => {
    let lookups = 0;
    for (const sha of new Set(since)) {
      // A branch that was deleted.
      if (/^0{40}$/.test(sha)) continue;
      if (!SHA.test(sha)) return true;
      if (await inTip(sha)) continue;
      if (++lookups > DROPPED_LOOKUPS) return true;
      const r = await run('gh', ['api', `repos/${repo}/git/commits/${sha}`]);
      if (r.exitCode !== 0) return true;
      const message = (JSON.parse(r.stdout) as { message?: unknown }).message;
      if (typeof message !== 'string' || message.split('\n', 1)[0] === `zforge: settle for ${id}`) return true;
    }
    return false;
  };

  /** The branch's tip when the job began; null when it cannot be told. */
  const tipAt = async (seconds: number): Promise<string | null> => {
    try {
      const gh = new GhCliClient(run, repo);
      // The log can lag behind a push: read it again while its newest entry is not the tip. One page only: an agent can
      // push without end, and an old tip that is further back than that is not known.
      const pushes = await readAgain(sleep, () => gh.branchActivity(`zforge/${id}`, true), (p) => p[0]?.after !== tip);
      // Newest first. Whole seconds: an entry in the job's first second counts as made during it.
      const first = pushes.findIndex((p) => Math.floor(Date.parse(p.at) / 1000) < seconds);
      const after = pushes[first]?.after;
      if (after === undefined || !SHA.test(after) || !(await inTip(after))) return null;
      return (await droppedSettle(pushes.slice(0, first).map((p) => p.after))) ? null : after;
    } catch (e) {
      warn(`the activity log of zforge/${id} could not be read: ${(e as Error).message.split('\n', 1)[0]}`);
      return null;
    }
  };
  const old = start === undefined ? null : await tipAt(start);
  if (old === tip) return 0;
  if (old === null) warn(`what zforge/${id} held when the ${job} job began is not known: nothing of it counts as verified or reviewed`);
  // A settle commit since the job began: the job started on records that a dead job had written, so those do not count
  // either. (An agent can write such a subject: it only loses trust by that.)
  const settled = old !== null && (await out(['log', '-1', '--format=%H', `--grep=^zforge: settle for ${id.replace(/\./g, '\\.')}$`, `${old}..${tip}`])).trim() !== '';
  const trusted = settled ? null : old;

  const path = (file: string): string => `zforge-evidence/${id}/${file}`;
  /** The `ls-tree` line of a file at a commit; '' when it is not there. */
  const entry = (commit: string, file: string): Promise<string> => out(['ls-tree', commit, '--', path(file)]);
  const blob = (line: string): { mode: string; sha: string } | undefined => {
    const m = /^(100644|100755) blob ([0-9a-f]{40})\t/.exec(line);
    return m === null ? undefined : { mode: m[1]!, sha: m[2]! };
  };
  /** The checkpoint records of a commit; none when there is no readable list. */
  const checkpoints = async (commit: string | null): Promise<Record<string, unknown>[]> => {
    const b = commit === null ? undefined : blob(await entry(commit, CHECKPOINTS));
    if (b === undefined || Number(await out(['cat-file', '-s', b.sha])) > READ_MAX) return [];
    try {
      const list = JSON.parse(await out(['cat-file', 'blob', b.sha])) as unknown;
      return Array.isArray(list) ? list.filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object') : [];
    } catch {
      return [];
    }
  };

  /** A key scan record; null when the blob is none that can be read. */
  const scanBlob = async (sha: string): Promise<ScanRecord | null> =>
    Number(await out(['cat-file', '-s', sha])) > SCAN_RECORD_MAX ? null : parseScanRecord(await out(['cat-file', 'blob', sha]));
  const scanRecord = async (commit: string): Promise<ScanRecord | null> => {
    const b = blob(await entry(commit, SCAN));
    return b === undefined ? null : scanBlob(b.sha);
  };
  /**
   * The blobs of every version of a record since the old tip (all of the change when that is not known): a later commit
   * of the agent cannot take a count back. null: too many to read.
   */
  const versionsSince = async (file: string): Promise<string[] | null> => {
    const raw = await out(['log', '--full-history', '-m', '--format=', '--raw', '--no-abbrev', '--no-renames', `${old ?? base}..${tip}`, '--', path(file)]);
    // ":<mode> <mode> <blob> <blob> <status>\t<path>"
    const blobs = [...new Set(raw.split('\n').flatMap((l) => (/^:\d+ 100(?:644|755) [0-9a-f]{40} ([0-9a-f]{40}) /.exec(l)?.slice(1) ?? [])))];
    return blobs.length > VERSIONS_MAX ? null : blobs;
  };
  /** The highest count of fix rounds of any version. Too many versions to read: all rounds are spent. */
  const roundsSince = async (): Promise<number> => {
    const blobs = await versionsSince(SCAN);
    let most = (await scanRecord(tip))?.fixRounds ?? 0;
    if (blobs === null) return Math.max(most, SCAN_FIX_ROUNDS);
    for (const b of blobs) most = Math.max(most, (await scanBlob(b))?.fixRounds ?? 0);
    return most;
  };
  /**
   * The record to put back when the dead job spent fix rounds: what was there before with the higher count, or, with
   * none before, an empty one that no tip is covered by, so the change is scanned again. null: as the others.
   */
  const scanWithRounds = async (before: { sha: string } | undefined): Promise<ScanRecord | null> => {
    const rounds = await roundsSince();
    if (rounds === 0) return null;
    const from = (await scanRecord(tip))?.base ?? base;
    if (before === undefined) return { version: 1, scannedTip: from, base: from, commits: 0, failed: 'not finished', fixRounds: rounds, keys: [], readTo: 0 };
    const was = await scanBlob(before.sha);
    return was === null || was.fixRounds >= rounds ? null : { ...was, fixRounds: rounds };
  };

  const checksBlob = async (sha: string): Promise<ChecksRecord | null> =>
    Number(await out(['cat-file', '-s', sha])) > CHECKS_RECORD_MAX ? null : parseChecksRecord(await out(['cat-file', 'blob', sha]));
  /**
   * As scanWithRounds, for the fix rounds and the restarts of the checks. With no record before: one that is for no code,
   * so the checks run again.
   */
  const checksWithCounts = async (before: { sha: string } | undefined): Promise<ChecksRecord | null> => {
    const at = blob(await entry(tip, CHECKS));
    const last = at === undefined ? null : await checksBlob(at.sha);
    const versions = await versionsSince(CHECKS);
    const seen = [last];
    for (const b of versions ?? []) seen.push(await checksBlob(b));
    const most = (count: 'fixRounds' | 'restarts', all: number): number => Math.max(versions === null ? all : 0, ...seen.map((r) => r?.[count] ?? 0));
    const counts = { fixRounds: most('fixRounds', CHECKS_FIX_ROUNDS), restarts: most('restarts', CHECKS_RESTARTS) };
    if (counts.fixRounds === 0 && counts.restarts === 0) return null;
    if (before === undefined) {
      return { version: 1, codeSig: '', tip, base: last?.base ?? base, ...counts, readTo: 0, parts: {}, bases: {}, switched: { comments: [], more: 0, rules: [] } };
    }
    const was = await checksBlob(before.sha);
    return was === null || (was.fixRounds >= counts.fixRounds && was.restarts >= counts.restarts)
      ? null
      : { ...was, fixRounds: Math.max(was.fixRounds, counts.fixRounds), restarts: Math.max(was.restarts, counts.restarts) };
  };

  const tmp = mkdtempSync(join(tmpdir(), 'zforge-settle-'));
  try {
    // --force-remove asks for a work tree, also in a bare repository; no file of it is read or written.
    const index = [`GIT_INDEX_FILE=${join(tmp, 'index')}`, `GIT_WORK_TREE=${tmp}`];
    await out(['read-tree', tip], index);
    let empty: string | undefined;
    // A run job writes no deploy.json (only the deploy job's trusted step does), so what it pushed goes; the deploy job's
    // own stays. In doubt it is removed too: a true record lost means a deploy is asked for again, behind its approval,
    // and a forged one kept would mean no deploy at all.
    for (const file of job === 'run' ? [...RECORDS, 'deploy.json'] : RECORDS) {
      let want = trusted === null ? undefined : blob(await entry(trusted, file));
      if (file === CHECKPOINTS) {
        // A STOP only holds work back: one that the dead job's reviewer gave stays. A person's `/dismiss stop` is read
        // from the pull request again.
        const plain = (r: Record<string, unknown>): string => JSON.stringify({ ...r, overruled: undefined });
        const list = await checkpoints(trusted);
        const have = new Set(list.map(plain));
        const stops = [...(trusted === old ? [] : await checkpoints(old)), ...(await checkpoints(tip))]
          .filter((r) => r['verdict'] === 'stop')
          .map((r) => JSON.parse(plain(r)) as Record<string, unknown>)
          .filter((r) => !have.has(plain(r)) && (have.add(plain(r)), true));
        if (stops.length > 0) {
          writeFileSync(join(tmp, file), JSON.stringify([...list, ...stops], null, 2));
          want = { mode: '100644', sha: (await out(['hash-object', '-w', '--no-filters', join(tmp, file)])).trim() };
        }
      }
      if (file === SCAN || file === CHECKS) {
        let text: string | undefined;
        if (file === SCAN) {
          const record = await scanWithRounds(want);
          if (record !== null) text = recordText(record);
        } else {
          const record = await checksWithCounts(want);
          if (record !== null) text = checksText(record);
        }
        if (text !== undefined) {
          writeFileSync(join(tmp, file), text);
          want = { mode: '100644', sha: (await out(['hash-object', '-w', '--no-filters', join(tmp, file)])).trim() };
        }
      }
      // Whatever stands there now (a file, a link or a folder) goes, in as many git calls however much is below it: a
      // file put in a folder's place replaces the whole folder in the index.
      const there = await entry(tip, file);
      if (there.startsWith('040000 ')) {
        if (empty === undefined) {
          writeFileSync(join(tmp, 'empty'), '');
          empty = (await out(['hash-object', '-w', '--no-filters', join(tmp, 'empty')])).trim();
        }
        await out(['update-index', '--add', '--replace', '--cacheinfo', `100644,${empty},${path(file)}`], index);
      }
      if (there !== '') await out(['update-index', '--force-remove', '--', path(file)], index);
      if (want !== undefined) await out(['update-index', '--add', '--replace', '--cacheinfo', `${want.mode},${want.sha},${path(file)}`], index);
    }
    const tree = (await out(['write-tree'], index)).trim();

    let code = 'none';
    if (trusted !== null) {
      try {
        const sig = await codeSig(read, tip, id);
        if ((await verifiedTrailer(read, trusted, base)) === sig) code = sig;
      } catch (e) {
        warn(`the code signature could not be computed: ${(e as Error).message.split('\n', 1)[0]}`);
      }
    }
    const changed: string[] = [];
    for (const file of TEXTS) {
      if (old === null || (await entry(old, file)) !== (await entry(tip, file))) changed.push(file);
    }
    const same = tree === (await out(['rev-parse', `${tip}^{tree}`])).trim();
    if (same && changed.length === 0 && (await verifiedTrailer(read, tip, base)) === code) return 0;

    const who = ['AUTHOR', 'COMMITTER'].flatMap((w) => [`GIT_${w}_NAME=${BOT_NAME}`, `GIT_${w}_EMAIL=${BOT_EMAIL}`]);
    const lines = [...(changed.length > 0 ? [`Zforge-Evidence-Changed: ${changed.join(' ')}`] : []), `Zforge-Verified-Code: ${code}`];
    const commit = (await out(['commit-tree', tree, '-p', tip, '-m', `zforge: settle for ${id}`, '-m', lines.join('\n')], who)).trim();
    if (!SHA.test(commit)) throw new Error('the settle commit could not be made');
    process.stdout.write(`${commit}\n`);
    return 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** \`--held <file> --was <file> --left <file>\` (no file at --left: settle left none): see src/review/settled.ts. */
function heldCmd(held: string, was: string, left: string): number {
  const text = (f: string): string => readFileSync(f, 'utf8');
  const next = heldAfterSettle(held, text(held), text(was), existsSync(left) ? text(left) : null);
  if (next === null) rmSync(held, { force: true });
  else if (next !== text(held)) writeFileSync(held, next);
  return 0;
}

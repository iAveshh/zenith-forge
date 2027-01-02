import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { addRuns, parseCost, type Billing, type CostRecord, type RunCost } from '../evidence/cost.js';
import { writeEvidence } from '../evidence/folder.js';
import { SPEND_UNREADABLE, spendText } from '../evidence/spend.js';
import { runModel } from '../review/level.js';
import { scrubSecrets } from '../evidence/scrub.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { getAdapter } from '../harness/index.js';
import { MAX_INPUT, MAX_RUN_OUTPUT, readFromFile } from './input.js';
import { lastResultLine } from '../harness/claude-code.js';
import { spawnRunner } from './runner.js';
import { raiseOnly } from '../risk/tier.js';
import { bareGit } from '../git/branch-update.js';
import { DIFF_TOO_LARGE } from '../road/road.js';
import { deriveFacts, later, type FactsInput } from '../gates/facts.js';
import { ghClient as ghClientFor } from './stage.js';
import { parseCommits } from './ci.js';
import { Blocked, COMMON_OPTS, config, folderFor, parse, parsePr, parseTier, required, requireInitialised, tierFlag, tierFromMeta, UsageError } from './context.js';

/**
 * Last-modified time of spec/plan: the last commit's committer date, or the later of that and the file mtime when
 * the tracked file has uncommitted changes; the mtime for an untracked file. Fail closed when git cannot answer.
 * Undefined when the file is absent.
 */
async function updatedAt(path: string): Promise<string | undefined> {
  if (!existsSync(path)) return undefined;
  const inside = await spawnRunner('git', ['rev-parse', '--is-inside-work-tree']);
  if (inside.exitCode !== 0 || inside.stdout.trim() !== 'true') {
    const m = 'cannot determine spec/plan timestamp: not a git work tree';
    throw new Blocked(m, [m]);
  }
  const mtime = statSync(path).mtimeMs;
  const log = await spawnRunner('git', ['log', '-1', '--format=%cI', '--', path]);
  const d = log.stdout.trim();
  const commit = log.exitCode === 0 && d !== '' ? Date.parse(d) : NaN;
  if (Number.isNaN(commit)) return new Date(mtime).toISOString();
  const dirty = await spawnRunner('git', ['status', '--porcelain', '--', path]);
  if (dirty.exitCode !== 0 || dirty.stdout.trim() !== '') {
    return commit >= mtime ? d : new Date(mtime).toISOString();
  }
  return d;
}

function isoFlag(v: Record<string, unknown>, name: string): string | undefined {
  const x = v[name];
  if (x === undefined) return undefined;
  if (typeof x !== 'string' || Number.isNaN(Date.parse(x))) throw new UsageError(`--${name} must be an ISO timestamp`);
  return new Date(Date.parse(x)).toISOString();
}

function parseIssue(x: string): number {
  if (!/^[1-9][0-9]{0,9}$/.test(x)) throw new UsageError('--issue must be an issue number');
  return Number(x);
}

/** Whether the file's last byte is NUL: a diff of ROAD_DIFF_ARGS that is not cut off. */
function endsWithNul(path: string, size: number): boolean {
  const fd = openSync(path, 'r');
  try {
    const last = Buffer.alloc(1);
    return readSync(fd, last, 0, 1, size - 1) === 1 && last[0] === 0;
  } finally {
    closeSync(fd);
  }
}

/** The diff the workflow wrote; null when it is not a readable file, or one that is too large and cut off. */
export function readDiff(path: unknown): string | null {
  if (typeof path !== 'string') return null;
  try {
    const st = statSync(path);
    if (!st.isFile()) return null;
    if (st.size <= MAX_INPUT) return readFileSync(path, 'utf8');
    return endsWithNul(path, st.size) ? DIFF_TOO_LARGE : null;
  } catch {
    return null;
  }
}

export async function factsCmd(argv: string[]): Promise<number> {
  const v = parse(argv, {
    ...COMMON_OPTS,
    tier: { type: 'string' },
    pr: { type: 'string' },
    repo: { type: 'string' },
    'spec-updated-at': { type: 'string' },
    'plan-updated-at': { type: 'string' },
    'spec-written-at': { type: 'string' },
    'plan-written-at': { type: 'string' },
    'code-verified': { type: 'string' },
    'code-verified-at': { type: 'string' },
    'review-commits': { type: 'string' },
    code: { type: 'string' },
    'ticket-changed-at': { type: 'string' },
    'ci-commits': { type: 'string' },
    'ci-rounds': { type: 'string' },
    'ci-waited': { type: 'string' },
    scan: { type: 'boolean' },
    'scan-record': { type: 'string' },
    'scan-covered': { type: 'string' },
    checks: { type: 'boolean' },
    'checks-record': { type: 'string' },
    'checks-code': { type: 'string' },
    'road-line': { type: 'string', multiple: true },
    'road-stop': { type: 'string' },
    'road-full-stop': { type: 'string' },
    'road-diff': { type: 'string' },
    'road-planned': { type: 'string' },
    issue: { type: 'string' },
    'git-dir': { type: 'string' },
    tip: { type: 'string' },
  });
  // --code (workflow, trusted): the CODE SIG of the tip; the AI review records count only when bound to it.
  const code = v['code'];
  if (code !== undefined && (typeof code !== 'string' || !/^[0-9a-f]{64}$/.test(code))) throw new UsageError('--code must be a CODE SIG (64 lowercase hex characters)');
  const codeVerified = v['code-verified'];
  if (codeVerified !== undefined && codeVerified !== 'yes' && codeVerified !== 'no') throw new UsageError('--code-verified must be yes or no');
  const folder = folderFor(v);
  // --tier is the trusted effective tier (workflow): a floor over meta.json, which the agent can write.
  const floor = typeof v['tier'] === 'string' ? parseTier(v['tier']) : undefined;
  let tier: ReturnType<typeof tierFromMeta>;
  try {
    tier = tierFromMeta(folder);
  } catch (e) {
    if (floor === undefined) throw e;
    tier = floor;
  }
  if (floor !== undefined) tier = raiseOnly(tier, floor);
  const cfg = config(v);
  const p = (n: string): string => join(folder.root, n);
  // Trusted timestamps (the workflow reads them from the persisted commits on the remote branch) win when later.
  const specUpdatedAt = later(await updatedAt(p('spec.md')), isoFlag(v, 'spec-updated-at'));
  const planUpdatedAt = later(await updatedAt(p('plan.md')), isoFlag(v, 'plan-updated-at'));
  // --spec-written-at, --plan-written-at (workflow): the commit times, where the flags above may be later ones.
  const specWrittenAt = later(await updatedAt(p('spec.md')), isoFlag(v, 'spec-written-at'));
  const planWrittenAt = later(await updatedAt(p('plan.md')), isoFlag(v, 'plan-written-at'));
  // --code-verified-at (workflow, trusted): when the current code was verified. Without it there is no
  // deployUpdatedAt, so no deploy approval counts (fail closed).
  const codeVerifiedAt = isoFlag(v, 'code-verified-at');
  let review: FactsInput['review'];
  if (typeof v['pr'] === 'string') {
    const gh = ghClientFor(v);
    // --review-commits (workflow, trusted): the review commits whose CODE SIG equals the current tip's; an approval
    // of any other commit (or one without a commit) does not count.
    // Without the flag no approval counts (fail closed).
    const rc = v['review-commits'] ?? '';
    if (typeof rc !== 'string') throw new UsageError('--review-commits must be a comma-separated list of commit SHAs');
    const list = rc.split(',').map((x) => x.trim()).filter(Boolean);
    if (list.some((x) => !/^[0-9a-f]{40}$/.test(x))) throw new UsageError('--review-commits must be a comma-separated list of 40-hex commit SHAs');
    review = { gh, pr: parsePr(v['pr']), currentCommits: new Set(list) };
  }
  // --ticket-changed-at (workflow, trusted): the live ticket differs from the snapshot at the spec; a spec approval must be later.
  const ticketChangedAt = isoFlag(v, 'ticket-changed-at');
  // --ci-commits, --ci-rounds, --ci-waited (workflow, trusted): the commits with the verified CODE SIG (newest first), the
  // fix rounds spent and whether the wait ran. Only with --pr; without them the CI fact is `unknown` (never green).
  const rounds = v['ci-rounds'];
  if (rounds !== undefined && (typeof rounds !== 'string' || !/^[0-9]{1,2}$/.test(rounds))) throw new UsageError('--ci-rounds must be a whole number from 0 to 99');
  const waited = v['ci-waited'];
  if (waited !== undefined && waited !== 'yes' && waited !== 'no') throw new UsageError('--ci-waited must be yes or no');
  const ciCommits = typeof v['ci-commits'] === 'string' ? parseCommits(v['ci-commits'], 'ci-commits') : undefined;
  if (v['ci-commits'] !== undefined && ciCommits === undefined) throw new UsageError('--ci-commits must be a comma-separated list of 40-hex commit SHAs');
  const ci: FactsInput['ci'] = review !== undefined && ciCommits !== undefined ? { gh: ghClientFor(v), commits: ciCommits, rounds: Number(rounds ?? 0), waited: waited === 'yes' } : undefined;
  // --scan (workflow, trusted): it scans for keys, with --scan-record (the record it restored) and --scan-covered (only
  // zforge's record files changed since the scanned commit). A workflow of an older zforge passes none of them.
  const covered = v['scan-covered'];
  if (covered !== undefined && covered !== 'yes' && covered !== 'no') throw new UsageError('--scan-covered must be yes or no');
  if (v['scan'] !== true && (covered !== undefined || v['scan-record'] !== undefined)) throw new UsageError('--scan-record and --scan-covered need --scan');
  const scan: FactsInput['scan'] = v['scan'] === true ? { record: typeof v['scan-record'] === 'string' ? v['scan-record'] : undefined, covered: covered === 'yes' } : undefined;
  // --checks (workflow, trusted): a lint or type command is set; --checks-record (the record it restored) and --checks-code
  // (the CODE SIG of the tip). Without --checks-code nothing counts as checked.
  const checksCode = v['checks-code'];
  if (checksCode !== undefined && (typeof checksCode !== 'string' || !/^[0-9a-f]{64}$/.test(checksCode))) throw new UsageError('--checks-code must be a CODE SIG (64 lowercase hex characters)');
  if (v['checks'] !== true && (checksCode !== undefined || v['checks-record'] !== undefined)) throw new UsageError('--checks-record and --checks-code need --checks');
  const checks: FactsInput['checks'] = v['checks'] === true ? { record: typeof v['checks-record'] === 'string' ? v['checks-record'] : undefined, code: checksCode ?? '' } : undefined;
  // --road-line, --road-stop, --road-full-stop, --road-diff, --road-planned, --issue (workflow, trusted): what the road of a small ticket is decided from.
  // Without any of them there is no `road` fact.
  let road: FactsInput['road'];
  if (['road-line', 'road-stop', 'road-full-stop', 'road-diff', 'road-planned', 'issue'].some((n) => v[n] !== undefined)) {
    const lines = (v['road-line'] ?? []) as unknown as string[];
    if (lines.some((l) => l !== 'short' && l !== 'full')) throw new UsageError('--road-line must be short or full');
    const planned = v['road-planned'];
    if (planned !== undefined && planned !== 'yes' && planned !== 'no') throw new UsageError('--road-planned must be yes or no');
    const issue = typeof v['issue'] === 'string' ? parseIssue(v['issue']) : undefined;
    const pr = review?.pr;
    road = {
      lines: lines as ('short' | 'full')[], stopAt: isoFlag(v, 'road-stop'), fullStopAt: isoFlag(v, 'road-full-stop'), planned: planned !== 'no', diff: readDiff(v['road-diff']),
      ...(pr === undefined && issue === undefined ? {} : { gh: ghClientFor(v), pr, issue }),
    };
  }
  // --git-dir, --tip (workflow, trusted): the fresh repository with the branch's history, and its tip. Without them
  // nothing a person accepted stays accepted.
  const tip = v['tip'];
  if (tip !== undefined && (typeof tip !== 'string' || !/^[0-9a-f]{40}$/.test(tip))) throw new UsageError('--tip must be a full commit id');
  const branch = typeof v['git-dir'] === 'string' && typeof tip === 'string' ? { git: bareGit(v['git-dir']), tip } : undefined;
  const facts = await deriveFacts({ folder, tier, config: cfg, codeVerified: codeVerified === 'yes', specUpdatedAt, planUpdatedAt, specWrittenAt, planWrittenAt, codeVerifiedAt, review, code, ticketChangedAt, ci, road, branch, scan, checks });
  process.stdout.write(JSON.stringify(facts) + '\n');
  return 0;
}

/**
 * What a Claude Code run said and was denied, for the Actions log: nothing else survives a run that stops early.
 * Scrubbed, capped, and every line prefixed so agent text can never be read as a workflow command. Other output
 * shapes (Copilot JSONL) give nothing.
 */
function describeRun(text: string): string {
  let o: { subtype?: unknown; num_turns?: unknown; result?: unknown; permission_denials?: unknown };
  try {
    o = JSON.parse(text) as typeof o;
  } catch {
    o = lastResultLine(text) as typeof o;
  }
  if (typeof o !== 'object' || o === null || typeof o.num_turns !== 'number') return '';
  const secrets = secretValuesFrom();
  const clean = (s: string): string => scrubSecrets(s, secrets);
  const denials = Array.isArray(o.permission_denials) ? (o.permission_denials as { tool_name?: unknown; tool_input?: unknown }[]) : [];
  const lines = [
    `turns ${o.num_turns}, ${String(o.subtype)}`,
    ...denials.slice(0, 20).map((d) => `denied ${String(d?.tool_name)} ${clean(JSON.stringify(d?.tool_input) ?? '').slice(0, 200)}`),
    ...(typeof o.result === 'string' ? clean(o.result).slice(-4000).split(/[\r\n]+/) : []),
  ];
  return lines.map((l) => `agent> ${l}\n`).join('');
}

export async function costRecord(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, from: { type: 'string' }, stage: { type: 'string' }, agent: { type: 'string' }, tier: { type: 'string' } });
  const folder = folderFor(v);
  const from = required(v, 'from');
  const stage = typeof v['stage'] === 'string' ? v['stage'] : undefined;
  if (stage !== undefined && !/^[a-z][a-z-]{0,39}$/.test(stage)) throw new UsageError(`--stage must be a stage name, not ${JSON.stringify(stage)}`);
  // The name the run is listed under, when it is not the stage's own (the model is still the stage's).
  const agent = typeof v['agent'] === 'string' ? v['agent'] : undefined;
  if (agent !== undefined && (stage === undefined || !/^[a-z][a-z-]{0,39}$/.test(agent))) throw new UsageError(`--agent needs --stage and must be a name like a stage name, not ${JSON.stringify(agent)}`);
  const tier = tierFlag(v['tier']);
  requireInitialised(folder);
  const cfg = config(v);
  const adapter = getAdapter(cfg.harness);
  // The workflow writes the run result under RUNNER_TEMP, which on GitHub's runners is not the system temp directory.
  const runnerTemp = process.env['RUNNER_TEMP'];
  let text = '';
  let unreadable: unknown;
  try {
    text = readFromFile(from, join(folder.root, '..'), runnerTemp ? [runnerTemp] : [], MAX_RUN_OUTPUT);
  } catch (e) {
    // With --stage a run without output is still a run: it is listed (below) before the refusal.
    if (stage === undefined) throw e;
    unreadable = e;
  }
  process.stderr.write(describeRun(text));
  const run = adapter.parseRun(text);
  const reports = adapter.costReporting;
  // A failed run was still billed: when it states its cost, that is added before the run is refused. With --stage a
  // run that states none is added too (costUsd null), so that the total is never shown as complete without it.
  const refused = run.isError && !(reports && run.costUsd !== null) ? 'run result is an error; cost not recorded'
    // A harness without cost reporting (Copilot) records 0 and reported:false; summing keeps reported:false unless some run reported.
    : reports && run.costUsd === null ? 'run result has no cost; cost not recorded' : null;
  if (refused !== null && stage === undefined) throw new Blocked(refused);
  let prior: CostRecord | null = null;
  const costPath = join(folder.root, 'cost.json');
  if (existsSync(costPath)) {
    try {
      prior = parseCost(readFileSync(costPath, 'utf8'));
    } catch (e) {
      const m = (e as Error).message;
      throw new Blocked(m, [m]);
    }
  }
  const model = stage === undefined ? null : (runModel(cfg, cfg.harness, stage, tier) ?? null);
  // Who is billed is the sign-in the agent has in zforge.yaml (the output of a CI run does not say).
  const auth = cfg.agents.find((a) => a.harness === cfg.harness)?.auth;
  const billing: Billing | undefined = !reports || auth === undefined ? undefined : auth === 'claude-licence' ? 'licence' : 'api';
  const entry: RunCost = {
    stage: agent ?? stage ?? '', model, costUsd: reports ? run.costUsd : null,
    ...(run.tokens === null ? {} : { tokens: run.tokens }), ...(billing === undefined ? {} : { billing }), ...(run.isError ? { failed: true } : {}),
  };
  const next = addRuns(prior, [entry], reports);
  // Without --stage the cost is added to the total only, and a list that is there stays as it is.
  if (stage === undefined) {
    delete next.runs;
    if (prior?.runs !== undefined) next.runs = prior.runs;
  }
  const total = next.costUsd;
  writeEvidence(folder, 'cost.json', JSON.stringify(next), secretValuesFrom());
  if (unreadable !== undefined) throw unreadable;
  if (refused !== null) throw new Blocked(refused);
  if (run.isError) throw new Blocked(`run result is an error; its cost was recorded (total ${total} USD)`);
  process.stdout.write(`${total}\n`);
  return 0;
}

/** `zforge cost show --change <id>`: the spend line of a change's cost.json and the table; nothing when there is no record. */
export async function costShow(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS });
  const path = join(folderFor(v).root, 'cost.json');
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return 0;
  }
  // Only a plain file is read: a link could point anywhere.
  const { line, table } = st.isFile() && st.size <= MAX_INPUT ? spendText(readFileSync(path, 'utf8')) : { line: SPEND_UNREADABLE, table: '' };
  process.stdout.write(table === '' ? `${line}\n` : `${line}\n\n${table}\n`);
  return 0;
}

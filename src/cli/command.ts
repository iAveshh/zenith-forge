/**
 * `zforge command ...` (trusted, workflow only; a local run calls the same functions in src/github/command.ts):
 * - `classify --repo R --pr n --comment <id> --event <event>`: what the run of a pull request is (runKind): the comment
 *   that started a comment run, read by id through the API (never through the workflow's expressions): resume, revise,
 *   fix, update, other (no /zforge command: a /decide answer; also every other event), unknown (one comment, then the run
 *   ends) or denied (no write access; the run ends); closed (the pull request is closed or merged) and newer (a newer
 *   comment's run reads this answer too) end the run. undeployed: the deploy job (GITHUB_JOB) of a closed one; it
 *   fails, with one comment.
 * - `pending --repo R --pr n --change <id> --stage <stage> --facts <json> --log <file> --out <dir>`: prints none or
 *   `<revise-spec|revise-plan|fix|update> <comment id>` (a pending update first); a redraft gets <dir>/feedback.md, a fix <dir>/human-findings.json and
 *   <dir>/threads.json. A refused command gets its comment here and prints none. `--log`: this change's own commit
 *   messages (the trusted shell reads them, scoped to the change, M1).
 * - `done --repo R --pr n --kind <kind> --comment <id> (--commit <sha> --changed yes|no|lost | --changed failed)
 *   [--threads <file>] [--facts <json>]`: after the run, the replies in the threads passed on (fix) or the "unchanged"
 *   comment (revise; with --facts it asks for no approval while a question of the spec needs an answer);
 *   `--credited "<ids>"` (with earlier): the comments whose points that earlier try may answer "fixed";
 *   `failed`: the one "comment it again" comment of a claimed command whose run failed (B1).
 * - `pending ... --local [--mention "a b"]`: a zforge:local change; only the one note that the member's run answers it.
 */
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ANSWERS_MAX, answerLines, commandDone, judgeFix, pendingCommand, peopleFor, runKind, type FixJudged } from '../github/command.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { idsNote } from '../local/prompt.js';
import { GhCliClient } from '../github/client.js';
import { voiceFromEnv } from '../github/voice.js';
import { STAGES, type Stage } from '../gates/gates.js';
import { specPlanApprovers } from '../config/schema.js';
import { config, identityFrom, parse, parseChangeId, parsePr, required, UsageError } from './context.js';
import { isZforge } from '../github/identity.js';
import { planMoved, planMovedComment, planNote } from '../github/plan-moved.js';
import { postOnce } from '../github/relations.js';
import { parseFacts } from './stage.js';
import { spawnRunner } from './runner.js';
import { issueNumberOf } from '../change-id.js';
import { serverUrl } from './jira.js';

function client(repo: string, run = spawnRunner): GhCliClient {
  try {
    return new GhCliClient(run, repo, voiceFromEnv());
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

const commentId = (s: string): number => {
  if (!/^[1-9][0-9]{0,18}$/.test(s) || !Number.isSafeInteger(Number(s))) throw new UsageError('--comment must be a comment id');
  return Number(s);
};

/** `v` with the trusted config the config step saved, when the command names none. */
function trusted(v: Record<string, unknown>): Record<string, unknown> {
  const temp = process.env['RUNNER_TEMP'];
  return typeof v['config'] === 'string' || temp === undefined ? v : { ...v, config: join(temp, 'zforge.yaml') };
}

/** The workflow's copy of the agent's answers file: a regular file within the cap, else none. */
function copied(path: string): string | null {
  try {
    const st = lstatSync(path);
    return st.isFile() && st.size <= ANSWERS_MAX ? readFileSync(path, 'utf8') : null;
  } catch {
    return null;
  }
}

/** A config that cannot be read says on: then nothing is answered here. */
function mergeLineOn(v: Record<string, unknown>): boolean {
  try {
    return config(trusted(v)).mergeLine.enabled;
  } catch {
    return true;
  }
}

/** A config that cannot be read says not off: then the run reads the allow itself. */
function scanOff(v: Record<string, unknown>): boolean {
  try {
    const { secrets, packages } = config(trusted(v)).securityScan;
    return secrets === 'off' && packages === 'off';
  } catch {
    return false;
  }
}

/** A config that cannot be read says not off, as for the scan. */
function checksOff(v: Record<string, unknown>): boolean {
  try {
    const { lintCommand, typeCommand } = config(trusted(v)).stack;
    return lintCommand === undefined && typeCommand === undefined;
  } catch {
    return false;
  }
}

export async function commandClassify(argv: string[]): Promise<number> {
  const v = parse(argv, { repo: { type: 'string' }, pr: { type: 'string' }, comment: { type: 'string' }, event: { type: 'string' } });
  const gh = client(required(v, 'repo'));
  const pr = parsePr(required(v, 'pr'));
  const event = typeof v['event'] === 'string' ? v['event'] : 'issue_comment';
  process.stdout.write(`${await runKind(gh, { pr, event, comment: () => commentId(required(v, 'comment')), line: () => mergeLineOn(v), scanOff: () => scanOff(v), checksOff: () => checksOff(v), deploy: process.env['GITHUB_JOB'] === 'deploy' })}\n`);
  return 0;
}

export async function commandPending(argv: string[]): Promise<number> {
  const v = parse(argv, {
    repo: { type: 'string' }, pr: { type: 'string' }, change: { type: 'string' }, stage: { type: 'string' }, facts: { type: 'string' }, log: { type: 'string' },
    out: { type: 'string' }, config: { type: 'string' }, local: { type: 'boolean' }, mention: { type: 'string' }, blocked: { type: 'string' },
  });
  const blocked = v['blocked'] === 'blocked' || v['blocked'] === 'parts' ? v['blocked'] : undefined;
  const gh = client(required(v, 'repo'));
  const pr = parsePr(required(v, 'pr'));
  const changeId = required(v, 'change');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(changeId)) throw new UsageError('--change must be a change id');
  const stage = required(v, 'stage') as Stage;
  if (!(STAGES as readonly string[]).includes(stage)) throw new UsageError('--stage must be a stage name');
  const facts = parseFacts(required(v, 'facts'));
  const log = readFileSync(required(v, 'log'), 'utf8');
  const out = required(v, 'out');
  const issueNo = issueNumberOf(changeId);
  // --local: a zforge:local change; CI only says once that the member's zforge run answers the command (b3).
  const local = v['local'] === true ? { mention: (typeof v['mention'] === 'string' ? v['mention'] : '').split(' ').filter(Boolean) } : undefined;
  // The project notes' link: only values the workflow's shell set, never the pull request's.
  const notes = { server: serverUrl(process.env), repo: required(v, 'repo'), branch: process.env['DEFAULT_BRANCH'] ?? '' };
  const r = await pendingCommand(gh, { pr, issue: issueNo, changeId, stage, facts, log, who: identityFrom(trusted(v)), notes, ...(local === undefined ? {} : { local }), ...(blocked === undefined ? {} : { blocked }) });
  if (r.feedback !== undefined) writeFileSync(join(out, 'feedback.md'), r.feedback, { mode: 0o600 });
  if (r.findings !== undefined) writeFileSync(join(out, 'human-findings.json'), r.findings, { mode: 0o600 });
  if (r.ids !== undefined) writeFileSync(join(out, 'ids'), idsNote(r.ids), { mode: 0o600 });
  if (r.threads !== undefined) writeFileSync(join(out, 'threads.json'), JSON.stringify(r.threads), { mode: 0o600 });
  if (r.also !== undefined) writeFileSync(join(out, 'also'), r.also.map((l) => `${l}\n`).join(''), { mode: 0o600 });
  process.stdout.write(`${r.line}\n`);
  return 0;
}

/** W70: the prompt's sentence on standard output, and the comment for people. A failure leaves both out, with a warning. */
async function planMovedSay(run: typeof spawnRunner, gh: GhCliClient, repo: string, pr: number): Promise<void> {
  const change = process.env['ZFORGE_CHANGE_ID'] ?? '';
  const defaultBranch = process.env['DEFAULT_BRANCH'] ?? '';
  if (change === '' || defaultBranch === '') return;
  const warn = (e: unknown): void => void process.stderr.write(`::warning::the files changed since the plan could not be said: ${(e as Error).message.split('\n', 1)[0]}\n`);
  try {
    const moved = await planMoved(run, { repo, change: parseChangeId(change), defaultBranch });
    if (moved === null) return;
    process.stdout.write(`${planNote(moved, defaultBranch)}\n`);
    // Its own earlier comment: by the workflow's bot, or by zforge's App when that posts (gh.comment with github.app).
    const who = identityFrom(trusted({}));
    await postOnce({ issueComments: async (n) => (await gh.issueComments(n)).filter((c) => isZforge(c, who)), comment: (n, b) => gh.comment(n, b) }, pr, planMovedComment(moved, change, defaultBranch));
  } catch (e) {
    warn(e);
  }
}

/**
 * `zforge command people --repo R --pr n --stage <stage> --facts <json> --out <file>`: at build and verify prints the
 * sentence of W70 for the prompt, when there is one, and nothing else on standard output; writes zforge-work/people.md's
 * text to --out when people with write access said something this stage is to know (peopleFor); else writes nothing.
 */
export async function commandPeople(argv: string[], run = spawnRunner): Promise<number> {
  const v = parse(argv, { repo: { type: 'string' }, pr: { type: 'string' }, stage: { type: 'string' }, facts: { type: 'string' }, out: { type: 'string' } });
  const stage = required(v, 'stage') as Stage;
  if (!(STAGES as readonly string[]).includes(stage)) throw new UsageError('--stage must be a stage name');
  const facts = parseFacts(required(v, 'facts'));
  const out = required(v, 'out');
  const repo = required(v, 'repo');
  const pr = parsePr(required(v, 'pr'));
  const gh = client(repo, run);
  if (stage === 'build' || stage === 'verify') await planMovedSay(run, gh, repo, pr);
  const a = facts.specQuestions?.approved;
  const issue = issueNumberOf(process.env['ZFORGE_CHANGE_ID'] ?? '') ?? undefined;
  // A config that cannot be read cannot say who may approve: then nobody's answer after the approval is passed on.
  let approvers: string[] | undefined;
  try {
    approvers = specPlanApprovers(config(trusted({})));
  } catch {
    approvers = [];
  }
  const text = await peopleFor(gh, { pr, stage, planAt: facts.planDrafted ? facts.planUnraisedAt ?? facts.planWrittenAt : undefined, specAt: facts.specDrafted ? facts.specUnraisedAt ?? facts.specWrittenAt : undefined, firstReviewAt: facts.aiFirstReviewAt, approvers, issue, who: identityFrom(trusted({})), ...(a === undefined ? {} : { specWindow: { since: a.since, until: a.until, at: a.at } }) });
  if (text !== null) writeFileSync(out, text, { mode: 0o600 });
  return 0;
}

export async function commandDoneCmd(argv: string[]): Promise<number> {
  const v = parse(argv, {
    repo: { type: 'string' }, pr: { type: 'string' }, kind: { type: 'string' }, comment: { type: 'string' }, commit: { type: 'string' }, changed: { type: 'string' },
    threads: { type: 'string' }, findings: { type: 'string' }, answers: { type: 'string' }, 'given-back': { type: 'string' }, credited: { type: 'string' }, facts: { type: 'string' },
  });
  const gh = client(required(v, 'repo'));
  const kind = required(v, 'kind');
  if (kind !== 'revise-spec' && kind !== 'revise-plan' && kind !== 'fix') throw new UsageError('--kind must be revise-spec, revise-plan or fix');
  const changed = required(v, 'changed');
  if (changed !== 'yes' && changed !== 'no' && changed !== 'lost' && changed !== 'failed' && !(changed === 'earlier' && kind === 'fix')) throw new UsageError('--changed must be yes, no, lost or failed (a fix also: earlier)');
  // failed (B1): the claimed command's run failed; no commit is needed.
  const commit = changed === 'failed' ? '0'.repeat(40) : required(v, 'commit');
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new UsageError('--commit must be a full commit id');
  let threads: { finding: string; comment: number }[] = [];
  if (typeof v['threads'] === 'string') {
    try {
      const t = JSON.parse(readFileSync(v['threads'], 'utf8')) as unknown;
      if (Array.isArray(t)) threads = t.filter((x): x is { finding: string; comment: number } => typeof x?.finding === 'string' && Number.isSafeInteger(x?.comment));
    } catch {
      /* no threads file: nothing to reply to */
    }
  }
  // A fix that ran is judged first, and the verdict printed before anything is posted: it holds when posting fails.
  let judged: FixJudged | undefined;
  if (kind === 'fix' && changed !== 'failed') {
    const given = required(v, 'given-back');
    if (!/^[0-9]{1,4}$/.test(given)) throw new UsageError('--given-back must be a number');
    judged = judgeFix({ findings: readFileSync(required(v, 'findings'), 'utf8'), answers: copied(required(v, 'answers')), changed: changed === 'yes', credited: changed === 'earlier' && typeof v['credited'] === 'string' ? v['credited'].split(' ').map(Number) : [], givenBack: Number(given), secrets: secretValuesFrom() });
    // After the verdict: what the workflow's commit that gives the command back records.
    process.stdout.write(`${[judged.verdict, ...(judged.verdict === 'retry' ? answerLines(commentId(required(v, 'comment')), judged) : [])].join('\n')}\n`);
  }
  const n = await commandDone(gh, { pr: parsePr(required(v, 'pr')), kind, id: commentId(required(v, 'comment')), commit, changed: changed === 'yes' || changed === 'earlier', earlier: changed === 'earlier', lost: changed === 'lost', threads, failed: changed === 'failed', ...(typeof v['facts'] === 'string' && (parseFacts(v['facts']).specQuestions?.needsAnswer.length ?? 0) > 0 ? { needsAnswer: true } : {}), ...(judged === undefined ? {} : { judged }) });
  process.stdout.write(`${kind}: ${n} posted\n`);
  return 0;
}

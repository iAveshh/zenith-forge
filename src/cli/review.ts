import { appendFileSync, closeSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { SpecQuestions } from '../gates/gates.js';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { holdsSecret, HTTP_METHODS, httpRequest, parseHeader, ReviewHttpRefused, reviewOrigin, reviewUrl, runScreenshot, screenshotPath, type FetchLike, type HttpMethod, type SpawnLike } from '../review/http.js';
import { answerRoundIn, parseAnswers } from '../review/answer-round.js';
import { readSpecText, reviewFactsText } from '../review/prompt-facts.js';
import { parseChecksRecord } from '../checks/record.js';
import type { Switched } from '../checks/switched-off.js';
import { scanRecord } from '../gates/facts.js';
import { uncheckedPackages } from '../scan/record.js';
import { depthOf, levelModel, levelsInUse, reviewLevel, secondLookLevel, type ReviewLevel } from '../review/level.js';
import { ciReviewerHarness, modelId, type ZforgeConfig } from '../config/schema.js';
import { countsText, integrityCounts, parseCounts, testIntegrity } from '../evidence/test-integrity.js';
import { readPatch } from './pr-body.js';
import { appendReviewLog, applyNoE2eFinding, APP_LOG, blockedMarker, logEntries, APP_PID, assertLocalReady, COMMAND_OUT, E2E_DIR, runCheck, startApp, START_FINDINGS, stopApp, type OtherAccount } from '../review/e2e.js';
import { openOutput } from '../review/outputs.js';
import { forwardedEnv, homeFor, minimalEnv, proxyEnv, runAsFrom } from './run-tests.js';
import { scrubSecrets } from '../evidence/scrub.js';
import { writeEvidence } from '../evidence/folder.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { z } from 'zod';
import { applyDroppedFinding, clean, fingerprint, hunksFromDiff, oneLine, validateFindings, type Finding } from '../review/findings.js';
import { applySecondLook, type SecondLookSummary, candidatesFromRaw, parseSecondLook, secondLookCandidates, secondLookInput } from '../review/second-look.js';
import { applyZforgeFindings, ZFORGE_STATE_IDS, localFacts, startFindingFrom, type ZforgeFacts } from '../review/zforge-findings.js';
import { applyCriteriaFindings, parseCriteria } from '../review/criteria.js';
import { applyLoadFinding, loadSaid } from '../review/load.js';
import { burstLog, burstText, parseBurst, runBurst } from '../review/burst.js';
import { commitFile, logObjects, proofChecker, proofShown } from '../review/proof.js';
import { criteriaCount } from '../evidence/document.js';
import {
  answeredIds, closeRepliedLows, DECISIONS_RECORD, nextRecord, parseReviewRecord, POSTED_RECORD, readDecisions, readPosted, readReplies, readReviewRecord, REPLIES_RECORD, REVIEW_RECORD,
  roundFindings, type Decisions, type PostedIds, type Replies, type ReviewRecord, descriptionRepaired, prSha, inputsSha } from '../review/records.js';
import { Blocked, COMMON_OPTS, config, folderFor, identityFrom, parse, parsePr, required, requireInitialised, tierFlag, UsageError } from './context.js';
import { ghClient, parseFacts } from './stage.js';
import type { IssueComment, ReviewClient } from '../github/client.js';
import { nextReadTo, PostedLog, postDecideNotes, postPaused, postReview, postWaiting, readDecide } from '../review/post.js';
import { alreadyAnswered, dismissReply, readDismissals } from '../review/dismiss.js';
import { signed } from '../github/signature.js';
import { TRUSTED_FINDING_IDS } from '../review/prompt-facts.js';
import { dispatchArgs, shouldRestart, VERIFIED_RE, type JobOutcome } from '../review/restart.js';
import { onlyUnchecked } from '../review/accepted.js';
import type { Proof } from '../line/proof.js';
import { STAGES, type Stage } from '../gates/gates.js';
import { spawnRunner } from './runner.js';
import type { CommandRunner } from '../github/client.js';
import { readFromFile } from './input.js';
import type { EvidenceFolder } from '../evidence/folder.js';

/** Cap on a builder reply or a decision answer, as for a finding body. */
const TEXT_CAP = 2000;
const FINDING_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** An already-checked decision answer, as `review decisions` takes it. */
const answerInput = z.object({ login: z.string(), at: z.string(), text: z.string() });

/** Reads an input file; as for `cost record`, the workflow's RUNNER_TEMP (not the system temp directory) is allowed. */
function readInput(path: string, folder: EvidenceFolder): string {
  const runnerTemp = process.env['RUNNER_TEMP'];
  return readFromFile(path, resolve(folder.root, '..'), runnerTemp ? [runnerTemp] : []);
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Blocked(`${what} is not valid JSON`, [`${what} is not valid JSON`]);
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** The latest review record; a record that exists but cannot be read stops the command (its history would be lost). */
function latestRecord(folder: EvidenceFolder): ReviewRecord | null {
  const rec = readReviewRecord(folder.root);
  if (rec === null && existsSync(join(folder.root, REVIEW_RECORD))) throw corrupt(REVIEW_RECORD);
  return rec;
}

function corrupt(name: string): Blocked {
  return new Blocked(`${name} is corrupt`, [`${name} is corrupt`]);
}

function replies(folder: EvidenceFolder): Replies {
  const r = readReplies(folder.root);
  if (r === null) throw corrupt(REPLIES_RECORD);
  return r;
}

function decisions(folder: EvidenceFolder): Decisions {
  const d = readDecisions(folder.root);
  if (d === null) throw corrupt(DECISIONS_RECORD);
  return d;
}

function posted(folder: EvidenceFolder): PostedIds {
  const p = readPosted(folder.root);
  if (p === null) throw corrupt(POSTED_RECORD);
  return p;
}

/** What zforge posted so far, written back to ai-review-posted.json after every new post. */
function postedLog(folder: EvidenceFolder, v: Record<string, unknown>): PostedLog {
  return new PostedLog(identityFrom(v), posted(folder), (ids) => writeEvidence(folder, POSTED_RECORD, JSON.stringify(ids, null, 2)));
}

/** The latest round's findings of one severity, by id. */
function byId(rec: ReviewRecord, severity: Finding['severity']): Map<string, Finding> {
  return new Map([...rec.findings, ...rec.bodyOnly].filter((f) => f.severity === severity).map((f) => [f.id, f]));
}

/** True when a member ran the round locally (or CI has no agent to name a model). */
function localRound(cfg: ZforgeConfig): boolean {
  return process.env['ZFORGE_LOCAL'] === '1' || ciReviewerHarness(cfg) === undefined || (cfg.agents ?? []).length === 0;
}

/**
 * The model recorded for a round, only used with a level setting: CI's round has the level's model, else the agent entry's;
 * a round a member ran locally has the model of meta.json's localRun, when it is a model id.
 */
export function recordedModel(cfg: ZforgeConfig, level: ReviewLevel, root: string): string | undefined {
  const local = localRound(cfg);
  if (!local) return levelModel(cfg.aiReview, level) ?? cfg.agents?.[0]?.model;
  try {
    const meta = JSON.parse(readFileSync(join(root, 'meta.json'), 'utf8')) as { localRun?: { model?: unknown } };
    const m = meta.localRun?.model;
    return typeof m === 'string' && modelId.safeParse(m).success ? m : undefined;
  } catch {
    return undefined;
  }
}

/** The reviewer's findings file, as `review record` and `review second-look` read it: parsed, and refused when it holds no list. */
function readFindingsFile(path: string, folder: EvidenceFolder): unknown {
  const raw = parseJson(readInput(path, folder), 'the findings file');
  // An unreadable shape must never pass as "no findings" (that would be green).
  if (!Array.isArray(raw) && !(isObject(raw) && Array.isArray(raw['findings']))) {
    throw new Blocked('the findings file holds no findings list', ['the findings file holds no findings list']);
  }
  return raw;
}

/** True when zforge's own test run passed (test-result.json, which only trusted code writes). */
function testsPassed(folder: EvidenceFolder): boolean {
  try {
    const r = JSON.parse(readFileSync(join(folder.root, 'test-result.json'), 'utf8')) as unknown;
    return isObject(r) && r['exitCode'] === 0;
  } catch {
    return false;
  }
}

/** The changed files, one per line, as `review record` reads them. */
function readChangedFiles(path: string, folder: EvidenceFolder): string[] {
  return readInput(path, folder).split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l !== '');
}

/**
 * `zforge review second-look --change id --findings f --diff f --changed-files f --out f`: writes the findings the
 * second look is asked about (see candidatesFromRaw) to `--out` and prints how many. Prints 0 and writes nothing with
 * `aiReview.secondLook.enabled` not true or with no candidate. Trusted, called by the workflow only.
 *
 * The workflow calls it inside the reviewer's bracket, before `records_restore`, so the previous record and the replies
 * record it reads may be files the reviewer's run changed. That is harmless: its output only chooses what the second run
 * is asked about, `review record` chooses the candidates again after the records were restored, and a changed record
 * file makes the round the tamper finding.
 */
export async function reviewSecondLook(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, findings: { type: 'string' }, diff: { type: 'string' }, 'changed-files': { type: 'string' }, out: { type: 'string' } });
  const folder = folderFor(v);
  const findingsPath = required(v, 'findings');
  const diffPath = required(v, 'diff');
  const changedPath = required(v, 'changed-files');
  const outPath = required(v, 'out');
  requireInitialised(folder);
  if (config(v).aiReview.secondLook?.enabled !== true) {
    process.stdout.write('0\n');
    return 0;
  }
  const raw = readFindingsFile(findingsPath, folder);
  const candidates = candidatesFromRaw(raw, {
    changedFiles: readChangedFiles(changedPath, folder), diff: readInput(diffPath, folder), prev: latestRecord(folder),
    replies: replies(folder), secrets: secretValuesFrom(),
  });
  if (candidates.length > 0) {
    mkdirSync(resolve(outPath, '..'), { recursive: true });
    writeFileSync(outPath, secondLookInput(candidates));
  }
  process.stdout.write(`${candidates.length}\n`);
  return 0;
}

/**
 * `zforge review record`: validates the reviewer's findings against the change (changed files, diff hunks), and writes
 * the next round of ai-review.json bound to the given CODE SIG, with green computed here.
 */
export async function reviewRecord(argv: string[]): Promise<number> {
  const v = parse(argv, {
    ...COMMON_OPTS, findings: { type: 'string' }, e2e: { type: 'string' }, diff: { type: 'string' },
    'changed-files': { type: 'string' }, code: { type: 'string' }, 'e2e-log': { type: 'string' }, 'second-look': { type: 'string' },
    tier: { type: 'string' }, 'reviewer-changed-files': { type: 'string' }, 'app-started': { type: 'string' }, 'start-findings': { type: 'string' }, 'local-facts': { type: 'boolean' }, head: { type: 'string' },
    'answer-round': { type: 'boolean' },
  });
  // The reviewed commit, whose files a proof is checked in (CI passes it; without it, HEAD).
  const head = typeof v['head'] === 'string' ? v['head'] : 'HEAD';
  if (head !== 'HEAD' && !/^[0-9a-f]{40}$/.test(head)) throw new UsageError('--head must be a full commit sha (40 lowercase hex characters)');
  const yesNo = (name: string): boolean | undefined => {
    const x = v[name];
    if (x === undefined) return undefined;
    if (x !== 'yes' && x !== 'no') throw new UsageError(`--${name} must be yes or no`);
    return x === 'yes';
  };
  const changedFlag = yesNo('reviewer-changed-files');
  const startedFlag = yesNo('app-started');
  if ((changedFlag === undefined) !== (startedFlag === undefined)) throw new UsageError('--reviewer-changed-files and --app-started come together');
  const localFlag = v['local-facts'] === true;
  if (localFlag && changedFlag !== undefined) throw new UsageError('--local-facts cannot be used with --reviewer-changed-files or --app-started');
  const folder = folderFor(v);
  const codeSig = required(v, 'code');
  if (!/^[0-9a-f]{64}$/.test(codeSig)) throw new UsageError('--code must be a CODE SIG (64 lowercase hex characters)');
  const findingsPath = required(v, 'findings');
  const e2ePath = required(v, 'e2e');
  const diffPath = required(v, 'diff');
  const changedPath = required(v, 'changed-files');
  requireInitialised(folder);
  const cfgAll = config(v);
  const tier = tierFlag(v['tier']);
  const level = reviewLevel(cfgAll.aiReview, tier);
  const depth = depthOf(level);

  // An answer round's reviewer writes only its answers: a missing or unreadable file is an empty one, which answers
  // nothing, so that a full round follows. A normal round refuses it.
  let rawFile: unknown;
  try {
    rawFile = readFindingsFile(findingsPath, folder);
  } catch (e) {
    if (v['answer-round'] !== true || localFlag) throw e;
    rawFile = { findings: [] };
  }
  const e2eRaw = parseJson(readInput(e2ePath, folder), 'the e2e file');
  const count = (k: string): number | undefined => {
    const n = isObject(e2eRaw) ? e2eRaw[k] : undefined;
    return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : undefined;
  };
  const passed = count('passed');
  const failed = count('failed');
  if (passed === undefined || failed === undefined) {
    throw new Blocked('the e2e file must be { "passed": <n>, "failed": <n> }', ['the e2e file must be { "passed": <n>, "failed": <n> }']);
  }
  // What ran: the trusted log (the wrappers' and the trusted e2e command's lines), never the agent's own counts.
  const logPath = v['e2e-log'];
  let log = '';
  if (typeof logPath === 'string') {
    try {
      log = readInput(logPath, folder);
    } catch {
      log = ''; // an unreadable log is no evidence that a check ran
    }
  }
  const ran = logEntries(log) > 0;
  const hunks = hunksFromDiff(readInput(diffPath, folder));
  const changedFiles = readChangedFiles(changedPath, folder);
  const secrets = secretValuesFrom();

  // The facts of the round (A2): from the flags (CI) or from the findings file's zforge object (a local run). Without
  // either, nothing is opened or closed.
  let facts: ZforgeFacts | null = null;
  if (changedFlag !== undefined && startedFlag !== undefined) {
    let startFinding: Finding | null = null;
    if (!startedFlag) {
      let startRaw: unknown;
      const startPath = v['start-findings'];
      if (typeof startPath === 'string') {
        try {
          startRaw = JSON.parse(readInput(startPath, folder)) as unknown;
        } catch {
          startRaw = undefined;
        }
      }
      startFinding = startFindingFrom(startRaw, secrets);
    }
    facts = { reviewerChangedFiles: changedFlag, startFinding };
  } else if (localFlag) {
    facts = localFacts(rawFile, secrets);
    if (facts === null) {
      const msg = `review-findings.json carries no zforge facts (it was written by an older zforge): pull the default branch so .zforge/ is current, then run the stage locally again: node .zforge/zforge.mjs run ${typeof v['change'] === 'string' ? v['change'] : '<id>'}`;
      throw new Blocked(msg, [msg]);
    }
  }
  // A round the reviewer changed files in: its findings, its criteria and the second look are not read.
  const raw: unknown = facts?.reviewerChangedFiles === true ? [] : rawFile;

  const latest = latestRecord(folder);
  const prev = latest === null ? null : closeRepliedLows(latest, replies(folder), new Date().toISOString()).rec;
  const previous = prev === null ? [] : [...prev.findings, ...prev.bodyOnly];
  const aiCfg = config(v).aiReview;
  const recordedAnswers = decisions(folder);
  const v00 = validateFindings(raw, {
    changedFiles, hunks, secrets, previous,
    replies: new Set(Object.keys(replies(folder))),
    codeChanged: prev === null || prev.codeSig !== codeSig,
  });
  // The second look (off by default): trusted code picks the candidates again and reads only a verdict per candidate id.
  // A missing or unreadable verdict file is a failed second look: every finding stands.
  let secondLook: SecondLookSummary | undefined;
  let v0 = v00;
  if (aiCfg.secondLook?.enabled === true) {
    const given = facts?.reviewerChangedFiles === true ? undefined : v['second-look'];
    let verdicts: ReturnType<typeof parseSecondLook> = null;
    if (typeof given === 'string') {
      try {
        verdicts = parseSecondLook(JSON.parse(readInput(given, folder)) as unknown, secrets);
      } catch {
        verdicts = null;
      }
    }
    const applied = applySecondLook(v00, secondLookCandidates(v00, previous), verdicts);
    v0 = applied.validated;
    const model = applied.summary.state === 'skipped' || localRound(cfgAll) ? undefined : recordedModel(cfgAll, secondLookLevel(aiCfg, tier), folder.root);
    secondLook = { ...applied.summary, ...(model !== undefined ? { model } : {}) };
  }
  // An answer round, decided again here from the restored records: never for a run on a member's computer, and never
  // when the reviewer changed files. Without it the round is recorded as a normal one.
  const answerFlag = v['answer-round'] === true && !localFlag;
  const tampered = facts?.reviewerChangedFiles === true;
  const answerIds = answerFlag && !tampered ? answerRoundIn(folder.root, codeSig, level, cfgAll) : null;
  // The check of the answers gave nothing: no round is added, and the mark makes the next AI review a full one.
  const failAnswers = (last: ReviewRecord): number => {
    const next: ReviewRecord = { ...last, answersFailed: { codeSig, at: new Date().toISOString() } };
    writeEvidence(folder, REVIEW_RECORD, JSON.stringify(next, null, 2), secrets);
    process.stdout.write(`round ${last.round}: the check of the answers gave no usable result; the next AI review is a full one\n`);
    return 0;
  };
  // The reviewer ran the short task, and it is not due any more: what it wrote is not a review of the change.
  if (answerFlag && !tampered && answerIds === null && latest !== null) return failAnswers(latest);
  let answered: { answers: { id: string; verdict: 'settled' | 'change'; reason: string }[]; from: number } | undefined;
  if (answerIds !== null && latest !== null) {
    const verdicts = parseAnswers(rawFile, answerIds, secrets);
    const before = new Map(previous.map((f) => [f.id, f]));
    const all = [...v0.findings, ...v0.bodyOnly];
    const found = all.some((f) => !before.has(f.id) && f.status === 'open' && (f.severity === 'high' || f.severity === 'medium'));
    // An entry that cannot be read may be the finding an answer asks for.
    if (verdicts === null || v0.dropped > 0 || (!found && [...verdicts.values()].some((x) => x.verdict === 'change'))) return failAnswers(latest);
    answered = { answers: answerIds.map((id) => ({ id, ...verdicts.get(id)! })), from: latest.answerRound?.from ?? latest.round };
    // The earlier findings are kept as recorded. Only new ones are added, and a closed one the reviewer opens again.
    const kept = (f: Finding): boolean => {
      const was = before.get(f.id);
      return was === undefined || (was.severity !== 'decision' && was.status !== 'open' && f.status === 'open');
    };
    v0 = { ...v0, findings: v0.findings.filter(kept), bodyOnly: v0.bodyOnly.filter(kept) };
  }
  // Only validateFindings' own drops count: an entry the reviewer copied forward with a zforge-computed id is not one.
  const dropped = v0.dropped;
  if (v00.putAside !== undefined) process.stderr.write(`put aside (closed by a person or a reply, cannot be reopened): ${v00.putAside.join(', ')}\n`);
  const stood = (v00.reserved ?? []).filter((id) => ZFORGE_STATE_IDS.includes(id));
  if (facts === null && stood.length > 0) {
    const msg = `the findings file holds an id only zforge writes (${stood.join(', ')}) and review record got no facts: this workflow is older than zforge; install zforge again`;
    throw new Blocked(msg, [msg]);
  }
  if (stood.length > 0) process.stderr.write(`put aside (ids only zforge writes): ${stood.join(', ')}\n`);
  const v0f = facts === null ? v0 : applyZforgeFindings(v0, { previous, facts });
  // An answer round runs no app and judges no criterion and no load again: those stay as the earlier round recorded them.
  // With changed files in it, it runs no app either: only findings the reviewer owes stay open, never one for ai-fix.
  const v1 = answered !== undefined || (answerFlag && tampered) ? v0f : applyNoE2eFinding(v0f, { use: aiCfg.e2e?.use ?? [], command: aiCfg.e2e?.command, ran, previous, secrets });
  const current = { changedFiles, hunks };
  const spec = readSpecText(folder.root);
  const r1 = roundFindings(prev, v1, current);
  // A new open high finding that names a criterion: that criterion is not met.
  const carried = (): ReviewRecord['criteria'] => latest!.criteria?.map((c) => {
    const f = [...v1.findings, ...v1.bodyOnly].find((x) => x.criterion === c.criterion && x.severity === 'high' && x.status === 'open');
    return f === undefined ? c : { criterion: c.criterion, verdict: 'not-met' as const, evidence: oneLine(f.title) };
  });
  const checked: { validated: typeof v1; criteria?: ReviewRecord['criteria'] } = answered !== undefined ? { validated: v1, criteria: carried() }
    : applyCriteriaFindings(v1, {
      n: spec === undefined ? undefined : criteriaCount(spec), entries: parseCriteria(raw, secrets), previous, round: [...r1.findings, ...r1.bodyOnly],
      prove: proofChecker({
        log, read: (path) => commitFile(resolve(folder.root, '..', '..'), head, path), testsPassed: testsPassed(folder),
      }),
      show: proofShown(log),
    });
  const loadFacts = {
    burstRan: logObjects(log).some((e) => e['kind'] === 'burst'),
    canBurst: aiCfg.e2e?.start !== undefined && aiCfg.e2e.ready !== undefined && aiCfg.e2e.use.includes('api'),
  };
  const loaded = answered !== undefined ? checked.validated : applyLoadFinding(checked.validated, { n: spec === undefined ? undefined : criteriaCount(spec), raw, previous, ...loadFacts });
  const validated = applyDroppedFinding(loaded, { dropped, previous });
  const round = roundFindings(prev, validated, current);
  const answers = answeredIds(recordedAnswers, [...round.findings, ...round.bodyOnly]);
  const rec = nextRecord(prev, {
    codeSig, at: new Date().toISOString(), depth,
    // The line names who gave the verdicts: an answer round carries them, so their level and model too.
    ...(answered !== undefined ? { level: latest!.level, model: latest!.model }
      : levelsInUse(cfgAll.aiReview) ? { level, model: recordedModel(cfgAll, level, folder.root) } : {}),
    validated, current, e2e: answered !== undefined ? latest!.e2e : { passed, failed },
    answered: answers,
    dropped, criteria: checked.criteria, secondLook, prSha: prSha(folder.root), inputsSha: inputsSha(folder.root, cfgAll),
    answersSeen: Object.fromEntries([...answers].map((id) => [id, recordedAnswers[id]!.at])),
    answerRound: answered,
    load: answered !== undefined ? latest!.load : spec !== undefined && criteriaCount(spec) > 0 ? loadSaid(raw, loadFacts, secrets) : undefined,
  });
  writeEvidence(folder, REVIEW_RECORD, JSON.stringify(rec, null, 2), secrets);
  const c = rec.history[rec.history.length - 1]!.counts;
  process.stdout.write(`round ${rec.round}: ${rec.green ? 'green' : 'not green'} (open: ${c.high} high, ${c.medium} medium, ${c.low} low, ${c.decision} decision; ${dropped} dropped)\n`);
  return 0;
}

/**
 * `zforge review own --record f --code sig`: for the record that this job's review just wrote, prints `green`, or
 * `accepted:<n,...>` when all that is open are criteria the reviewer could not check, else nothing. An answer round
 * (its verdicts are an earlier job's), another code or a record that cannot be read: nothing. Trusted.
 */
export async function reviewOwn(argv: string[]): Promise<number> {
  const v = parse(argv, { record: { type: 'string' }, code: { type: 'string' } });
  const file = required(v, 'record');
  let rec: ReviewRecord | null = null;
  try {
    rec = parseReviewRecord(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    /* unreadable: nothing */
  }
  if (rec === null || rec.answerRound !== undefined || rec.codeSig !== v['code']) return 0;
  if (rec.green) {
    process.stdout.write('green\n');
    return 0;
  }
  const open = onlyUnchecked(rec, answeredIds(readDecisions(dirname(file)) ?? {}, [...rec.findings, ...rec.bodyOnly]));
  // As VERIFIED_RE takes them.
  if (open !== null && open.length <= 20 && open.every((n) => n >= 0 && n <= 999)) process.stdout.write(`accepted:${open.join(',')}\n`);
  return 0;
}

/**
 * `zforge review answer-round --change id --code sig [--tier t]`: prints the ids of the newly answered questions when
 * the next AI review is an answer round (see answerRound), separated by spaces, else an empty line. Anything that
 * cannot be read gives the empty line (a full round). Trusted, called by the workflow only.
 */
export async function reviewAnswerRound(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, code: { type: 'string' }, tier: { type: 'string' } });
  const folder = folderFor(v);
  const code = required(v, 'code');
  if (!/^[0-9a-f]{64}$/.test(code)) throw new UsageError('--code must be a CODE SIG (64 lowercase hex characters)');
  const tier = tierFlag(v['tier']);
  let ids: string[] | null = null;
  try {
    requireInitialised(folder);
    const cfg = config(v);
    ids = answerRoundIn(folder.root, code, reviewLevel(cfg.aiReview, tier), cfg);
  } catch {
    ids = null;
  }
  process.stdout.write(`${(ids ?? []).join(' ')}\n`);
  return 0;
}

/**
 * `zforge review replies`: records the builder's replies (finding id -> text) in ai-review-replies.json. Only replies
 * to low findings of the latest round are kept; earlier replies stay unless replaced.
 */
export async function reviewReplies(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, from: { type: 'string' } });
  const folder = folderFor(v);
  const from = required(v, 'from');
  requireInitialised(folder);
  const rec = latestRecord(folder);
  if (rec === null) throw new Blocked(`no ${REVIEW_RECORD}: nothing to reply to`, [`no ${REVIEW_RECORD}: nothing to reply to`]);
  const input = parseJson(readInput(from, folder), 'the replies file');
  if (!isObject(input)) throw new Blocked('the replies file must map finding ids to reply text', ['the replies file must map finding ids to reply text']);
  // Only a low that is open in the latest record takes a reply: an older reply must not close it when it is reopened.
  const lows = new Map([...byId(rec, 'low')].filter(([, f]) => f.status === 'open'));
  const secrets = secretValuesFrom();
  const at = new Date().toISOString();
  const out: Replies = replies(folder);
  let kept = 0;
  let ignored = 0;
  for (const [id, value] of Object.entries(input)) {
    const text = typeof value === 'string' ? value : isObject(value) && typeof value['text'] === 'string' ? value['text'] : undefined;
    if (!FINDING_ID.test(id) || !lows.has(id) || TRUSTED_FINDING_IDS.includes(id) || text === undefined || text.trim() === '') {
      ignored++;
      continue;
    }
    out[id] = { text: clean(text, TEXT_CAP, secrets), at };
    kept++;
  }
  writeEvidence(folder, REPLIES_RECORD, JSON.stringify(out, null, 2), secrets);
  process.stdout.write(`replies: ${kept} recorded, ${ignored} ignored\n`);
  return 0;
}

/**
 * Records already-checked decision answers (finding id -> { login, at, text }) in ai-review-decisions.json: only ids of
 * decisions in `rec` are kept, each bound to its decision's fingerprint; earlier answers stay unless replaced.
 */
function recordDecisions(folder: EvidenceFolder, rec: ReviewRecord, input: Record<string, unknown>): { kept: number; ignored: number } {
  const open = byId(rec, 'decision');
  const secrets = secretValuesFrom();
  const out: Decisions = decisions(folder);
  let kept = 0;
  let ignored = 0;
  for (const [id, value] of Object.entries(input)) {
    const p = answerInput.safeParse(value);
    const d = open.get(id);
    if (!FINDING_ID.test(id) || d === undefined || !p.success || !LOGIN.test(p.data.login) || Number.isNaN(Date.parse(p.data.at))) {
      ignored++;
      continue;
    }
    const old = out[id];
    // A recorded answer for the same decision is replaced only by a later one.
    if (old !== undefined && old.fingerprint === fingerprint(d) && Date.parse(p.data.at) <= Date.parse(old.at)) {
      ignored++;
      continue;
    }
    out[id] = { login: p.data.login, at: new Date(p.data.at).toISOString(), text: clean(p.data.text, TEXT_CAP, secrets), fingerprint: fingerprint(d) };
    kept++;
  }
  writeEvidence(folder, DECISIONS_RECORD, JSON.stringify(out, null, 2), secrets);
  return { kept, ignored };
}

/**
 * `zforge review decisions`: records decision answers (finding id -> { login, at, text }) in ai-review-decisions.json.
 * The input is already checked (write permission, not a bot); only ids of decisions in the latest round are kept, each
 * bound to its decision's fingerprint, and earlier answers stay unless replaced.
 */
export async function reviewDecisions(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, from: { type: 'string' } });
  const folder = folderFor(v);
  const from = required(v, 'from');
  requireInitialised(folder);
  const rec = latestRecord(folder);
  if (rec === null) throw new Blocked(`no ${REVIEW_RECORD}: no decisions to answer`, [`no ${REVIEW_RECORD}: no decisions to answer`]);
  const input = parseJson(readInput(from, folder), 'the decisions file');
  if (!isObject(input)) throw new Blocked('the decisions file must map finding ids to answers', ['the decisions file must map finding ids to answers']);
  const { kept, ignored } = recordDecisions(folder, rec, input);
  process.stdout.write(`decisions: ${kept} recorded, ${ignored} ignored\n`);
  return 0;
}

/**
 * `zforge review post`: posts the latest round on the pull request (once per round; on the commit `--head` when
 * given, else the pull request's head), resolves the threads of findings now fixed or accepted, posts each builder
 * reply under its thread, the approved comment once when green for `--code` (the tip's CODE SIG; it must equal the
 * record's), then reads the decision answers (approvers only) and records them in ai-review-decisions.json. `gh` is for tests.
 */
/** The browser the trusted step should have installed is not there (its install failed, see review-tools). */
const browserMissing = (): boolean => !!process.env['ZFORGE_PLAYWRIGHT_DIR'] && !existsSync(process.env['ZFORGE_PLAYWRIGHT_DIR']);
const BROWSER_MISSING_NOTE = 'The browser checks configured for this repository (aiReview.e2e.use: browser) did not run: the browser could not be installed in this run (see the workflow logs). Nothing here was checked in a browser.';

export async function reviewPost(argv: string[], gh?: ReviewClient): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, pr: { type: 'string' }, repo: { type: 'string' }, head: { type: 'string' }, code: { type: 'string' } });
  const folder = folderFor(v);
  const pr = parsePr(required(v, 'pr'));
  const head = typeof v['head'] === 'string' ? v['head'] : undefined;
  if (head !== undefined && !/^[0-9a-f]{40}$/.test(head)) throw new UsageError('--head must be a full commit sha (40 lowercase hex characters)');
  const code = typeof v['code'] === 'string' ? v['code'] : undefined;
  if (code !== undefined && !/^[0-9a-f]{64}$/.test(code)) throw new UsageError('--code must be a CODE SIG (64 lowercase hex characters)');
  requireInitialised(folder);
  const rec = latestRecord(folder);
  if (rec === null) throw new Blocked(`no ${REVIEW_RECORD}: nothing to post`, [`no ${REVIEW_RECORD}: nothing to post`]);
  const client = gh ?? ghClient(v);
  const r = await postReview(client, pr, rec, replies(folder), { headSha: head, code, log: postedLog(folder, v), decisions: decisions(folder), ...(browserMissing() ? { note: BROWSER_MISSING_NOTE } : {}) });
  let kept = 0;
  if (Object.keys(r.answers).length > 0) kept = recordDecisions(folder, rec, r.answers).kept;
  process.stdout.write(`round ${rec.round}: ${r.posted ? 'posted' : 'already posted'}; ${r.resolved} resolved, ${r.replied} replies, ${r.approved ? 'approved comment posted' : 'no approved comment'}, ${kept} decision answers\n`);
  return 0;
}

/**
 * `zforge review answers --change id --pr n [--repo o/r]`: reads the decision answers on the pull request (approvers
 * only, as `review post` does) and records them in ai-review-decisions.json, then reads the `/dismiss` comments of
 * people with write access (src/review/dismiss.ts), writes the changed ai-review.json and posts one answer per handled
 * comment. The run loop calls it at the start of every iteration, so the facts and the reviewer see answers and
 * dismissals given since the last post. No record: nothing is read. `gh` is for tests.
 */
export async function reviewAnswers(argv: string[], gh?: ReviewClient): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, pr: { type: 'string' }, repo: { type: 'string' } });
  const folder = folderFor(v);
  const pr = parsePr(required(v, 'pr'));
  requireInitialised(folder);
  const stored = latestRecord(folder);
  if (stored === null) {
    process.stdout.write('no decisions to read\n');
    return 0;
  }
  const closedLows = closeRepliedLows(stored, replies(folder), new Date().toISOString());
  let rec = closedLows.rec;
  if (closedLows.closed.length > 0) {
    writeEvidence(folder, REVIEW_RECORD, JSON.stringify(rec, null, 2), secretValuesFrom());
    process.stdout.write(`lows: ${closedLows.closed.length} closed by a builder reply\n`);
  }
  let client: ReviewClient | undefined = gh;
  const api = (): ReviewClient => (client ??= ghClient(v));
  if (![...rec.findings, ...rec.bodyOnly].some((f) => f.severity === 'decision')) {
    process.stdout.write('no decisions to read\n');
  } else {
    // A corrupt decisions or posted record stops here, before the pull request is read.
    decisions(folder);
    const read = await readDecide(api(), pr, rec, identityFrom(v), posted(folder), decisions(folder));
    // A cut read (a failed access lookup) records no answer; the recorded ones stay.
    const kept = !read.cut && Object.keys(read.answers).length > 0 ? recordDecisions(folder, rec, read.answers).kept : 0;
    let sent = 0;
    const to = read.notes.length > 0 ? await postDecideNotes(api(), pr, read.notes, postedLog(folder, v)) : {};
    sent = read.notes.length;
    const was = rec.decideReadTo ?? {};
    const next = nextReadTo(was, read, to);
    if (next.issue !== was.issue || next.review !== was.review) {
      rec = { ...rec, decideReadTo: next };
      writeEvidence(folder, REVIEW_RECORD, JSON.stringify(rec, null, 2), secretValuesFrom());
    }
    process.stdout.write(`decisions: ${kept} answers read, ${sent} notes posted\n`);
  }
  // A corrupt posted record stops here, before the pull request is read.
  posted(folder);
  const secrets = secretValuesFrom();
  let read: Awaited<ReturnType<typeof readDismissals>>;
  let comments: IssueComment[] = [];
  try {
    const source = api();
    read = await readDismissals({ issueComments: async (n) => (comments = await source.issueComments(n)), permissionStrict: (l) => source.permissionStrict(l) }, pr, rec, identityFrom(v), secrets);
  } catch (e) {
    const why = scrubSecrets((e as Error).message).split('\n')[0]!.slice(0, 200);
    process.stderr.write(`dismissals could not be read: ${why}; the next run reads them again\n`);
    return 0;
  }
  if (read.outcomes.length === 0) return 0;
  writeEvidence(folder, REVIEW_RECORD, JSON.stringify(read.rec, null, 2), secrets);
  const log = postedLog(folder, v);
  for (const o of read.outcomes) {
    const reply = dismissReply(o, read.rec);
    if (reply === null || alreadyAnswered(comments, o, identityFrom(v))) continue;
    const body = signed(reply);
    try {
      log.issueComment(await api().postComment(pr, body), body);
    } catch (e) {
      process.stderr.write(`dismiss answer for comment ${o.comment} not posted: ${(e as Error).message}\n`);
    }
  }
  const n = (r: string): number => read.outcomes.filter((o) => (r === 'refused' ? o.result !== 'dismissed' && o.result !== 'ignored' : o.result === r)).length;
  process.stdout.write(`dismissals: ${n('dismissed')} applied, ${n('refused')} refused, ${n('ignored')} ignored\n`);
  return 0;
}

/**
 * `zforge review integrity --patch-file f`: prints the test-integrity counts of the diff file as `d,r,s,b` (test files
 * deleted, renamed, skip or focus markers added, test files changed as binary), or `unknown` when the file cannot be
 * read or has READ_MAX bytes or more. The workflow runs it before the app (PR code) starts and keeps the answer in memory.
 */
export async function reviewIntegrity(argv: string[]): Promise<number> {
  const v = parse(argv, { 'patch-file': { type: 'string' } });
  process.stdout.write(`${countsText(integrityCounts(testIntegrity(readPatch(required(v, 'patch-file')))))}\n`);
  return 0;
}

/** What the change switches off, as the checks recorded it; undefined when there is no readable record. */
export function readSwitched(root: string): Switched | undefined {
  try {
    return parseChecksRecord(readFileSync(join(root, 'checks.json'), 'utf8'))?.switched;
  } catch {
    return undefined;
  }
}

/**
 * `zforge review facts --change id --app-started yes|no [--integrity d,r,s,b|unknown]`: prints the "Review facts"
 * sentence of the reviewer's run prompt (see reviewFactsText) from the config, the change's last ai-review.json and the
 * test-integrity counts `--integrity` (as `review integrity` printed them; absent: no sentence). `--facts`: the run's
 * facts, for what the approval of the spec settled. Trusted data only.
 */
export async function reviewFacts(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, 'app-started': { type: 'string' }, integrity: { type: 'string' }, tier: { type: 'string' }, 'answer-round': { type: 'string' }, facts: { type: 'string' } });
  const folder = folderFor(v);
  // Facts that cannot be read settle nothing (fail closed): the reviewer asks every question, and the review still runs.
  let questions: SpecQuestions | undefined;
  try {
    if (typeof v['facts'] === 'string') questions = parseFacts(v['facts']).specQuestions;
  } catch (e) {
    process.stderr.write(`::warning::what the approval of the spec settled could not be read (${(e as Error).message.split('\n', 1)[0]})\n`);
  }
  const answerIds = typeof v['answer-round'] === 'string' ? v['answer-round'].split(' ').filter((id) => id !== '') : [];
  const started = required(v, 'app-started');
  if (started !== 'yes' && started !== 'no') throw new UsageError('--app-started must be yes or no');
  const given = v['integrity'];
  const counts = typeof given === 'string' ? parseCounts(given) : undefined;
  if (typeof given === 'string' && counts === undefined) throw new UsageError('--integrity must be four non-negative integers d,r,s,b or unknown');
  const tier = tierFlag(v['tier']);
  const { aiReview: { e2e }, stack } = config(v);
  // Only with a lint or type command: else nothing of the checks is said, whatever the folder holds.
  const switched = stack.lintCommand === undefined && stack.typeCommand === undefined ? undefined : readSwitched(folder.root);
  const unchecked = uncheckedPackages(scanRecord(join(folder.root, 'security-scan.json')), config(v).securityScan);
  const text = reviewFactsText({
    unchecked,
    ...(switched === undefined ? {} : { switched }),
    e2e, level: reviewLevel(config(v).aiReview, tier), appStarted: started === 'yes', previous: readReviewRecord(folder.root), spec: readSpecText(folder.root), answers: answerIds, questions,
    ...(typeof given === 'string' ? { integrity: counts ?? null } : {}),
  });
  if (text !== '') process.stdout.write(`${text}\n`);
  return 0;
}

/**
 * `zforge review fix-noop --change id --code sig [--lost]`: marks the latest record with an ai-fix run on the code `--code` (the
 * tip's CODE SIG) that changed no code and wrote no replies. The stage is then await-ai-review-help (a person decides),
 * never another ai-fix. A new round drops the mark. No record, or a record for other code: nothing is written.
 */
export async function reviewFixNoop(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, code: { type: 'string' }, lost: { type: 'boolean' } });
  const folder = folderFor(v);
  const code = required(v, 'code');
  if (!/^[0-9a-f]{64}$/.test(code)) throw new UsageError('--code must be a CODE SIG (64 lowercase hex characters)');
  requireInitialised(folder);
  const rec = latestRecord(folder);
  if (rec === null || rec.codeSig !== code) {
    process.stdout.write('no review record for this code: nothing marked\n');
    return 0;
  }
  if (descriptionRepaired(folder.root, rec)) {
    process.stdout.write('the pull request description changed: nothing marked, the reviewer looks again\n');
    return 0;
  }
  const next: ReviewRecord = { ...rec, fixNoop: { codeSig: code, at: new Date().toISOString(), ...(v['lost'] === true ? { lost: true } : {}) } };
  writeEvidence(folder, REVIEW_RECORD, JSON.stringify(next, null, 2), secretValuesFrom());
  process.stdout.write(`round ${rec.round}: the fix changed nothing; waiting for a person\n`);
  return 0;
}

/**
 * `zforge review paused --change id --pr n --code sig`: at await-ai-review-help, posts one comment (once per CODE SIG)
 * listing the open findings and the builder's replies, and the three ways on. `gh` is for tests.
 */
export async function reviewPaused(argv: string[], gh?: ReviewClient): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, pr: { type: 'string' }, repo: { type: 'string' }, code: { type: 'string' }, mention: { type: 'string' } });
  const folder = folderFor(v);
  const pr = parsePr(required(v, 'pr'));
  const code = required(v, 'code');
  // --mention: the requester's logins (space-separated), mentioned after zforge's text.
  const mention = typeof v['mention'] === 'string' ? v['mention'].split(' ').filter(Boolean) : [];
  if (!/^[0-9a-f]{64}$/.test(code)) throw new UsageError('--code must be a CODE SIG (64 lowercase hex characters)');
  requireInitialised(folder);
  const rec = latestRecord(folder);
  if (rec === null) throw new Blocked(`no ${REVIEW_RECORD}: nothing to report`, [`no ${REVIEW_RECORD}: nothing to report`]);
  const done = await postPaused(gh ?? ghClient(v), pr, rec, replies(folder), code, postedLog(folder, v), mention, decisions(folder));
  process.stdout.write(done ? 'paused comment posted\n' : 'paused comment already posted for this code\n');
  return 0;
}

/**
 * `zforge review waiting --change id --pr n [--local] [--repair <line proof --files>]`: at await-decision, posts a comment
 * with the unanswered questions and how to answer, when one of them is in no earlier comment; `--repair` adds the small
 * repair the change holds. `gh` is for tests.
 */
export async function reviewWaiting(argv: string[], gh?: ReviewClient): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, pr: { type: 'string' }, repo: { type: 'string' }, mention: { type: 'string' }, local: { type: 'boolean' }, repair: { type: 'string' } });
  const folder = folderFor(v);
  const pr = parsePr(required(v, 'pr'));
  // --mention: the requester's logins (space-separated), mentioned after zforge's text.
  const mention = typeof v['mention'] === 'string' ? v['mention'].split(' ').filter(Boolean) : [];
  requireInitialised(folder);
  const rec = latestRecord(folder);
  if (rec === null) throw new Blocked(`no ${REVIEW_RECORD}: nothing to report`, [`no ${REVIEW_RECORD}: nothing to report`]);
  const done = await postWaiting(gh ?? ghClient(v), pr, rec, decisions(folder), postedLog(folder, v), mention, v['local'] === true, repairOf(v['repair']));
  process.stdout.write(done ? 'waiting comment posted\n' : 'waiting comment not needed\n');
  return 0;
}

/** What `line proof --files` printed; anything else: no repair is named. */
function repairOf(text: unknown): Proof | undefined {
  try {
    const { files, compare } = JSON.parse(String(text)) as Proof;
    const ok = /^\w+:\/\/[^\s()]+$/.test(compare) && files.length > 0 && files.every((f) => typeof f.file === 'string' && Number.isInteger(f.lines));
    return ok ? { files, compare } : undefined;
  } catch {
    return undefined;
  }
}

const intFlag = (v: Record<string, unknown>, name: string): number => {
  const s = required(v, name);
  if (!/^[0-9]{1,4}$/.test(s)) throw new UsageError(`--${name} must be a whole number`);
  return Number(s);
};

/**
 * `zforge review restart`: the self-restart of the review loop.
 * - `--change id --stage s --outcome success|failure|cancelled --iterations-used n --max-iterations m [--out-of-time yes|no] [--checks-more yes|no] [--ref branch] [--turn token] [--verified sig[+green|+accepted:n,...]] [--output file]`
 *   (the restart job, which alone has `actions: write`): when `shouldRestart` says so, starts the next run with
 *   `gh workflow run zforge.yml -f change=<id> --ref <default branch>` (`--ref`, else codeHost.defaultBranch). Prints what it decided.
 * - `--change id --count` (the run job of a dispatched run): adds one to `restarts` in ai-review.json, when there is one.
 * `run` is for tests.
 */
export async function reviewRestart(argv: string[], run: (args: string[]) => ReturnType<CommandRunner> = (a) => spawnRunner('gh', a)): Promise<number> {
  const v = parse(argv, {
    ...COMMON_OPTS, count: { type: 'boolean' }, stage: { type: 'string' }, outcome: { type: 'string' },
    'iterations-used': { type: 'string' }, 'max-iterations': { type: 'string' }, 'out-of-time': { type: 'string' }, ref: { type: 'string' },
    turn: { type: 'string' }, verified: { type: 'string' }, output: { type: 'string' }, 'checks-more': { type: 'string' },
  });
  const folder = folderFor(v);
  if (v['count'] === true) {
    requireInitialised(folder);
    const rec = latestRecord(folder);
    if (rec === null) {
      process.stdout.write('no review record: no restart counted\n');
      return 0;
    }
    const next: ReviewRecord = { ...rec, restarts: rec.restarts + 1 };
    writeEvidence(folder, REVIEW_RECORD, JSON.stringify(next, null, 2), secretValuesFrom());
    process.stdout.write(`restart ${next.restarts} counted\n`);
    return 0;
  }
  // '' is the output of a run that did not set it.
  const more = v['checks-more'] ?? '';
  if (more !== 'yes' && more !== 'no' && more !== '') throw new UsageError('--checks-more must be yes or no');
  const checksMore = more === 'yes';
  // With the checks' work left over the next run starts whatever the review loop did.
  const stage = checksMore ? 'await-checks' : required(v, 'stage');
  if (!(STAGES as readonly string[]).includes(stage)) throw new UsageError(`--stage ${JSON.stringify(stage)} is not a stage`);
  const outcome = required(v, 'outcome');
  if (outcome !== 'success' && outcome !== 'failure' && outcome !== 'cancelled') throw new UsageError('--outcome must be success, failure or cancelled');
  const ot = checksMore ? 'no' : v['out-of-time'] ?? 'no';
  if (ot !== 'yes' && ot !== 'no') throw new UsageError('--out-of-time must be yes or no');
  const cfg = config(v);
  // The default branch the workflow runs from: --ref (the event's default branch), else codeHost.defaultBranch.
  const ref = typeof v['ref'] === 'string' && v['ref'] !== '' ? v['ref'] : cfg.codeHost.defaultBranch;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref) || ref.includes('..')) throw new UsageError('--ref must be a branch name');
  const restart = shouldRestart({
    stage: stage as Stage, jobOutcome: outcome as JobOutcome, aiReviewEnabled: cfg.aiReview.enabled,
    iterationsUsed: checksMore ? 0 : intFlag(v, 'iterations-used'), maxIterations: checksMore ? 0 : intFlag(v, 'max-iterations'), outOfTime: ot === 'yes', checksMore,
  });
  if (!restart) {
    process.stdout.write('no restart\n');
    return 0;
  }
  // The merge line: the next run carries the same turn (anything that is no turn token is left out).
  const turn = typeof v['turn'] === 'string' && /^[0-9a-f]{32}$/.test(v['turn']) ? v['turn'] : undefined;
  // And the CODE SIG the run verified, so that the next run does not verify that code again, with what its review found.
  const verified = typeof v['verified'] === 'string' && VERIFIED_RE.test(v['verified']) ? v['verified'] : undefined;
  const r = await run(dispatchArgs(folder.changeId, ref, turn, verified));
  if (r.exitCode !== 0) throw new Blocked('could not start the next run (gh workflow run failed)', ['could not start the next run (gh workflow run failed)']);
  if (typeof v['output'] === 'string' && v['output'] !== '') appendFileSync(v['output'], 'restarted=yes\n');
  process.stdout.write(`restarted: zforge.yml from ${ref} for change ${folder.changeId}\n`);
  return 0;
}

/** Refusals of the reviewer's app commands are usage errors (exit 2); a refused request never goes out. */
function refused<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof ReviewHttpRefused) throw new UsageError(e.message);
    throw e;
  }
}

/** The wrappers' options. No `--config`: the origin always comes from the protected ./zforge.yaml. */
/** The most a --form/--form-file request body may hold. */
const FORM_CAP = 1024 * 1024;

function parseAppArgs(argv: string[], options: Record<string, { type: 'string' | 'boolean'; multiple?: boolean }>): { values: Record<string, unknown>; positionals: string[] } {
  try {
    const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
    return { values, positionals };
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

/** The app origin is off limits when the trusted step found its port already in use (see startApp): nothing is sent. */
function assertNotBlocked(): void {
  const m = blockedMarker();
  if (m !== '' && existsSync(m)) throw new UsageError("the app's port was already in use before the app was started; the app origin is not available for this review");
}

/** Refuses (exit 2) a request that would carry a secret value. Names nothing about the value. */
function refuseSecret(what: string, text: string, secrets: string[]): void {
  if (holdsSecret(text, secrets)) throw new UsageError(`the ${what} holds a secret value or a malformed %-escape; the request was not sent`);
}

/** The real path of `p` when it is inside `dir` (both resolved, symlinks followed); otherwise a usage error. */
function realInside(p: string, dir: string, what: string): string {
  let base: string;
  let file: string;
  try {
    base = realpathSync(resolve(dir));
    file = realpathSync(resolve(p));
  } catch {
    throw new UsageError(`${what} not found: ${p} (it must be a file under ${dir}/)`);
  }
  if (!file.startsWith(base + sep)) throw new UsageError(`${what} must be a file under ${dir}/`);
  return file;
}

/**
 * `zforge review http <METHOD> <path> [--data-file zforge-work/review/data/<file>] [--header "Name: value"]...`: the
 * reviewer's only HTTP access. The request goes to the `aiReview.e2e.ready` origin of ./zforge.yaml only (needs
 * `use: [api]`), with a 30 s timeout and no redirect followed; prints the status, the headers and up to 64 KB of body,
 * scrubbed. A request holding a secret value is refused before it is sent.
 */
export async function reviewHttp(argv: string[], deps: { fetchImpl?: FetchLike } = {}): Promise<number> {
  const { values, positionals } = parseAppArgs(argv, {
    'data-file': { type: 'string' }, header: { type: 'string', multiple: true },
    form: { type: 'string', multiple: true }, 'form-file': { type: 'string', multiple: true }, query: { type: 'string', multiple: true },
  });
  if (positionals.length !== 2) throw new UsageError('usage: zforge review http <METHOD> <path> [--query name=value]... [--data-file <file> | --form name=value... --form-file name=path...] [--header "Name: value"]...');
  const method = positionals[0]!.toUpperCase();
  if (!(HTTP_METHODS as readonly string[]).includes(method)) throw new UsageError(`METHOD must be one of ${HTTP_METHODS.join('|')}`);
  assertNotBlocked();
  const cfg = config({});
  const secrets = secretValuesFrom();
  // --query: the command may not hold `&`, so the CLI encodes each pair and joins them.
  const pairs = ((values['query'] as string[] | undefined) ?? []).map((q) => {
    const at = q.indexOf('=');
    if (at < 1) throw new UsageError('--query must be name=value with a name');
    try {
      const pair = `${encodeURIComponent(q.slice(0, at))}=${encodeURIComponent(q.slice(at + 1))}`;
      refuseSecret('query', pair, secrets);
      return pair;
    } catch (e) {
      if (e instanceof URIError) throw new UsageError('--query holds a character that cannot be encoded');
      throw e;
    }
  });
  const given = positionals[1]!;
  if (pairs.length > 0 && given.includes('#')) throw new UsageError('--query cannot be added to a path with a #');
  const path = pairs.length === 0 ? given : `${given}${given.includes('?') ? '&' : '?'}${pairs.join('&')}`;
  const url = refused(() => reviewUrl(path, reviewOrigin(cfg, 'api')));
  const headers = refused(() => ((values['header'] as string[] | undefined) ?? []).map(parseHeader));
  refuseSecret('path', given, secrets);
  for (const [, v] of headers) refuseSecret('header', v, secrets);
  let body: Uint8Array | undefined;
  if (typeof values['data-file'] === 'string') {
    body = readFileSync(realInside(values['data-file'], 'zforge-work/review/data', '--data-file'));
    refuseSecret('data file', Buffer.from(body).toString('utf8'), secrets);
  }
  const forms = (values['form'] as string[] | undefined) ?? [];
  const formFiles = (values['form-file'] as string[] | undefined) ?? [];
  if (forms.length + formFiles.length > 0) {
    if (body !== undefined) throw new UsageError('--form/--form-file cannot be combined with --data-file');
    if (headers.some(([k]) => k.toLowerCase() === 'content-type')) throw new UsageError('--form/--form-file set the Content-Type; do not pass a Content-Type --header');
    const boundary = `zforge-form-${randomBytes(16).toString('hex')}`;
    const parts: Buffer[] = [];
    const field = (spec: string, flag: string): [string, string] => {
      const at = spec.indexOf('=');
      const name = at < 0 ? '' : spec.slice(0, at);
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) throw new UsageError(`${flag} must be name=value with a name of letters, digits, _ . - (1 to 64)`);
      return [name, spec.slice(at + 1)];
    };
    for (const f of forms) {
      const [name, value] = field(f, '--form');
      refuseSecret('form value', value, secrets);
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    for (const f of formFiles) {
      const [name, path] = field(f, '--form-file');
      const real = realInside(path, 'zforge-work/review/data', '--form-file');
      if (!statSync(real).isFile()) throw new UsageError(`--form-file ${name}: ${path} is not a regular file`);
      if (statSync(real).size > FORM_CAP) throw new UsageError(`--form-file ${name}: ${path} is larger than ${FORM_CAP} bytes`);
      const content = readFileSync(real);
      refuseSecret('form file', content.toString('utf8'), secrets);
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${basename(real).replace(/[^A-Za-z0-9_. -]/g, '_')}"\r\nContent-Type: application/octet-stream\r\n\r\n`), content, Buffer.from('\r\n'));
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    body = Buffer.concat(parts);
    if (body.length > FORM_CAP) throw new UsageError(`the form is larger than ${FORM_CAP} bytes (1 MiB)`);
    headers.push(['Content-Type', `multipart/form-data; boundary=${boundary}`]);
  }
  const text = await httpRequest({ method: method as HttpMethod, url, headers, ...(body === undefined ? {} : { body }), secrets, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) });
  const status = /^HTTP (\d{3})/.exec(text);
  if (status !== null) appendReviewLog({ kind: 'http', method, path: path.slice(0, 200), status: Number(status[1]) });
  process.stdout.write(text);
  return 0;
}

/** The text of a burst file: a regular file of at most 1 MiB in zforge-work/review/data, with no link in its path. */
function readBurstFile(path: string): string {
  const real = realInside(path, 'zforge-work/review/data', 'the burst file');
  if (real !== join(realpathSync(process.cwd()), relative(process.cwd(), resolve(path)))) throw new UsageError('the burst file and its folders must not be links');
  const st = statSync(real);
  if (!st.isFile() || st.size > FORM_CAP) throw new UsageError(`the burst file must be a regular file of at most ${FORM_CAP} bytes`);
  return readFileSync(real, 'utf8');
}

/**
 * `zforge review burst zforge-work/review/data/<file>.json`: sends the file's requests (`{ "requests": [{ "method",
 * "path", "headers"?, "body"? }], "times"?: n }`, at most 50, at most 100 in total) all at once to the
 * `aiReview.e2e.ready` origin (needs `use: [api]`), probing the ready URL meanwhile, and prints what came back. Every
 * request passes the guards of `review http`; nothing is sent when one of them is refused.
 */
export async function reviewBurst(argv: string[], deps: { fetchImpl?: FetchLike; timeoutMs?: number; totalMs?: number } = {}): Promise<number> {
  const { positionals } = parseAppArgs(argv, {});
  if (positionals.length !== 1) throw new UsageError('usage: zforge review burst zforge-work/review/data/<file>.json');
  assertNotBlocked();
  const cfg = config({});
  const origin = refused(() => reviewOrigin(cfg, 'api'));
  const secrets = secretValuesFrom();
  const requests = refused(() => parseBurst(readBurstFile(positionals[0]!), origin, secrets));
  const r = await runBurst({ requests, ready: cfg.aiReview.e2e!.ready!, ...deps });
  for (const line of burstLog(r)) appendReviewLog(line);
  process.stdout.write(burstText(r, secrets));
  return 0;
}

/**
 * `zforge review screenshot <path> <n> [--playwright <dir>]`: saves a full-page screenshot of the `aiReview.e2e.ready`
 * origin's `path` (./zforge.yaml, needs `use: [browser]`) to zforge-work/e2e/review-e2e-<n>.png. The browser is the
 * trusted Playwright package at ZFORGE_PLAYWRIGHT_DIR (set by the trusted step) or `<dir>`, which must be outside the repository (the repository's own Playwright is
 * agent-writable); it runs without a shell or any credential, and every request off the origin is aborted.
 */
export async function reviewScreenshot(argv: string[], deps: { spawnImpl?: SpawnLike } = {}): Promise<number> {
  const { values, positionals } = parseAppArgs(argv, { playwright: { type: 'string' } });
  if (positionals.length !== 2) throw new UsageError('usage: zforge review screenshot <path> <n> --playwright <dir>');
  const n = /^[0-9]{1,2}$/.test(positionals[1]!) ? Number(positionals[1]) : NaN;
  if (!(n >= 1 && n <= 99)) throw new UsageError('the screenshot number must be 1 to 99');
  // The trusted step sets ZFORGE_PLAYWRIGHT_DIR for the reviewer run; the agent cannot change its own environment
  // through the allowed command line, so when it is set a different --playwright is refused.
  const fromEnv = process.env['ZFORGE_PLAYWRIGHT_DIR'];
  const flag = typeof values['playwright'] === 'string' ? values['playwright'] : undefined;
  if (fromEnv && flag !== undefined && resolve(flag) !== resolve(fromEnv)) throw new UsageError('--playwright differs from ZFORGE_PLAYWRIGHT_DIR');
  // In CI the trusted step always sets it; a flag alone there would be a path the agent chose.
  if (!fromEnv && flag !== undefined && process.env['CI']) throw new UsageError('in CI the Playwright install comes from ZFORGE_PLAYWRIGHT_DIR, not --playwright');
  const pw = fromEnv || flag;
  if (!pw) throw new UsageError('--playwright <dir> (or ZFORGE_PLAYWRIGHT_DIR) is required: a Playwright install outside the repository');
  let playwrightDir: string;
  let repo: string;
  try {
    playwrightDir = realpathSync(resolve(pw));
    repo = realpathSync(process.cwd());
  } catch {
    throw new UsageError(fromEnv ? 'the browser is not installed in this run (its install failed, see the workflow logs): review without screenshots, and say in e2e.md that the browser checks did not run' : `--playwright not found: ${pw}`);
  }
  if (playwrightDir === repo || playwrightDir.startsWith(repo + sep)) throw new UsageError('--playwright must be outside the repository');
  assertNotBlocked();
  const cfg = config({});
  const origin = refused(() => reviewOrigin(cfg, 'browser'));
  const url = refused(() => reviewUrl(positionals[0]!, origin));
  const secrets = secretValuesFrom();
  refuseSecret('path', positionals[0]!, secrets);
  mkdirSync(resolve('zforge-work/e2e'), { recursive: true });
  const r = await refused(() => runScreenshot({ url, origin, n, playwrightDir, cwd: process.cwd(), secrets, ...(deps.spawnImpl ? { spawnImpl: deps.spawnImpl } : {}) }));
  if (r.exitCode !== 0) throw new Blocked('the screenshot failed', ['the screenshot failed', ...r.output.split('\n').slice(-20)]);
  appendReviewLog({ kind: 'screenshot', path: positionals[0]!.slice(0, 200), n, status: null });
  process.stdout.write(`${screenshotPath(n)}\n`);
  return 0;
}

/** The e2e settings of ./zforge.yaml (no --config, as for `review http`). */
function e2eConfig(): NonNullable<ReturnType<typeof config>['aiReview']['e2e']> {
  const cfg = config({});
  if (!cfg.aiReview.enabled || cfg.aiReview.e2e === undefined) throw new UsageError('aiReview.e2e is not configured in ./zforge.yaml');
  return cfg.aiReview.e2e;
}

/** `--as`, `--proxy`, `--tree` and `--out` of `review e2e`: all four or none, and none with `stop`. */
function otherAccount(v: Record<string, unknown>, sub: 'start' | 'stop' | 'command'): OtherAccount | undefined {
  const given = ['as', 'proxy', 'tree', 'out'].filter((k) => v[k] !== undefined).length;
  if (given === 0) return undefined;
  if (sub === 'stop') throw new UsageError('review e2e stop takes no --as, --proxy, --tree or --out');
  const tree = v['tree'];
  const out = v['out'];
  if (given !== 4 || typeof tree !== 'string' || typeof out !== 'string') throw new UsageError('--as, --proxy, --tree and --out go together');
  if (!isAbsolute(tree) || !isAbsolute(out)) throw new UsageError('--tree and --out must be absolute paths');
  return { as: runAsFrom(v)!, tree, out };
}

/**
 * `zforge review e2e start|stop|command`: the trusted step's app runner. Reads ./zforge.yaml only.
 * - `start`: starts `aiReview.e2e.start` in its own process group with the run-tests minimal environment and waits for
 *   `ready`. Writes zforge-work/e2e/app.pid and app.log; when the app is not ready in `readyTimeoutSeconds` it is
 *   stopped and the single high finding is written to zforge-work/review/e2e-start-findings.json (a copy, for a
 *   person; nothing reads it back) and printed on stdout as `start-finding=<one-line JSON list>`, then the fixed last
 *   line `app-started=no` (exit 0). The CI step takes the fact from that stdout, never from a file the change's code
 *   can reach; review record gets it as --app-started no and --start-findings.
 * - `stop`: kills the app's process group (pid from app.pid).
 * - `command`: runs `aiReview.e2e.command` (minimal environment) and writes its scrubbed output and exit code to
 *   zforge-work/e2e/command.txt; a failing command is data, not an error (exit 0).
 *
 * `start` and `command` with `--as <account> --proxy <url> --tree <abs> --out <abs>` (network limits; all four or none):
 * the app or command runs as that account in `--tree` (passed on, never opened here), app.log and command.txt are
 * opened in `--out` by openOutput, and nothing is written under zforge-work/ (no app.pid, no start-findings copy).
 * zforge.yaml is still the one of the current folder.
 */
export async function reviewE2e(argv: string[]): Promise<number> {
  const { values, positionals } = parseAppArgs(argv, { as: { type: 'string' }, proxy: { type: 'string' }, tree: { type: 'string' }, out: { type: 'string' } });
  const sub = positionals[0];
  if (positionals.length !== 1 || (sub !== 'start' && sub !== 'stop' && sub !== 'command')) throw new UsageError('usage: zforge review e2e start|command [--as <account> --proxy <url> --tree <dir> --out <dir>] | stop');
  const other = otherAccount(values, sub);
  const cwd = process.cwd();
  if (sub === 'stop') {
    const pidFile = resolve(APP_PID);
    if (!existsSync(pidFile)) {
      process.stdout.write('no app to stop\n');
      return 0;
    }
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    stopApp(pid);
    rmSync(pidFile, { force: true });
    process.stdout.write('app stopped\n');
    return 0;
  }
  const e2e = e2eConfig();
  const secrets = secretValuesFrom();
  if (other === undefined) mkdirSync(resolve(E2E_DIR), { recursive: true });
  if (sub === 'command') {
    if (e2e.command === undefined) throw new UsageError('aiReview.e2e.command is not configured');
    const home = other === undefined ? resolve(E2E_DIR, 'home') : homeFor(other.as, 'zforge-app-').home;
    const env = { ...minimalEnv(home, process.env, other !== undefined), ...(other?.as.proxy === undefined ? {} : proxyEnv(other.as.proxy)), ...forwardedEnv(process.env) };
    // Opened before the command runs: a folder or file that cannot be trusted stops it first.
    const fd = other === undefined ? undefined : openOutput(other.out, 'command.txt');
    const r = await runCheck(e2e.command, cwd, env, undefined, other);
    const text = scrubSecrets(`$ ${e2e.command}\n${r.output}\n[exit ${r.exitCode}]\n`, secrets);
    if (fd === undefined) writeFileSync(resolve(COMMAND_OUT), text);
    else {
      writeFileSync(fd, text);
      closeSync(fd);
    }
    appendReviewLog({ kind: 'command', exit: r.exitCode });
    process.stdout.write(`e2e command exited ${r.exitCode}\n`);
    return 0;
  }
  if (e2e.start === undefined || e2e.ready === undefined) throw new UsageError('aiReview.e2e.start and aiReview.e2e.ready must be configured');
  refused(() => assertLocalReady(e2e.ready!));
  if (other === undefined) rmSync(resolve(START_FINDINGS), { force: true });
  const r = await startApp({ cmd: e2e.start, ready: e2e.ready, timeoutMs: e2e.readyTimeoutSeconds * 1000, cwd, env: process.env, ...(other === undefined ? {} : { other }) });
  if (r.ok) {
    // As another account the trusted step stops the app by account, so no pid file.
    if (other === undefined) writeFileSync(resolve(APP_PID), `${r.pid}\n`);
    process.stdout.write(`app ready (pid ${r.pid}${other === undefined ? `; log ${APP_LOG}` : ''})\n`);
    return 0;
  }
  const marker = blockedMarker();
  if (r.portInUse === true && marker !== '') writeFileSync(marker, 'port in use\n', other === undefined ? {} : { flag: 'wx' });
  if (other === undefined) {
    mkdirSync(resolve('zforge-work/review'), { recursive: true });
    writeFileSync(resolve(START_FINDINGS), JSON.stringify([r.finding], null, 2));
  }
  process.stdout.write(other === undefined ? `the app did not start (finding in ${START_FINDINGS})\n` : 'the app did not start\n');
  process.stdout.write(`start-finding=${JSON.stringify([r.finding])}\napp-started=no\n`);
  return 0;
}

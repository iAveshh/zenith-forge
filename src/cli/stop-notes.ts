/**
 * Trusted, workflow only: the comments of a stop that name the reason and the next step.
 * `zforge verify-note`: the verification of a verify run was not recorded. `zforge deploy-note`: what the deploy did.
 * The test and deploy output is the branch's code talking, so it is quoted and cleaned like any agent's text.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scrubSecrets } from '../evidence/scrub.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { wasVerified } from '../github/command.js';
import { box, stopText } from '../github/layout.js';
import { requiredChecksNote } from '../github/required-checks-note.js';
import { clean, oneLine } from '../review/findings.js';
import { COMMON_OPTS, config, folderFor, parse, required } from './context.js';
import { ghClient } from './stage.js';
import { mergeHow } from './pr-state.js';

const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g;
const OUTPUT_LINES = 10;
const OUTPUT_CHARS = 1000;
const NAMES = 5;
const NAME_CHARS = 200;

/** The readable lines of a command's output. Secrets go first, on the whole text: one can span lines. */
const readable = (text: string, secrets: string[]): string[] =>
  scrubSecrets(text.replace(ANSI_RE, ''), secrets).split(/\r\n?|\n/).map(oneLine).filter((l) => l !== '');

/** A code block its content cannot close (the backtick run is longer than any in it): no link, picture or tag in it is live. */
const quote = (lines: string[], secrets: string[]): string => {
  const shown = lines.map((l) => clean(l, OUTPUT_CHARS, secrets)).join('\n');
  const fence = '`'.repeat(Math.max(3, ...[...shown.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}text\n${shown}\n${fence}`;
};

/** The last lines, at most `count` and OUTPUT_CHARS. */
function lastLines(lines: string[], count = OUTPUT_LINES): string[] {
  const out: string[] = [];
  let room = OUTPUT_CHARS;
  for (const l of lines.slice(-count).reverse()) {
    if (room <= 0) break;
    out.unshift(l.slice(-room));
    room -= l.length;
  }
  return out;
}

/** The shapes of a failing test's name, the most telling first: only the first group that matches anything counts. */
const SHAPES: RegExp[][] = [
  [
    /^FAIL (.+? > .+)$/, // vitest
    /^FAILED (\S+::.+?)(?: - .*)?$/, // pytest
    /^--- FAIL: (\S+)/, // go
    /^test (\S+) \.\.\. FAILED$/, // cargo
    /^(?:\[ERROR\] )?(\S+) .*<<< (?:FAILURE|ERROR)!$/, // Maven surefire
    /^(\S+ > .+) FAILED$/, // Gradle
    /^Failed (.+?) \[(?:< )?\d+ ?(?:ms|s|m|h)\b[^[\]]{0,20}\]$/, // dotnet test
    /^\[xUnit\.net [\d:.]+\] (.+) \[FAIL\]$/, // xunit under dotnet test
    /^failed (.+) \((?:\d+[dhms] )*\d+ms\)$/, // dotnet test with Microsoft.Testing.Platform
  ],
  [/^● (?!Console$)(.+)$/, /^[✗✘×✖] (.+)$/, /^not ok \d+ - (.+)$/],
  [/^FAIL (\S+)$/],
];

export function failingTests(output: string, secrets: string[] = []): string[] {
  const lines = readable(output, secrets).map((l) => l.slice(0, 1000));
  for (const shapes of SHAPES) {
    const names = lines.flatMap((l) => {
      const name = shapes.map((re) => re.exec(l)?.[1]).find((n) => n !== undefined);
      // Without the run time some runners put after a name.
      return name === undefined ? [] : [name.replace(/ \(?\d+(?:\.\d+)? ?m?s\)?$/, '').slice(0, NAME_CHARS)];
    });
    if (names.length > 0) return [...new Set(names)];
  }
  return [];
}

/** What the test output says, as a quoted block: the failing tests, or else its last lines; '' for no output. */
export function outputBlock(output: string, secrets: string[]): string {
  const names = failingTests(output, secrets);
  if (names.length > 0) return `Failing tests:\n\n${quote(names.slice(0, NAMES), secrets)}${names.length > NAMES ? `\n\nand ${names.length - NAMES} more` : ''}`;
  const last = lastLines(readable(output, secrets), 5);
  return last.length === 0 ? '' : `The end of the test output:\n\n${quote(last, secrets)}`;
}

export interface VerifyNote {
  id: string;
  why: string;
  /** test-output.txt, when the trusted tests failed. */
  output?: string | undefined;
  defaultBranch: string;
  /** What to do, when the reason has its own step. */
  act?: string | undefined;
  /** The change was verified before: only then does `/zforge fix` run. */
  verifiedOnce: boolean;
  secrets: string[];
}

export function verifyNote(o: VerifyNote): string {
  const why = clean(oneLine(o.why), 2000, o.secrets);
  const said = `The verification was not recorded: ${why}.`;
  if (o.output === undefined) {
    // The act follows "What to do:", so it starts in lower case.
    const todo = (o.act && o.act[0]!.toLowerCase() + o.act.slice(1)) || (why.includes('/zforge') ? 'do what the reason below says.' : 'comment `/zforge` to run verify again.');
    return stopText({ why: 'the change is not marked as verified', todo, more: said });
  }
  const push = `push a fix to \`zforge/${o.id}\` and comment \`/zforge\``;
  const next = o.verifiedOnce
    ? `comment \`/zforge fix <what to do>\`, or ${push}.`
    : `${push}. \`/zforge fix\` works only after a change was verified once.`;
  const other = `If this change is not the cause, comment \`/zforge\` to run verify again. If the cause is on \`${o.defaultBranch}\` and is fixed there, comment \`/zforge update\` to bring the fix in.`;
  return stopText({
    why: 'the trusted tests failed, so the change is not marked as verified',
    todo: next,
    more: [outputBlock(o.output, o.secrets), other, said].filter((p) => p !== '').join('\n\n'),
  });
}

export interface DeployNote {
  id: string;
  /** deploy.json of this deploy. */
  record: { success?: unknown; exitCode?: unknown; timedOut?: unknown; startedAt?: unknown; finishedAt?: unknown; output?: unknown };
  secrets: string[];
  /** The default branch, when it requires status checks. */
  checksOn?: string | undefined;
  /** The branch still holds the deployed code: merging is then the next step. */
  current?: boolean;
  /** The pull request was closed or merged while the deploy waited: nothing is asked. */
  closed?: boolean;
  mergeLine?: boolean;
  runUrl?: string | undefined;
}

export function deployNote(o: DeployNote): string {
  const r = o.record;
  const see = `\`zforge-evidence/${o.id}/deploy.json\``;
  if (r.success === true) {
    if (o.closed === true) return ['**Deployed.**', 'The pull request was closed or merged before the deploy finished.', `The deploy record is ${see}.`].join('\n\n');
    const next = o.current === true
      ? box('IMPORTANT', `**Your turn: merge this change.** ${mergeHow(o.mergeLine === true)}`)
      : 'Before you merge, look at the newest zforge comment: the branch may have changed since this deploy.';
    return ['**Deployed.**', next, ...(o.checksOn === undefined ? [] : [requiredChecksNote(o.checksOn)]), `The deploy record is ${see}.`].join('\n\n');
  }
  const seconds = Math.round((Date.parse(String(r.finishedAt)) - Date.parse(String(r.startedAt))) / 1000);
  const how = r.timedOut === true ? `was stopped after ${Number.isFinite(seconds) ? `${seconds} seconds` : 'its time limit'}`
    : typeof r.exitCode === 'number' ? `ended with exit code ${r.exitCode}` : 'was killed before it ended';
  const last = lastLines(readable(typeof r.output === 'string' ? r.output : '', o.secrets));
  const log = o.runUrl !== undefined && /^https?:\/\/[\w.:/-]+$/.test(o.runUrl) ? ` and the [run log](${o.runUrl})` : '';
  return stopText({
    why: 'the deploy failed',
    // A closed pull request refuses every zforge command.
    todo: `check whether the version from before still runs: zforge does not know. ${o.closed === true
      ? 'For more work, reopen the pull request or open a follow-up ticket.'
      : 'Then comment `/zforge` to deploy the same code again, or `/zforge fix <what to do>` to change the code first (zforge verifies it and deploys it).'}`,
    more: [
      `The deploy command ${how}. See ${see}${log}.`,
      last.length === 0 ? 'The deploy command printed nothing.' : `The end of the deploy command's output:\n\n${quote(last, o.secrets)}`,
    ].join('\n\n'),
  });
}

const secretsFor = (deploySecrets: string[]): string[] => [...secretValuesFrom(), ...deploySecrets.map((n) => process.env[n] ?? '')];

export async function verifyNoteCmd(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, why: { type: 'string' }, 'only-tests': { type: 'boolean' }, base: { type: 'string' }, act: { type: 'string' } });
  const folder = folderFor(v);
  const cfg = config(v);
  const secrets = secretsFor(cfg.deploy.secrets);
  const output = (): string => readFileSync(join(folder.root, 'test-output.txt'), 'utf8');
  if (v['only-tests'] === true) {
    const block = outputBlock(output(), secrets);
    if (block !== '') process.stdout.write(`\n\n${block}\n`);
    return 0;
  }
  const why = required(v, 'why');
  // Verify runs again on the formatted code, so this is no stop: the workflow's own sentence is posted.
  if (why.startsWith("zforge's format step")) return 0;
  let verifiedOnce = false;
  const base = v['base'];
  try {
    if (typeof base === 'string' && /^[0-9a-f]{40}$/.test(base)) verifiedOnce = wasVerified(execFileSync('git', ['log', '--format=%B', `${base}..HEAD`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
  } catch {
    // Unknown reads as never verified: a push works in both cases.
  }
  process.stdout.write(`${verifyNote({ id: folder.changeId, why, output: why.startsWith('the trusted tests failed') ? output() : undefined, act: typeof v['act'] === 'string' && v['act'] !== '' ? v['act'] : undefined, defaultBranch: cfg.codeHost.defaultBranch, verifiedOnce, secrets })}\n`);
  return 0;
}

export async function deployNoteCmd(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, commit: { type: 'string' }, current: { type: 'boolean' }, closed: { type: 'boolean' }, 'run-url': { type: 'string' } });
  const folder = folderFor(v);
  const cfg = config(v);
  const record = JSON.parse(readFileSync(join(folder.root, 'deploy.json'), 'utf8')) as DeployNote['record'] & { commit?: unknown };
  // An older record (a deploy that stopped before it wrote one) says nothing about this run.
  if (record.commit !== required(v, 'commit')) throw new Error('deploy.json is not the record of this deploy');
  let checksOn: string | undefined;
  if (record.success === true) {
    // null: none, or the rules cannot be read; then nothing is said.
    const rules = await (async () => ghClient(v).requiredChecks(cfg.codeHost.defaultBranch))().catch(() => null);
    if (rules !== null) checksOn = cfg.codeHost.defaultBranch;
  }
  process.stdout.write(`${deployNote({ id: folder.changeId, record, secrets: secretsFor(cfg.deploy.secrets), checksOn, current: v['current'] === true, closed: v['closed'] === true, mergeLine: cfg.mergeLine.enabled, runUrl: typeof v['run-url'] === 'string' ? v['run-url'] : undefined })}\n`);
  return 0;
}

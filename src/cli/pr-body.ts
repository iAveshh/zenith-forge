/**
 * The pull request's title and body (trusted: zforge builds them, never the agent): what the reader must do, a table of
 * what zforge measured itself, the ticket, pr.md's title and sections, then folds with the details. pr.md is
 * agent-written text: it is used only when it meets the standard, and is scrubbed, de-mentioned and capped.
 */
import { cell, fold, tameFences } from '../github/layout.js';
import { SIGNATURE, signed } from '../github/signature.js';
import { closeSync, existsSync, openSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ZforgeConfig } from '../config/schema.js';
import { checkDocument, criteriaTexts, sectionsOf, specTitle, verifiedPoints } from '../evidence/document.js';
import { defang, sliceSafe, unlink, unmention } from '../github/safe-text.js';
import { PR_SOURCES } from './pr-sources.js';
import { stateBox, type PrState, type StateFacts } from './pr-state.js';
import { codeSig } from '../local/trusted-facts.js';
import { answeredIds, blockingFindings, decisionEntry, parseIdMap, parseReviewRecord, type ReviewRecord } from '../review/records.js';
import { scrubSecrets } from '../evidence/scrub.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import type { RoadFacts } from '../road/road.js';
import { skippedLine } from '../road/texts.js';
import { COMMON_OPTS, config, folderFor, parse, required } from './context.js';
import { GhCliClient } from '../github/client.js';
import { relationFacts } from '../github/relations.js';
import { decodeFacts } from '../jira/relations.js';
import { bareGit, baseLine, measure } from '../git/branch-update.js';
import { PROTECTED_PATHS } from '../install/install.js';
import { spawnRunner } from './runner.js';
import { isJiraChange, issueNumberOf } from '../change-id.js';
import { networkFactLine, networkRecordSchema } from '../net/report.js';
import { spendText } from '../evidence/spend.js';
import { checksRows } from '../checks/table.js';
import { scanCovered } from '../scan/covered.js';
import { parseScanRecord } from '../scan/record.js';
import { scanSection } from '../scan/table.js';
import { INTEGRITY_LINE_MAX, integrityLines, testIntegrity, type TestIntegrity } from '../evidence/test-integrity.js';

/** GitHub's limit on a pull request body, in characters. */
export const PR_BODY_MAX = 65_536;
const TITLE_MAX = 256;
/** Changed lines above which the body carries a warning (owner-accepted; Google gives no hard limit). */
const LARGE = 400;
/** No evidence file read here is larger (spec.md and pr.md are refused above 5 MiB on the branch anyway). */
export const READ_MAX = 5 << 20;

/** The file's text (at most READ_MAX bytes), or null when it cannot be read. Never throws. */
function readText(path: string, whole = false): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(READ_MAX);
    let n = 0;
    for (let r = 1; r > 0 && n < READ_MAX; n += r) r = readSync(fd, buf, n, READ_MAX - n, null);
    return whole && n >= READ_MAX ? null : buf.subarray(0, n).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** A diff file's whole text, or null when it cannot be read or has READ_MAX bytes or more (a cut patch is unknown). */
export const readPatch = (path: string): string | null => readText(path, true);

/**
 * A path from the diff in the facts block (the builder's text): one short line where every character but a letter,
 * digit, `.`, `_`, `/`, space or `-` is `?`, so no link, bold, image, HTML, mention, issue reference, bidi control or
 * parenthesis can render.
 */
const safePath = (p: string): string => oneLine(p, 120).replace(/[^A-Za-z0-9._/ -]/g, '?');

function json(text: string | null): Record<string, unknown> | null {
  try {
    const v: unknown = text === null ? null : JSON.parse(text);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A Conventional Commits type at the start of a title, with its optional scope and `!`. */
const CONVENTIONAL = /^((?:feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([^()]*\))?!?):\s*(?=\S)/i;

/** One line of untrusted text: control characters out, whitespace collapsed, at most `max` characters. */
const oneLine = (s: string, max: number): string => sliceSafe(s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim(), max);

/** The Jira id of the configured key in the spec title: its first token matching ^KEY-[1-9][0-9]*$ (Ruling 3). */
function jiraId(spec: string | null, key: string | undefined): string | null {
  const t = key === undefined || spec === null ? null : specTitle(spec);
  if (t === null) return null;
  const re = new RegExp(`^${key}-[1-9][0-9]*$`);
  return t.title.split(/[\s(),]+/).find((w) => re.test(w)) ?? null;
}

/** The Size row's text from `git diff --numstat` output (binary files count as files with no lines); null: unknown. */
function size(numstat: string | null): string {
  if (numstat === null) return 'Not known';
  let add = 0;
  let del = 0;
  let files = 0;
  for (const line of numstat.split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t./.exec(line);
    if (m === null) continue;
    files++;
    add += m[1] === '-' ? 0 : Number(m[1]);
    del += m[2] === '-' ? 0 : Number(m[2]);
  }
  const text = `${add} ${add === 1 ? 'line' : 'lines'} added, ${del} removed, in ${files} ${files === 1 ? 'file' : 'files'}`;
  return add + del > LARGE
    ? `⚠️ ${text}. More than ${LARGE} changed lines is hard to review well. Split the feature into sub-issues of one parent issue (one pull request each).`
    : text;
}

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** `title` without a Jira id of project `key`: a leading token, or one in a trailing `(…)` part or `, ID` part. */
function withoutJira(title: string, key: string): string {
  const id = `${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[1-9][0-9]*`;
  const out = title
    .replace(new RegExp(`^${id}(?=\\s|$)\\s*`), '')
    .replace(new RegExp(`\\s*\\(\\s*${id}\\s*\\)\\s*$`), '')
    .replace(new RegExp(`\\s*\\(([^()]*?),\\s*${id}\\s*\\)\\s*$`), ' ($1)')
    .replace(new RegExp(`\\s*\\(\\s*${id}\\s*,\\s*([^()]*)\\)\\s*$`), ' ($1)')
    .replace(new RegExp(`,\\s*${id}\\s*$`), '')
    .trim();
  return out === '' ? title : out;
}

/**
 * For Conventional Commits titles, where the key goes to the end: `title` also without a leading `KAN-6:` or `[KAN-6]`.
 */
function withoutJiraLead(title: string, key: string): string {
  const id = `${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[1-9][0-9]*`;
  // The key, then what joins it to the rest: a colon, or a dash that stands alone.
  const out = title.replace(new RegExp(`^(?:\\[\\s*${id}\\s*\\]|${id}(?=:|\\s|$))\\s*(?:(?::|[-\u2013\u2014](?=\\s|$))\\s*)?`), '');
  return out === '' ? title : withoutJira(out, key);
}

export { PR_SOURCES, defang, sliceSafe, unlink, unmention };

/** The longest criterion or check named in a table cell. */
const POINT_MAX = 300;
const COMMAND_MAX = 300;

/** One code span, whatever the text holds. */
function code(text: string): string {
  const run = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = '`'.repeat(run + 1);
  return run === 0 ? `${ticks}${text}${ticks}` : `${ticks} ${text} ${ticks}`;
}

/** A table of names and values; the values are made safe for a cell here. */
const table = (head: [string, string], rows: [string, string][]): string =>
  [`| ${head[0]} | ${head[1]} |`, '|---|---|', ...rows.map(([n, v]) => `| **${n}** | ${cell(v)} |`)].join('\n');

/**
 * "What the ticket asked" and "AI review", from ai-review.json only when it reviewed exactly this code. Without that
 * file no review ran yet, so nothing is said about the ticket's points.
 */
function reviewRows(written: boolean, record: ReviewRecord | null, decisions: string | null, sig: string): [string, string][] {
  if (!written) return [['AI review', 'Not reviewed yet']];
  if (record === null || record.codeSig !== sig) {
    return [['What the ticket asked', 'Not reviewed yet for the newest code'], ['AI review', 'Not reviewed yet for the newest code']];
  }
  const out: [string, string][] = [];
  const all = [...record.findings, ...record.bodyOnly];
  const criteria = record.criteria ?? [];
  if (criteria.length > 0) {
    const of = (v: string): number => criteria.filter((c) => c.verdict === v).length;
    const [met, not, un] = [of('met'), of('not-met'), of('unverified')];
    const left = [...(not > 0 ? [`${not} not met`] : []), ...(un > 0 ? [`${un} not checked`] : [])];
    out.push(['What the ticket asked', `${left.length > 0 ? '⚠️ ' : ''}${met} of ${criteria.length} points met${left.length > 0 ? ` (${left.join(', ')})` : ''}, checked by the AI reviewer`]);
  }
  const answers = parseIdMap(json(decisions) ?? {}, decisionEntry) ?? {};
  const answered = answeredIds(answers, all);
  const asked = all.filter((f) => f.severity === 'decision' && f.status === 'open' && !answered.has(f.id)).length;
  const open = blockingFindings(record).length;
  const waiting = [...(open > 0 ? [`${open} ${open === 1 ? 'finding' : 'findings'} open`] : []), ...(asked > 0 ? [`${asked} ${asked === 1 ? 'decision' : 'decisions'} open`] : [])];
  out.push(['AI review', waiting.length > 0 ? `⚠️ ${waiting.join(', ')}` : record.green ? 'Approved, nothing open' : '⚠️ Not approved']);
  return out;
}

/** An agent's text shortened to `max`: a cut never leaves a fence open. */
function cutText(text: string, max: number): string {
  return tameFences(text.length <= max ? text : sliceSafe(text, max));
}

/** "**Why:** text", with the text on its own lines when it starts as a block. */
const why = (text: string): string => (/^(?:[-*+>#|]|\d+[.)]|`{3}|~{3}|\s)/.test(text) ? `**Why:**\n\n${text}` : `**Why:** ${text}`);

function scanOf(scan: { text: string | null; covered: boolean }, config: ZforgeConfig, secrets: string[]): ReturnType<typeof scanSection> {
  const record = scan.text === null ? null : parseScanRecord(scan.text);
  const why = scan.text === null ? undefined : record === null ? 'the scan record could not be read' : scan.covered ? undefined : 'the newest commits have not been scanned yet';
  return scanSection(record, config, { secrets, ...(why === undefined ? {} : { why }) });
}

/**
 * The scan's record of `tip` and whether it covers that commit, read in the repository `gitDir`. `own`: the record of the
 * run's own scan, which a clean scan does not commit; it counts only where it covers the tip.
 */
export async function scanOfTip(git: (args: string[]) => Promise<string | null>, gitDir: string, tip: string, id: string, own: string | null = null): Promise<{ text: string | null; covered: boolean }> {
  const covers = async (text: string | null): Promise<boolean> => {
    const record = text === null ? null : parseScanRecord(text);
    return record !== null && await scanCovered(record, { gitDir, tip, change: id });
  };
  if (own !== null && await covers(own)) return { text: own, covered: true };
  const text = await git(['cat-file', 'blob', `${tip}:zforge-evidence/${id}/security-scan.json`]).catch(() => null);
  return { text, covered: await covers(text) };
}

/**
 * `files`, when given, are the evidence files' texts (null: absent) and `evidenceDir` is not read: a local run reads
 * them from the committed tip.
 */
export function buildPrText(o: {
  id: string; evidenceDir: string; numstat: string | null; config: ZforgeConfig; secrets: string[];
  files?: Partial<Record<(typeof PR_SOURCES)[number], string | null>>;
  /** Item 5: the relation lines (relationLines: zforge-built from API data, titles already defanged). */
  relations?: string[];
  /** Item 8: the measured "Base:" line (baseLine). */
  baseLine?: string;
  /** The test-integrity facts of the diff (null: unknown). Absent (an older workflow): no row. */
  integrity?: TestIntegrity | null;
  /** The network lines (networkFactLine, or the unknown line). Absent (an older workflow, or the limit off): none. */
  network?: string[];
  /** Where the run stopped; absent: no box. */
  state?: PrState;
  /** The CODE SIG of the commit the text is built from; absent: nothing is said about reviews. */
  code?: string;
  /** The CODE SIG of the commit deploy.json names. */
  deployedCode?: string;
  /** owner/name, to link the record files on the zforge branch. */
  repo?: string;
  /** The road of a small ticket (the `road` fact). */
  road?: RoadFacts | undefined;
  /** security-scan.json of the tip (null: none) and whether it covers the tip. Absent: nothing is said about the scan. */
  scan?: { text: string | null; covered: boolean };
  /** checks.json of the tip (null: none). Absent: nothing is said about the lint and type checks. */
  checks?: { text: string | null };
}): { title: string; body: string; ready: boolean } {
  const read = (n: (typeof PR_SOURCES)[number]): string | null => (o.files ? (o.files[n] ?? null)?.slice(0, READ_MAX) ?? null : readText(join(o.evidenceDir, n)));
  const clean = (s: string): string => unmention(scrubSecrets(s, o.secrets));
  const pr = read('pr.md');
  const spec = read('spec.md');
  const ready = pr !== null && checkDocument('pr', pr).length === 0;
  const meta = json(read('meta.json'));
  const tier = typeof meta?.['tier'] === 'string' && /^(low|medium|high)$/.test(meta['tier']) ? meta['tier'] : 'unknown';
  const issue = issueNumberOf(o.id)?.toString() ?? null;
  // A Jira change's id is its Jira key: the Jira line comes from the id, never from agent-written text.
  const jira = o.config.jira?.tickets === true && isJiraChange(o.id, o.config.jira.projectKey) ? o.id : jiraId(spec, o.config.jira?.projectKey);
  const tr = json(read('test-result.json'));
  const codes = Array.isArray(tr?.['exitCodes']) && tr['exitCodes'].length === 2 && tr['exitCodes'].every((c) => Number.isInteger(c)) ? (tr['exitCodes'] as number[]) : null;
  const command = typeof tr?.['command'] === 'string' && Number.isInteger(tr['exitCode']) ? oneLine(tr['command'], COMMAND_MAX) : null;
  const exit = command === null ? null : (tr!['exitCode'] as number);
  // The result may be of an earlier version: it counts for this code only when its record names it.
  const ranOn = typeof tr?.['codeSig'] === 'string' && /^[0-9a-f]{64}$/.test(tr['codeSig']) ? tr['codeSig'] : null;
  const stale = o.code !== undefined && ranOn !== null && ranOn !== o.code;
  const current = o.code === undefined || ranOn === o.code;
  const passedText = tr?.['flaky'] === true && codes !== null ? `Passed on the second try (flaky: the first run ended with exit code ${codes[0]})` : 'Passed';
  const tests = tr?.['untrusted'] === true ? 'Not known: the test record was not written by zforge'
    : exit === null ? 'Not run yet'
    : stale ? `${exit !== 0 ? '⚠️ Failed' : 'Passed'} for an earlier version of the code. Not tested yet for the newest.`
      // A record of an earlier release names no code.
      : `${exit !== 0 ? `⚠️ Failed (exit code ${exit})` : passedText}${current ? '' : ' in the last test run'}`;
  const base = json(read('baseline.json'));
  const baseRed = base?.['measured'] === true && Number.isInteger(base['exitCode']) && base['exitCode'] !== 0;
  const evidence = `zforge-evidence/${o.id}/`;
  const url = (file: (typeof PR_SOURCES)[number]): string | null =>
    o.repo === undefined || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(o.repo) || read(file) === null ? null : `https://github.com/${o.repo}/blob/zforge/${o.id}/${evidence}${file}`;

  // The state box.
  const record = parseReviewRecord(json(read('ai-review.json')));
  const deploy = json(read('deploy.json'));
  const facts: StateFacts = {
    id: o.id,
    lowerRisk: tier === 'low' || tier === 'medium',
    tested: exit === 0 && current,
    planned: (read('plan.md') ?? '').trim() !== '',
    built: (read('test-output.txt') ?? '').trim() !== '',
    reviewed: o.code !== undefined && record?.green === true && record.codeSig === o.code,
    deployed: deploy?.['success'] !== true || o.code === undefined || o.deployedCode === undefined ? 'no' : o.deployedCode === o.code ? 'yes' : 'older',
    link: (file) => url(file as (typeof PR_SOURCES)[number]),
  };
  const state = o.state === undefined ? '' : stateBox(o.state, o.config, facts);

  // What zforge measured. A problem stands in the table; a normal fact in the fold below.
  const behind = o.baseLine?.replace(/^Base: /, '');
  const conflicts = behind !== undefined && behind.includes('conflicts');
  const network = (o.network ?? []).map((l) => {
    const at = l.indexOf(': ');
    return [l.slice(0, at), l.slice(at + 2)] as [string, string];
  });
  const unknownNet = network.filter(([, v]) => v.startsWith('unknown'));
  const integrity = o.integrity === undefined ? null : integrityLines(o.integrity, safePath)[0]!;
  const existing = integrity === null ? null
    : integrity.startsWith('Test integrity:') ? 'None removed, renamed or skipped'
      : `⚠️ ${capital(integrity.replace(/^Warning: test integrity: /, ''))}`;
  const scanned = o.scan === undefined ? null : scanOf(o.scan, o.config, o.secrets);
  const rows: [string, string][] = [
    ['Risk level', tier === 'unknown' ? 'Not known' : capital(tier)],
    ['Tests and build', tests],
    ...(o.config.aiReview.enabled && o.code !== undefined ? reviewRows(read('ai-review.json') !== null, record, read('ai-review-decisions.json'), o.code) : []),
    ...(existing === null ? [] : [['Existing tests', sliceSafe(clean(existing), INTEGRITY_LINE_MAX)] as [string, string]]),
    ...(o.checks === undefined ? [] : checksRows(o.checks.text, { stack: o.config.stack, code: o.code, secrets: o.secrets })),
    ...(scanned === null ? [] : [scanned.row]),
    ['Size', size(o.numstat)],
    ...(baseRed ? [['Before this change', `⚠️ The tests already failed on the branch (exit code ${String(base['exitCode'])}), so not every failure is this change's`] as [string, string]] : []),
    ...(conflicts ? [['Branch', `⚠️ ${clean(behind!)}`] as [string, string]] : []),
    ...unknownNet.map(([n, v]) => [n, `⚠️ ${clean(capital(v))}`] as [string, string]),
  ];
  const links = [
    ...([['spec.md', 'Spec'], ['plan.md', 'Plan'], ['review.md', 'Review'], ['test-output.txt', 'Test output']] as const).flatMap(([f, n]) => {
      const u = url(f);
      return u === null ? [] : [`[${n}](${u})`];
    }),
  ];
  // What the agent runs used (numbers and zforge's own names only). No cost.json: no row.
  const costJson = read('cost.json');
  const spend = costJson === null ? null : spendText(costJson);
  const technical: [string, string][] = [
    ...(spend === null ? [] : [['AI use', clean(capital(spend.line.replace(/^Spend: /, '')))] as [string, string]]),
    ...(command === null ? [] : [['Test command', `${code(clean(command))}, exit code ${exit}`] as [string, string]]),
    ...(behind === undefined || conflicts ? [] : [['Branch', clean(capital(behind))] as [string, string]]),
    ...network.filter(([, v]) => !v.startsWith('unknown')).map(([n, v]) => [n, clean(capital(v))] as [string, string]),
    ['Records', `${links.length > 0 ? `${links.join(', ')}, in ` : ''}\`${evidence}\``],
  ];
  const technicalFold = fold('<b>Cost and technical facts</b>', [table(['Fact', 'Value'], technical), ...(spend === null || spend.table === '' ? [] : [clean(spend.table)])].join('\n\n'));
  const ticket = [...(issue === null ? [] : [`Closes #${issue}`]), ...(o.relations ?? []), ...(jira === null ? [] : [`Jira: ${jira}`])];
  // What the road left out, for the person who merges. Before the AI review nothing says that it ran.
  // A review that was not green ran too: a person may have overridden it.
  const reviewed = !o.config.aiReview.enabled || (o.code !== undefined && record?.codeSig === o.code);
  const what = o.config.aiReview.enabled ? 'The tests and the AI review' : 'The tests';
  const checked = (read('review.md') ?? '').trim() !== '';
  const skipped = ready ? skippedLine(o.road, {
    checked,
    after: facts.tested && reviewed ? `${what} ran.` : `${what} still apply.`,
  }) : null;
  // The measured facts come first: reviewers see them before the agent's text, and nothing in it can hide them.
  const head = [...(state === '' ? [] : [state]), table(['Is it safe?', 'Measured by zforge'], rows), ...(scanned === null || scanned.block === '' ? [] : [scanned.block]), ...(skipped === null ? [] : [skipped]), ...(ticket.length === 0 ? [] : [clean(ticket.join('\n'))])];

  const conventional = o.config.pullRequest?.titleStyle === 'conventional';
  if (!ready) {
    const note = 'The description of the change is not written yet. It follows when the change is built.';
    return { title: `${conventional ? 'chore: ' : ''}Zforge change ${o.id}`, body: signed(`${[...head, note, technicalFold].join('\n\n')}\n`), ready: false };
  }

  let prTitle = oneLine(pr.replace(/\r\n?/g, '\n').split('\n').find((l) => l.trim() !== '')!.replace(/^# /, ''), TITLE_MAX);
  // The title carries the Jira id once: one the agent put in pr.md (leading, or in a trailing part) is removed first.
  const key = o.config.jira?.projectKey;
  if (jira !== null && key !== undefined) prTitle = conventional ? withoutJiraLead(prTitle, key) : withoutJira(prTitle, key);
  // Conventional titles: the type stays in front, so the Jira id moves to the end with the change id. Without a type it
  // is `chore`, which never triggers a release by accident.
  let type = 'chore';
  if (conventional) {
    const m = CONVENTIONAL.exec(prTitle);
    if (m !== null) {
      type = m[1]!.replace(/^[a-z]+/i, (w) => w.toLowerCase());
      prTitle = prTitle.slice(m[0].length);
      // A Jira id after the type, or as its whole scope.
      if (jira !== null && key !== undefined) {
        prTitle = withoutJiraLead(prTitle, key);
        type = type.replace(new RegExp(`\\(\\s*${key}-[1-9][0-9]*\\s*\\)`), '');
      }
    }
  }
  // zforge appends the change id: one the agent already ended the title with ("(id)" or "(id, #n)") is removed first.
  prTitle = prTitle.replace(new RegExp(`\\s*\\(${o.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:,\\s*#\\d+)?\\)\\s*$`), '');
  // A title that was only the ids leaves no subject, which title checks refuse.
  if (conventional && (prTitle === '' || prTitle === jira)) prTitle = 'Zforge change';
  // A Jira change's id is the Jira key: it appears once, in front (plain) or at the end (conventional).
  const ids = jira === null || jira === o.id ? o.id : `${jira}, ${o.id}`;
  const lead = conventional ? `${type}: ` : jira === null ? '' : `${jira} `;
  const suffix = !conventional && jira === o.id ? '' : ` (${conventional ? unlink(ids) : o.id})`;
  let shown = clean(`${lead}${prTitle}`);
  // `fix:` before a URL is a closing keyword, and altering it would lose the type: the URL is broken instead.
  if (conventional) shown = shown.replace(/^(fix:\s+https?:)(?=\/\/)/, '$1\u200b');
  const title = sliceSafe(unlink(shown), TITLE_MAX - suffix.length) + suffix;
  // pr.md's sections, each made safe once.
  const safe = (text: string): string => defang(clean(text)).trim();
  const parts = sectionsOf(pr);
  const section = (name: string): string => safe(parts.find((x) => x.name === name)?.body ?? '');
  const known = ['Why', 'What changed', 'How verified', 'Risk and rollback', 'Out of scope'];
  const [whyText, changed, risk, out] = ['Why', 'What changed', 'Risk and rollback', 'Out of scope'].map(section) as [string, string, string, string];
  const extra = parts.filter((x) => !known.includes(x.name)).map((x) => `## ${x.name}\n\n${safe(x.body)}`);
  // "How each point was checked": the spec's criteria beside the agent's lines, or else the section as written.
  const asked = spec === null ? [] : criteriaTexts(spec);
  const verified = verifiedPoints(parts.find((x) => x.name === 'How verified')?.body ?? '', asked.length);
  const short = (text: string): string => cell(sliceSafe(safe(text).replace(/\s+/g, ' '), POINT_MAX));
  const pointsHead = '| # | What was asked | Result | Checked by |\n|---:|---|---|---|';
  const pointRows = verified?.points.map((p, i) => ({ passed: p.result === 'Passed', text: `| ${i + 1} | ${short(asked[i]!)} | ${p.result} | ${short(p.how)} |` })) ?? [];
  /** The table of points in at most `space` characters: whole, or the rows that fit (not passed first) and a count. */
  const pointsIn = (space: number): string => {
    const whole = [pointsHead, ...pointRows.map((r) => r.text)].join('\n');
    if (pointRows.length === 0) return '';
    if (whole.length <= space) return whole;
    const more = (n: number): string => `\n\nand ${n} more`;
    let used = pointsHead.length + more(pointRows.length).length;
    const shown: string[] = [];
    for (const r of [...pointRows].sort((a, b) => Number(a.passed) - Number(b.passed))) {
      if (used + r.text.length + 1 > space) break;
      used += r.text.length + 1;
      shown.push(r.text);
    }
    return shown.length === 0 ? '' : `${[pointsHead, ...shown].join('\n')}${more(pointRows.length - shown.length)}`;
  };
  const passed = verified?.points.filter((p) => p.result === 'Passed').length ?? 0;
  const failed = verified?.points.filter((p) => p.result === 'Failed').length ?? 0;
  const unverified = (verified?.points.length ?? 0) - passed - failed;
  const counts = verified === null ? '' : ` (${passed} of ${verified.points.length} passed${failed > 0 ? `, ${failed} failed` : ''}${unverified > 0 ? `, ${unverified} not verified` : ''})`;
  const around = verified === null ? safe(parts.find((x) => x.name === 'How verified')?.body ?? '') : safe(verified.rest);
  // Off the normal road nothing on the branch says for sure which agent wrote pr.md, so none is named.
  const author = o.road !== undefined && o.road.road !== 'normal' ? 'An agent of zforge' : 'The agent that verified the change';
  const byAgent = `${author} wrote this. zforge did not check it line by line.`;

  /** The body with at most `room` characters of agent text; `cut` when some did not fit. */
  const render = (room: number): { text: string; cut: boolean } => {
    let cut = false;
    const take = (text: string): string => {
      if (text.length > room) cut = true;
      const t = text.length <= room || room > 0 ? cutText(text, Math.max(0, room)) : '';
      room -= t.length;
      return t;
    };
    const what = take(changed);
    const reason = take(whyText);
    const risks = take(risk);
    const more = extra.map(take);
    const rest = take(out);
    const points = pointsIn(Math.max(0, room));
    if (points !== pointsIn(Number.MAX_SAFE_INTEGER)) cut = true;
    room -= points.length;
    const notes = take(around);
    const full = url('pr.md') ?? `${evidence}pr.md`;
    const how = [byAgent, ...(points !== '' ? [points] : []), ...(notes === '' ? [] : [notes])].join('\n\n');
    return {
      cut,
      text: [
        ...head,
        `## What changed\n\n${what}\n\n${why(reason)}`,
        `## Risk and rollback\n\n${risks}`,
        ...more.filter((x) => x !== ''),
        ...(cut ? [`(The description was cut: it is longer than GitHub allows. The full text is in ${full}.)`] : []),
        fold(`<b>How each point was checked</b>${counts}`, how),
        fold('<b>Not part of this change</b>', rest === '' ? 'See the full text.' : rest),
        technicalFold,
      ].join('\n\n'),
    };
  };
  // The zforge line comes first, and counts against GitHub's limit.
  const max = PR_BODY_MAX - SIGNATURE.length - 3;
  let room = Number.MAX_SAFE_INTEGER;
  let body = render(room);
  if (body.text.length > max) {
    for (room = max; ; room -= body.text.length - max) {
      body = render(Math.max(0, room));
      if (body.text.length <= max || room <= 0) break;
    }
  }
  return { title, body: signed(`${body.text}\n`), ready: true };
}

/**
 * The network lines from the record file (only called when --network-file is given; without it an older workflow gets no
 * line). None when the limit is off; the unknown line when the file is absent or unreadable, so a missing or broken
 * record never reads as "nothing refused".
 */
export function networkLines(file: string, mode: string): string[] {
  if (mode === 'off') return [];
  const text = readText(file, true);
  if (text === null) return [existsSync(file) ? 'Network: unknown (the record could not be read)' : 'Network: unknown (no record)'];
  const parsed = networkRecordSchema.safeParse(json(text));
  const line = parsed.success ? networkFactLine(parsed.data, mode) : 'Network: unknown (the record could not be read)';
  return line === null ? [] : line.split('\n');
}

/** The CODE SIG of the commit a successful deploy.json names, measured in `git`; undefined when it cannot be. */
export async function deployedCodeSig(git: (args: string[]) => Promise<string>, deploy: string | null, id: string): Promise<string | undefined> {
  const r = json(deploy);
  if (r?.['success'] !== true || typeof r['commit'] !== 'string' || !/^[0-9a-f]{40}$/.test(r['commit'])) return undefined;
  return codeSig(git, r['commit'], id).catch(() => undefined);
}

/**
 * `zforge pr-body --change <id> [--evidence-dir d] --numstat-file f --title-out f --body-out f [--repo R] [--git-dir <fresh
 * repo> --tip <sha> --base <sha>] [--patch-file f] [--stage s] [--failed] [--code sig]
 * [--local] [--in-turn]`: writes both files. --repo: the relation lines of an issue's change are read from the API
 * (item 5) and the records are linked; --git-dir: the "Base:" line is measured there (item 8); --patch-file: the
 * test-integrity row is measured from that diff (absent: no row, as an older workflow calls it). A read that fails
 * says so in the row. --stage and --failed: the box at the top; --code: the CODE SIG of --tip.
 */
export async function prBodyCmd(argv: string[]): Promise<number> {
  const v = parse(argv, {
    ...COMMON_OPTS, 'numstat-file': { type: 'string' }, 'title-out': { type: 'string' }, 'body-out': { type: 'string' }, repo: { type: 'string' },
    'git-dir': { type: 'string' }, tip: { type: 'string' }, base: { type: 'string' }, 'patch-file': { type: 'string' }, 'network-file': { type: 'string' }, 'scan-record': { type: 'string' },
    stage: { type: 'string' }, facts: { type: 'string' }, failed: { type: 'boolean' }, code: { type: 'string' }, local: { type: 'boolean' }, 'in-turn': { type: 'boolean' },
  });
  const folder = folderFor(v);
  const [numstatFile, titleOut, bodyOut] = [required(v, 'numstat-file'), required(v, 'title-out'), required(v, 'body-out')];
  const cfg = config(v);
  const issueNo = issueNumberOf(folder.changeId);
  let relations: string[] | undefined;
  if (typeof v['repo'] === 'string' && issueNo !== null) {
    try {
      relations = await relationFacts(new GhCliClient(spawnRunner, v['repo']), issueNo, v['repo']);
    } catch {
      relations = undefined;
    }
  } else if (cfg.jira?.tickets === true && isJiraChange(folder.changeId, cfg.jira.projectKey)) {
    // A Jira change: the ticket step read the relations from Jira (no Jira token here) and passed the lines on.
    relations = decodeFacts(process.env['ZFORGE_JIRA_RELATIONS']);
  }
  let line: string | undefined;
  const [gitDir, tip, base] = [v['git-dir'], v['tip'], v['base']];
  if (typeof gitDir === 'string' && gitDir.startsWith('/') && typeof tip === 'string' && typeof base === 'string' && /^[0-9a-f]{40}$/.test(tip) && /^[0-9a-f]{40}$/.test(base)) {
    line = baseLine(await measure(bareGit(gitDir), tip, base, PROTECTED_PATHS).catch(() => null), cfg.codeHost.defaultBranch);
  }
  const network = typeof v['network-file'] === 'string' ? networkLines(v['network-file'], cfg.network?.mode ?? 'off') : [];
  const sig = typeof v['code'] === 'string' && /^[0-9a-f]{64}$/.test(v['code']) ? v['code'] : undefined;
  let deployedCode: string | undefined;
  if (sig !== undefined && typeof gitDir === 'string' && gitDir.startsWith('/')) {
    const git = bareGit(gitDir);
    deployedCode = await deployedCodeSig(async (args) => {
      const out = await git(args);
      if (out.code !== 0) throw new Error(`git ${args[0] ?? ''} failed`);
      return out.stdout;
    }, readText(join(folder.root, 'deploy.json')), folder.changeId);
  }
  // W72, as the ready comment: with ci.enabled zforge has waited for the checks. null: none, or the rules cannot be read.
  let checksOn: string | undefined;
  if (v['stage'] === 'done' && v['failed'] !== true && !cfg.ci.enabled && typeof v['repo'] === 'string') {
    const rules = await (async () => new GhCliClient(spawnRunner, v['repo'] as string).requiredChecks(cfg.codeHost.defaultBranch))().catch(() => null);
    if (rules !== null) checksOn = cfg.codeHost.defaultBranch;
  }
  let scan: { text: string | null; covered: boolean } | undefined;
  if (typeof gitDir === 'string' && gitDir.startsWith('/') && typeof tip === 'string' && /^[0-9a-f]{40}$/.test(tip)) {
    const git = bareGit(gitDir);
    scan = await scanOfTip(async (args) => {
      const out = await git(args);
      return out.code === 0 ? out.stdout : null;
    }, gitDir, tip, folder.changeId, typeof v['scan-record'] === 'string' ? readText(v['scan-record']) : null);
  }
  // The lint and type checks' record, also from the tip: what lies in the evidence folder is not read.
  let checks: { text: string | null } | undefined;
  if (typeof gitDir === 'string' && gitDir.startsWith('/') && typeof tip === 'string' && /^[0-9a-f]{40}$/.test(tip)) {
    const blob = await bareGit(gitDir)(['cat-file', 'blob', `${tip}:zforge-evidence/${folder.changeId}/checks.json`]);
    checks = { text: blob.code === 0 ? blob.stdout : null };
  }
  const state: PrState = {
    ...(checksOn === undefined ? {} : { checksOn }),
    stage: typeof v['stage'] === 'string' ? v['stage'] : '', failed: v['failed'] === true,
    ...(typeof tip === 'string' ? { tip } : {}), ...(v['local'] === true ? { local: true } : {}), ...(v['in-turn'] === true ? { inTurn: true } : {}),
  };
  // The facts of zforge itself (compute_facts).
  const road = json(typeof v['facts'] === 'string' ? v['facts'] : null)?.['road'] as RoadFacts | undefined;
  const r = buildPrText({
    ...(road === undefined ? {} : { road }),
    id: folder.changeId, evidenceDir: folder.root, numstat: readText(numstatFile), config: cfg, secrets: secretValuesFrom(), state,
    ...(sig === undefined ? {} : { code: sig }), ...(deployedCode === undefined ? {} : { deployedCode }),
    ...(typeof v['repo'] === 'string' ? { repo: v['repo'] } : {}),
    ...(relations === undefined ? {} : { relations }), ...(line === undefined ? {} : { baseLine: line }),
    ...(typeof v['patch-file'] === 'string' ? { integrity: testIntegrity(readPatch(v['patch-file'])) } : {}),
    ...(network.length > 0 ? { network } : {}),
    ...(scan === undefined ? {} : { scan }),
    ...(checks === undefined ? {} : { checks }),
  });
  writeFileSync(titleOut, r.title);
  writeFileSync(bodyOut, r.body);
  return 0;
}

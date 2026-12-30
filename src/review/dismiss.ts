import { isZforge, type Identity } from '../github/identity.js';
import { APPROVER_ROLES, isBotLogin, type IssueComment, type ReviewClient } from '../github/client.js';
import { clean, counts, isGreen, oneLine, type Dismissal, type Finding } from './findings.js';
import type { ReviewRecord } from './records.js';
import { TRUSTED_FINDING_IDS } from './prompt-facts.js';

export const DISMISS_REASON_CAP = 500;
/** Comments that need a permission lookup and are handled in one read; the rest wait for the next read. */
export const DISMISS_MAX_PER_READ = 20;

const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const COMMAND = '/dismiss ';

export type DismissRefusal = 'usage' | 'no-reason' | 'several' | 'edited' | 'unknown' | 'older' | 'closed' | 'decision' | 'trusted';
export type ParsedDismiss = { ok: true; id: string; reason: string } | { ok: false; why: 'usage' | 'no-reason' | 'several' };

/** The command `/dismiss <id> <reason>`, only at the very start of the comment and followed by a space; else null. */
export function parseDismiss(body: string): ParsedDismiss | null {
  if (!body.startsWith(COMMAND)) return null;
  const rest = body.slice(COMMAND.length);
  const later = rest.split(/\r\n|\r|\n/).slice(1);
  if (later.some((l) => /^\s*\/dismiss(\s|$)/.test(l))) return { ok: false, why: 'several' };
  const m = /^\s*(\S+)([\s\S]*)$/.exec(rest);
  if (m === null || !ID_RE.test(m[1]!)) return { ok: false, why: 'usage' };
  const reason = oneLine(m[2]!);
  return reason === '' ? { ok: false, why: 'no-reason' } : { ok: true, id: m[1]!, reason };
}

function raisedAt(rec: ReviewRecord, f: Finding): string {
  const entry = f.raisedRound === undefined ? rec.history[0] : rec.history.find((h) => h.round === f.raisedRound);
  return entry?.at ?? rec.at;
}

/** Whether a comment written at `at` may dismiss finding `id` of the record (spec S3, S5). */
export function dismissable(rec: ReviewRecord, id: string, at: string):
  { ok: true; finding: Finding } | { ok: false; why: 'unknown' | 'trusted' | 'decision' | 'closed' | 'older' } {
  const finding = [...rec.findings, ...rec.bodyOnly].find((f) => f.id === id);
  if (finding === undefined) return { ok: false, why: 'unknown' };
  if (TRUSTED_FINDING_IDS.includes(id)) return { ok: false, why: 'trusted' };
  if (finding.severity === 'decision') return { ok: false, why: 'decision' };
  if (finding.status !== 'open') return { ok: false, why: 'closed' };
  const t = Date.parse(at);
  const ref = Date.parse(raisedAt(rec, finding));
  if (Number.isNaN(t) || Number.isNaN(ref) || t <= ref) return { ok: false, why: 'older' };
  return { ok: true, finding };
}

/** A new record with the finding closed by the dismissal; green is computed again with no decision answered. */
export function applyDismissal(rec: ReviewRecord, id: string, d: Dismissal): ReviewRecord {
  const close = (f: Finding): Finding => (f.id === id ? { ...f, status: 'fixed', closedRound: rec.round, closedBy: 'dismissed', dismissed: d } : f);
  const findings = rec.findings.map(close);
  const bodyOnly = rec.bodyOnly.map(close);
  return { ...rec, findings, bodyOnly, green: isGreen([...findings, ...bodyOnly], new Set()) };
}

export interface DismissOutcome { comment: number; login: string; result: 'dismissed' | 'ignored' | DismissRefusal; id?: string }

const plainUrl = (u: string | undefined): string | undefined => (u !== undefined && u.startsWith('https://') && !/\s/.test(u) && u.length <= 300 ? u : undefined);

/**
 * Reads the `/dismiss` comments above `rec.dismissReadTo`, in id order, and applies those of people with write access.
 * Bots and logins that are not plain logins are passed over for free; a failed permission lookup stops the read.
 */
export async function readDismissals(gh: Pick<ReviewClient, 'issueComments' | 'permissionStrict'>, pr: number, rec: ReviewRecord, who: Identity, secrets: string[] = []):
  Promise<{ rec: ReviewRecord; outcomes: DismissOutcome[] }> {
  const mark = rec.dismissReadTo ?? 0;
  const comments = (await gh.issueComments(pr))
    .filter((c): c is IssueComment & { id: number } => c.id !== undefined && c.id > mark && c.body.startsWith(COMMAND))
    .sort((a, b) => a.id - b.id);
  let cur = rec;
  let last: number | undefined;
  let counted = 0;
  const outcomes: DismissOutcome[] = [];
  const roles = new Map<string, string | null>();
  for (const c of comments) {
    const out = (result: DismissOutcome['result'], id?: string): void => {
      outcomes.push({ comment: c.id, login: c.login, result, ...(id === undefined ? {} : { id }) });
      last = c.id;
    };
    if (c.bot === true || isZforge(c, who) || isBotLogin(c.login) || !LOGIN_RE.test(c.login)) { out('ignored'); continue; }
    if (counted >= DISMISS_MAX_PER_READ) break;
    counted++;
    if (!roles.has(c.login)) {
      try { roles.set(c.login, await gh.permissionStrict(c.login)); } catch { counted--; break; }
    }
    const role = roles.get(c.login) ?? null;
    if (role === null || !APPROVER_ROLES.has(role)) { out('ignored'); continue; }
    if (c.updatedAt === undefined || Date.parse(c.updatedAt) !== Date.parse(c.at)) { out('edited'); continue; }
    const parsed = parseDismiss(c.body);
    // `/dismiss stop` overrules a checkpoint's STOP (src/checkpoints/overrule.ts), not a finding.
    if (parsed?.ok === true && parsed.id === 'stop') { out('ignored'); continue; }
    if (parsed === null) { out('usage'); continue; }
    if (!parsed.ok) { out(parsed.why); continue; }
    const reason = clean(parsed.reason, DISMISS_REASON_CAP, secrets);
    if (reason === '') { out('no-reason', parsed.id); continue; }
    const can = dismissable(cur, parsed.id, c.at);
    if (!can.ok) { out(can.why, parsed.id); continue; }
    const url = plainUrl(c.url);
    cur = applyDismissal(cur, parsed.id, { login: c.login, at: new Date(c.at).toISOString(), reason, comment: c.id, ...(url === undefined ? {} : { url }) });
    out('dismissed', parsed.id);
  }
  if (last === undefined) return { rec, outcomes };
  return { rec: { ...cur, dismissReadTo: last }, outcomes };
}

export const dismissAnsweredMarker = (comment: number): string => `<!-- zforge:dismiss-answered ${comment} -->`;
/**
 * Whether zforge's answer to this comment is on the pull request already: the comments are read again when the mark of
 * what was read is taken away (W128). A dismissal that applies now is told even after an earlier refusal.
 */
export function alreadyAnswered(comments: IssueComment[], o: DismissOutcome, who: Identity): boolean {
  return comments.some((c) => isZforge(c, who) && c.body.includes(dismissAnsweredMarker(o.comment)) && (o.result !== 'dismissed' || c.body.includes('is dismissed by @')));
}
export const DISMISS_HELP = 'To dismiss a finding of the AI reviewer, a person with write access writes `/dismiss <id> <reason>` as a new comment on the pull request, one finding per comment. The id is shown under each finding.';

/** zforge's answer to one handled `/dismiss` comment (spec S6); null for an ignored author. */
export function dismissReply(o: DismissOutcome, rec: ReviewRecord): string | null {
  if (o.result === 'ignored') return null;
  const marker = dismissAnsweredMarker(o.comment);
  if (o.result === 'dismissed') {
    const all = [...rec.findings, ...rec.bodyOnly];
    const sev = all.find((f) => f.id === o.id)?.severity ?? 'high';
    const n = counts(all);
    // With nothing open, the run of the /dismiss goes on by itself.
    const next = n.high === 0 && n.medium === 0 && n.low === 0 ? 'zforge goes on by itself when nothing else holds the change. If no run starts, comment `/zforge`.' : 'Comment `/zforge` if the change should go on now.';
    return `${marker}\nFinding \`${o.id}\` (${sev}) is dismissed by @${o.login} (comment ${o.comment}) and counts as closed.\n\nStill open: ${n.high} high, ${n.medium} medium, ${n.low} low. ${next}`;
  }
  const id = o.id ?? '';
  const why: Record<DismissRefusal, string> = {
    usage: 'it names no finding id.',
    'no-reason': 'it gives no reason.',
    several: 'it holds more than one /dismiss line.',
    edited: 'the comment was edited; write it again as a new comment.',
    unknown: `the latest review has no finding \`${id}\`.`,
    older: `finding \`${id}\` was raised after this comment was written; comment again if you mean it.`,
    closed: `finding \`${id}\` is already closed.`,
    decision: `\`${id}\` is a decision; answer it as its comment says.`,
    trusted: `\`${id}\` is a check zforge makes itself; a person with write access can add the label \`zforge:ai-review-override\` to accept the review as it is.`,
  };
  return `${marker}\n**Not dismissed.** The \`/dismiss\` of @${o.login} (comment ${o.comment}) was not applied: ${why[o.result]}\n\n${DISMISS_HELP}`;
}

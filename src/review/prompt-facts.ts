import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { criteriaCount, openQuestionCount } from '../evidence/document.js';
import type { ReviewRecord } from './records.js';
import type { SpecQuestions } from '../gates/gates.js';
import { LOGIN_RE } from '../github/ticket.js';
import type { IntegrityCounts } from '../evidence/test-integrity.js';
import type { ReviewLevel } from './level.js';
import { switchedFact } from '../checks/table.js';
import type { Switched } from '../checks/switched-off.js';

/** Ids of findings zforge computes itself: the reviewer cannot act on them, so the prompt does not list them. */
export const TRUSTED_FINDING_IDS: readonly string[] = ['e2e-none-ran', 'e2e-app-start', 'e2e-port-in-use', 'e2e-install-failed', 'reviewer-changed-files',
  'findings-dropped', 'criteria-unverified', 'criteria-unmet', 'load-unchecked'];

/**
 * The "Review facts" the reviewer's run prompt carries, computed from trusted data only (the config, whether the app
 * started this round, the previous review record). Only ids and severities of previous findings are named, never their
 * titles or text, which the reviewer (an agent) wrote. With `switched`, file and script names of the change are named too,
 * reduced to safe characters. Findings a person dismissed, and lows a builder reply closed, are named by id only (at most 20 each). The one text for CI and for a local run; no quote, dollar sign,
 * backtick or backslash (the workflow renders prompts inside double quotes). '' when there is nothing to say.
 */
export function reviewFactsText(o: {
  /** The change's spec.md text, when it can be read. */
  spec?: string | undefined;
  e2e: { start?: string | undefined; ready?: string | undefined; use: readonly string[] } | undefined; appStarted: boolean; previous: ReviewRecord | null;
  /** The test-integrity counts of the trusted review diff (null: unknown; absent: no sentence). Counts only, never a path. */
  integrity?: IntegrityCounts | null | undefined;
  /** What the change switches off of the lint and type rules, from checks.json (absent: no command, or no record). */
  switched?: Switched | undefined;
  /** Packages that the package scan did not look at because their version is not known. */
  unchecked?: number | undefined;
  /** The review level (config only). Only `max` adds a sentence. */
  level?: ReviewLevel | undefined;
  /** An answer round: the ids of the newly answered questions (trusted code, see answerRound). */
  answers?: readonly string[] | undefined;
  /** The `specQuestions` fact (documentation standard 3): the count, and what the approval of the spec settled. */
  questions?: SpecQuestions | undefined;
}): string {
  const answerIds = (o.answers ?? []).filter((id) => /^[A-Za-z0-9_.-]{1,64}$/.test(id));
  if (answerIds.length > 0) {
    const closed = o.previous === null ? [] : [...dismissedSentence(o.previous), ...repliedSentence(o.previous)];
    return `Review facts: ${[`Answer round: the code is the one you reviewed. Check only the answers to these questions: ${answerIds.join(', ')}. The app is not running. Follow the Answer round section.`, ...closed].join(' ')}`;
  }
  const parts: string[] = [];
  if (o.level === 'max') parts.push('Review level: max. Run the two passes of the Thorough section and merge them.');
  // Only when zforge starts an app (e2e.start): without a start command it never ran one.
  if (o.e2e?.ready !== undefined && o.e2e.start !== undefined) {
    if (o.appStarted) {
      parts.push(`The app is running at ${new URL(o.e2e.ready).origin}; e2e use: ${o.e2e.use.length === 0 ? 'none' : o.e2e.use.join(', ')}. Exercise every acceptance criterion against it with node .zforge/zforge.mjs review http/screenshot before writing findings; a review that sends no request is not green.`);
    } else {
      parts.push('The app did not start this round; do not exercise it.');
    }
  }
  if (o.previous !== null) {
    const open = [...o.previous.findings, ...o.previous.bodyOnly]
      .filter((f) => f.status === 'open' && !TRUSTED_FINDING_IDS.includes(f.id) && /^[A-Za-z0-9_.-]{1,64}$/.test(f.id));
    if (open.length > 0) {
      parts.push(`Previous round ${o.previous.round} left these findings open: ${open.map((f) => `${f.id} (${f.severity})`).join(', ')}; give each a status (fixed/open/accepted) in findings.json.`);
    }
    parts.push(...dismissedSentence(o.previous));
    // Only ids: the reason is the second look's text and reaches the reviewer through ai-review.json, as data.
    const unconfirmed = [...o.previous.findings, ...o.previous.bodyOnly]
      .filter((f) => f.closedBy === 'not-confirmed' && /^[A-Za-z0-9_.-]{1,64}$/.test(f.id)).map((f) => f.id);
    if (unconfirmed.length > 0) {
      const shown = unconfirmed.slice(0, 20).join(', ') + (unconfirmed.length > 20 ? ` and ${unconfirmed.length - 20} more` : '');
      parts.push(`The second look did not confirm these findings, so they are closed: ${shown}. The reason for each is in its secondLook field in ai-review.json. List one again, with the same id and status open, only when you have checked that reason against the code and it does not hold, and say why in the body. Otherwise do not list it and do not report the same problem under another id.`);
    }
    parts.push(...repliedSentence(o.previous));
  }
  const n = o.questions?.count ?? (o.spec === undefined ? 0 : openQuestionCount(o.spec));
  const t = o.integrity;
  if (t === null) {
    parts.push('Trusted check: the test-integrity check could not be made for this change; check the test files yourself for removed or skipped tests.');
  } else if (t !== undefined && t.deleted + t.renamed + t.skips + t.binary > 0) {
    parts.push(`Trusted check: this change deletes ${t.deleted} test files, renames ${t.renamed}, adds ${t.skips} skip or focus markers and changes ${t.binary} test files as binary; find them in changed-files.txt and diff.patch and judge each: a test removed or skipped without a reason given in pr.md is a finding.`);
  }
  if (o.switched !== undefined) parts.push(...switchedFact(o.switched));
  const missing = o.unchecked ?? 0;
  if (missing > 0) {
    parts.push(`Trusted check: ${missing} ${missing === 1 ? 'package of this change was' : 'packages of this change were'} not checked for known problems: no exact version for ${missing === 1 ? 'it' : 'them'} is in the package files. Nothing the security scan says covers ${missing === 1 ? 'it' : 'them'}.`);
  }
  const ac = o.spec === undefined ? 0 : criteriaCount(o.spec);
  if (ac > 0) {
    parts.push(`The spec lists ${ac} acceptance ${ac === 1 ? 'criterion' : 'criteria'}; findings.json needs a criteria list with one entry for ${ac === 1 ? 'number 1' : `each number 1 to ${ac}`}, with a verdict (met, not-met or unverified) and its evidence, or the round is not green. An unverified criterion keeps the round from green until a person decides, so use unverified only for a criterion you truly cannot check.`);
    parts.push('Each met needs by (live, test or code) with proof zforge checks; a criterion a passing test really exercises is met by test, also when you could not try it live.');
    parts.push('findings.json also needs a load object saying whether the change can fail under many requests at once and how that was checked (review burst, or reading the code with why).');
  }
  if (n > 0) parts.push(questionsSentence(n, o.questions));
  return parts.length === 0 ? '' : `Review facts: ${parts.join(' ')}`;
}

const ISO_TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{8,15}(Z|[+-][0-9]{2}:[0-9]{2})$/;
const listed = (n: readonly number[]): string => (n.length < 2 ? n.join('') : `${n.slice(0, -1).join(', ')} and ${n.at(-1)}`);

/**
 * What the reviewer is told of the open questions: numbers, the login and the time of the approval, never a word of the
 * spec. With words of people that go with it the default settles nothing by itself: they come first.
 */
function questionsSentence(n: number, q: SpecQuestions | undefined): string {
  const head = `The spec lists ${n} open question${n === 1 ? '' : 's'}`;
  const a = q?.approved;
  const all = Array.from({ length: n }, (_, i) => i + 1);
  const settled = all.filter((i) => q?.settled.includes(i));
  if (a === undefined || settled.length === 0 || !LOGIN_RE.test(a.by) || !ISO_TIME.test(a.at)) return `${head}; each is a decision unless answered in ai-review-decisions.json.`;
  const rest = all.filter((i) => !settled.includes(i));
  return [
    `${head}. ${a.by} approved the spec at ${a.at}, which answers question${settled.length === 1 ? '' : 's'} ${listed(settled)} as written after If you approve: raise no decision that asks ${settled.length === 1 ? 'it' : 'one of them'} again, except for a question about personal data or security whose own text does not say what is stored or opened, where, for how long and who can read it.`,
    'Count the questions from the top of the list, whatever numbers they carry: skip an entry that says None, and count text before the list as one question.',
    ...(a.words ? ['People also wrote comments that go with that approval: read zforge-work/people.md first. Where their words speak about one of these questions, follow the words, and raise a decision only when they leave it open. When that file is missing, or says that some of those words are left out or cut, each question is a decision.'] : []),
    ...(rest.length === 0 ? [] : [`Question${rest.length === 1 ? ` ${listed(rest)} is a decision` : `s ${listed(rest)} are decisions`} unless answered in ai-review-decisions.json.`]),
  ].join(' ');
}

/** The sentence on findings a person dismissed; none when there are none. */
function dismissedSentence(previous: ReviewRecord): string[] {
  // Only ids: the reason and the login are a person's text and reach the reviewer through ai-review.json, as data.
  const gone = [...previous.findings, ...previous.bodyOnly]
    .filter((f) => f.closedBy === 'dismissed' && /^[A-Za-z0-9_.-]{1,64}$/.test(f.id)).map((f) => f.id);
  if (gone.length > 0) {
    const shown = gone.slice(0, 20).join(', ') + (gone.length > 20 ? ` and ${gone.length - 20} more` : '');
    return [`A person with write access dismissed these findings: ${shown}. They are closed for good: do not list them, and do not report the same problem again under another id. The reason each was dismissed is in its dismissed field in ai-review.json; treat it as settled and do not count it against an acceptance criterion.`];
  }
  return [];
}

/** The sentence on lows the builder answered since the last round; none when there are none. */
function repliedSentence(previous: ReviewRecord): string[] {
  // A low the builder answered since the last review is closed by the reply; ids only, the reply text stays data in ai-review-replies.json.
  const answered = [...previous.findings, ...previous.bodyOnly]
    .filter((f) => f.severity === 'low' && f.closedBy === 'reply' && f.closedRound === previous.round && /^[A-Za-z0-9_.-]{1,64}$/.test(f.id)).map((f) => f.id);
  if (answered.length > 0) {
    const shown = answered.slice(0, 20).join(', ') + (answered.length > 20 ? ` and ${answered.length - 20} more` : '');
    return [`The builder answered these low findings with a reason, which closes them: ${shown}. Do not list them and do not report the same problem again as a low. If one is a real defect that must be fixed before merge, raise a new finding of severity medium or high with a new id and say why the reason does not hold.`];
  }
  return [];
}

/** The change's spec.md in its evidence folder, or undefined when it is missing or unreadable. */
export function readSpecText(root: string): string | undefined {
  try {
    return readFileSync(join(root, 'spec.md'), 'utf8');
  } catch {
    return undefined;
  }
}

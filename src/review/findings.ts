import { defang, sliceSafe, unmention } from '../github/safe-text.js';
import { scrubSecrets } from '../evidence/scrub.js';

export type Severity = 'high' | 'medium' | 'low' | 'decision';

export interface Finding {
  id: string;
  severity: Severity;
  file: string;
  line?: number;
  criterion?: number;
  /** The id of an open decision this finding cannot be fixed without (checked by trusted code when the round is recorded). */
  dependsOn?: string;
  title: string;
  body: string;
  suggestion?: string;
  /**
   * Set by trusted code: cleaning changed the suggestion (hidden or unusual characters removed, a long white space run,
   * a secret or the length cut), so it is posted as quoted text, never as a block a person could commit with one click.
   */
  suggestionAsText?: true;
  /** What the reviewer saw (file:line, a request and its status, a test name), cleaned and capped. */
  evidence?: string;
  /** Set by trusted code: the reviewer named a file outside the change, so the finding moved to the PR description. */
  outside?: true;
  /** Set by trusted code: the round in which the finding was first raised. */
  raisedRound?: number;
  /** Set by trusted code: the round in which the finding was closed. */
  closedRound?: number;
  /** Set by trusted code: how the finding was closed. */
  closedBy?: ClosedBy;
  /** Set by trusted code: the time a builder reply closed the finding (ISO). */
  closedAt?: string;
  /** Set by trusted code when a person with write access dismissed the finding. */
  dismissed?: Dismissal;
  /** Set by trusted code from the second look's verdict; never copied from the reviewer's entry. */
  secondLook?: SecondLook;
  status: 'open' | 'fixed' | 'accepted';
}

/** How a finding was closed: a code fix, a builder reply, its file left the change, trusted code closed it, a person dismissed it, or the second look did not confirm it. */
export type ClosedBy = 'fix' | 'reply' | 'left-change' | 'trusted' | 'dismissed' | 'not-confirmed';

/** The second look's verdict on a finding; a rejection carries its reason (one line, cleaned). */
export interface SecondLook { verdict: 'confirmed' | 'rejected'; reason?: string }

/** A person's `/dismiss` of a finding: who, when, why, and the comment it was written in. */
export interface Dismissal { login: string; at: string; reason: string; comment: number; url?: string }

/** The `file` of a finding about the pull request's description rather than a changed file. */
export const PR_DESCRIPTION = 'PR description';

export const CAPS = { title: 120, body: 2000, suggestion: 4000, evidence: 1000 } as const;
/** The most findings one round takes from the reviewer. */
export const MAX_FINDINGS = 50;

/** The id of the finding trusted code adds when entries from the reviewer could not be read. */
export const DROPPED_ID = 'findings-dropped';
/** Ids only trusted code writes: an entry from the reviewer with one of them is put aside, not counted as dropped. */
export const RESERVED_IDS: readonly string[] = ['findings-dropped', 'criteria-unverified', 'criteria-unmet', 'load-unchecked',
  'e2e-app-start', 'e2e-port-in-use', 'e2e-install-failed', 'reviewer-changed-files'];

// Ids are quoted back in replies and decision answers: plain tokens only.
const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const SEVERITIES: readonly Severity[] = ['high', 'medium', 'low', 'decision'];
const STATUSES: readonly Finding['status'][] = ['open', 'fixed', 'accepted'];

/** One entry as read from the reviewer's file, before it is checked against the change. */
interface RawFinding {
  id: string; severity: Severity; file: string; line?: number; criterion?: number; title: string; body: string;
  suggestion?: string; evidence?: string; status: Finding['status']; dependsOn?: string;
  /** True when the entry named no file (read as `PR description`). */
  noFile?: boolean;
}

/** A whole number above 0, or a string of digits for one; anything else is absent. */
function positiveInt(v: unknown): number | undefined {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** A string that is not blank; anything else (null, a number, white space) is absent. */
function text(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/**
 * Reads one entry leniently. Only an entry that is not an object, an invalid id or an invalid severity drops it (null).
 * A title that is not a string is read as empty (the caller drops it unless the id is carried and its title held). Other
 * fields that are null or invalid are read as absent or as their default.
 */
function readEntry(item: unknown): RawFinding | null {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
  const o = item as Record<string, unknown>;
  if (typeof o.id !== 'string' || !ID_RE.test(o.id)) return null;
  if (typeof o.severity !== 'string' || !(SEVERITIES as readonly string[]).includes(o.severity)) return null;
  const r: RawFinding = {
    id: o.id,
    severity: o.severity as Severity,
    file: typeof o.file === 'string' && o.file !== '' ? o.file : PR_DESCRIPTION,
    title: typeof o.title === 'string' ? o.title : '',
    body: typeof o.body === 'string' ? o.body : '',
    status: typeof o.status === 'string' && (STATUSES as readonly string[]).includes(o.status) ? o.status as Finding['status'] : 'open',
  };
  if (r.file === PR_DESCRIPTION && o.file !== PR_DESCRIPTION) r.noFile = true;
  const line = positiveInt(o.line);
  if (line !== undefined) r.line = line;
  const criterion = positiveInt(o.criterion);
  if (criterion !== undefined) r.criterion = criterion;
  const suggestion = text(o.suggestion);
  if (suggestion !== undefined) r.suggestion = suggestion;
  const evidence = text(o.evidence);
  if (evidence !== undefined) r.evidence = evidence;
  if (typeof o.dependsOn === 'string' && ID_RE.test(o.dependsOn)) r.dependsOn = o.dependsOn;
  return r;
}

/**
 * Bidi controls (U+202A-U+202E, U+2066-U+2069, U+200E, U+200F, U+061C), zero-width or invisible characters (U+200B-U+200D,
 * U+2060-U+2064, U+FEFF, U+00AD soft hyphen, U+180E), deprecated format characters (U+206A-U+206F), Hangul fillers
 * (U+3164, U+115F, U+1160, U+FFA0: valid in identifiers yet shown as nothing) and tag characters (U+E0000-U+E007F:
 * unseen by people, read by a model): they can make posted text, or a suggestion a person commits with one click, read
 * differently from what it is, or carry a hidden message to the builder. Removing U+200D splits emoji ZWJ sequences (a
 * family emoji shows as its members) and removing tag characters turns a subdivision flag into a black flag, which is
 * accepted in review text; a suggestion changed this way is posted as text (`suggestionAsText`). Variation selectors
 * (U+FE00-U+FE0F) stay: emoji presentation needs them.
 * The BMP part is a regex without the `u` flag, so it never touches surrogates; tag characters are handled by a stack.
 */
const INVISIBLE_BMP_RE = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\u200b-\u200d\u2060-\u2064\ufeff\u00ad\u180e\u206a-\u206f\u3164\u115f\u1160\uffa0]/g;
const HAS_INVISIBLE_RE = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\u200b-\u200d\u2060-\u2064\ufeff\u00ad\u180e\u206a-\u206f\u3164\u115f\u1160\uffa0\udb40]/;

/** `s` without bidi controls and zero-width or invisible characters, and tag characters (U+E0000-U+E007F), in one linear pass. */
export function stripInvisible(s: string): string {
  if (!HAS_INVISIBLE_RE.test(s)) return s;
  s = s.replace(INVISIBLE_BMP_RE, '');
  // Tag characters are the pair \udb40 + \udc00-\udc7f. A stack over code units drops a pair also when earlier removals
  // made its halves adjacent, so nesting unwinds in the same pass. Removing surrogates never creates a BMP character.
  const out: number[] = [];
  const chunks: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xdc00 && c <= 0xdc7f && out.length > 0 && out[out.length - 1] === 0xdb40) out.pop();
    else out.push(c);
  }
  for (let i = 0; i < out.length; i += 8192) chunks.push(String.fromCharCode(...out.slice(i, i + 8192)));
  return chunks.join('');
}

/**
 * Untrusted agent text made safe to post: invisible and direction characters removed, secrets scrubbed, no links,
 * closing keywords, mentions or HTML, capped. The removal comes first, so the zero-width spaces the defang inserts stay;
 * cleaning text that was already cleaned (record time, then post time) removes them and defangs again, so nothing that
 * was defanged becomes live. Below the cap that gives the same text; a text the cap cut can come out a little different
 * the second time (a cut defang no longer needed, a scrub that matches the cut end), never live.
 */
export function clean(s: string, cap: number, secrets: string[]): string {
  return sliceSafe(unmention(defang(scrubSecrets(stripInvisible(s), secrets))), cap);
}

/** One line: control characters and line breaks become spaces, runs of white space one space, trimmed. */
export function oneLine(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Longest run of horizontal white space kept inside a suggestion line: a longer run could push code out of view. */
const SUGGESTION_RUN_CAP = 200;
/** A run of more than SUGGESTION_RUN_CAP white space characters other than line ends (no-break and wide spaces too). */
const LONG_RUN_RE = new RegExp(`[^\\S\\r\\n]{${SUGGESTION_RUN_CAP + 1},}`, 'g');

/**
 * Suggested code as it may be shown: no invisible or direction characters (stripInvisible), and every run of more than
 * SUGGESTION_RUN_CAP white space characters other than line ends cut to its first SUGGESTION_RUN_CAP. When this changes
 * the text, the suggestion is not the code the reviewer wrote, so it is posted as text, never as a suggestion block.
 */
export function visibleCode(s: string): string {
  return stripInvisible(s).replace(LONG_RUN_RE, (m) => m.slice(0, SUGGESTION_RUN_CAP));
}

/**
 * A suggestion as recorded: made visible (visibleCode), secrets scrubbed and the text capped. The caller compares it
 * with the text sent: a suggestion this changed is marked `suggestionAsText` and posted as quoted text, so "Commit
 * suggestion" is offered only for code exactly as the reviewer wrote it.
 */
export function cleanSuggestion(s: string, secrets: string[]): string {
  return sliceSafe(scrubSecrets(visibleCode(s), secrets), CAPS.suggestion);
}

/** Longest shown part of a path a finding named outside the change. */
const NAMED_PATH_CAP = 300;

export function fingerprint(f: Finding): string {
  return `${f.file}\u0000${f.title}`;
}

/** Rank of a severity, the most severe first: it decides merges and which findings the cap keeps. */
export const RANK: Record<Severity, number> = { high: 0, decision: 1, medium: 2, low: 3 };

/**
 * The status zforge gives a finding; the agent's own status is a claim, never taken as is. `severity` is the held
 * one. A finding not in the previous round is open. A carried one may be marked fixed, except that an open high or
 * medium about a file stays open unless the code changed since the previous round. Accepted stays only on a low the
 * builder replied to. "About a file": not on the PR description, or moved there from a file outside the change.
 */
function trustedStatus(r: { id: string; severity: Severity; status: Finding['status'] }, was: Finding | undefined,
  replies: ReadonlySet<string>, codeChanged: boolean): Finding['status'] {
  if (was === undefined) return 'open';
  if (r.status === 'fixed') {
    const aboutFile = was.file !== PR_DESCRIPTION || was.outside === true;
    const serious = r.severity === 'high' || r.severity === 'medium';
    return was.status === 'open' && serious && aboutFile && !codeChanged ? 'open' : 'fixed';
  }
  if (r.status === 'accepted' && r.severity === 'low' && replies.has(r.id)) return 'accepted';
  return 'open';
}

/**
 * The agent's findings, checked against the change. `findings` can be posted inline (line inside a hunk of a changed
 * file); `bodyOnly` go in the review body (no line, a line outside every hunk, or the PR description). A finding on a
 * file that is not a changed path is kept (never silenced): it moves to the PR description, its body starting with the
 * path it named (and line). The title is made one line.
 *
 * Each entry is read leniently (see `readEntry`); only an entry that is not an object, has an invalid id or severity,
 * or has a title that is empty after cleaning (or not a string) while its id is not in `previous` is dropped. An entry with an id trusted code computes (`RESERVED_IDS`)
 * is put aside and not counted (its id is listed in `reserved`, left out when empty), as is an entry for an id a person dismissed, or a builder reply closed, in `previous` (its id is listed in `putAside`, which is left out when empty). A repeated id is dropped, the first one kept. When more than 50 remain, the most
 * severe are kept (high, decision, medium, low; the earlier first within a severity), in the order written; the rest
 * are dropped. `dropped` counts exactly these three causes. Two new findings (ids not in `previous`) with the same
 * file, title and line are merged into the more severe one (the first on equal severity), not counted; a carried id is
 * never merged. No field is ever copied from the entry as a whole: outcome fields such as
 * `raisedRound` are set only by trusted code. `previous` is the previous round's findings and `replies` the ids the
 * builder replied to: they decide which statuses are kept (see `trustedStatus`). `codeChanged` is true when this
 * round's CODE SIG differs from the previous record's (or there is none); not given, it counts as false.
 *
 * An entry whose id is in `previous` is held to that record: its file and title are the previous ones, its severity
 * the more severe of the two (never lowered), its `outside` the previous one's, and a line it sends is kept only when it
 * names the same file; sent with no line, it keeps the recorded line when it names the same file or no file. Sent with
 * an empty or missing body, it keeps the recorded body. A new finding moved to the PR description from a file outside
 * the change gets `outside: true`. A carried decision that stays a decision also keeps its previous body, evidence and
 * suggestion, answered or not: the question under a thread already posted never changes, so an answer always belongs to
 * the text the person saw. A reviewer that wants to ask something else raises a new id; the earlier one still needs
 * its answer (a decision is never withdrawn). A decision recorded with a blank body is not held. A carried finding of
 * another severity that becomes a decision, and a decision raised to high, take the new text (and a thread of their
 * own: see findingThreads).
 */
export function validateFindings(
  raw: unknown,
  ctx: {
    changedFiles: string[]; hunks: Record<string, [number, number][]>; secrets?: string[];
    previous?: Finding[]; replies?: ReadonlySet<string>; codeChanged?: boolean;
  },
): { findings: Finding[]; bodyOnly: Finding[]; dropped: number; putAside?: string[]; reserved?: string[] } {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : raw !== null && typeof raw === 'object' && Array.isArray((raw as { findings?: unknown }).findings)
      ? (raw as { findings: unknown[] }).findings
      : [];
  const changed = new Set(ctx.changedFiles);
  const secrets = ctx.secrets ?? [];
  const previousById = new Map((ctx.previous ?? []).map((f) => [f.id, f]));
  const codeChanged = ctx.codeChanged === true;
  const replies = ctx.replies ?? new Set<string>();
  let dropped = 0;
  const putAside: string[] = [];
  const reserved: string[] = [];
  // Read each entry; put aside the ids trusted code computes; drop a repeated id.
  const ids = new Set<string>();
  let read: { r: RawFinding; title: string }[] = [];
  for (const item of list) {
    const r = readEntry(item);
    // An id only trusted code writes is put aside whatever the rest of the entry holds: never counted as dropped.
    if (r !== null && RESERVED_IDS.includes(r.id)) {
      if (!reserved.includes(r.id)) reserved.push(r.id);
      continue;
    }
    const title = r === null ? '' : clean(oneLine(r.title), CAPS.title, secrets).trim();
    // A carried id keeps the title of its record, so an empty or invalid title is no reason to drop it.
    if (r === null || (title === '' && !previousById.has(r.id))) {
      dropped++;
      continue;
    }
    if (previousById.get(r.id)?.closedBy === 'dismissed' || previousById.get(r.id)?.closedBy === 'reply') {
      if (!putAside.includes(r.id)) putAside.push(r.id);
      continue;
    }
    if (ids.has(r.id)) {
      dropped++;
      continue;
    }
    ids.add(r.id);
    read.push({ r, title });
  }
  // The cap: the most severe are kept, the earlier first within a severity, and they stay in the order written.
  if (read.length > MAX_FINDINGS) {
    const keep = new Set(read.map((e, i) => ({ e, i }))
      .sort((a, b) => RANK[a.e.r.severity] - RANK[b.e.r.severity] || a.i - b.i)
      .slice(0, MAX_FINDINGS).map((x) => x.e));
    dropped += read.length - keep.size;
    read = read.filter((e) => keep.has(e));
  }
  // Insertion order is kept when a more severe finding replaces a less severe one.
  const byKey = new Map<string, { f: Finding; line: number | undefined }>();
  for (const { r, title } of read) {
    // A file outside the change (an unchanged caller, a path the change does not name as such): kept on the PR
    // description, the named path first in its body, so a reported problem is never silenced.
    const outside = r.file !== PR_DESCRIPTION && !changed.has(r.file);
    const named = outside ? `${sliceSafe(oneLine(r.file), NAMED_PATH_CAP)}${r.line === undefined ? '' : `:${r.line}`}` : '';
    // A carried id keeps the file, title and `outside` of its record; its severity can be raised, never lowered.
    const was = previousById.get(r.id);
    const severity = was !== undefined && RANK[was.severity] < RANK[r.severity] ? was.severity : r.severity;
    const file = was !== undefined ? was.file : outside ? PR_DESCRIPTION : r.file;
    // A carried entry that sends no line keeps the recorded one when it names the same file or none (the skill asks
    // only for id, severity, file and title); a line sent counts only for the recorded file.
    const line = was !== undefined
      ? r.line !== undefined ? (r.file === was.file ? r.line : undefined) : r.file === was.file || r.noFile === true ? was.line : undefined
      : outside ? undefined : r.line;
    // A carried decision keeps the body that was posted (and its evidence and suggestion), answered or not: its thread
    // is not posted again, so a new text would never be seen and an answer would be recorded against a question the
    // person did not read (audit 2 PO1). Any other carried entry sent with no body keeps the recorded one, so a
    // reviewer that lists only id, severity, file and title does not wipe the text the builder reads (and an outside
    // finding's recorded body already starts with its path).
    // A decision recorded with a blank body showed the person no question beyond its title: it takes the new text.
    const heldBody = was !== undefined && was.severity === 'decision' && severity === 'decision' && was.body.trim() !== '';
    const keepBody = was !== undefined && (heldBody || r.body.trim() === '');
    const f: Finding = {
      id: r.id,
      severity,
      file,
      title: was !== undefined ? was.title : title,
      body: keepBody ? was.body : clean(outside ? `On ${named} (not a file this change touches):\n\n${r.body}` : r.body, CAPS.body, secrets),
      status: trustedStatus({ id: r.id, severity, status: r.status }, was, replies, codeChanged),
    };
    if (was !== undefined ? was.outside === true : outside) f.outside = true;
    if (r.dependsOn !== undefined) f.dependsOn = r.dependsOn;
    // A reopened finding (closed before, open now) drops the stale rejected mark; it is no candidate again because its id is in `previous`.
    if (was?.secondLook !== undefined && !(was.secondLook.verdict === 'rejected' && f.status === 'open')) f.secondLook = was.secondLook;
    if (r.criterion !== undefined) f.criterion = r.criterion;
    if (heldBody) {
      if (was.suggestion !== undefined) f.suggestion = was.suggestion;
      if (was.suggestionAsText === true) f.suggestionAsText = true;
      if (was.evidence !== undefined) f.evidence = was.evidence;
    } else if (r.suggestion !== undefined) {
      // A suggestion of only invisible characters is no suggestion (an empty block would delete the line).
      const suggestion = cleanSuggestion(r.suggestion, secrets);
      if (suggestion.trim() !== '') {
        f.suggestion = suggestion;
        // The record keeps only the cleaned text (the builder reads it, so no hidden characters); the mark says it is
        // not the reviewer's code as written.
        if (suggestion !== r.suggestion) f.suggestionAsText = true;
      }
    }
    if (!heldBody && r.evidence !== undefined) {
      const evidence = clean(r.evidence, CAPS.evidence, secrets);
      if (evidence.trim() !== '') f.evidence = evidence;
    }
    // Two new findings are merged only when the file, the title and the line are all the same; the more severe one is
    // kept. A carried id is never merged: its status claim would be lost and it would be carried again as recorded, so
    // a new open finding could vanish into a carried fixed one, or two carried ones could never both be closed.
    const key = was !== undefined ? `\u0001${r.id}` : `${r.file}\u0000${f.title}\u0000${r.line ?? ''}`;
    const had = byKey.get(key);
    if (had === undefined || RANK[f.severity] < RANK[had.f.severity]) byKey.set(key, { f, line });
  }
  const findings: Finding[] = [];
  const bodyOnly: Finding[] = [];
  for (const { f, line } of byKey.values()) {
    const hunks = Object.hasOwn(ctx.hunks, f.file) ? ctx.hunks[f.file] : undefined;
    if (line !== undefined && Array.isArray(hunks) && hunks.some(([a, b]) => line >= a && line <= b)) {
      f.line = line;
      findings.push(f);
    } else bodyOnly.push(f);
  }
  return { findings, bodyOnly, dropped, ...(putAside.length > 0 ? { putAside } : {}), ...(reserved.length > 0 ? { reserved } : {}) };
}

/**
 * Sets the zforge-computed finding `id` in a round. Any entry with `id` is removed first. `open` given: it is added to
 * `bodyOnly`. `open` null: an earlier open one in `previous` is added as fixed (without a line); otherwise nothing is.
 * `v` is not changed.
 */
export function withTrustedFinding<T extends { findings: Finding[]; bodyOnly: Finding[] }>(v: T, previous: Finding[],
  open: Finding | null, id: string): T {
  const findings = v.findings.filter((f) => f.id !== id);
  const bodyOnly = v.bodyOnly.filter((f) => f.id !== id);
  if (open !== null) return { ...v, findings, bodyOnly: [...bodyOnly, open] };
  const was = previous.find((f) => f.id === id && f.status === 'open');
  if (was === undefined) return { ...v, findings, bodyOnly };
  const { line: _line, ...rest } = was;
  return { ...v, findings, bodyOnly: [...bodyOnly, { ...rest, status: 'fixed' }] };
}

/** Adds the open high `findings-dropped` while entries from the reviewer could not be read, and closes it after. */
export function applyDroppedFinding<T extends { findings: Finding[]; bodyOnly: Finding[] }>(v: T,
  o: { dropped: number; previous: Finding[] }): T {
  const n = o.dropped === 1 ? '1 finding' : `${o.dropped} findings`;
  const open: Finding = {
    id: DROPPED_ID, severity: 'high', file: PR_DESCRIPTION, title: 'Findings from the reviewer could not be read',
    body: `${n} from the reviewer could not be read (an invalid id or severity, an empty title, a repeated id, or more than 50 findings) and ${o.dropped === 1 ? 'was' : 'were'} left out, so this round is not green. The next review round clears this when every finding can be read. A person can add the label zforge:ai-review-override to accept the review as it is.`,
    status: 'open',
  };
  return withTrustedFinding(v, o.previous, o.dropped > 0 ? open : null, DROPPED_ID);
}

/** Every high and medium fixed, every decision answered (whatever its status), every low fixed or accepted. */
export function isGreen(findings: Finding[], answeredDecisionIds: ReadonlySet<string>): boolean {
  return findings.every((f) => {
    switch (f.severity) {
      case 'decision': return answeredDecisionIds.has(f.id);
      case 'low': return f.status !== 'open';
      default: return f.status === 'fixed';
    }
  });
}

export function counts(findings: Finding[]): { high: number; medium: number; low: number; decision: number } {
  const out = { high: 0, medium: 0, low: 0, decision: 0 };
  for (const f of findings) if (f.status === 'open') out[f.severity]++;
  return out;
}

/** Rounds in a row in which one fingerprint (any severity but decision, lows too) stays open before the review pauses. */
export const BACKSTOP_ROUNDS = 5;

/**
 * The no-progress pause. `rounds` oldest first; `open` holds the fingerprints of open high, medium and low findings
 * and `serious` those of open high and medium only (decisions never count). True when the last two rounds have the
 * same non-empty open set on the same code, a serious fingerprint is open in each of the last three rounds, or any
 * open fingerprint (a low too) is open in each of the last five (the backstop: a low the reviewer keeps open while the
 * code changes every round would otherwise loop for ever).
 */
export function noProgress(rounds: { codeSig: string; open: string[]; serious: string[] }[]): boolean {
  const n = rounds.length;
  if (n >= 2) {
    const prev = new Set(rounds[n - 2]!.open);
    const last = new Set(rounds[n - 1]!.open);
    if (rounds[n - 2]!.codeSig === rounds[n - 1]!.codeSig && last.size > 0 && last.size === prev.size
      && [...last].every((x) => prev.has(x))) return true;
  }
  if (n >= 3) {
    const [a, b, c] = rounds.slice(-3).map((r) => new Set(r.serious));
    if ([...c!].some((x) => a!.has(x) && b!.has(x))) return true;
  }
  if (n >= BACKSTOP_ROUNDS) {
    const sets = rounds.slice(-BACKSTOP_ROUNDS).map((r) => new Set(r.open));
    if (rounds[n - 1]!.open.some((x) => sets.every((s) => s.has(x)))) return true;
  }
  return false;
}

/** Path from a `+++` line: `b/x` or `"b/x"`; null for `/dev/null`. */
function newPath(s: string): string | null {
  const p = s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s;
  if (p === '/dev/null') return null;
  return p.startsWith('b/') ? p.slice(2) : p;
}

/**
 * The new-side line ranges [first, last] of each file's hunks in a unified diff (deletion-only hunks have none). Hunk
 * bodies are skipped by their line counts, so a changed line that starts with `+++` or `@@` is never read as a header.
 */
export function hunksFromDiff(unifiedDiff: string): Record<string, [number, number][]> {
  const out: Record<string, [number, number][]> = Object.create(null) as Record<string, [number, number][]>;
  let file: string | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  for (const raw of unifiedDiff.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith('\\')) continue; // "\ No newline at end of file"
      if (line.startsWith('+')) newLeft--;
      else if (line.startsWith('-')) oldLeft--;
      else { oldLeft--; newLeft--; }
      continue;
    }
    if (line.startsWith('diff --git ')) file = null;
    else if (line.startsWith('+++ ')) file = newPath(line.slice(4));
    else {
      const m = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (m === null) continue;
      oldLeft = m[1] === undefined ? 1 : Number(m[1]);
      newLeft = m[3] === undefined ? 1 : Number(m[3]);
      const start = Number(m[2]);
      if (file !== null && newLeft > 0) (Object.hasOwn(out, file) ? out[file]! : (out[file] = [])).push([start, start + newLeft - 1]);
    }
  }
  return out;
}

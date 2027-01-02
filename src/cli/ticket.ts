/**
 * `zforge ticket ...` (trusted, workflow only; a local run calls the same functions in src/github/ticket.ts):
 * - `build --repo R --change <id> [--pr n] --out <file> [--snapshot-out <file>] [--env-out <file>] [--feature-out <file>
 *   --default-ref <commit> --default-branch <name>]`: the agent's ticket file (item 3), and for an issue its snapshot as
 *   JSON (with the parent of this repository, M8) and the lines ZFORGE_TICKET_SIG, ZFORGE_TICKET_AT and
 *   ZFORGE_REQUESTERS for GITHUB_ENV (items 1 and 2). Item 5: zforge-work/feature.md (the merged parts' evidence read
 *   from the default branch commit --default-ref), and for a blocked ticket or one with open parts the line
 *   ZFORGE_TICKET_STOP=blocked|parts with its comment posted on the issue (once). The out file holds the header and a
 *   fallback before any read, so a failed read never leaves the agent without one; reads that fail are warnings, never a
 *   failed step (a parent that cannot be read leaves the ticket unread: its signature needs it).
 * - `snapshot --change <id> --from <json> --sig <sha256>`: writes ticket.md from the snapshot JSON when its signature is
 *   its own title and body's and equals --sig (the value the ticket step put in GITHUB_ENV before any agent ran).
 * - `jira-id --change <id> --from <json> --sig <sha256> [--pr n]`: prints zforge's stop comment when `jira.projectKey`
 *   is set and the snapshot's title and description hold no id of that project (not for a Jira change); else nothing.
 * - `changed --change <id> --from <json> --sig <sha256> [--planned]`: prints the "ticket changed" comment (the snapshot
 *   must match --sig, as for `snapshot`).
 * - `guard --repo R --issue n --default-branch b --evidence-on-default yes|no --out <file>`: item 10 and the alerts
 *   overview, which is no ticket; prints stop (the comment is in --out) or go. A read error prints go with a warning: the guard is a convenience, not a gate.
 * - `starter --repo R --login L --out <file>`: Q4; prints go when L (the labeller) has write access, else stop (the
 *   comment is in --out). A failed lookup is stop: this check is a gate.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { signed } from '../github/signature.js';
import { join } from 'node:path';
import { OVERVIEW_MARK } from '../alerts/texts.js';
import { hasJiraId } from '../evidence/document.js';
import { writeEvidence } from '../evidence/folder.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { readCi } from '../checks/read.js';
import { approvalsFromEvents, GhCliClient } from '../github/client.js';
import { voiceFromEnv } from '../github/voice.js';
import { stopText } from '../github/layout.js';
import { blockedStop, featureContext, postOnce, relationLines } from '../github/relations.js';
import { changedComment, changeSummary, deliveredStop, LOGIN_RE, recordStartedBy, overviewStop, parseSnapshot, PEOPLE_MAX, readTicket, requesters, snapshotRecord, starterCheck, ticketFile, TICKET_HEADER, type TicketParts } from '../github/ticket.js';
import { approverCheck } from '../github/client.js';
import { Blocked, COMMON_OPTS, config, folderFor, identityFrom, parse, parsePr, required, requireInitialised, UsageError } from './context.js';
import { parseScanRecord } from '../scan/record.js';
import { parseChecksRecord } from '../checks/record.js';
import { parseFacts } from './stage.js';
import { lostApproval, GATE_KINDS, gateInputProblems, notCountedApproval, postGate, type GateInput, type GateKind } from '../github/gate.js';
import { spawnRunner } from './runner.js';
import { isJiraChange, issueNumberOf } from '../change-id.js';
import { hasCiAgent, specPlanApprovers } from '../config/schema.js';
import { JiraError, jiraClient } from '../jira/client.js';
import { jiraEnvProblem, jiraFromEnv, jiraNumber, postJiraOnce, readJiraTicket } from '../jira/ticket.js';
import { encodeFacts, jiraRelationsClient } from '../jira/relations.js';
import { serverUrl } from './jira.js';

/** ticket.md of the change as checked out (a record trusted steps persist), or null. */
function readRecord(root: string): string | null {
  try {
    return readFileSync(join(root, 'ticket.md'), 'utf8').slice(0, 1 << 20);
  } catch {
    return null;
  }
}

const warn = (m: string): void => {
  process.stderr.write(`::warning::${m}\n`);
};

function client(repo: string): GhCliClient {
  try {
    return new GhCliClient(spawnRunner, repo, voiceFromEnv());
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

/** ISO seconds with Z, as the workflow's regular expression and the facts expect. */
const isoSeconds = (s: string): string => new Date(Date.parse(s)).toISOString().replace(/\.\d{3}Z$/, 'Z');

export async function ticketBuild(argv: string[]): Promise<number> {
  const v = parse(argv, {
    ...COMMON_OPTS, repo: { type: 'string' }, pr: { type: 'string' }, out: { type: 'string' }, 'snapshot-out': { type: 'string' }, 'env-out': { type: 'string' },
    'feature-out': { type: 'string' }, 'default-ref': { type: 'string' }, 'default-branch': { type: 'string' }, actor: { type: 'string' },
    'started-run': { type: 'string' },
  });
  const id = folderFor(v).changeId;
  const out = required(v, 'out');
  const repo = required(v, 'repo');
  const gh = client(repo);
  const ref = typeof v['default-ref'] === 'string' && /^[0-9a-f]{40}$/.test(v['default-ref']) ? v['default-ref'] : null;
  const defaultBranch = typeof v['default-branch'] === 'string' && /^[A-Za-z0-9._/-]{1,200}$/.test(v['default-branch']) ? v['default-branch'] : 'the default branch';
  const pr = typeof v['pr'] === 'string' && v['pr'] !== '' ? parsePr(v['pr']) : null;
  // The header and a fallback first: whatever fails below, the agent gets a ticket file under the header.
  writeFileSync(out, ticketFile({ issue: null, comments: [], commentsLeft: 0, refs: [] }));
  const issueNo = issueNumberOf(id);
  let parts: TicketParts | null = null;
  if (issueNo !== null) {
    const n = issueNo;
    try {
      const t = await readTicket(gh, n, warn);
      parts = t.parts;
      const env: string[] = [`ZFORGE_TICKET_SIG=${t.snapshot.sig}`, `ZFORGE_TICKET_AT=${isoSeconds(t.snapshot.updatedAt)}`];
      // C1: the parent could not be read (not signed); the loop stops only when the change's snapshot was signed with one.
      if (t.parentUnread) env.push('ZFORGE_TICKET_PARENT=unread');
      try {
        env.push(`ZFORGE_REQUESTERS=${(await requesters(gh, t.parts.issue!)).join(' ')}`);
      } catch {
        warn('the requester of the ticket could not be read; nobody is mentioned or assigned');
      }
      const overview = t.snapshot.body.includes(OVERVIEW_MARK);
      if (overview) {
        // A dispatch skips the guard of resolve. `parts` is a stop the workflow already knows.
        env.push('ZFORGE_TICKET_STOP=parts');
        await postOnce({ issueComments: (x) => gh.issueComments(x), comment: async (x, b) => void (await gh.postComment(x, b)) }, n, overviewStop())
          .catch(() => warn(`the comment could not be posted on issue #${n}`));
      }
      // Item 5: the relations, feature.md and the stop (a read that fails says so and stops nothing).
      if (!overview && typeof v['feature-out'] === 'string') {
        const blob = (m: number, name: string): Promise<string | null> => evidenceBlob(ref, `issue-${m}`, name);
        const f = await featureContext(gh, { n, parent: t.parent, repo, defaultBranch, blob, parentUnread: t.parentUnread }).catch(() => null);
        // c5: a re-label of a still-blocked ticket is answered again (the marker names the label event).
        if (f !== null && f.stop?.kind === 'blocked') {
          const added = await gh.labelEvents(n).then((ev) => ev.filter((e) => e.action === 'labeled' && e.label === 'zforge').pop(), () => undefined);
          const key = added?.id !== undefined ? String(added.id) : added?.createdAt?.replace(/[^0-9TZ:.-]/g, '');
          f.stop.text = blockedStop(f.relations, key) ?? f.stop.text;
        }
        if (f === null) warn(`the feature context of issue #${n} could not be built`);
        else if (!f.relations.read) warn(`the sub-issues and dependencies of issue #${n} could not be read; the facts say so`);
        if (f !== null && f.feature !== null) writeFileSync(v['feature-out'], f.feature, { mode: 0o600 });
        if (f !== null && f.stop !== null) {
          env.push(`ZFORGE_TICKET_STOP=${f.stop.kind}`);
          await postOnce({ issueComments: (x) => gh.issueComments(x), comment: async (x, b) => void (await gh.postComment(x, b)) }, n, f.stop.text)
            .catch(() => warn(`the ${f.stop!.kind} comment could not be posted on issue #${n}`));
        }
      }
      if (typeof v['snapshot-out'] === 'string') writeFileSync(v['snapshot-out'], JSON.stringify(t.snapshot), { mode: 0o600 });
      if (typeof v['env-out'] === 'string') writeFileSync(v['env-out'], env.join('\n') + '\n', { mode: 0o600 });
    } catch {
      warn(`issue #${n} could not be read`);
    }
  }
  // A Jira change (jira.tickets): the ticket read from Jira with the token of this step only, before any repository code.
  const cfgJira = (() => {
    try {
      return config(v);
    } catch {
      return null;
    }
  })();
  const jiraKey = cfgJira?.jira?.tickets === true ? cfgJira.jira.projectKey : undefined;
  if (cfgJira !== null && isJiraChange(id, jiraKey)) {
    // A Jira ticket that cannot be read starts nothing: no agent runs on a change whose ticket is unknown.
    const stopLines = (reason: 'unmarked' | 'token' | 'unread'): void => {
      if (typeof v['env-out'] === 'string') writeFileSync(v['env-out'], `ZFORGE_TICKET_STOP=ticket\nZFORGE_JIRA_REASON=${reason}\n`, { mode: 0o600 });
    };
    const unread = (why: string, reason: 'token' | 'unread' = 'unread'): void => {
      warn(`ticket ${id} could not be read: ${why}; the agent is not run`);
      stopLines(reason);
    };
    try {
      const jira = jiraFromEnv(cfgJira, process.env, jiraClient);
      if (jira === null) unread(jiraEnvProblem(cfgJira, process.env), 'token');
      else {
        const t = await readJiraTicket(jira, cfgJira, id, (l) => gh.permission(l), warn);
        if (t.stop?.kind === 'unmarked') {
          // Not marked: a log line only, nothing written to the ticket.
          process.stderr.write(`::notice::${t.stop.text}\n`);
          stopLines('unmarked');
        } else {
          parts = t.parts;
          // The starter: a person's dispatch (GitHub required write access; checked again like any requester), kept in
          // ticket.md as "Started by" so later runs mention them too.
          const isPerson = approverCheck((l) => gh.permission(l));
          const named = typeof v['actor'] === 'string' && LOGIN_RE.test(v['actor']) ? v['actor'] : recordStartedBy(readRecord(folderFor(v).root));
          const starter = named !== null && (await isPerson(named).catch(() => false)) ? named : null;
          if (starter !== null) t.snapshot.startedBy = starter;
          const people = [...(starter === null ? [] : [starter]), ...t.requesters.filter((r) => r.toLowerCase() !== starter?.toLowerCase())].slice(0, PEOPLE_MAX);
          const env: string[] = [`ZFORGE_TICKET_SIG=${t.snapshot.sig}`, `ZFORGE_TICKET_AT=${isoSeconds(t.snapshot.updatedAt)}`, `ZFORGE_REQUESTERS=${people.join(' ')}`];
          const startedRun = typeof v['started-run'] === 'string' && /^[0-9]{1,20}$/.test(v['started-run']) ? v['started-run'] : undefined;
          let relStop = false;
          if (t.stop === null && typeof v['feature-out'] === 'string' && t.issue !== null) {
            // Item 5 for Jira: parent, parts and blockers; feature.md; the facts lines for the pull-request body (no Jira
            // token where it is built); and a stop (open child tickets first, then open blockers) said once on the ticket.
            const rc = jiraRelationsClient(jira, gh, t.issue, t.parentKey, cfgJira);
            const f = await featureContext(rc, {
              n: jiraNumber(id), parent: t.parent, repo, defaultBranch, project: jiraKey!, prOpen: pr !== null, ...(startedRun === undefined ? {} : { run: startedRun }),
              blob: (m, name) => evidenceBlob(ref, `${jiraKey!}-${m}`, name),
            }).catch(() => null);
            if (f === null) warn(`the relations of ${id} could not be read; the facts say so and nothing stops on them`);
            else if (rc.childrenUnread) warn(`the child tickets of ${id} could not be read; the facts say so and no parts stop is made`);
            const lines = f === null ? ['Relations: not read (the child tickets and links could not be read from Jira)']
              : [...relationLines(f.relations), ...(rc.childrenUnread ? ['Relations: not read (the child tickets could not be read from Jira; the blockers were)'] : [])];
            if (lines.length > 0) env.push(`ZFORGE_JIRA_RELATIONS=${encodeFacts(lines)}`);
            if (f?.feature != null) writeFileSync(v['feature-out'], f.feature, { mode: 0o600 });
            if (f?.stop != null) {
              relStop = true;
              env.push('ZFORGE_TICKET_STOP=ticket', `ZFORGE_JIRA_REASON=${f.stop.kind}`);
              await postJiraOnce(jira, id, f.stop.text).catch(() => warn(`the ${f.stop!.kind} comment could not be posted on ${id}`));
              process.stderr.write(`::notice::${f.stop.text.split('\n')[0]}\n`);
            }
          }
          if (t.stop !== null) {
            env.push('ZFORGE_TICKET_STOP=ticket', 'ZFORGE_JIRA_REASON=sections');
            await postJiraOnce(jira, id, t.stop.text).catch(() => warn(`the stop comment could not be posted on ${id}`));
            process.stderr.write(`::notice::${t.stop.text}\n`);
          } else if (startedRun !== undefined && !relStop) {
            // A Jira start (resolve set ZFORGE_JIRA_START): said once per run on the ticket, by this step that holds the token.
            const runUrl = `${serverUrl(process.env)}/${repo}/actions/runs/${v['started-run']}`;
            await postJiraOnce(jira, id, `Zforge started work on ${id} (run ${v['started-run']}).\n\nThe spec, plan and pull request follow on GitHub; notices come here.\nRun: ${runUrl}`)
              .catch(() => warn(`the start notice could not be posted on ${id}`));
          }
          if (typeof v['snapshot-out'] === 'string') writeFileSync(v['snapshot-out'], JSON.stringify(t.snapshot), { mode: 0o600 });
          if (typeof v['env-out'] === 'string') writeFileSync(v['env-out'], env.join('\n') + '\n', { mode: 0o600 });
        }
      }
    } catch (e) {
      parts = null;
      unread(e instanceof JiraError ? e.message : 'unexpected error');
    }
  }
  // A change without an issue (or whose issue cannot be read): the pull request's title and author only, never its body
  // (zforge builds the body from agent-written pr.md).
  if (parts === null && pr !== null) {
    try {
      const p = await gh.issueInfo(pr);
      parts = { issue: null, prTitle: { title: p.title, author: p.author }, comments: [], commentsLeft: 0, refs: [] };
    } catch {
      warn(`pull request #${pr} could not be read`);
    }
  }
  if (parts !== null) writeFileSync(out, ticketFile(parts));
  const named = isJiraChange(id, jiraKey) ? id : `issue #${parts?.issue?.number ?? ''}`;
  process.stdout.write(`ticket file written${parts?.issue ? ` (${named}, ${parts.comments.length} comments, ${parts.refs.length} referenced issues)` : ''}\n`);
  return 0;
}

/** A merged change's evidence file from the default branch commit `ref` (zforge-evidence/<id>/<name>), or null. */
async function evidenceBlob(ref: string | null, id: string, name: string): Promise<string | null> {
  if (ref === null) return null;
  const r = await spawnRunner('git', ['cat-file', 'blob', `${ref}:zforge-evidence/${id}/${name}`]);
  return r.exitCode === 0 ? r.stdout.slice(0, 1 << 20) : null;
}

function snapshotFrom(v: Record<string, unknown>): ReturnType<typeof parseSnapshot> {
  let text: string;
  try {
    text = readFileSync(required(v, 'from'), 'utf8');
  } catch {
    return null;
  }
  return parseSnapshot(text);
}

export async function ticketSnapshot(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, from: { type: 'string' }, sig: { type: 'string' } });
  const folder = folderFor(v);
  requireInitialised(folder);
  const sig = required(v, 'sig');
  if (!/^[0-9a-f]{64}$/.test(sig)) throw new UsageError('--sig must be a sha256 (64 lowercase hex characters)');
  const s = snapshotFrom(v);
  if (s === null || s.sig !== sig) throw new Blocked('the ticket snapshot is unreadable or does not match its signature; no ticket.md written');
  writeEvidence(folder, 'ticket.md', snapshotRecord(s), secretValuesFrom());
  process.stdout.write(`ticket.md written (${s.key === undefined ? `issue #${s.number}` : s.key})\n`);
  return 0;
}

export async function ticketJiraId(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, from: { type: 'string' }, sig: { type: 'string' }, pr: { type: 'string' } });
  const key = config(v).jira?.projectKey;
  if (key === undefined || isJiraChange(folderFor(v).changeId, key)) return 0;
  const s = snapshotFrom(v);
  // No snapshot to read: not stopped here; `evidence write` still refuses a spec without an id.
  if (s === null || s.sig !== required(v, 'sig')) {
    warn('the ticket snapshot is unreadable; its Jira id was not checked');
    return 0;
  }
  if (hasJiraId(`${s.title}\n${s.body}`, key)) return 0;
  // Zforge text and the configured key only: nothing of the ticket goes into the comment.
  const again = typeof v['pr'] === 'string' && v['pr'] !== '' ? 'comment `/zforge` on this pull request' : 'remove the label `zforge` from the issue and add it again';
  process.stdout.write(`${stopText({ why: 'this ticket has no Jira id', todo: `add \`${key}-<number>\` to the text of the issue, then ${again}.`, more: 'This project needs a Jira id on every ticket. The agent was not run.' })}\n`);
  return 0;
}

export async function ticketChanged(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, from: { type: 'string' }, sig: { type: 'string' }, planned: { type: 'boolean' } });
  const folder = folderFor(v);
  const s = snapshotFrom(v);
  if (s === null || s.sig !== required(v, 'sig')) throw new Blocked('the ticket snapshot is unreadable or does not match its signature');
  let record: string | null = null;
  try {
    record = readFileSync(join(folder.root, 'ticket.md'), 'utf8');
  } catch {
    /* no record: the summary says title or description */
  }
  process.stdout.write(`${changedComment(s, changeSummary(record?.startsWith(TICKET_HEADER) ? record : null, s), v['planned'] === true, approversOf(v))}\n`);
  return 0;
}

export async function ticketGuard(argv: string[]): Promise<number> {
  const v = parse(argv, { repo: { type: 'string' }, issue: { type: 'string' }, 'default-branch': { type: 'string' }, 'evidence-on-default': { type: 'string' }, out: { type: 'string' } });
  const repo = required(v, 'repo');
  const n = parsePr(required(v, 'issue'));
  const ev = required(v, 'evidence-on-default');
  if (ev !== 'yes' && ev !== 'no') throw new UsageError('--evidence-on-default must be yes or no');
  const out = required(v, 'out');
  const defaultBranch = required(v, 'default-branch');
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(defaultBranch)) throw new UsageError('invalid --default-branch');
  let prs: Awaited<ReturnType<GhCliClient['pullsByHead']>> = [];
  try {
    prs = await client(repo).pullsByHead(`zforge/issue-${n}`);
  } catch {
    warn(`the pull requests of zforge/issue-${n} could not be read; the re-label check uses the default branch only`);
  }
  let body = '';
  try {
    body = (await client(repo).issueInfo(n)).body;
  } catch {
    warn(`issue #${n} could not be read; it is not checked for being the alerts overview`);
  }
  const stop = body.includes(OVERVIEW_MARK) ? overviewStop() : deliveredStop({ issue: n, repo, defaultBranch, evidenceOnDefault: ev === 'yes', prs });
  if (stop === null) {
    process.stdout.write('go\n');
    return 0;
  }
  writeFileSync(out, signed(stop));
  process.stdout.write('stop\n');
  return 0;
}

export async function ticketStarter(argv: string[]): Promise<number> {
  const v = parse(argv, { repo: { type: 'string' }, login: { type: 'string' }, out: { type: 'string' } });
  const gh = client(required(v, 'repo'));
  const out = required(v, 'out');
  // No login (an old or odd event): the check says stop.
  const login = typeof v['login'] === 'string' ? v['login'] : '';
  const r = await starterCheck((l) => gh.permission(l), login);
  if (r.ok) {
    process.stdout.write('go\n');
    return 0;
  }
  writeFileSync(out, signed(r.comment));
  process.stdout.write('stop\n');
  return 0;
}

/**
 * specPlanApprovers of the trusted config, for the wording of a comment: a config that cannot be read gives the general
 * wording (the gate itself reads it too and stops the run).
 */
function approversOf(v: Record<string, unknown>): string[] | undefined {
  try {
    return specPlanApprovers(config(v));
  } catch {
    return undefined;
  }
}

/**
 * `zforge gate --kind <kind> --repo R --pr n [--requesters "a b"] [--at t] [--tier t] [--code c] [--stage s]
 * [--facts json] [--id id] [--config f] [--from json --sig s --record file [--planned]] [--doc file]`: posts the gate comment (see
 * src/github/gate.ts) unless it is already there. Best effort: any failure is a warning and exit 0, like the shell's
 * comments were. `road-accepted` exits 1 then: its record counts only with the comment.
 */
export async function gateCmd(argv: string[]): Promise<number> {
  const v = parse(argv, {
    kind: { type: 'string' }, repo: { type: 'string' }, pr: { type: 'string' }, requesters: { type: 'string' }, at: { type: 'string' }, tier: { type: 'string' },
    code: { type: 'string' }, stage: { type: 'string' }, facts: { type: 'string' }, id: { type: 'string' }, from: { type: 'string' }, sig: { type: 'string' },
    record: { type: 'string' }, planned: { type: 'boolean' }, doc: { type: 'string' }, deployed: { type: 'string' },
    commits: { type: 'string' }, rounds: { type: 'string' }, waited: { type: 'string' }, local: { type: 'boolean' }, 'no-time': { type: 'boolean' }, 'in-turn': { type: 'boolean' },
    asked: { type: 'boolean' }, run: { type: 'string' },
  });
  const kind = required(v, 'kind') as GateKind;
  if (!GATE_KINDS.includes(kind)) throw new UsageError(`--kind must be one of ${GATE_KINDS.join(', ')}`);
  const pr = parsePr(required(v, 'pr'));
  const gh = client(required(v, 'repo'));
  const str = (k: string): string | undefined => (typeof v[k] === 'string' && v[k] !== '' ? (v[k] as string) : undefined);
  const g: GateInput = { kind, pr, requesters: (str('requesters') ?? '').split(' ').filter(Boolean) };
  for (const k of ['at', 'tier', 'code', 'stage', 'id', 'deployed'] as const) if (str(k) !== undefined) g[k] = str(k);
  // A change run on a member's computer (the job's ZFORGE_LOCAL), or an install with no CI agent: a label starts nothing.
  if (process.env['ZFORGE_LOCAL'] === '1' || ((kind === 'spec-ready' || kind === 'spec-question' || kind === 'plan-ready') && str('config') !== undefined && !hasCiAgent(config(v)))) g.local = true;
  if (kind === 'await-review') {
    const cfg = config(v);
    g.reviewers = cfg.reviewers;
    g.deployApproval = cfg.deploy.approval;
    g.mergeLine = cfg.mergeLine.enabled;
    try {
      const asking = (JSON.parse(str('facts') ?? '{}') as { changesRequested?: unknown }).changesRequested;
      if (Array.isArray(asking)) g.changes = asking.map(String);
    } catch {
      warn('the facts could not be read');
    }
    try {
      const lost = lostApproval(await gh.reviews(pr), cfg.reviewers);
      if (lost !== undefined) g.lost = lost;
    } catch (e) {
      warn(`the reviews could not be read: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  if (kind === 'review-ready' && str('config') !== undefined) {
    const cfg = config(v);
    g.mergeLine = cfg.mergeLine.enabled;
    g.aiReview = cfg.aiReview.enabled;
    // With ci.enabled zforge has waited for the checks on this code. null: none, or the rules cannot be read.
    if (g.stage === 'done' && !cfg.ci.enabled && (await gh.requiredChecks(cfg.codeHost.defaultBranch).catch(() => null)) !== null) g.checksOn = cfg.codeHost.defaultBranch;
  }
  // Who zforge is, where a comment looks at what zforge said before.
  if (kind === 'road-stop' || kind === 'road-ignored' || ((kind === 'spec-question' || kind === 'checks') && str('config') !== undefined)) g.who = identityFrom(v);
  if (kind === 'spec-ready' || kind === 'review-ready' || kind === 'road-stop' || kind === 'road-ignored') {
    try {
      // The facts of zforge itself (compute_facts).
      const road = (JSON.parse(str('facts') ?? '{}') as { road?: GateInput['road'] }).road;
      if (road !== undefined) g.road = road;
    } catch {
      warn('the facts could not be read');
    }
    if (kind === 'road-stop') {
      const approvers = approversOf(v);
      if (approvers !== undefined) g.approvers = approvers;
    }
    if (kind === 'road-stop' || kind === 'road-ignored') g.secrets = secretValuesFrom();
    if (kind === 'road-ignored' && v['planned'] === true) g.planned = true;
  }
  if (v['in-turn'] === true) g.inTurn = true;
  if (v['asked'] === true) g.asked = true;
  if (kind === 'deploy-wait') {
    const cfg = config(v);
    g.environment = cfg.deploy.environment;
    g.deployApproval = cfg.deploy.approval;
    const run = str('run');
    const repo = required(v, 'repo');
    if (run !== undefined && /^[0-9]+$/.test(run)) g.run = `${process.env['GITHUB_SERVER_URL'] || 'https://github.com'}/${repo}/actions/runs/${run}`;
    g.secrets = secretValuesFrom();
  }
  if (kind === 'scan') {
    const path = required(v, 'record');
    const record = existsSync(path) ? parseScanRecord(readFileSync(path, 'utf8')) : null;
    if (record !== null) g.scan = record;
    g.scanModes = config(v).securityScan;
    const facts = str('facts');
    if (facts !== undefined && parseFacts(facts).scan?.state === 'unscanned') g.unscanned = true;
    g.secrets = secretValuesFrom();
  }
  if (kind === 'checks') {
    const path = required(v, 'record');
    const record = existsSync(path) ? parseChecksRecord(readFileSync(path, 'utf8')) : null;
    if (record !== null) {
      // A check that is not set any more says nothing.
      const { lintCommand, typeCommand } = config(v).stack;
      if (lintCommand === undefined) delete record.parts.lint;
      if (typeCommand === undefined) delete record.parts.types;
      g.checks = record;
    }
    const facts = str('facts');
    if (facts !== undefined && parseFacts(facts).checks?.state === 'unchecked') g.unchecked = true;
    g.secrets = secretValuesFrom();
  }
  if (kind === 'ci') {
    // The checks are read again here, so the comment says what is true now; green on this read posts nothing.
    const cfg = config(v);
    const commits = (str('commits') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const refs = commits.map((x) => ({ sha: x.slice(0, 40), ...(x.endsWith(':f') ? { zforge: true } : {}) }));
    const rounds = Number(str('rounds') ?? '0');
    if (!Number.isInteger(rounds) || rounds < 0 || rounds > 99) throw new UsageError('--rounds must be a whole number from 0 to 99');
    if (commits.length > 50 || commits.some((x) => !/^[0-9a-f]{40}(:f)?$/.test(x))) throw new UsageError('--commits must be up to 50 comma-separated 40-hex commit SHAs');
    const report = await readCi(gh, cfg, refs);
    g.ci = { state: report.state, checks: report.checks, rounds, waitMinutes: cfg.ci.waitMinutes, local: v['local'] === true, ...(commits.length === 0 ? { noCommits: true } : {}), ...(v['no-time'] === true ? { noTime: true } : {}) };
    g.secrets = secretValuesFrom();
  }
  if (kind === 'deploy-approval' || kind === 'review-ready') {
    try {
      const f = JSON.parse(str('facts') ?? '') as { deployUpdatedAt?: unknown; aiReview?: { overridden?: unknown; green?: unknown; accepted?: { criteria?: unknown } } | null } | null;
      if (typeof f?.deployUpdatedAt === 'string') g.since = f.deployUpdatedAt;
      if (f?.aiReview?.overridden === true && f.aiReview.green !== true) g.overridden = true;
      const unchecked = f?.aiReview?.accepted?.criteria;
      if (g.overridden === true && Array.isArray(unchecked) && unchecked.length > 0 && unchecked.every((n) => Number.isInteger(n))) g.accepted = unchecked as number[];
    } catch {
      /* no time: the comment says so */
    }
  }
  // The questions of a spec (documentation standard 3): what the spec's comments say, and what the changed ticket's offers.
  let asks = false;
  let built = false;
  if (kind === 'spec-ready' || kind === 'spec-question' || kind === 'ticket-changed') {
    try {
      const f = JSON.parse(str('facts') ?? '{}') as { built?: unknown; specQuestions?: { count?: unknown; needsAnswer?: unknown } };
      built = f.built === true;
      const { count, needsAnswer } = f.specQuestions ?? {};
      if (Number.isInteger(count) && Array.isArray(needsAnswer) && needsAnswer.every((n) => Number.isInteger(n))) {
        if (kind !== 'ticket-changed') g.specQuestions = { count: count as number, needsAnswer: needsAnswer as number[] };
        asks = needsAnswer.length > 0;
      }
    } catch {
      warn('the facts could not be read');
    }
    if (kind === 'spec-ready' && str('config') !== undefined) g.aiReview = config(v).aiReview.enabled;
  }
  // A plan or code that exists already: nothing is written again, so the comment does not offer it.
  if (kind === 'spec-ready' || kind === 'spec-question' || kind === 'plan-ready') {
    try {
      const f = JSON.parse(str('facts') ?? '') as { planDrafted?: unknown; built?: unknown; specUpdatedAt?: unknown; planUpdatedAt?: unknown } | null;
      // What an approval must be later than; --at is the commit date, the marker of the comment.
      const since = kind === 'plan-ready' ? f?.planUpdatedAt : f?.specUpdatedAt;
      if (typeof since === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{8,15}(Z|[+-][0-9]{2}:[0-9]{2})$/.test(since)) g.since = since;
      if (f?.planDrafted === true) g.planned = true;
      if (f?.built === true) g.built = true;
    } catch {
      /* unknown: the comment says it as for a first draft */
    }
  }
  if (kind === 'ticket-changed') {
    const s = snapshotFrom(v);
    if (s === null || s.sig !== required(v, 'sig')) throw new Blocked('the ticket snapshot is unreadable or does not match its signature');
    let record: string | null = null;
    try {
      record = readFileSync(required(v, 'record'), 'utf8');
    } catch {
      /* no earlier record: the summary says title or description */
    }
    // W79: the commit that recorded the new ticket; without it the notice has no link.
    let at: string | undefined;
    const change = process.env['ZFORGE_CHANGE_ID'] ?? '';
    if (change !== '') {
      try {
        const sha = await gh.newestCommit(`zforge/${change}`, `zforge-evidence/${change}/ticket.md`);
        if (sha !== null) at = `${serverUrl(process.env)}/${required(v, 'repo')}/commit/${sha}`;
      } catch (e) {
        warn(`the commit of the ticket's record could not be read: ${(e as Error).message.split('\n', 1)[0]}`);
      }
    }
    // While a question is open, code without a plan (the short road) rules out a redraft as a plan does.
    const planned = v['planned'] === true || (asks && built);
    g.text = changedComment(s, changeSummary(record?.startsWith(TICKET_HEADER) ? record : null, s), planned, approversOf(v), at, asks);
  }
  // --doc (spec-ready, spec-question, plan-ready): the document, for its open questions (a missing or unreadable file: no quote).
  if ((kind === 'spec-ready' || kind === 'spec-question' || kind === 'plan-ready') && str('doc') !== undefined) {
    try {
      g.doc = readFileSync(str('doc')!, 'utf8').slice(0, 1 << 20);
      g.secrets = secretValuesFrom();
    } catch {
      /* no document: no quote */
    }
  }
  if (kind === 'spec-ready' || kind === 'plan-ready') {
    const approvers = approversOf(v);
    if (approvers !== undefined) g.approvers = approvers;
    try {
      const events = await gh.labelEvents(pr);
      const doc = kind === 'spec-ready' ? 'spec' : 'plan';
      const on = approvalsFromEvents(events).find((a) => a.gate === doc);
      if (on !== undefined && Date.parse(on.at ?? '') <= Date.parse(g.since ?? g.at ?? '')) {
        g.oldLabel = true;
        if (on.at !== undefined) g.labelAt = on.at;
      }
      if (approvers !== undefined) {
        const n = await notCountedApproval(events, doc, approvers, (l) => gh.permission(l), g.since ?? g.at);
        if (n !== undefined) g.notCounted = n;
      }
    } catch (e) {
      warn(`the label events could not be read: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  if (kind === 'spec-question') {
    // No approval counts while a question is open: only whether the label is on, so the comment can say that.
    try {
      const on = approvalsFromEvents(await gh.labelEvents(pr)).find((a) => a.gate === 'spec');
      if (on !== undefined) {
        g.labelOn = true;
        if (on.at !== undefined) g.labelAt = on.at;
      }
    } catch (e) {
      warn(`the label events could not be read: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  const bad = gateInputProblems(g);
  // The document on the change's branch, for the reader of the spec-ready or plan-ready comment.
  const server = process.env['GITHUB_SERVER_URL'] ?? 'https://github.com';
  if ((kind === 'spec-ready' || kind === 'spec-question' || kind === 'plan-ready') && bad.length === 0 && g.id !== undefined && /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?$/.test(server)) {
    g.docUrl = `${server}/${required(v, 'repo')}/blob/zforge/${g.id}/zforge-evidence/${g.id}/${kind === 'plan-ready' ? 'plan' : 'spec'}.md`;
  }
  if (bad.length > 0) throw new UsageError(bad.join('; '));
  try {
    process.stdout.write(`${kind}: ${await postGate(gh, g, warn)}\n`);
  } catch (e) {
    warn(`the ${kind} comment could not be posted: ${(e as Error).message.split('\n')[0]}`);
    // The acceptance counts only with this comment: without it nothing may be recorded.
    if (kind === 'road-accepted') return 1;
  }
  return 0;
}

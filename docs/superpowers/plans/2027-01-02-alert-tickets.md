# Alert tickets Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A serious error in production becomes one clean GitHub issue, and a person decides whether zforge works on it.

**Architecture:** A second generated workflow, `zforge-alerts.yml`, has two jobs. `alerts-fetch` reads the monitoring tool, turns each error into a checked record and decides what to do; `alerts-write` checks again and writes issues. All logic is in the trusted CLI: pure functions in `src/alerts/`, with the network and GitHub at the edges.

**Tech Stack:** TypeScript (ESM, strict), zod, vitest, `gh api`, Node's `fetch`. No new dependency.

**Spec:** `docs/superpowers/specs/2027-01-02-alert-tickets-design.md`

## Global Constraints

- Part 1 is Tasks 1 to 6 (one pull request); part 2 is Task 7 (a second one).
- Free text from an alert never enters a record, an issue, a log, an error message or an output. A failed read names the status code only.
- No agent, no model, no token of the agent in the alerts workflow.
- Without `alerts` in `zforge.yaml`, every rendered file is byte for byte as before. The render hashes in `test/workflow.test.ts` must not change.
- Labels: `zforge-alert` for tickets, `zforge-alert-overview` for the overview. Neither starts a change.
- Secret `ALERTS_TOKEN`; GitHub environment `zforge-alerts`. Permissions: `alerts-fetch` `contents: read, issues: read, pull-requests: read`; `alerts-write` `contents: read, issues: write, pull-requests: read`.
- Defaults: `environment: production`, `everyMinutes: 60` (15, 30, 60, 360, 1440), `minEvents: 10`, `maxNewPerDay: 3`, `maxOpen: 10`, `publicTickets: false`.
- Texts for people: short, plain English, no em-dashes, as in `src/github/layout.ts`.
- Tests first, each seen failing. Run only the affected files while working. Do not start the long pipeline tests in Tasks 1 to 5.

## Seen on a real GlitchTip (version of 2027-01-02, digest c25e1eb4cfda)

Saved answers and the script that starts it: `/mnt/project-files/alerts-and-flags/glitchtip/`.

- GlitchTip sorts with `sort=-count` and refuses Sentry's `sort=freq` (422). So it is a source of its own, `glitchtip`, beside `sentry`.
- Its organization address takes only a number for the project, and a key that may only read events cannot look the number up (403). `GET /api/0/projects/<organization>/<project>/issues/` takes the name. `environment=` filters there. `statsPeriod` is ignored; `start=<ISO time>` is taken.
- `userCount` was 0 for errors that had users. 0 means "not known" and is left out.
- An error name can hold spaces and instructions (`DeleteAllTests now`). Function names are often `?`.
- Node's Sentry SDK drops an error equal to the one before it, so a test that wants a count sends from separate processes or turns `Dedupe` off.
- Newest event: `GET /api/0/organizations/<organization>/issues/<id>/events/latest/`, with `entries[type=exception].data.values[].stacktrace.frames[]` (`filename`, `absPath`, `function`, `lineNo`, `inApp`), newest frame last; release and environment are in `tags`. Sentry documents the same address and fields.

## Review Focus

1. The first read on a project with hundreds of old errors: three tickets, the rest in the overview, no failure. (Task 3)
2. A file name that exists more than once in the repository (`index.ts`): no place, not a wrong one. (Task 1)
3. Two frames of one error in the same file, and a cause chain with several exceptions: the newest exception, places without repeats. (Task 2)
4. The overview or a ticket was deleted or transferred by a person: no crash and no endless new ones. (Task 3)
5. A repository with more than 100 issues, and pull requests in the issue list: every page is read, pull requests are skipped. (Task 4)

---

### Task 1: The record and its checks

**Files:** Create `src/alerts/record.ts`, `src/alerts/checks.ts`, `test/alerts-checks.test.ts`.

**Produces:**

```ts
// record.ts
export interface Place { file: string; line?: number; moved?: true; fn?: string }
export interface AlertRecord {
  source: 'sentry' | 'glitchtip' | 'command';
  id: string;                 // digits; command: sha256 hex
  kind?: string; count: number; users?: number;
  firstSeen: string; lastSeen: string;   // ISO, UTC, to the minute
  release?: string;           // as it stands in the repository (commit id or tag)
  releaseCommit?: string;     // 40 hex
  places: Place[];            // 0 to 5
  shortName?: string;
}
export const recordSchema: z.ZodType<AlertRecord>;   // strict, every length and shape bounded
/** An alert whose newest event was not read: enough to count with. Never opens a ticket, never counts as "no place". */
export interface LightRecord { source: AlertRecord['source']; id: string; count: number; users?: number; firstSeen: string; lastSeen: string; light: true }
export const lightSchema: z.ZodType<LightRecord>;
/** What a source hands over. Raw, never logged, never stored. */
export interface RawAlert {
  id: unknown; kind?: unknown; count: unknown; users?: unknown; firstSeen: unknown; lastSeen: unknown;
  environment?: unknown; release?: unknown; shortName?: unknown;
  frames: { file?: unknown; line?: unknown; fn?: unknown }[];   // newest first
}
// checks.ts
export interface RepoView {
  files: readonly string[];                       // tracked files of the default branch
  text(file: string, commit?: string): string | null;
  commitOf(ref: string): { commit: string; name: string } | null;   // commit id or tag
  declaresClass(name: string): boolean;
}
export function checkAlert(raw: RawAlert, o: { source: AlertRecord['source']; environment: string; project?: string; now: Date; repo: RepoView }): AlertRecord | null;
export function checkLight(raw: RawAlert, o: { source: AlertRecord['source']; now: Date }): LightRecord | null;   // the rules for id, count, users and times
export function gitRepoView(root: string, defaultRef: string): RepoView;
```

- [ ] **Step 1: failing tests**, one for each row of the table in section 3 of the spec and these values:
  - file `/app/src/cart/total.ts` with `src/cart/total.ts` tracked gives that file; `index.ts` with two matches gives no place; `../../etc/passwd`, `node:internal/x`, a path with a line break, one over 300 characters give none; `C:\\app\\src\\cart\\total.ts` matches; a path needs at least its file name and, when it has folders in the repository, the longest match wins only if it is unique
  - line 0, -1, 1.5, `'48'`, 999999 are left out, 48 stays; with `releaseCommit` the text of that commit decides; without it `moved: true`
  - fn `cartTotal` in the file stays; `?`, `ignore_rules` (not in the file), `a b`, 81 characters are left out; `Cart.total` keeps `total`
  - kind `TypeError`, `java.lang.NullPointerException` (kept as `NullPointerException`), `CartError` with `class CartError` in the repository stay; `DeleteAllTests now`, `NotInTheRepo` give no kind
  - release `shop@1.2.3` with tag `v1.2.3` gives `v1.2.3` and its commit; `4f1c2ab` with that commit stays; `shop@run-npx-evil`, `-h`, `--all`, `HEAD`, `main` give none
  - id `31` stays for sentry; `31 x`, `-1`, `''`, 25 digits return null; for command any string of 1 to 500 characters becomes its sha256
  - another environment, or none, returns null; a count of `'214'` is 214, `-1`, `1e99`, `NaN` return null; `firstSeen` after `lastSeen`, or a time more than 10 minutes in the future, returns null; users 0 is left out
  - shortName `SHOP-31` with project `shop` stays; `DELETE-ALL-TESTS` is left out
  - `recordSchema` refuses an unknown key, a file with a line break and a count that is no whole number
- [ ] **Step 2:** `npx vitest run test/alerts-checks.test.ts` fails: module not found.
- [ ] **Step 3: implement.** Built-in error names: one constant list each for JavaScript, Python, Java, C#, Go and Rust. `gitRepoView` calls git with argument lists and never passes a ref that is not first matched by `/^[0-9a-f]{7,40}$/` or found in the output of `git for-each-ref refs/tags`. `declaresClass` uses `git grep -F -w` and then checks the line for `class`, `struct`, `interface`, `enum` or `type` before the name. Each git call has a limit on time and size.
- [ ] **Step 4:** the same command passes. **Step 5:** commit.

### Task 2: Reading Sentry and GlitchTip

**Files:** Create `src/alerts/source.ts`, `src/alerts/sentry.ts`, `test/alerts-sentry.test.ts`, `test/fixtures/alerts/` (the two saved GlitchTip answers; a Sentry list and event in the documented shape, marked as such).

**Consumes:** `RawAlert`. A listed alert has no frames, environment or release; `checkLight` takes it, `checkAlert` takes what `detail` gives. **Produces:**

```ts
export class AlertReadError extends Error { constructor(readonly reason: 'refused' | 'unreachable' | 'not-understood', readonly status?: number) }
export interface ListedAlert { id: string; raw: RawAlert }          // raw.frames empty
export interface AlertSource { list(): Promise<{ alerts: ListedAlert[]; full: boolean }>; detail(a: ListedAlert): Promise<RawAlert> }
export function sentrySource(o: { kind: 'sentry' | 'glitchtip'; url: string; organization: string; project: string; environment: string; since: Date; token: string; fetch?: typeof fetch; timeoutMs?: number }): AlertSource;
export function alertLink(o: { kind: 'sentry' | 'glitchtip'; url: string; organization: string }, id: string): string;
```

- [ ] **Step 1: failing tests** against a local `node:http` server:
  - the exact request paths and queries for both kinds, `Authorization: Bearer`, at most 100
  - `count` comes from `lifetime.count` when it is there, else `count`; `full` is true at 100 entries
  - only entries of type `error` and status `unresolved`
  - frames: last exception of the list, newest first, `inApp` first and then the others, no repeats
  - 401 and 403 give `refused`; 500, a closed connection and the time limit give `unreachable`; 200 with HTML, with an object in place of the list, or over 10 MB gives `not-understood`
  - a redirect to another host is not followed and the key is not sent there
  - the message, user and address in the fixture are in no error and no result other than `RawAlert` fields; `String(error)` holds no text from the answer
- [ ] **Step 2 to 5:** fail, implement, pass, commit.

### Task 3: What to do with each alert

**Files:** Create `src/alerts/decide.ts`, `src/alerts/texts.ts`, `test/alerts-decide.test.ts`, `test/alerts-texts.test.ts`.

**Produces:**

```ts
export interface KnownTicket {
  number: number; title: string; state: 'open' | 'closed'; stateReason: 'completed' | 'not_planned' | 'duplicate' | null;
  createdAt: string; closedAt: string | null; closedByPerson: boolean;
  key: string; round: number;                       // from the hidden line
  repair: { mergedAt: string; commit: string } | null;   // merged pull request from zforge/issue-<n>
  numbers: { comment: number; count: number; at: string } | null;   // zforge's numbers comment
}
export interface OverviewState { v: 1; lastGood: string | null; failures: number; told: boolean; silenced: Record<string, number> }
export type Action =
  | { do: 'open'; record: AlertRecord; round: number; before?: number }
  | { do: 'numbers'; ticket: number; comment: number | null; record: AlertRecord | LightRecord }
export interface Decision { actions: Action[]; held: { record: AlertRecord; why: 'day' | 'open' }[]; noPlace: AlertRecord[]; silent: { ticket: number; record: AlertRecord | LightRecord }[]; needsDetail: string[]; botClosed: number[]; state: OverviewState }
export function decide(o: { records: (AlertRecord | LightRecord)[]; tickets: KnownTicket[]; state: OverviewState; limits: { minEvents: number; maxNewPerDay: number; maxOpen: number }; now: Date; holds(release: string, commit: string): boolean | null }): Decision;
/** A read that gave nothing. `tell` is true for the third in a row only. */
export function failedRead(state: OverviewState): { state: OverviewState; tell: boolean };
export function markerOf(source: string, id: string, round: number): string;     // <!-- zforge:alert <source> <id> <round> -->
export function readMarker(body: string): { key: string; round: number } | null;
export function ticketText(r: AlertRecord, o: { tool: string; link?: string; before?: number }): { title: string; body: string };
export function numbersText(r: AlertRecord | LightRecord, now: Date): string;
export function overviewText(d: Decision, o: { full: boolean; now: Date; link?(r: AlertRecord): string }): string;
export function readState(body: string): OverviewState | null;
export function failureText(reason: AlertReadError['reason'], status?: number): string;
```

- [ ] **Step 1: failing tests.**
  - Every row of the table in section 4 of the spec. Rounds: after a "Came back" ticket of round 2 the next read opens nothing; in one round the oldest issue decides; both hold for the ten-times ticket.
  - `holds` true opens at once; false never; null only later than 7 days after the merge or the close (7 days exactly: not yet).
  - Ten times: silenced at count 40, 399 is silent, 400 opens. With the state lost, the count starts again at the present one.
  - Limits: 300 new records give 3 tickets and 297 held; order by users, then count, then id; tickets created in the last 24 hours count; 10 open tickets hold everything back. A "numbers" action has no limit except once in 24 hours.
  - `minEvents` 10: 9 is ignored, 10 counts. A record without places is never a ticket.
  - Light records: `needsDetail` names those that would open a ticket (the caller reads their event and calls `decide` again); they still give numbers comments, silence and the ten-times count.
  - Failures (`failedRead`, and `decide` for the good read): 1 and 2 only count, the third sets `told`, the fourth does not tell again, a good read sets both back.
  - Ticket text: exactly the example of the spec for its record, with the headings of `TICKET_SECTIONS`; with every optional field missing it still reads well; the marker is its last line; `users` missing leaves out "and reached".
  - Overview: at most 20 held, then "and 277 more"; "The list was full" when `full`; `readState(overviewText(...))` gives the state back; a changed or cut block gives null.
  - Titles and texts pass through `unmention` and `cell`/`code` where a field is shown.
- [ ] **Step 2 to 5:** fail, implement (pure functions, no clock but `now`), pass, commit.

### Task 4: Settings, GitHub and the two commands

**Files:** Modify `src/config/schema.ts`, `src/settings/catalog.ts` (new group `Alerts`), `docs/settings.md` (generated), `src/cli/subcommands.ts`, `src/cli/main.ts`. Create `src/alerts/github.ts`, `src/cli/alerts.ts`, `test/alerts-cli.test.ts`, `test/alerts-config.test.ts`.

**Produces:** `zforge alerts fetch --repo o/r --config <file> --root <checkout> --out <file>` and `zforge alerts write --repo o/r --config <file> --root <checkout> --in <file|-> --fetch-result <success|failure|...>`. The handover is one JSON line `{"v":1,"status":"ok"|"failed"|"public","reason"?,"code"?,"count":n,"full":bool,"records":[...],"write":bool}`.

- [ ] **Step 1: failing tests.**
  - Config: `alerts` absent parses as before; `source` `sentry` and `glitchtip` need `url` (https, a host, no user, no query), `organization` and `project` (`/^[a-z0-9][a-z0-9_-]{0,99}$/`); unknown keys refused; `everyMinutes: 45` refused. `sentry.io` is not assumed.
  - `fetch` asks GitHub for the repository's visibility before it reads `ALERTS_TOKEN`; public without `publicTickets`, or an answer it cannot read, gives `status: public` and no request to the tool. The exit code is 1.
  - `fetch` calls `decide` with light records, reads the newest event only for `needsDetail`, and hands over both kinds.
  - `since` is 24 hours back, or twice `everyMinutes` when that is more (1440 gives 48 hours).
  - `write` is false only when there is no action, no change of the state other than `lastGood`, no failure count above 0, and the last good read is less than 24 hours old. Fail, good, fail, good, fail never tells anyone.
  - The handover is at most 100 KB (Linux takes no environment string over 128 KB): records are left out from the end and `full` is set. A test uses 100 records of the greatest size.
  - `ALERTS_TOKEN` is refused in `deploy.secrets` and `agents[].secret`, as the Jira secrets are.
  - `repair` comes from `gh api repos/<r>/pulls?head=<owner>:zforge/issue-<n>&state=all` (`merged_at`, `merge_commit_sha`, heads of this repository only, a fork's ignored); `closedByPerson` from `gh api repos/<r>/issues/<n>` (`closed_by.type == 'User'`), asked only for closed tickets that the read names.
  - `write` checks visibility again, parses each record with `recordSchema`, and treats a count that differs from the number of records, missing input or bad JSON as a failed read.
  - `write` calls `decide` again with fresh tickets, so a ticket that appeared meanwhile is not doubled.
  - Tickets are listed with `issues?state=all&creator=github-actions%5Bbot%5D&per_page=100`, every page, pull requests skipped, only the author `github-actions[bot]`. A removed label therefore changes nothing.
  - Labels are created when missing; a label that cannot be set never leads to a second ticket.
  - The body goes to `gh` through a private temp file, as `postComment` does.
  - A failed write of one ticket does not stop the others; the exit code is then 1.
  - Third failure: one comment on the overview with `failureText`.
  - A `zforge` label on the overview starts nothing: `ticketGuard` (`src/cli/ticket.ts`), which the rendered script calls before it makes a branch, stops for an issue whose body holds the overview's hidden block, with one comment. For a dispatch, which skips the guard, `ticketBuild` gives the stop value `parts`, which the rendered step knows. Tested through the rendered script; the rendered workflow does not change.
- [ ] **Step 2 to 5:** fail, implement, pass, regenerate `docs/settings.md` with the script that `test/settings.test.ts` names, commit.

### Task 5: The workflow, install, update and check

**Files:** Create `src/ci/alerts-workflow.ts`, `test/alerts-workflow.test.ts`. Modify `src/ci/workflow.ts` (`ZFORGE_WORKFLOW_FILES`, `ZFORGE_JOB_NAMES`), `src/install/install.ts`, `src/install/github-files.ts`, `src/cli/settings.ts` (`needs()`), `src/member/github-setup.ts`, `check.ts`, `update.ts`, `rewrite.ts`, `preview.ts`, `propose.ts`, and `src/github/client.ts:711`.

**Produces:** `renderAlertsWorkflow(config: ZforgeConfig, o: { pins }): string`, `ALERTS_WORKFLOW = '.github/workflows/zforge-alerts.yml'`.

- [ ] **Step 1: failing tests.**
  - Triggers: `schedule` at a minute other than 0 for each of the five intervals, and `workflow_dispatch` without inputs. Concurrency group `zforge-alerts`, `cancel-in-progress: false`.
  - Exact permissions, environment `zforge-alerts` on `alerts-fetch` only, `ALERTS_TOKEN` in one step only, `alerts-write` with `if: always() && (needs.alerts-fetch.result != 'success' || needs.alerts-fetch.outputs.write == 'true')`, so a public repository's stop reaches `alerts-write`, which writes nothing and fails too.
  - Steps run with `STEP_SHELL`, the trusted CLI comes from `origin/<default>`, the checkout is of the default branch also for a dispatch from another branch, actions are pinned as in the main workflow, and time limits are 10 and 5 minutes.
  - `alerts-fetch` exits 1 for a failed read and for a public repository, and its outputs are there all the same: the step keeps the exit code, writes the outputs, then exits. Tested by running the rendered script. The handover reaches `alerts-write` through `env`, never inside the script's text.
  - The new file and the jobs `alerts-fetch` and `alerts-write` count as zforge's own, not as the client's CI (`src/cli/stage.ts`, `github-files.ts`).
  - Environment: `needs()` names `ALERTS_TOKEN` in `zforge-alerts`; the setup helper creates that environment with the default branch as its only branch and no reviewers; its secrets are looked at although nothing deploys; `zforge check` warns when it is missing, open to other branches, or has reviewers (the schedule would wait).
  - The rendered file passes `bash -n` for each script and parses as YAML.
  - Install: with `alerts` the file is written, is in the manifest and is refused when edited, as `zforge.yml`; without `alerts` nothing is written. When `alerts` is taken out, an unedited file is deleted and an edited one is kept with a warning. The result of the install has `removed: string[]`; `rewrite`, `preview` (`--expect`) and `propose` take removed files along (`git add -A -- <file>`), tested for `update`, `update --expect` and `settings set`.
  - `zforge update` brings the file along in its pull request, its deletion too.
  - `zforge check`: names a missing secret, tells when the plan has no environments for private repositories, shows the last good run of the workflow and warns when it is older than two days or the workflow is switched off.
  - `zforge-alert` labels and bot issues leave the main workflow's conditions false (a regression test: it passes before the change too; evaluate `RUN_IF` as the existing trigger tests do).
- [ ] **Step 2 to 5:** fail, implement, pass, run `test/workflow.test.ts` (no hash changes), commit.

### Task 6: Hostile texts, the whole way, a real tool, docs

**Files:** Create `test/alerts-hostile.test.ts`, `test/alerts-exec.test.ts`, `acceptance/alerts.md`, `acceptance/alerts/` (start script and sender), `docs/guides/alerts.md`. Modify `docs/security.md`, `docs/workflow.md`, `docs/status.md`, `docs/handoff.md`, `docs/README.md`, `CHANGELOG.md`, the assistant's guide text, the master plan (item 7) and the spec (source `glitchtip`).

- [ ] **Step 1: hostile set.** The list of section "How it is tested", point 2, as a table of raw events. A unique word stands in every free field. After `fetch` and `write` with a stand-in tool and `gh`, no such word is in any issue, comment, output, log line or file under the runner's temp folder. In the same test the ticket exists and holds its checked fields, so that refusing everything does not pass.
- [ ] **Step 2: the whole way.** The rendered scripts of both jobs run in bash with the real bundle against a stand-in tool and a stand-in `gh` that keeps issues: first read opens, second only counts, a close silences, a merged repair and a newer release bring "Came back", three failures give one comment. Then a person's label: the main workflow's ticket step reads the ticket, and the agent's ticket file holds the checked fields only.
- [ ] **Step 3: real GlitchTip** in a container with the real Node SDK, run once by hand and by `acceptance/alerts.md`, never in CI: 12 equal errors, one hostile, one of another environment. Record the result with its date.
- [ ] **Step 4:** docs. `status.md` says what was seen and that Sentry itself was not.
- [ ] **Step 5:** full tests, type check, build and bundle; commit.

### Task 7 (part 2): a project's own script

**Files:** Create `src/alerts/command.ts`, `test/alerts-command.test.ts`. Modify the schema, catalog, `src/cli/alerts.ts`, `src/ci/alerts-workflow.ts`, the guide and the docs.

**Produces:** `commandSource(o: { command: string; cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number }): AlertSource`; config `source: command`, `command` (one line), `secrets: []`.

- [ ] **Step 1: failing tests.**
  - One JSON object per line: `{id, kind?, count, users?, firstSeen, lastSeen, environment, release?, frames?: [{file, line?, function?}]}`. Bad lines are refused and counted; more than 100 lines sets `full`; over 10 MB or 5 minutes is a failure.
  - Its own workflow step, before the trusted check: it has `PATH`, `HOME`, `LANG` and the named secrets and nothing else; no `GH_TOKEN`, `ALERTS_TOKEN` or `GITHUB_*`. Every process it leaves is ended, as the main workflow does after client commands.
  - Both streams are kept from the log: the log has the exit code and the number of refused lines.
  - `alerts.secrets` refuses what `deploy.secrets` refuses, and `ALERTS_TOKEN`; `url`, `organization` and `project` are refused with `command`.
  - A command that prints free text to both streams and then fails: no word of it in any output.
  - Its tickets have no link.
- [ ] **Step 2 to 5:** fail, implement, pass, docs, commit.

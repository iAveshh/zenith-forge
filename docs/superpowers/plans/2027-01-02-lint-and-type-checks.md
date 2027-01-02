# Lint and type checks implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Tests first for every task; each test is seen failing. Steps use checkboxes.

**Goal:** the project's own linter and type checker run on every change; a problem the change brings in is repaired by the agent in at most two rounds, then a person decides; old problems are only counted.

**Architecture:** the trusted CLI runs the commands in a fresh copy of the change and, only when they fail, in a fresh copy of the commit it left from, reads the text output, and compares. The result is a record of its own, `checks.json`, bound to the CODE SIG. Two stages, `checks-fix` and `await-checks`, copy `scan-fix` and `await-scan`.

**Tech stack:** TypeScript, zod, vitest. No new dependency.

**Spec:** `../specs/2027-01-02-lint-and-type-checks-design.md` (read it first). Pattern to follow: `src/scan/`, `src/cli/scan.ts`, and every place that names `security-scan.json` or `await-scan`.

## Settled here, where the spec left it open

- **Copy of a commit:** a new repository with `git init`, a fetch of that one commit from the trusted bare copy, a detached checkout, then `zforge-evidence/` removed. Not `git archive`: it honours `export-ignore`, and some installs (setuptools-scm) need `.git`. No remote and no credential stay in it.
- **Ids** are `lint-` or `types-` plus 12 hex digits, not 6: an agent that controls the messages could find a second list with the same 6 digits.
- **After an `allow`** the record keeps what was allowed. A list that later gets shorter stays allowed; one more problem stops again.
- **Nothing new, but another exit code than the base** (ESLint 1, then 2 for a crash): no result, never "nothing new".
- **Time:** each command gets the smaller of its own limit and the time left. Cut by the time left means "unfinished" and a new run; cut by its own limit means "no result".
- **Base with very many problems:** the record keeps at most 5,000 distinct hashed keys. Above that the base runs again each time.
- **While unfinished** the stage is `await-checks`; the shell marks the run with `CHECKS_MORE`, and no comment is posted while a restart follows.

## Global constraints

- Only the trusted CLI decides. Logic does not go into the shell. The workflow with everything on stays under 315,000 bytes (`test/workflow.test.ts:2288`).
- With neither `stack.lintCommand` nor `stack.typeCommand`, no file, comment, prompt or stage changes, and the workflow changes only in what is shared.
- Commands come from the default branch's `zforge.yaml`, are plain command lines (`src/ci/prefixes.ts`), and get the environment of the test run: no token, no secret. Output is scrubbed with the same values as the tests' (`--redact-fd`).
- Limits: 10 minutes for a check, the tests' own limit for install and build, 4 MB of output, 2 fix rounds, 2 restarts for the same code.
- File names, messages and rules are untrusted data. In comments, tables and notes they pass the helpers the scan uses (`literal`, `plain`, `unmention`, `scrubSecrets`, `sliceSafe`), at most 20 problems listed, 150 characters each.
- A record that is missing, odd, or for other code never reads as clean.
- Plain words in every text, no em dashes, outcome first.
- Sub-steps may run only the tests of the files they touch. The full suite runs once at the end.

## Review focus

- A lint script that runs two tools, one of which fails for old problems while the other crashes on the change: no result, not "nothing new" (task 2).
- Output with the absolute path of the copy, or with colour codes: both sides still compare equal (task 1).
- A project in which the base fails to install because a package has left the registry: the change is not stopped; "could not be compared" (task 4).
- A person allows a list, then the reviewer's fix round pushes other code with the same open problems: it stays allowed (task 2).
- `lintCommand` is set on the default branch while a change waits at `await-review`: the next run checks it, and the deploy job does not pass it unchecked (tasks 6 and 7).

---

### Task 1: read the output

**Files:** create `src/checks/lint-output.ts`, `test/checks-lint-output.test.ts`, `test/fixtures/lint-output/*.txt` (real output; say in `README.md` beside them which version and command made each one, and which could not be made here and come from the tool's docs).

**Produces:**

```ts
export type Level = 'error' | 'warning';
export interface Problem { file: string; line: number | null; level: Level; message: string; rule: string | null }
export type Parsed = { readable: true; problems: Problem[] } | { readable: false; why: string };
/** `root`: the copy's folder, taken out of paths and messages. `cut`: the output was cut. Problems: only the errors, or the warnings when there is no error. */
export function parseLint(output: string, o: { root: string; cut: boolean }): Parsed;
/** Hash of file, level, message and rule, never line or column: 16 hex digits. */
export function problemKey(p: Problem, file?: string): string;
```

- [ ] Fixtures: ESLint stylish, tsc, tsc pretty, ruff full, ruff concise, mypy, flake8, golangci-lint, go vet, clippy, dotnet build. Make them with the real tools where the package hosts allow it.
- [ ] Tests, one per fixture: exact number, and file, line, level, message, rule of the first and last problem.
- [ ] Tests: colour codes and CRLF; absolute paths under `root`, in the message too; `C:\x\y.ts(3,4)`; summary lines (`Found 5 errors`, `[*] 5 fixable`, `✖ 12 problems`) are no problems; a total that differs from the number read is not readable; `cut` is not readable; no problem at all is not readable; a tsc error without a file (`error TS5023: ...`) is a problem with file `''`; an npm header (`> app@1.0.0 lint`) and a URL with a port (`http://localhost:3000`) are no problems.
- [ ] Implement, run, commit.

### Task 2: old or new, and the record

**Files:** create `src/checks/compare.ts`, `src/checks/record.ts`, `test/checks-compare.test.ts`, `test/checks-record.test.ts`.

**Consumes:** task 1. **Produces:**

```ts
export type Kind = 'lint' | 'types';
export interface SideRun { exit: number | null; timedOut: boolean; output: string; cut: boolean; root: string }
export type Base =
  | { state: 'passed'; exit: 0 }
  | { state: 'failed'; exit: number; count: number; keys: Record<string, number> }   // readable
  | { state: 'unreadable'; exit: number }
  | { state: 'broken'; why: string };                                               // install, build or the command could not run
export interface Result { state: 'passed' | 'compared' | 'uncompared' | 'none'; new: Problem[]; old: number | null; why?: string }
export function readBase(run: SideRun): Base;
/** `renames`: new name to old name. `base` undefined: the change passed. */
export function compare(change: SideRun, base: Base | undefined, renames: ReadonlyMap<string, string>): Result;

export const CHECKS_FIX_ROUNDS = 2, CHECKS_RESTARTS = 2, CHECKS_RECORD_MAX = 1024 * 1024;
export interface CheckPart extends Result { command: string; exit: number | null; id?: string; more?: number; repaired: number;
  allowed?: { by: string; at: string; reason: string; comment: number; id: string; keys: Record<string, number> } }
export interface ChecksRecord { version: 1; codeSig: string; tip: string; base: string; fixRounds: number; fixFrom?: string; restarts: number; readTo: number;
  unfinished?: true; parts: Partial<Record<Kind, CheckPart>>; bases: Partial<Record<Kind, { commit: string; command: string; result: Base }>>; switched: Switched }
export type ChecksFact = { state: 'clean' | 'fix' | 'person' | 'none' | 'unfinished' | 'unchecked'; rounds: number };
export type ChecksCommands = Partial<Record<Kind, string>>;
export function parseChecksRecord(text: string): ChecksRecord | null;
export function checksText(r: ChecksRecord): string;
/** What is open: the new problems less the allowed ones (counted), or the missing result when it is not allowed. */
export function openProblems(p: CheckPart): Problem[];
export function checksFact(r: ChecksRecord | null, o: { commands: ChecksCommands; codeSig: string }): ChecksFact | undefined; // undefined: no command set
/** Adds the new result of one check: repaired count, id, and an earlier allow that still covers it. */
export function mergePart(prev: CheckPart | undefined, kind: Kind, command: string, exit: number | null, r: Result, codeSig: string): CheckPart;
```

`Switched` is task 3's type; until it lands, define it there first (the type alone).

- [ ] Tests for `compare`: each row of the spec's table; exit 126, 127, a timeout and `null` on the change are `none`; the same on the base is `broken`; a second problem with the same key is new; lines moved is not new; a renamed file is not new; nothing new with another exit code is `none`; 412 old and 1 new gives `new.length 1`, `old 412`.
- [ ] Tests for the record: round trip; odd or over 1 MB is null; at most 100 new problems kept, the rest in `more`, and a part with `more` is open; the id is the same for the same list in another order and with other lines, and another for one more problem; an id of a missing result changes with the code; an allow covers a shorter list, and not a longer one; `repaired` grows when an open problem goes.
- [ ] Tests for `checksFact`: no command, `undefined`; null record, other code, a missing part or another command, `unchecked`; `unfinished`; `none` beats `fix`; all allowed is `clean`; `uncompared` is `clean`.
- [ ] Implement, run, commit.

### Task 3: rules that are switched off

**Files:** create `src/checks/switched-off.ts`, `test/checks-switched-off.test.ts`.

**Produces:**

```ts
export interface Switched { comments: { file: string; line: number; text: string }[]; more: number; rules: string[] }
/** From a unified diff (added lines only); `packageScripts`: names of the scripts in package.json that changed. */
export function switchedOff(diff: string, o: { commands: ChecksCommands; scripts: { before: Record<string, string>; after: Record<string, string> } }): Switched;
```

- [ ] Tests: each comment of the spec's section 4 in a file of its language; a comment that was only moved within a file is not counted; removed lines are not counted; `: any`, `as any`, `<any>`, `any[]` in `.ts` and `.tsx`, and not `anyone`, `any` in a string or a comment, or a `.js` file; files under `zforge-evidence/` are left out; each config file of the setup table, `tsconfig.build.json`, `.eslintignore`, `.github/` not; a changed script counts only when a command runs it (`npm run lint`, `pnpm lint`, `yarn typecheck`), then as `package.json (script lint)`; at most 50 comments, the rest in `more`.
- [ ] Share the diff reader of `src/evidence/test-integrity.ts` if it can be exported without a change in behaviour. Implement, run, commit.

### Task 4: run the checks

**Files:** create `src/checks/copy.ts`, `src/checks/run.ts`, `src/cli/checks.ts`, `test/checks-copy.test.ts`, `test/checks-cli.test.ts`; modify `src/cli/run-tests.ts` (`runOne`), `src/stack/env.ts`, the CLI's command table.

**Consumes:** tasks 1 to 3. **Produces:**

```ts
// run-tests.ts: a last, optional argument; without it nothing changes.
runOne(command, env, secrets, timeoutMs, as?, o?: { cwd?: string; maxOutput?: number })
// env.ts: the package folders of `stackEnv` under `own`, in place of the runner's.
stackEnv(parent, accountHome?, own?: string)
// copy.ts
export async function copyOf(o: { gitDir: string; commit: string; as?: RunAs }): Promise<{ root: string; home: string; done: () => void }>;
```

CLI (all trusted, each prints one word):

| Command | Options | Prints |
|---|---|---|
| `zforge checks run` | `--change --git-dir --base --tip --code --record --seconds <left> [--no-retry] [--repo --pr] [--as --proxy] [--redact-fd] --config` | `off`, `same`, `changed`, `more` (unfinished, a restart is left) |
| `zforge checks start-fix` | `--change --record --out [--undo] --config` | nothing; writes `checks.md` |

- `--base` is the default branch's tip; the CLI takes `git merge-base` of it and the tip. An account's command starts with `cd -- '<root>' &&`, since the runner's user cannot enter the account's home; its copy is packed by the runner and unpacked as the account, as `net_review_copy` does.
- Order on each side: install, build, lint, types. The base side starts only for a check that failed on the change and has no stored base for the same commit and command.
- The record is written after each check. A failed install or build of the change gives every check without a result `none` with the reason and the last 20 lines of output.
- `run` reads `/zforge allow` comments itself (task 6 gives `readCheckAllows`) and ends a fix round that changed no code, both as `src/cli/scan.ts` does.
- `same` for code already recorded with the same commands, unless a check has no result and `--no-retry` is absent.

- [ ] Tests for the copy: an ignored file of the work folder is not in it; a file with `export-ignore` is; `zforge-evidence/` is not; no remote, no credential; a symlink in the commit is not followed when it is made; the folder is gone after `done`, read-only folders included.
- [ ] Tests for `run` with small shell tools in a real git repository: clean change, and the base never ran (a counter file); new and old told apart; a base that cannot be installed; a tool in `node_modules` of the work folder that always passes does not count; package folders of the two sides differ (`PYTHONUSERBASE` printed by the command); time left of 1 second gives `more`, saved parts are not run again, and after two restarts `changed` with `unfinished`; a missing command; a secret in the output is masked in the record; no secret or token in the command's environment.
- [ ] Tests for `start-fix`: counts, `--undo` takes back, the note has the untrusted header of the scan's note and only open problems, oldest first, at most 100.
- [ ] Implement, run, commit.

### Task 5: settings and setup

**Files:** modify `src/config/schema.ts`, `src/ci/prefixes.ts`, `src/ci/sign-in.ts`, `src/cli/sign-in-check.ts`, `src/settings/catalog.ts`, `src/install/detect.ts`, `src/install/install.ts`, `src/member/setup/questions.ts`, the code of `zforge update` that prints hints; tests beside each (`test/detect*.test.ts`, `test/install*.test.ts`, `test/prefixes*.test.ts`, setup tests).

**Produces:** `stack.lintCommand?: string`, `stack.typeCommand?: string` (single line, at least 1 character); `DetectedStack.lintCommand?`, `.typeCommand?`, `.checksNote?: string`.

- [ ] Tests for the setup table in the spec, one per row, with npm, pnpm, yarn 1, yarn 2, uv, poetry and pip: `npm run lint`, `npx --yes pnpm@10 run lint`, `yarn lint`, `pipx run uv run ruff check`, `python3 -m mypy .`, `npx tsc --noEmit` only with `typescript` among the dependencies. `tsc` in a pnpm or yarn project runs through that tool.
- [ ] Tests: a tool that is configured and not installed gives only `checksNote`, which names it; a `lint` script that changes files (`--fix`, `--write`) is not proposed and the note says why; no `package.json` script and no tool gives nothing.
- [ ] Tests: the fingerprint is the one of today when neither is set, and another when one is; both join the allowed commands, and a `;` is refused with the setting's name; `install` writes them, or the two commented lines; setup asks for each with the found command as the default and accepts "none"; `zforge update` names them once for a project without them, and changes nothing.
- [ ] Implement, run `npm run bundle && node dist/zforge.mjs settings --markdown > docs/settings.md`, run the tests, commit.

### Task 6: stages, comments, allow

**Files:** modify `src/gates/gates.ts`, `src/gates/facts.ts`, `src/cli/facts.ts`, `src/cli/stage.ts`, `src/cli/ticket.ts` (gate kind `checks`), `src/github/gate.ts`, `src/github/command.ts`, `src/cli/command.ts`, `src/cli/pr-state.ts`, `src/ci/stop-shell.ts`, `src/line/comments.ts`, `src/evidence/record-names.ts`, `src/evidence/spend.ts`, `src/cli/evidence.ts`, `src/cli/settle.ts`, `src/review/settled.ts`, `src/status-app/*`; create `src/checks/text.ts`, `test/checks-gate.test.ts`, `test/checks-allow.test.ts`, `test/checks-facts.test.ts`.

**Produces:** `facts.checks?: ChecksFact`; stages `'checks-fix'`, `'await-checks'`; flags `facts --checks --checks-record <file> --checks-code <sig>`; `readCheckAllows(comments, isPerson, record, secrets)` with the shape of `readAllows`; `checksWaitText(...)`, `checksNote(...)`.

- [ ] Stage order: after the scan, before `verify`. `fix` with fewer than 2 rounds is `checks-fix`; every other state that is not `clean` is `await-checks`. No `checks` fact: as today. Tests for each, and for the short road.
- [ ] The comment: what is open (at most 20), why no agent goes on, one line per check `/zforge allow <id> <reason>`, and `/zforge` to try again. Tests for two rounds spent, no result, unreadable, unfinished after two restarts.
- [ ] Allow: the rules of `readAllows`. An id that starts with `lint-` or `types-` is never answered by the scan's reader, and a scan id never by this one; an unknown id of either kind gets one answer. An id of an older list: "the list has changed since; the comment of zforge has the new id". With the scan off, `/zforge allow lint-…` still starts a run. With no command set it is refused with that reason.
- [ ] `settle` keeps the higher count of fix rounds and restarts, as for the scan.
- [ ] Find every list with `grep -rn "await-scan\|scan-fix\|security-scan.json" src core test` and decide each one; the report names those left out and why.
- [ ] Implement, run, commit.

### Task 7: the workflow

**Files:** modify `src/ci/script.ts`, `src/ci/workflow.ts`, `src/ci/net-shell.ts` (phase), `src/review/restart.ts`, `src/cli/review.ts`, `src/local/prompt.ts` (`COMMAND_NOTES['checks-fix']`); tests `test/workflow.test.ts` (new hashes), `test/workflow-exec-pipeline-checks.test.ts`, `-checks-2.test.ts`, `-checks-net.test.ts`.

**Consumes:** tasks 4 and 6. Rendered only when a command is set:

- `checks_branch`, called right after `scan_branch`: only when the change is built and the scan does not hold it; not in the deploy job or a merge command's run, which only read the record. It runs under `net_begin checks` with the list of `network.tests`, hands over the removed secrets as `trusted_tests` does, and saves a `changed` record with `persist_evidence checks`.
- `--seconds` is what is left until 15 minutes before the job's end (2,700 or 4,500 seconds after its start).
- `checks_arm` for the two stages, a copy of `scan_arm`: note `checks.md`, `CI_FIX_RUN=checks-fix`, and the round given back after a usage limit.
- `more`, no time for a fix round (2,100 seconds), and no time for `verify` after the checks ran: `CHECKS_MORE=1`, `DONE=1`, output `checks_more=yes`. The `restart` job is rendered for the reviewer or the checks, and its condition is either output. `shouldRestart` gets `checksMore: boolean` and then does not need the reviewer.
- The deploy job refuses as `scan_holds` does.

- [ ] Pipeline tests (the stage list of each run is asserted): clean goes straight on and costs one run of each command; a new problem is repaired and the note reached the agent; two rounds, then `await-checks`, `allow`, `verify`; an allowed list, then one more problem; a push between comment and allow; a changed `lint` script; a tool changed in `node_modules`; a person's push while it waits for review; an update from the default branch that brings problems in; a restart without the reviewer and one with it; the deploy job refuses a record for other code; the short road; a turn of the merge line; network limits on; neither command set.
- [ ] A change in the size test only when everything on is still under 315,000 bytes with both commands set.
- [ ] Re-pin the render hashes only after looking at the difference of the rendered files. Commit.

### Task 8: what people and the reviewer see

**Files:** create `src/checks/table.ts`, `test/checks-table.test.ts`; modify `src/cli/pr-body.ts`, `src/review/prompt-facts.ts`, `src/cli/review.ts`, `core/skills/zforge-build/SKILL.md`, `core/skills/zforge-review/SKILL.md`, `core/AGENTS.md`, and the copies that `npm run bundle` or a test keeps in step.

- [ ] Rows `Lint`, `Types`, `Rules switched off` with exactly the texts of the spec's section 5, and `not run yet`, `no result: <reason>`. With a changed rule file the row is "Nothing new, but the change edits the rules: `eslint.config.js`". With neither command set: no row, except `not set up` where the description already lists what is off.
- [ ] The reviewer's facts list the switched-off rules; its skill says: one without a good reason is a medium finding. The build skill says: run both commands before the push, repair the cause, give a reason with each ignore comment, and what a "Lint and type fix:" sentence means.
- [ ] Tests for each text, with a hostile file name and message. Commit.

### Task 9: local runs

**Files:** modify `src/local/run.ts`, `src/local/run-steps.ts`, `src/local/trusted-facts.ts`, `src/local/prompt.ts`; test `test/checks-local.test.ts`.

- [ ] `zforge run` does a `checks-fix` round as it does a `scan-fix` round: waits while CI has no record for the newest code, takes the record of the branch, counts the round before the agent starts, hands over `checks.md`. At `await-checks` it says what it waits for. It runs no check itself. Tests for each. Commit.

### Task 10: docs and the long tests

- [ ] `docs/get-started.md`, `best-practices.md` (today it tells people to put lint into the other commands), `daily-use.md`, `workflow.md`, `security.md` (what a changed config can still hide), `status.md`, `handoff.md`, the master plan, and the status lines of both specs.
- [ ] Full suite, pipeline tests, type check and lint once, output kept in a file. Independent review of the whole branch (Opus), its findings worked in.
- [ ] Pull request. The owner is asked before the merge and before the paid trial on real GitHub.

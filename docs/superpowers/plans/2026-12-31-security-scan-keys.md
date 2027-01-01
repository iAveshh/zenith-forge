# Security scan, part 1: leaked keys

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Tests first for every task; each test is seen failing. Steps use checkboxes.

**Goal:** zforge finds a key or password in any commit of a change, has the agent take it out, holds the change until a person has settled it, and shows the numbers on the pull request.

**Architecture:** One adapter runs the pinned Betterleaks program. The trusted CLI (`zforge scan`) reads the commits of a change and keeps one record, `security-scan.json`. The run loop calls it before it computes the stage; two new stages act on it. A Claude Code hook looks at a commit before it is made, and `zforge run` before it pushes.

**Tech stack:** TypeScript, vitest, the rendered bash of `src/ci/script.ts`, Betterleaks 2.0.3.

**Spec:** `../specs/2026-12-31-security-scans-design.md` (read it first). Packages (OSV-Scanner) are part 2 and get their own plan; nothing here is built for them except that the record and the table take a second row.

## Global constraints

- No value of a finding, no part and no hash of one in any record, output, log, comment, prompt or error. Always `--redact`; `match.fingerprint` is dropped in the adapter.
- Arguments of every scan: `--no-banner -s --redact --no-allow-signatures --exit-code 0`, `-o <file>`. The environment has no `BETTERLEAKS_*`, no token and no agent credential.
- Betterleaks ends with 1 for a failed scan too: only a report with `scan.state` `complete` is a result. Anything else is "could not run", never clean.
- Commits are given as full 40-character ids.
- Confidence `medium` and `high` stop, `low` warns. A person's word is needed for every key that is in a commit on GitHub.
- At most 2 rounds of `scan-fix`.
- The rendered workflow stays under 315,000 bytes. The shell calls the CLI and decides nothing.
- Fake keys in tests are made at run time (`'gh' + 'p_' + random`), never written in a file of this repository.
- Wording follows `src/github/layout.ts` and the other texts (box, "What to do"). Plain words, no em dashes.
- A setting `securityScan.secrets: stop | warn | off` (default `stop`), read from the default branch at run time.

## Review focus

- A change whose branch merged the default branch, which itself holds a key: no finding (task 2).
- A person allows one of two findings, then pushes a new commit: the other stays open, the first stays allowed (task 3).
- A download that fails, or a program that does not start: the change waits with a clear comment, and `/zforge` tries again (tasks 1 and 4).
- A project that updates zforge while a change is in flight, with no record on the branch yet: it is scanned from where it left the default branch and does not stop for old content (task 4).
- A file name with a space, a quote, a pipe or a line break in a finding (tasks 2 and 5).

---

### Task 1: the program

**Files:** create `src/scan/tool.ts`, `src/cli/scan.ts`, `test/scan-tool.test.ts`; modify `src/cli/main.ts`, `src/cli/subcommands.ts`, `third-party.json`, `docs/third-party.md`, `docs/cli.md`.

**Produces:**

```ts
export const BETTERLEAKS_VERSION = '2.0.3';
/** platform-arch (process.platform-process.arch) -> release file and its sha256. */
export const BETTERLEAKS_FILES: Readonly<Record<string, { file: string; sha256: string }>>;
export type ToolResult = { ok: true; path: string } | { ok: false; why: 'no-program' | 'download' | 'checksum' | 'unpack'; detail: string };
export async function ensureBetterleaks(o: { dir: string; platform?: string; arch?: string; fetchImpl?: typeof fetch }): Promise<ToolResult>;
```

CLI: `zforge scan install --dir <dir>` prints the path; exit 1 with one line when it fails.

The release files, read from GitHub on 2026-12-31 (`https://github.com/betterleaks/betterleaks/releases/download/v2.0.3/<file>`; the sums in `checksums.txt` and GitHub's own digests agree):

| Computer | File | sha256 |
|---|---|---|
| linux-x64 | `betterleaks_2.0.3_linux_x64.tar.gz` | `08300905d9c526a19712779ba05084a734ed9fdcc633da72a8ec4a708a6ba2ac` |
| linux-arm64 | `betterleaks_2.0.3_linux_arm64.tar.gz` | `8790663ed57553f56aa8b750773c745fc900a5bf88055a224317fea37f096927` |
| darwin-x64 | `betterleaks_2.0.3_darwin_x64.tar.gz` | `3a6dd8b2ccef0d6afedb5cffa32b5fcdafd19dda249f4df6a7366ab3f3c364a4` |
| darwin-arm64 | `betterleaks_2.0.3_darwin_arm64.tar.gz` | `66b4ee570aeb0a8183503c89f39c5f619a526756ddc07ceaf67e7903754b7fce` |
| win32-x64 | `betterleaks_2.0.3_windows_x64.zip` | `16a54819cfa171e42f71ff2814ae88c4bd6d29761b53d2c62b0d0b50f059b2f6` |
| win32-arm64 | `betterleaks_2.0.3_windows_arm64.zip` | `c53585ba82ebcf6e04a02e9e0fa79b9742038c8d64d0449659c2ab3559aa95be` |

- [x] Tests, against a local archive made in the test: right sum gives an executable path; wrong sum is `checksum` and leaves nothing behind; a first failed download is tried once more; two are `download`; an unknown platform is `no-program`; a program that is there already is not downloaded again; two installs at the same time both end well (download to a temporary name, then rename).
- [x] Implement. `https` only, redirects followed only to GitHub's hosts (`github.com`, `*.githubusercontent.com`), 2 minutes for each try. The archive is unpacked with the system's `tar` (on Windows always `%SystemRoot%\System32\tar.exe`, which reads zip; the `tar` of Git Bash does not, and `unzip` is not there); only the one program file is taken.
- [x] Commit.

### Task 2: reading the commits

**Files:** create `src/scan/betterleaks.ts`, `src/scan/keys.ts`, `test/scan-keys.test.ts`.

**Consumes:** `ToolResult.path`.

**Produces:**

```ts
export interface KeyFinding { id: string; kind: string; title: string; confidence: 'low' | 'medium' | 'high'; commit: string; file: string | null; line: number | null; inTip: boolean }
export type KeyScan = { ok: true; commits: number; findings: KeyFinding[] } | { ok: false; detail: string };
/** Commits of base..tip, or only the given ones. `git` runs in the repository `gitDir`. */
export async function scanKeys(o: { program: string; gitDir: string; base: string; tip: string; since?: string }): Promise<KeyScan>;
/** What is about to be committed: text of added lines per file, and the message. */
export async function scanText(o: { program: string; files: { file: string; text: string }[]; message: string }): Promise<{ ok: true; findings: Pick<KeyFinding, 'kind' | 'title' | 'confidence' | 'file' | 'line'>[] } | { ok: false; detail: string }>;
```

- `id` is `leak-` and the first 6 hex characters of sha256 over kind, commit, file, line and column (longer when two ids of one change are equal). The value is not in it.
- `file: null` for a commit message.
- `inTip`: the file at the tip still gives a finding of the same kind.
- Left out: `zforge-evidence/<id>/test-output.txt` and `security-scan.json`.
- A merge commit gives only what none of its parents has. Betterleaks with `--include merges` alone reports a key that the default branch brought in (seen 2026-12-31).

- [x] Tests with real git repositories and the real program (skipped with a clear message where it is not installed; CI installs it in one job and there a skip fails): a key added; added and removed again (`inTip` false); in a commit message; written in a merge itself; brought in by a clean merge of the default branch (nothing); beside `betterleaks:allow` and `gitleaks:allow`; with a `.betterleaks.toml` and `.gitleaks.toml` in the repository that switch everything off; a file name with a space, a quote and a pipe; a branch named like a short commit id. No test output and no returned object holds the value or its sha256.
- [x] The same parser with a stand-in program: exit 1 with no report, a report with another `scan.state`, a report that is no JSON: `ok: false`.
- [x] Implement, commit.

### Task 3: the record, the stages and a person's word

**Files:** create `src/scan/record.ts`, `test/scan-record.test.ts`; modify `src/gates/gates.ts`, `src/config/schema.ts`, `src/settings/catalog.ts` (then `docs/settings.md` from it), `src/github/command.ts`, `src/evidence/record-names.ts`, `src/cli/evidence.ts`, `src/cli/settle.ts`, `src/local/run-steps.ts`, the facts code, and their tests.

**Produces:**

```ts
export interface ScanRecord {
  version: 1; scannedTip: string; base: string; commits: number; failed: string | null; fixRounds: number;
  keys: (KeyFinding & { state: 'open' | 'allowed'; allowed?: { by: string; at: string; reason: string; comment: number } })[];
  readTo: number;
}
export function mergeScan(prev: ScanRecord | null, scan: KeyScan, o: { base: string; tip: string }): ScanRecord;
export type ScanFact = { state: 'clean' | 'fix' | 'person' | 'failed' | 'unscanned'; rounds: number };
export function scanFact(r: ScanRecord | null, o: { mode: 'stop' | 'warn' | 'off'; covered: boolean }): ScanFact | undefined;
export const SCAN_FIX_ROUNDS = 2;
```

- `RunFacts.scan?: ScanFact`. In `nextStage`, right after `if (!facts.built) return 'build'`: `fix` with fewer than 2 rounds gives `scan-fix`; `fix` with 2 rounds, `person`, `failed` and `unscanned` give `await-scan`; `clean` and `undefined` (off or warn) go on. New stages in `STAGES`: `scan-fix`, `await-scan`.
- `fix`: an open finding of confidence medium or high with `inTip`. `person`: such findings, none with `inTip`. A `low` one is never open work.
- `covered`: every commit after `scannedTip` changes only zforge's record files. A tip that does not descend from `scannedTip` is not covered.
- Command: `/zforge allow <id> <reason>` in `parseCommand`, with its row in the help. It is not in the list of pending commands. `readAllows(comments, isPerson, record)` takes every comment newer than `readTo`: unedited, a person with write access, a known open id, a reason of 1 to 300 characters after cleaning. It returns the new record and one answer for each comment that did not count (unknown id, no reason, edited). A failed permission lookup stops there and leaves `readTo`.
- `settle` puts the record back like the other trusted records; with none before the dead job it is removed.

- [x] Tests: every row of the state table; both rounds; the four ways an allow does not count; an allow after new commits; two allows of two people in one read; a waiting `/zforge fix` next to an allow stays pending; a record that is no JSON or has a wrong shape counts as `unscanned`; `settle` with and without an earlier record.
- [x] Implement, commit.

### Task 4: the run loop

**Files:** modify `src/cli/scan.ts`, `src/ci/script.ts`, `src/ci/workflow.ts`, `src/ci/stop-shell.ts`, `src/github/gate.ts`, `src/local/prompt.ts`, `src/cli/pr-state.ts`, `src/evidence/spend.ts`, `src/status-app/*` where the stages are listed, `core/skills/zforge-build/SKILL.md`; tests `test/workflow.test.ts`, new `test/workflow-exec-pipeline-scan.test.ts`.

**Produces:** `zforge scan run --change <id> --git-dir <bare repo> --base <sha> --tip <sha> --record <file> --program <path> [--repo o/r --pr n]` reads the allows, scans what was not scanned, writes the record, prints `changed` or `same`. `zforge scan start-fix --record <file> --out <dir>` adds one round and writes `security-scan.md`. `gate --kind scan` posts the comment, once per set of open findings.

- A step `scan-tools` before `resolve`, from `$RUNNER_TEMP`, no secret: `scan install`. It never fails the job; without the program the scan is `failed`.
- In the loop, before `compute_facts` in every mode, also for a local change and an answer run that goes on: `scan_branch`. When the record changed it is persisted in a commit `zforge: evidence for <id> (scan)`, and the tip is read again.
- `local_pushed` and `pendingLocalRun` skip `(scan)` commits, as they skip `(ticket-changed)` and `(baseline)`.
- `scan-fix` runs like `ci-fix`: `start-fix` is persisted before the agent starts, then stage `ai-fix` with a note, `security-scan.md` in the work folder, `cost record --agent scan-fix`, no review replies. For a local change `local_stage` says that the member's next `zforge run` does it.
- `await-scan`: the comment, then the run ends. In the job past the cap it still acts.
- The deploy job and the merge line do not scan. They refuse when the fact is not `clean`, by `covered`. (Changed after the final review: the deploy job and a `/zforge merge` run scan for themselves, and a clean change gets no commit of its own for the scan.)
- With `securityScan` off nothing runs. The step is rendered always, so the setting needs no new install.

- [x] Pipeline tests with the real program where it is installed and a stand-in elsewhere: a key pushed in `build` leads to `scan-fix`, then `await-scan`, then after an allow to `verify`; a key pushed in an AI review fix and taken out again in the same run; the short road; a turn of the merge line; a pushed local run is recognised after a scan commit; a program that is missing waits and `/zforge` goes on; an agent that writes its own `security-scan.json`; the deploy job with an open finding; a change in flight without a record.
- [x] Re-pin the renders only after reading the diff. Commit.

### Task 5: before the commit, before the push, and the numbers

**Files:** modify `src/cli/hook.ts`, `src/harness/claude-code.ts`, `src/local/run.ts`, `src/cli/pr-body.ts`, `src/cli/pr-sources.ts`; create `src/scan/table.ts`; tests beside them.

**Hook.** `zforge hook pre-commit`, a `PreToolUse` hook on `Bash` without an `if`, which ends at once unless the command holds a `git commit`. It compares the work tree with `HEAD`, new files that are not ignored included, and reads the message from `-m`, `--message` and `-F`. Exit 2 with file, line and kind, and the way out ("read it from the environment; for test data make it at run time"). It finds the program through `ZFORGE_SCAN_PROGRAM`, which `zforge run` and the workflow set. Without the program or after a failed scan it allows: the scan of the branch decides.

**Local run.** Between `commitEvidence` and the push, `scanKeys` over `start..HEAD`. A finding: the message, and in a terminal the question "Is this a real key?" (default yes). Yes, no answer or no terminal: `Stop`, nothing pushed, the work kept. No: pushed, with one line that GitHub will hold the change. No program for this computer: one line that it was not scanned, and the push. The program lies in zforge's own folder on the computer.

**Numbers.** `scanSection(record, config, o): { row: [string, string]; block: string }` gives the row `Security scan` for the table "Is it safe?" and the open block right below that table, in the form of the spec's example. In this part it has the row "Leaked keys" only. Never 0 when the scan failed or did not run.

- [x] Tests: `git commit -am`, `git add x && git commit -m y`, `git commit -F file`, a command with no commit, a value in the message, an ignored file; the three answers in the local run; the block for clean, allowed, open, warnings, 14 findings ("and 4 more"), failed, off, and a file name with a pipe and a mention.
- [x] Commit.

### Task 6: texts and proof

- [x] `docs/security.md` (what it finds, what stays open), `docs/daily-use.md`, `docs/workflow.md`, `docs/how-it-works.md`, `docs/status.md`, `docs/handoff.md`, `CHANGELOG.md`, the master plan.
- [x] CI installs the program once in the job that runs `test/scan-*.test.ts`, on Linux and Windows.
- [x] Whole suite once, with the long pipeline tests, type check and bundle.
- [x] On real GitHub in `zforge-trial-pastebin`: a ticket that leads to a key, `/zforge allow`, and an ordinary ticket. Results in `acceptance/security-scan.md`. Done on 2027-01-01.

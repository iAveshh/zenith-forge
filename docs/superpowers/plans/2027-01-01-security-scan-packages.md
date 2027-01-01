# Security scan, part 2: vulnerable packages

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Tests first for every task; each test is seen failing. Steps use checkboxes.

**Goal:** zforge finds packages with known problems that a change brings in, has the agent take the repaired version, holds the change while a serious one is open, and shows the numbers on the pull request.

**Architecture:** The trusted CLI writes the package files of the change and of the commit it left from into one private folder, runs the pinned OSV-Scanner over it once, and compares the two sides. The result is a second part of the record that part 1 made (`security-scan.json`). The stages `scan-fix` and `await-scan`, `/zforge allow` and the table on the pull request are those of part 1.

**Tech stack:** TypeScript, zod, vitest, OSV-Scanner 2.8.1 (Apache-2.0).

**Spec:** `../specs/2026-12-31-security-scans-design.md` (read it first). Part 1: `2026-12-31-security-scan-keys.md`.

## What was seen with the real program (2027-01-01, Linux)

- Arguments: `scan source -r --no-ignore --no-resolve --all-packages --config <empty file> --offline-vulnerabilities --download-offline-databases --format json --output-file <file> <folder>`. With an npm and a Python file it took 18 s with the download, 7 s without. The npm list is 226 MB.
- It ends with 0 (nothing found), 1 (found), 127 (a list could not be loaded; the report then says `"results": []`, which looks clean) and 128 (no package in any file; no report).
- A broken lock file changes neither the exit code nor the report. Only the log says it: `Error running <name> extractor: <path>: could not extract: ...`. A file that was read gives `Scanned <path> file and found <n> package(s)`, also with 0 packages. In the error line the path has no leading `/`.
- `groups[]` joins the names of one problem (`ids`, `aliases`) and gives `max_severity` as a text, `""` when there is none. Repaired versions are in `vulnerabilities[].affected[].ranges[].events[].fixed`.
- It asked only `osv-vulnerabilities.storage.googleapis.com`, also for a `pom.xml` with a private parent. Names of packages do not leave.
- It follows `-r other.txt` in a requirements file.
- Lists go to the folder in `OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY`.

**One change to the design:** one run over both sides, not two. So both sides see the same list, also for a language that only one side has.

## Global constraints

- Only the trusted CLI decides. The rendered workflow gets no new step and stays under 315,000 bytes; in the shell only words change, and the two calls that need it get `--config "$ZFORGE_CONFIG"`.
- The program and the lists are fetched only when a package file changed. The program is checked against its pinned sha256 and run as a checked copy in a private folder, as Betterleaks is. The lists are downloaded into that private folder each time, never kept where the agent's account can write, and removed after the run.
- The program's environment: what Betterleaks gets, plus `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR` where set, plus the list folder. No token, no agent credential.
- Only exit 0, 1 and 128 can be a result. 127, any other code, a missing or odd report: "gave no result", never clean.
- Severity of 7.0 or more, or none: `stop`. Below 7.0: `warn`. What the commit the change left from already has: counted, never stops.
- Setting `securityScan.packages: stop | warn | off`, default `stop`, read from the default branch at run time. It is independent of `securityScan.secrets`.
- Names of packages, versions, files and problems are untrusted data: capped in the record, made harmless in every comment, table and note by the helpers part 1 uses (`inert`, `literal`, `plain`, `unmention`, `scrubSecrets`).
- A record of part 1, without the new part, still reads and means "packages not looked at yet".
- Wording follows part 1. Plain words, no em dashes. Texts that now speak for both scans say "security scan"; texts about keys keep "key".
- Package problems are not looked for in local runs.

## Review focus

- A project with known problems and a change that touches a lock file without adding one: nothing stops (task 1).
- A list that cannot be downloaded: the change waits with a clear comment, and `/zforge` tries again; it is never "clean" (tasks 1 and 2).
- One of several lock files is broken while others read well (task 1).
- A person allows a package problem, then pushes an unrelated commit: it stays allowed, and nothing is downloaded again (task 2).
- `secrets: off` with `packages: stop`, and the other way round (task 2).

---

### Task 1: the program and the comparison

**Files:** create `src/scan/osv.ts`, `src/scan/packages.ts`, `test/scan-packages.test.ts`; modify `src/scan/tool.ts`, `src/scan/betterleaks.ts` (share `checkedCopy` and the environment), `src/config/schema.ts` (see below), `scripts/bundle.mjs`, `test/helpers/scan.ts`, `third-party.json`, `docs/third-party.md`, `.github/workflows/ci.yml`.

**Produces:**

```ts
// tool.ts
export const OSV_VERSION = '2.8.1';
export const OSV_FILES: Readonly<Record<string, { file: string; sha256: string }>>; // a plain program, no archive
export async function ensureOsv(o: { dir: string; platform?: string; arch?: string; fetchImpl?: typeof fetch; files?: typeof OSV_FILES }): Promise<ToolResult>;

// osv.ts
export interface OsvProblem { ecosystem: string; name: string; version: string; file: string; problem: string; names: string[]; title: string; severity: number | null; fixed: string[] }
export type OsvRun = { ok: true; read: string[]; broken: string[]; packages: number; problems: OsvProblem[] } | { ok: false; detail: string };
/** `folder`: the files to look at; paths in the result are relative to it, with `/`. */
export async function runOsv(o: { program: string; folder: string; timeoutMs?: number }): Promise<OsvRun>;

// packages.ts
export interface PackageFinding { id: string; kind: 'problem' | 'unreadable'; level: 'stop' | 'warn'; ecosystem: string; name: string; version: string; file: string; problem: string; title: string; severity: number | null; fixed: string[]; first?: true }
export type PackageScan =
  | { ok: true; state: 'unchanged'; of: string }
  | { ok: true; state: 'checked' | 'no-lock-file'; of: string; files: number; existing: number; findings: PackageFinding[] }
  | { ok: false; of: string; detail: string };
/** `known`: the `of` of an earlier good result; equal means that the earlier result still holds, and `{ ok: true, state: 'same' }` is returned. `program` is only called when it is needed. */
export async function scanPackages(o: { program: () => Promise<ToolResult>; gitDir: string; base: string; tip: string; known?: string }): Promise<PackageScan | { ok: true; state: 'same' }>;
```

Release files (`https://github.com/google/osv-scanner/releases/download/v2.8.1/<file>`, sums from `osv-scanner_SHA256SUMS`, read 2027-01-01):

| Computer | File | sha256 |
|---|---|---|
| linux-x64 | `osv-scanner_linux_amd64` | `57f5f728d1d2e5fe74c38e9e900d3ce707316b206360cfc3a798eb997d183b1f` |
| linux-arm64 | `osv-scanner_linux_arm64` | `883a9bd165b837e92a745ec87d7a307d663420009f553d1a78415a399a7d63fc` |
| darwin-x64 | `osv-scanner_darwin_amd64` | `a4c9f489224ef5e0696fb7bb4d85bacdf24b668107af0c072f91298d68662c45` |
| darwin-arm64 | `osv-scanner_darwin_arm64` | `93c32a5854767fe0d99a5065ee082d9d9f62a20499b3dae2d0d7d21e62d84fe5` |
| win32-x64 | `osv-scanner_windows_amd64.exe` | `aa70d283726977941ff7a0f227601f763b359b68d81f24e8514e7fe7b90809af` |
| win32-arm64 | `osv-scanner_windows_arm64.exe` | `b69ad6146847a06e01047dd1f67512745fd725289b67394235608943f6a087d9` |

**Decisions:**

- `PACKAGE_PATTERNS` holds Docker files too. Split it in `schema.ts` into `PACKAGE_FILES` (without the three Docker lines' patterns) and the Docker patterns; `PACKAGE_PATTERNS` stays their sum, so nothing else changes.
- The side "before" is the merge base of `base` and `tip`. With no merge base: not ok.
- The package files of both sides are listed from git (`hardenedGit`, `ls-tree -r -z`): plain files only, no links, no submodules, at most 50 MB each and 5,000 on each side (more: not ok). The limits hold only once the two lists differ, and a file of more than 50 MB that is the same on both sides is scanned. `of` is the sha256 over both lists of path and blob id, and the version of the program.
- The same list on both sides: `unchanged`, with no download. Otherwise the files go to `<private>/scan/before/...` and `<private>/scan/change/...`. A path with a control character or U+FFFD, a `..` part or a leading `/` is not written and counts as a file that was not read.
- `problem` is the group's id that starts with `GHSA-`, the first in order; with none, the first id in order. `names` is `ids` and `aliases` together. `title`: `summary` of a vulnerability in the group, else `problem`. `fixed`: all different repaired versions of the same package in the group, at most 5. A `max_severity` that is no number from 0 to 10 counts as none.
- New: no entry of "before" has the same ecosystem and name and a name of the problem in common. Another version with the same problem is not new. The same finding in several files is listed once, with the first file in order.
- Repaired versions come only from ranges of type `SEMVER` or `ECOSYSTEM` (never `GIT`) of the same package and ecosystem, and only from the range that holds the installed version. Where that cannot be told, versions that are plainly lower than the installed one are left out. Lowest first, then at most 5. Seen: ws 8.21.0 gives 5.2.10, 6.2.9, 7.5.16 and 8.23.4, of which only 8.23.4 helps; flask gives commit hashes beside 2.2.5 and 2.3.2.
- `existing`: how many different packages (ecosystem, name, version) of "before" have a problem.
- `files`: how many package files of the change were read.
- **Families.** Each package file belongs to one language family (node, python, go, rust, ruby, php, java, dotnet, dart, elixir, deno). "Near" a file means the same family, in its folder or a folder above.
- `unreadable`, `fixed: []`: a file that was read in "before" and is broken in the change, always with level `stop`; and a file that was read in "before" and is gone while its folder still has a package file of its family, and no other file of the family in that folder with at least one package was read. A gone file is `stop`, or `warn` when a file of the family in a folder above, with at least one package, was read (a workspace that moved to one lock file). A whole part of the project that is removed, or one lock file replaced by another that reads well and has packages, is no finding.
- A broken file that was not read in "before" (new, or broken on both sides): `unreadable` with level `warn`. With no file read on either side the state is `no-lock-file`. A file that only `-c` names and the program does not read by its name is no finding: constraints install nothing by themselves.
- **A first lock file.** A finding is `first`, and its level `warn`, only when "before" had a package file of the family in the same folder and no file of the family was read anywhere in "before": the problems may be old.
- **Files to look at:** `PACKAGE_FILES`, the other names the program reads (`gems.locked`, `pylock.toml`, `pylock.*.toml`, `buildscript-gradle.lockfile`, `gradle/verification-metadata.xml`), `**/*requirements*.txt`, `**/*requirements*.in`, and every file that a requirements file names with `-r` or `--requirement`, followed inside the repository. Files below `node_modules/` are left out on both sides. A `.in` file beside a `.txt` of the same stem is not looked at, unless `-r` names it.
- **Requirements files** (by name, or named by `-r`) are never given to the program as they are. Each is written in its own folder under a name the program reads, as pip reads it: UTF-8 with or without a mark or UTF-16 with one, lines ending in `\` joined, comments, options and every line that starts with `-` left out (the program reads no editable or address install). A file is broken, and not given to the program, when a `-r` leaves the repository, names nothing or an address, or when it holds a NUL, cannot be decoded or has a line over 4,096 characters. A file named with `-c` is not written and `-c` never makes a file broken; a `-r` in such a file is followed, as pip installs from it (seen with pip 24.0). A `coding:` line for anything but utf-8, ascii or latin-1 makes a file broken.
- **Nothing goes unsaid.** A requirements file, or a file with a name the program reads (an explicit list in the code), that the program says nothing about, or that is not written, is `unreadable`: `stop` when it was read before, else `warn`. Manifests the program does not read (`package.json`, `pyproject.toml`, `setup.py` and so on) are not in the list.
- **Time:** the program, its lists and both tries have 6 minutes together. After a run that was stopped for time there is no second one.
- All package files removed: `checked`, no findings.
- `id`: `pkg-` and the first 6 hex characters of sha256 over kind, ecosystem, name, version, problem (for `unreadable`: kind and file); longer where two of one change are equal, as in `keys.ts`.
- The program is started once more after a run that gave no result. Time limit of one run: 4 minutes. Its log is read line by line as it comes and is never shown; a line of an error while loading a list means no result, whatever the exit code (seen: 1 when only one of two lists is missing); `detail` is one of our own sentences (`the list of known problems could not be downloaded` for 127).
- Exit 128 with at least one `Scanned` line: read, no packages. With none: nothing was read.

- [x] Tests of `ensureOsv` as for Betterleaks (right sum, wrong sum leaves nothing, one failed download is tried again, unknown computer, already there, changed on disk).
- [x] Tests of `runOsv` with a stand-in program that writes a given log, report and exit code: all five exit cases above; a broken file beside a good one; a report that is no JSON or has another shape; a log line for a path outside the folder is left out; the program never sees `GH_TOKEN`, `GITHUB_TOKEN` or `ANTHROPIC_API_KEY`.
- [x] Tests of `scanPackages` with real git repositories and the stand-in: each decision above, one test each. A merge of the default branch that brings in a vulnerable package is not new.
- [x] One test with the real program (`ZFORGE_OSV`; skipped with a message when missing, failing when `ZFORGE_OSV_REQUIRED` is set), with a small ecosystem's list (RubyGems or Packagist, not npm): an old package is new on one side, known on both, and a broken lock file. CI installs the program where it installs Betterleaks, on Linux and Windows.
- [x] `third-party.json` and `docs/third-party.md`. Run the third-party check. Commit.

### Task 2: the record, the stage, the setting and a person's word

**Files:** modify `src/scan/record.ts`, `src/scan/text.ts` (only `scanHolds`), `src/cli/scan.ts`, `src/gates/facts.ts`, `src/config/schema.ts`, `src/settings/catalog.ts` (then `docs/settings.md` from it), `src/github/command.ts`, `src/cli/command.ts`, `src/local/run.ts`, `src/status-app/change.ts`, `src/local/trusted-facts.ts`, `src/review/settled.ts`; tests beside them.

**Consumes:** `scanPackages`, `PackageFinding`, `ensureOsv`.

**Produces:**

```ts
// record.ts
export interface PackagesPart {
  state: 'unchanged' | 'checked' | 'no-lock-file';
  of: string;                     // of the newest good result; '' when there is none
  failed: string | null;
  files: number; existing: number;
  found: (PackageFinding & { state: 'open' | 'allowed' | 'gone'; allowed?: ScanRecord['keys'][number]['allowed'] })[];
  more?: number; moreSerious?: number;
}
// ScanRecord gets `packages?: PackagesPart` and `keysOff?: true` (the newest scan did not look for keys)
export type ScanModes = { secrets: 'stop' | 'warn' | 'off'; packages: 'stop' | 'warn' | 'off' }; // = ZforgeConfig['securityScan']
export function mergePackages(prev: PackagesPart | undefined, scan: PackageScan | { ok: true; state: 'same' }): PackagesPart;
export function scanFact(r: ScanRecord | null, o: { modes: ScanModes; covered: boolean; change?: string }): ScanFact | undefined;
// text.ts
export const scanHolds: (r: ScanRecord, modes: ScanModes) => boolean;
```

**Decisions:**

- A finding that a good scan no longer gives: `gone` when its level is `stop` and it was open; an allowed one stays `allowed`; a `warn` one is dropped. An open one stays `open` when the new scan could not see it: its file is named by an `unreadable` finding of that scan, or the state is `no-lock-file`. One that comes back is `open` again, or `allowed` when it was. An allow holds only for the same kind, ecosystem, name, version and problem.
- `unchanged` after findings (the change took its package change back): the open ones are `gone`.
- A failed scan keeps what was there, `of` included, and sets `failed`. At most 150 findings, the serious and open first; `more` and `moreSerious` as for keys.
- `scanFact`: each part counts only in `stop` mode; `undefined` only when neither is. Packages that were never looked at (`packages` absent) in `stop` mode: `unscanned`. Order: `unscanned`, `failed` (either part), then `person` when something did not fit, `fix`, `person`, `clean`. `fix`: an open key as today, or an open package finding with a repaired version or of kind `unreadable`. A mix of `fix` and `person` is `fix` first. Two rounds for both together.
- `same`: everything stays and `failed` is cleared, so a failed scan whose files were taken back does not wait for ever.
- `scan run` runs each part whose mode is not `off`, and prints `off` only when both are. `scannedTip` and `base` are set whenever either part ran. With `secrets: off` the record gets `keysOff: true` and its `keys`, `failed` and `commits` stay as they were (none, null, 0). In `stop` mode `keysOff` means `unscanned`; `scan run` then scans the keys also for a covered tip (in `warn` mode too), and removes it.
- Packages: `scanPackages` is called in every `scan run` while its mode is not `off`, with `known` from the record: for unchanged package files that is a cheap look at git. So switching the part off and on cannot leave a gap. After a failure: not again with `--no-retry` on a covered tip.
- `mergeScan` carries `packages`, and `mergePackages` the keys.
- **Changes in flight.** `seen()` treats an absent `packages` like a clean one, so a clean first look makes no commit. Only CI says `unscanned` for an absent part. `local/trusted-facts.ts` and the status app take a part in `stop` mode that is absent as off (`presentModes`): the other part still holds, so an open key of a record of part 1 is not lost.
- `review/settled.ts` (`heldAfterSettle`): the rule for allows that a settle commit took back holds for `packages.found` too, and `packages.of` becomes `''`, so that they are looked at again.
- Sizes: each text of a finding has a length limit as in `CAP`, package findings 150 KB together, those of keys 250 KB (from 450). A test fills both, with an allow on each whose reason is 300 characters of several bytes, and stays under `SCAN_RECORD_MAX`.
- `scan install` still installs only Betterleaks, and nothing with `secrets: off`. OSV-Scanner goes to `$RUNNER_TEMP/zforge-scan`, or a private temporary folder without `RUNNER_TEMP`.
- `seen()` counts the new part (ids, states and levels, whatever their order, and `failed` in `stop` mode; `failed` of the keys too only in `stop` mode), so that what a person or the next stage sees is committed at once. A pure change of `of`, `files` or `existing` is `tip`.
- `readAllows` finds an id in both parts. A `gone` finding and one of level `warn` cannot be allowed: "this finding does not hold the change." `command.ts:1228` refuses an allow only when both scans are off.
- `settle.ts` needs no change; add a test that a record with the new part is put back.
- `local/run.ts` and `status-app/change.ts` pass the modes. A local change with an open package finding is told to run `zforge run` for the repair, as for a key.

- [x] Tests: every row of the fact's order; all nine combinations of the two modes in one table test for `scanFact` and `scan run`; each decision above; a record of part 1 with no `packages`; the cap; an allow for a package, an unknown id, a warning's id; a commit after an allow that changes no package file does not call the program.
- [x] Implement. `docs/settings.md` from the catalog. Commit.

### Task 3: the texts and the numbers

**Files:** modify `src/scan/text.ts`, `src/scan/table.ts`, `src/cli/pr-body.ts` if needed, `src/ci/script.ts`, `src/ci/stop-shell.ts`, `src/ci/workflow.ts` (words only), `src/github/command.ts` (the help row), `src/github/gate.ts`, `src/cli/ticket.ts`, `src/cli/scan.ts` (`start-fix`), `src/local/run.ts` (its call), `core/skills/zforge-build/SKILL.md`, the command note of `scan-fix`; tests beside them.

**Decisions:**

- The block follows the spec's example: `**Security scan** · 6 commits and 2 package files checked · nothing open`; the row `| Vulnerable packages | 3 | 3 | 0 | **0** | 2 |`. Found = repaired (`gone`) + allowed + open.
- A part that is off: `| Vulnerable packages | off | | | | |`. `unchanged` with no finding in the record: `not changed`. `no-lock-file`: `not checked, no lock file`. Failed: `gave no result`, and the reason below. Not looked at yet: `not run yet`. Never a 0 for any of these. The row of keys gets the same words when only it is off.
- The row in "Is it safe?" gives the sum of what is open in both parts; `gave no result` when either part in use failed; `off` only when both are off.
- List entries: `` - `pkg-3f9a2c` lodash 4.17.20 (GHSA-..., severity 7.4), `pnpm-lock.yaml`: open, repaired in 4.17.21 ``; an `unreadable` one: `` - `pkg-...` `pnpm-lock.yaml` can no longer be read: open ``. Open of both parts first, then allowed, then warnings, 10 together. Repaired ones are only counted.
- The line "The project already had N packages with known problems. They do not stop this change." only in state `checked` with N above 0.
- `waitComment` and `builderNote` take the modes and speak only of parts in `stop` mode. `scan start-fix` gets `--config`: in the shell `"$ZFORGE_CONFIG"`, in a local run the settings of the default branch, never the file in the work tree. The `await-scan` comment gets them in `ticket.ts`.
- `await-scan`: one comment for both parts. Its first line names what is there: `this change contains a leaked key`, `this change brings in a package with a known problem`, or both. The advice for a package: take another version or another package and push, or `/zforge allow <id> <reason>` when the problem does not touch this project. The sentence about the history stays with keys only. The mark holds the open ids of both parts, and the failed part.
- The comment of a failed scan names the part that failed and its own setting (`securityScan.packages: off`), and still lists the open findings of the other part.
- Too many package findings to record: the comment says to take the package change back, or to set `securityScan.packages: warn`.
- A warning with `first`: "first lock file, so these may be old". Said once, not for each.
- `builderNote` gets a second list: id, ecosystem, name, version, problem, file, repaired versions, all as JSON texts. The skill says: take the lowest repaired version that fits, with the project's own package manager, so that the lock file changes too; change nothing else; never edit a lock file by hand; for an unreadable lock file make it again; say so in `zforge-work/say.md` when it cannot be done.

- [x] Tests: the block for each state above, both parts mixed, 14 findings, a package name with a pipe and a mention; the comment for a key, a package, both, each failed part; the note; the same open set gives the same mark.
- [x] Re-pin the renders only after reading the diff. Commit.

### Task 4: the long tests

**Files:** create `test/workflow-exec-pipeline-packages.test.ts` with its group in CI; extend `test/helpers/scan.ts`.

- [x] With stand-ins for both programs: a vulnerable package pushed in `build` leads to `scan-fix`, the repaired version, then `verify`, and the table says 1 found, 1 repaired; one with no repaired version leads to `await-scan`, then after an allow to `verify`; the list cannot be downloaded: waits, and `/zforge` goes on; a change with no package file never starts the program; `secrets: off` with `packages: stop`; the deploy job with an open package; a turn of the merge line; a pushed local run.
- [x] Run only this file and the files of part 1's pipeline tests. Commit.

### Task 5: documents and proof

- [x] `docs/security.md`, `docs/daily-use.md`, `docs/workflow.md`, `docs/how-it-works.md`, `docs/status.md`, `docs/handoff.md`, `CHANGELOG.md`, the master plan, the design (one run over both sides; built).
- [ ] Whole suite once on GitHub, with the long pipeline tests, type check and bundle.
- [x] On real GitHub, after the owner's yes for the trial: a ticket that adds a vulnerable package, and one that changes a package file in a project with known problems. Results in `acceptance/security-scan.md`.

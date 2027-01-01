# Security scans

Status: approved by the owner on 2026-12-31, with the numbers on the pull request. Part 1, leaked keys, is built (PR 129), tried on real GitHub on 2027-01-01 (`acceptance/security-scan.md`) and merged. Part 2, packages, is built (`../plans/2027-01-01-security-scan-packages.md`) and not merged; only tests show it. The text below says where building changed it.

## Why

zforge has people at the gates and two AI looks at security. No tool checks anything. Whether a leaked key or a vulnerable package is found depends on an AI noticing it. The owner wants a real tool to check this on every change, in any project, for free (2026-12-31; Wiz was looked at and dropped because of its price).

## Goals

- A key or password that a change brings in stops the change before the deploy and the merge. Where zforge can, it stops it before it reaches GitHub.
- A package with a known serious problem that a change brings in stops the change the same way.
- The agent repairs what it can. A person is asked only for what an agent cannot settle.
- Problems a project already had do not stop its tickets.
- It works in private projects, in local runs, and with no settings.

## Not in this design

- **Unsafe code (injection, missing access checks).** The AI reviewer keeps that job. Semgrep's own rules may not be distributed or offered as a service, and CodeQL costs money on private repositories.
- **Repairing what a project already has.** The pull request only counts it.
- **Checking whether a found key still works.** That sends the key to its provider.
- **Containers, cloud set-up files and licences of packages.**
- **zforge's own text records**, such as the committed test output. They are masked as today.

## Approaches

| | What it means | Trade-off |
|---|---|---|
| **A. Inside zforge (chosen by the owner, 2026-12-31)** | zforge runs the scanners itself, as a step of its own run | Covers private projects and local runs, and the agent repairs findings. Most work |
| B. A separate GitHub check in each project | A workflow file beside zforge's | Quick. Runs only after the push, no early warning in local runs, and each project must require it |
| C. GitHub's own scans | Switch them on | Almost no work. Secret scanning is free only on public repositories |

### The tools

| Job | Tool | Why |
|---|---|---|
| Keys and passwords | Betterleaks 2.0.3 (MIT) | Found 12 of 12 kinds of planted fake secrets; Gitleaks 8.30.1 and TruffleHog 3.101.0 found 8 each. Gitleaks gets security patches only |
| Packages | OSV-Scanner 2.8.1 (Apache-2.0, Google) | Reads the lock files of all languages zforge supports, and works from a downloaded list |

Trivy covers both, but its releases and GitHub actions were hijacked in March 2026 (GHSA-69fq-xp46-6x23).

Betterleaks 2.0.3 is two weeks old. It is pinned, and all calls go through one adapter file, so that it can be replaced.

## What a person sees

The numbers are always on the pull request, also when nothing was found (the owner's wish, 2026-12-31). The table "Is it safe?" gets one row with the result, and right below it stands an open table with the numbers:

> **Security scan** · 6 commits and 2 package files checked · nothing open
>
> | | Found | Repaired by the agent | Allowed by a person | Open | Warnings |
> |---|---|---|---|---|---|
> | Leaked keys | 1 | 0 | 1 | **0** | 1 |
> | Vulnerable packages | 3 | 3 | 0 | **0** | 2 |
>
> - `leak-3f9a2c` GitHub token, `src/mail.ts` line 8: allowed by `iAveshh`, "replaced"
> - Warning: possible password, `src/seed.ts` line 12
> - The project already had 11 packages with known problems. They do not stop this change.

- **Found** counts what stops the change, over its whole life. Repaired, allowed and open add up to it. A key that the agent took out of the file stays open until a person allows it, because it is still in the history.
- The list below the table names each allowed or open finding and each warning, at most 10, then "and 4 more".
- The row in "Is it safe?" reads `Security scan: nothing open`, or `Security scan: 1 open`.
- **Packages** says "not changed" in place of numbers when no package file changed, and "not checked, no readable lock file" when OSV-Scanner cannot read them. A scan that gave no result says so, never 0. A scan that is switched off says "off".
- The line about what the project already had appears only when packages were checked.
- Trusted code writes it all from `security-scan.json`, which therefore keeps closed findings too. File names and reasons are data and are made harmless as in the rest of the description. The numbers are brought up to date after each scan.

When a person is needed, one comment says what was found, where, and what to do. For a key:

> **zforge stopped: this change contains a GitHub token** (`src/mail.ts`, line 8, commit `1976af8`).
>
> It has been on GitHub, so treat it as leaked. The agent has taken it out of the file, but it is still in the history.
>
> **What to do:** make a new token and switch the old one off at GitHub. Then comment `/zforge allow leak-3f9a2c replaced`. If it is no real key, comment `/zforge allow leak-3f9a2c test data`.

The value itself is never shown, logged or recorded.

## How it works

### 1. The scan and its place

A trusted scan has its own record, bound to commits. It is not part of the test result, and not bound to the verified code: that signature covers the files, so a key that was pushed and taken out again would leave it unchanged.

On GitHub, the run loop scans whenever the branch holds commits that were not scanned yet, before it computes the next stage. Every scan covers the whole change, from the default branch to the tip (decided while building: a repair changes what is still in the file, and a scan is quick). Commits that change only zforge's own records do not count. In the trial it took about two seconds. So every road is covered: build, verify, an AI review fix, a CI fix, a person's push, a push from a local run and a turn of the merge line.

Two stages are new, made like `ci-fix` and `await-ci`:

| Stage | When | What happens |
|---|---|---|
| `scan-fix` | a finding at the stop level that the agent can work on, and fewer than two rounds spent | one run of the builder with the findings |
| `await-scan` | a finding at the stop level that only a person can settle, or two rounds spent | the comment above; no agent runs |

Both come after `build` and before `verify`. A failed test does not have to come first, and zforge verifies, reviews, deploys and merges nothing while a finding is open (GitHub's own merge button is not blocked). The deploy job and a `/zforge merge` run scan for themselves (decided after the final review). A clean change gets no commit of its own for the scan: the record goes with the next evidence commit.

**Keys.** Betterleaks reads every commit of the change since it left the default branch, and the commit messages. So a key that was added and removed again is found.

**Packages.** Only when the change adds, changes or removes a package or lock file (`PACKAGE_PATTERNS`, without the Docker files). OSV-Scanner then runs once over both sides, the change and the default branch commit it left from, so both see the same list (decided while building; the design said two runs). A pair of package and problem that only the change has is new. A changed package file over 50 MB, or more than 5,000 package files on a side, gives no result.

### 2. What stops and what only warns

| Finding | Effect |
|---|---|
| A key or password Betterleaks gives medium or high confidence | stops |
| The same with low confidence | a warning in the pull request |
| A new package problem of severity 7.0 or more, or with no severity | stops |
| A new one below 7.0 | a warning |
| A project without a lock file OSV-Scanner can read | a warning, "not checked" |
| A file that was read before and is broken now | stops |
| A broken file that was not read before | a warning |
| A lock file removed while its folder keeps other package files, and no file of that language in the folder lists packages | stops; a warning when a lock file of that language above was read (the per-folder rule) |
| Any problem in a first lock file (none of that language could be read before) | a warning |
| Anything already on the default branch | counted, never stops |

In the trial the medium level found 10 of 12 kinds with no false alarm on 6 harmless look-alikes. The low level found the other two (a plain password and a secret with no known format) with one false alarm.

### 3. Repair by the agent

`scan-fix` gets `zforge-work/security-scan.md`, under the usual header for untrusted data, without values: kind, file, line, commit, and for a package the version that repairs it.

- **A package:** the agent takes the repaired version. With no repaired version a person decides. Where no configured command lets the agent change the lock file, it says so, and a person decides after the two rounds.
- **A key:** the agent takes it out of the file and reads it from the environment. The commit stays in the history, so the change then waits in `await-scan` for a person who replaces the key.

### 4. Before a commit exists

A hook of Claude Code runs before a command of the agent that holds a `git commit`, on GitHub and in local runs. It compares the whole work tree, new files included, with the last commit, and reads the commit message. It refuses the command when it finds a key at the stop level, naming file and line. It may refuse over a file that was not going to be committed; the message says which file. The agent repairs the file and commits again. Nothing has to be rewritten, and the key never reaches GitHub.

This is a help, not a protection: code that the agent writes can commit without the hook. The scan in section 1 is what counts.

**Local runs.** After the agent, and before zforge pushes, `zforge run` scans the new commits. With a finding it names file and line and asks in the terminal: "Is this a real key?"

- **Yes, or no answer** (also where there is no terminal to ask in): the run stops and nothing is pushed. The work is kept as after any stopped run, and the message says how to throw it away and run again.
- **No, push it:** the work is pushed. On GitHub the same finding stops the change until a person comments `/zforge allow`, so the answer in the terminal settles nothing by itself.

Package problems are not looked for on the member's computer. GitHub finds them after the push.

### 5. A person's word

`/zforge allow <id> <reason>`, by a person with write access, settles one finding for this change and starts the next run. It is a new command beside `/zforge fix` and `/zforge update`, because `/dismiss` belongs to the AI review and does nothing in a project without it. The rules are those of the other commands: unedited, never from a bot, handled once. The reason is needed. The pull request shows who allowed what, and why.

The id comes from where the finding is, never from the value: for a key the commit, file, line, column and kind; for a package the package, version and problem. Commits do not change, so the word holds while the change goes on. The same key written again in a later commit is a new finding. After the merge the finding is on the default branch and is not new any more.

### 6. When a scan cannot run

A scan that gives no result stops the change and says so. It is never shown as clean. `/zforge` tries again. The downloads are tried twice. The list of package problems is only needed when a package file changed, so an outage there holds few changes.

## Protection against the agent

The agent can write any file of the change. Tried on the two tools:

| Way around | Closed by |
|---|---|
| A comment `betterleaks:allow` or `gitleaks:allow` beside the key | `--no-allow-signatures` |
| A settings file for Betterleaks in the repository | version 2 does not load it by itself; the trusted code also clears `BETTERLEAKS_*` from the environment |
| `osv-scanner.toml` in the repository | `--config` with zforge's own empty file |
| The lock file named in `.gitignore` | `--no-ignore` |
| A key added and removed again, or put into a commit message | every commit is read, messages included |
| A forged `security-scan.json` | it is a trusted record: saved before each agent run, put back after it, and written by trusted code only |

**What stays open.** The scan catches mistakes, not an agent that hides a key on purpose. Betterleaks skips lock files, pictures and `node_modules/`, UTF-16 files, files with a NUL byte and files over 64 MiB, and it cannot know a key split into two strings. `docs/security.md` says so.

Other rules:

- Both tools run from outside the repository, in the fresh trusted copy of the branch, with no token in the environment.
- No project code runs: OSV-Scanner is called with `--no-resolve` and no call analysis, because call analysis runs build scripts.
- Nothing about the project leaves the machine. OSV-Scanner uses a downloaded list (`--offline-vulnerabilities`), so names of private packages are not sent to Google. For npm the list is 226 MB today, and comes only when a package file changed.

## Install and update

- Both programs are downloaded from their GitHub releases at a pinned version and checked against a sha256. For Betterleaks the sums are in `src/scan/tool.ts`, as the registry `third-party.json` has no field for them, and the unpacked program's own sha256 is checked before each start. A wrong sum is an error. On GitHub this is one step before any code of the repository; on a computer they are kept in zforge's own folder.
- A computer for which no program exists: `zforge run` says that it did not scan, and pushes. The run on GitHub scans in any case. The hook of section 4 is for Claude Code only; with Copilot the scans count alone.
- Existing projects get the scans with the next `zforge update`. The release notes say so.

## Settings

```yaml
securityScan:
  secrets: stop     # stop, warn or off
  packages: stop    # stop, warn or off
```

Both are `stop` when nothing is set. They are read from the default branch, like every setting. The levels of section 2 are fixed.

## For the builder

- Record: `zforge-evidence/<id>/security-scan.json`, in `RECORD_NAMES`, `TRUSTED_RECORDS`, the list of `zforge settle` and the lists of records only CI may write. It holds the commit that was scanned, the findings and what people allowed. It holds no value, no part of one and no hash of one: Betterleaks' own `fingerprint` is the plain SHA-256 of the value, and a weak password can be guessed from it.
- **Merge commits.** Without `--include merges` a key written in a merge itself is missed. With it, a key that the default branch brings in counts as the change's own. Both were seen. A merge commit may only give what none of its parents has.
- **Local changes.** `local_pushed` (`src/ci/script.ts`) and `pendingLocalRun` (`src/local/run.ts`) find a member's run by the newest evidence commit. Both must skip the commit that saves the scan record, or the member is asked to build again. In a local change `scan-fix` waits for the member's next run, as `ai-fix` does.
- **`/zforge allow` is not a pending command like `fix`.** The newest of those replaces the older ones, and none is handled for a local change. All open `allow` comments are read, in every mode, before the stage is computed, and none displaces a waiting `fix`. The record holds the newest handled comment (`readTo`) beside what was allowed, so both go into one commit and no separate handled note is needed.
- zforge ships its own copy of Betterleaks' rules (`src/scan/betterleaks.toml`) and passes it with `--config`. The list of skipped paths is narrower than the program's, which skipped ordinary source files such as `src/bootstrap.js`.
- Betterleaks ends with 1 for findings and for a failed scan. Read `scan.state` in the report. Give it full commit ids: a branch with a short name was read as a commit id and reported clean.
- The two stages also need their place in the files that list the stages (`src/gates/gates.ts`, `src/github/gate.ts`, `src/cli/pr-state.ts`, `src/ci/stop-shell.ts`, `src/local/`, `src/evidence/spend.ts`, `src/status-app/`).
- The rendered workflow is close to its test limit of 315,000 bytes. The logic belongs in the trusted CLI (`zforge scan`), and the shell only calls it.
- Two pull requests: keys first, then packages. Each is useful alone.
- `docs/security.md`, `docs/settings.md`, `docs/daily-use.md`, `docs/workflow.md`, `docs/status.md`, `docs/handoff.md` and the master plan change with them.

## How it is tested

1. Unit tests, each seen failing first: every row of the tables in sections 1 and 2 and of the table of ways around; a key added and removed again; both cases of a merge; a problem that both sides have; an allowed finding after new commits; no value and no hash of one in any output, record, log or comment.
2. The tests use the real programs once in CI, and stand-ins elsewhere. The fake keys are made at test time, so that no scanner, GitHub's included, finds them in this repository.
3. The long pipeline tests: a finding after `build`, after an AI review fix, on the short road, in a turn of the merge line and in a pushed local run.
4. On real GitHub, in a trial repository: a ticket that leads the agent to write a key; one that adds a vulnerable package; a `/zforge allow`; a ticket in the pastebin trial, which has 11 packages with known problems today and must not stop. One local run on Windows.

Verified on 2027-01-01: the releases of both tools have programs for six computers (Windows, macOS and Linux, each on x64 and arm64), with fixed sums (`src/scan/tool.ts`).

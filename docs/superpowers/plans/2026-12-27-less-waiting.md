# Less waiting: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the set-up of the network limit takes 15 to 25 s in place of about 200, and a comment that starts a run gets a 👀 within seconds.

**Architecture:** parts 1 and 2 live in the shared shell (`NET_FUNCTIONS` in `src/ci/net-shell.ts`), which the workflow loads from `.zforge/prelude.sh`. The deploy step gets one call. Part 3 is a few lines in `gateScript` and two rights of the gate job.

**Tech stack:** bash in TypeScript template strings, vitest with fake `sudo`, `mount`, `gh`.

**Spec:** `docs/superpowers/specs/2026-12-27-less-waiting-design.md`

## Global constraints

- The network limit is a security feature. No check is removed, loosened or skipped, except that a folder which `/proc/self/mounts` calls read-only is not searched (as today).
- Everything fails closed, except: a read-only mount that fails (that folder is searched as today) and a reaction that fails (a warning).
- The rendered workflow stays under 275,000 bytes in `test/workflow.test.ts`. Do not raise that limit.
- In the template strings a backtick inside a double-quoted shell text needs three backslashes, and `${` needs one.
- `evidence_times`, `compute_facts`, `persist_evidence`, the run loop, `local_stage` and `predeployScript` in `src/ci/script.ts` belong to another branch right now. Do not touch them.
- Each new test is seen failing first. Texts for people: short, plain, no dashes as punctuation.

## Review focus

- A writable mount below `/usr` whose mount point sorts anywhere in bash's hash order: it is searched.
- The read-only mount fails half way (bind done, remount refused): the folder is searched, the set-up goes on.
- `/usr` or `/opt` is a mount of its own before zforge comes: it is left as it is, and the deploy step never makes it writable.
- A repository with a file name that holds a newline, a quote or non-ASCII letters before `.csproj`: the whole template is copied.
- The deploy step runs in another shell process than the set-up: it still knows which folders zforge mounted.

### Task 1: a writable mount below a read-only one is always searched

**Files:** `src/ci/net-shell.ts` (`net_lock_tools`), `test/net-tools.test.ts`

- [x] Test `searches a writable mount below a read-only one, whatever the order`: mount table with a read-only mount `<box>/ro` and writable mounts `<box>/ro/{local/x,share/y,z1,foo,a b}`, each holding a file with mode 0666. After the run each of those files is 0664 and a file directly in `<box>/ro` is still 0666. Fails today for some of the names.
- [x] In the loop over `mount`, test each mount point against the list as it was before the loop (a copy, `fixed`), and add to `skip` as today.
- [x] `npx vitest run test/net-tools.test.ts` passes; commit.

### Task 2: read-only system folders in the set-up

**Files:** `src/ci/net-shell.ts` (`net_setup_run`, new `net_close_system`), `test/workflow-exec-scripts-3.test.ts`, `test/net-tools.test.ts`

**Interfaces:** produces `NET_SYSTEM=(/usr /opt)`, `net_close_system` (never fails the set-up) and the file `$NETD/system`: one line per folder that zforge mounted.

- [x] Tests, with a fake `mount` in the sudo log:
  - `net_setup` runs `sudo -n mount --rbind /usr /usr` and `sudo -n mount -o remount,bind,ro /usr`, the same for `/opt`, before the first `find` of `net_lock_tools`, and after the accounts are made.
  - a folder that is already a mount point in `$NET_MOUNTS` gets no mount and no line in `$NETD/system`;
  - a failing `mount --rbind` gives one `::warning::` that says that the search takes longer, no line in the file, no remount, and the set-up goes on;
  - a failing remount: the warning, but the line is written (the bind is there), and the set-up goes on.
- [x] `net_close_system`: for each folder of `NET_SYSTEM` that is a directory. Create `$NETD/system` first (empty). Called in `net_setup_run` directly before `net_lock_tools`.
- [x] The log line with the seconds per part stays. A second line before it: `network limit, seconds: accounts <n>, read-only system folders <n>`.
- [x] Both test files pass; commit.

### Task 3: writable again for the deploy command

**Files:** `src/ci/net-shell.ts` (new `net_open_system`; `net_give`, `net_review_begin`, `net_review_copy`), `src/ci/script.ts` (`deployStepScript`), tests in `test/workflow-exec-scripts-3.test.ts`

**Interfaces:** consumes `$NETD/system`. Produces `net_open_system`: 0 when the folders are as the deploy command needs them, 1 otherwise; sets `NET_OPENED=1` before the first remount.

- [x] Tests:
  - with the limit off it runs nothing and returns 0;
  - it calls `net_kill` for both accounts first; a survivor gives 1 and no `mount` call;
  - `mount -o remount,bind,rw` only for folders that are in `$NETD/system` and whose last line in `$NET_MOUNTS` has the option `ro`;
  - a failing remount gives 1;
  - after it `net_give zforge-code`, `net_review_begin` and `net_review_copy` return 1 with an `::error::`, before they change an owner or start anything;
  - in `deployStepScript` the call stands after `tcli deploy ... --check-only` and before `out_dir`; when it fails, the step comments `Zforge stopped: the system folders of the runner could not be made ready for the deploy command; nothing was deployed. Comment /zforge to try again.` and exits 1, and the deploy command did not run (pipeline or script test, the way the neighbouring deploy tests do it).
- [x] The call is rendered only with the limit on (`net`).
- [x] Tests pass; commit.

### Task 4: small home folders

**Files:** `src/ci/net-shell.ts` (`net_setup_run`, new `net_skel`), `test/workflow-exec-scripts-3.test.ts`

**Interfaces:** `NET_SKEL=/etc/skel`; `net_skel <folder>`: 0 when a small template was made in `<folder>`, 1 when the whole one must be used.

- [x] Tests with a real small repository and a template folder that holds `.profile`, `.cargo/x`, `.rustup/x`, `.dotnet/x`, `.nvm/x`:
  - no such file name in the repository: `useradd` gets `-k <folder>`, and that folder holds `.profile` and `.nvm/x` and none of the three;
  - for each of `Cargo.toml`, `rust-toolchain`, `rust-toolchain.toml`, `a.csproj`, `a.fsproj`, `a.vbproj`, `a.sln`, `a.slnx`, `global.json`: at the top, in `sub/dir/`, and in a folder `é"x`, on `HEAD` only and on `$BASE_SHA` only (vary the place over the names, not the whole product): `useradd` as today, without `-k`;
  - `xCargo.toml` and `Cargo.toml.bak` do not count;
  - names that cannot be read (a `BASE_SHA` that does not exist), or a copy that fails: as today, without `-k`.
- [x] The names come from `tgit ls-tree -r -z --full-tree --name-only`, matched with `grep -z` (no `-q`, it would break the pipe under `pipefail`). The template is made with `sudo -n`, belongs to root, lies in `$RUNNER_TEMP`, and is removed after the two `useradd` calls.
- [x] Tests pass; commit.

### Task 5: the sign on a comment

**Files:** `src/ci/script.ts` (`gateScript`), `src/ci/workflow.ts` (gate job), `test/workflow.test.ts` and the test file that runs `gateScript`

- [x] Tests:
  - rights of the gate job: `{ 'issues': 'write', 'pull-requests': 'write' }`; still one step, no checkout, no secret, no `comment.body`;
  - `issue_comment` on a pull request of a zforge branch: one `gh api -X POST repos/<repo>/issues/comments/<id>/reactions -f content=eyes`, after the output `change` is written;
  - `pull_request_review_comment`: `repos/<repo>/pulls/comments/<id>/reactions`;
  - none for a label, a push, a dispatch, a comment that belongs to no change, or an id that is no number;
  - a failing call: `::warning::`, exit 0, `change` still written. The call has `timeout 20`.
- [x] The id comes from `COMMENT_ID: '${{ github.event.comment.id }}'` in the env. (Seen on real GitHub on 2026-12-27: a reaction does not change `updated_at`, so an answer still counts as unedited.)
- [x] The size test passes. If it does not, shorten other shell text of the workflow without changing what it does.
- [x] Tests pass; commit.

### Task 6: pins, docs, all tests

**Files:** `test/workflow.test.ts` (render hashes), `docs/guides/network.md`, `docs/workflow.md`, `docs/security.md`, `CHANGELOG.md`

- [x] Pin the render hashes again, with a dated comment as the ones above it. With the limit off, a render differs only in the prelude's sha256 and the gate job (check by diff, say so in the comment).
- [x] `docs/guides/network.md`: `/usr` and `/opt` are read-only until the deploy command; what a project with Rust or .NET pays; the sentence about minutes. `docs/workflow.md`: the gate job's rights and the reaction. `docs/security.md`: what is stronger, and that the folders are open again for the deploy command. `CHANGELOG.md`: a section `## Unreleased` with New (faster start, the sign) and, under "Needs your attention", that `zforge update` changes the workflow and that a later step cannot install into `/usr` or `/opt` before the deploy command.
- [ ] `npm run typecheck`, `npm run bundle` if tests need it, the whole suite, then the pipeline tests (`test/workflow-exec-pipeline-*.test.ts`, about 90 minutes in the container; GitHub runs them for the pull request too).
- [x] Commit.

### Task 7: real GitHub (after the review, asked for by the coordinator of the work)

- [x] The set-up step on real runners with the built shell: seconds per part, three runs; a write as each account into `/usr`, `/opt` and an open folder below them is refused; pipes under both folders are listed; the deploy's opening works and `apt-get install` works after it.
- [ ] The rows of the design's test 4 in a trial repository, with the owner's yes for the merge of the update there. Partly done on 2026-12-27 (`zforge-trial-pastebin` PR 174): ticket to deploy, the end of the job, the reaction on a comment. Writes and `apt-get install` were tried on bare runners. Open: a reply in a review thread, a mount that fails on purpose (unit tests only), whole runs in Rust and .NET.

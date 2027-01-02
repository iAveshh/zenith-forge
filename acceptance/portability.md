# Acceptance: any project by configuration alone

Status: **all rows seen, 2026-12-21 to 22, and P-12 to P-17 on 2027-01-02.** The language rows ran on GitHub's `ubuntu-latest` runner without an agent; the full ticket (P-9) ran on the private repository `iAveshh/factory-trial-python`.

Purpose: show that the factory works on a project that is not Node by changing `factory.yaml` alone. No agent ran in rows P-1 to P-8, P-10 and P-11, so they cost runner minutes only.

How: a throwaway workflow on the trial repository's branch `claude/project-thread-tqs4bu` made one small project for each language, ran `factory install` on it, and used the commands the installer wrote. It then ran the rendered `deps` step and the trusted `run-tests`, as the factory does. The runs are 50896003640 (before the change), 50911764619 and 50924173721 (after), and 50932543389 (rows P-10 and P-11).

| Row | What | Before | After |
| --- | --- | --- | --- |
| P-1 | Python, `requirements.txt` | Fail: the tests did not find the installed packages | **Pass** |
| P-2 | Python, `pyproject.toml` with a `src/` folder | not run | **Pass** |
| P-3 | Python with uv; Python with Poetry | not run | **Pass** (first try failed: the runner has neither tool; the installer now writes `pipx run ...`) |
| P-4 | Go | Fail: `run-tests` crashed on the read-only module folder | **Pass** |
| P-5 | Rust | Fail: `cargo` was not on the PATH | **Pass** |
| P-6 | Java with Maven; .NET | Pass | **Pass** |
| P-7 | The real rendered steps with `stack.tools` for Python 3.12, Java 21, Go 1.24, .NET 9.0 and Node 24 in one project: `setup-*`, `stack-tools`, `config`, `harness-setup`, `deps`, then the trusted tests | not possible | **Pass**. Each declared version was used, except that `dotnet` prints the newest SDK on the runner (11.0.101); the tests for net9.0 passed |
| P-8 | The agent program is found on the trusted PATH and starts with the project's PATH | not possible | **Pass** for `claude` 2.1.354 and `copilot` 1.0.129 (`--version` only) |
| P-9 | A real ticket, from label to merge, on a Python project (`src/` layout, `pyproject.toml`, Python 3.13 through `stack.tools`, `model: claude-sonnet-5-6`) | not run | **Pass** 2026-12-22. Issue 2, pull request 3: spec, plan, build, verify, AI review (2 rounds; one low finding, fixed), deploy step and merge. 52 tests pass. 2.29 USD (`cost.json`). See below |
| P-10 | Node with yarn 4 (the `packageManager` field) | not run | **Pass** (run 50932543389) |
| P-11 | After the install step no files were left that git does not know: pip editable, uv, Poetry, yarn 4 and .NET projects with a normal `.gitignore` | not run | **Pass** (run 50932543389) |

Not supported yet: Ruby. The runner has no Bundler and `stack.tools` has no Ruby. The installer says so.

Not tested on a runner: Gradle, PHP, pnpm, a deploy of a project that is not Node, macOS and Windows runners, self-hosted runners.

## The Python ticket (P-9)

- **What was set by hand** after `factory install`: the install command, the formatter, the deploy command, label approval and a reviewer. The language, the test command and the Python version were found by the installer.
- **Found and fixed:** the installer wrote `pip install -e .` although pytest was only in the `dev` extra, and gave no warning; the tests could not have started. It now finds the extra and writes `pip install -e ".[dev]"`.
- **The one `model` line worked:** the rendered workflow started the CI agent and the reviewer with `claude-sonnet-5-6`.
- **The approvals** were added by Claude for this one ticket with the owner's permission (2026-12-22), after it read the spec, the plan and the change and ran the result.
- **The deploy command only starts the tool.** The deploy job installed and tested the project first; no egg-info or cache file stopped it, because `.gitignore` covers them.

## Whole tickets in Java, .NET, Go and Rust (2027-01-02)

Six tickets on copies of open source apps in four public repositories: `iAveshh/zforge-trial-java` (Spring Petclinic), `zforge-trial-dotnet` (eShopOnWeb), `zforge-trial-go` (a Gin and GORM example app) and `zforge-trial-rust` (mini-redis). Sonnet 5.6 built, Opus 5.6 reviewed, both at medium effort, on a Claude licence. Claude played the approver in the owner's name, with the owner's permission for these four repositories. After each build the change was also run against tests that the agents never saw.

zforge came from the branch of pull request 140. Faults found on the way were repaired there, and the repaired build was put on the repositories in between.

| Row | Ticket | Result |
| --- | --- | --- |
| P-12 | Java, ordinary: search owners by city (issue 1, PR 2) | **Pass**, merged by `/zforge merge`. 5 of 5 hidden tests. 8.67 USD |
| P-13 | Java, short road: ten owners per page (issue 3, PR 4), which conflicts with P-12 | **Pass**, merged by `/zforge merge` after one question. 5 of 5 hidden tests on the joined code. 5.89 USD, 2.67 of it before its turn in the merge line |
| P-14 | .NET, ordinary, network limit on: export the catalog as a file (issue 1, PR 2) | **Pass**, merged by `/zforge merge`. Both hidden tests. 7.44 USD. The first builder could not start `dotnet` (F2) |
| P-15 | Go, ordinary: people edit their own comments (issue 1, PR 2) | **Pass**, merged. Hidden tests pass. 4.83 USD |
| P-16 | Rust, short road, network limit on: refuse an expiry of zero (issue 1, PR 2) | **Pass**, merged. Hidden tests pass. 2.04 USD. The builder could run no test (F1) |
| P-17 | Rust, short road, network limit on: a `DEL` command (issue 3, PR 4), with the repair of F1 | **Pass**, merged by `/zforge merge`. Hidden tests pass: a deleted key that is set again does not vanish at its old expiry time. 3.56 USD |

The costs are from `cost.json`, at API prices: 32.43 USD together, without the build of P-15 that was cancelled on purpose.

**What the tickets showed besides the languages**

- **A person's reply reaches the build** (new in 2.4.0). In P-15 the first build was cancelled, a plain comment on the pull request gave a length limit for the edited text (1,000 characters), and the next build followed it.
- **A package with a known problem.** The .NET ticket asked for Newtonsoft.Json 12.0.1. The spec agent refused it and named 13.0.3, so the scan had nothing to hold. The scan read the central versions: 17 package files, 9 packages with known problems that the project already had, 2 not checked.
- **Spring Boot packages are named as not checked.** P-12 adds commons-lang3 without a version. The pull request says "no exact version in the package files".
- **Two changes that meet.** P-13 conflicted with P-12 in the controller. The builder joined them and named a test of P-12 that still expected five owners. It left that test alone. The verification changed it to ten, and zforge asked a person before the merge, because a test from the default branch had changed (`acceptance/merge-line.md`, ML-32).
- **The limit of the short road.** P-17 grew to 74 lines. zforge stopped and asked before the full check.

**Found and repaired**

| | What was seen | Repair |
| --- | --- | --- |
| F1 | With the network limit on, the agent had its own home without the packages that the install step had downloaded. The Rust builder could run no test | 0952957, 11f27eb. In P-17 the log names the copy (1 second) and the builder ran the tests |
| F2 | With the limit on, the agent got `XDG_RUNTIME_DIR` of the runner's user from `/etc/environment`, and `dotnet` stopped at a folder it may not read | bb7a6e3, ed80a9a |
| F3 | A Java test in a class marked `@DisabledInNativeImage` counted as skipped, so the AI review paused in P-12 and P-13 | 6c5c86b, 3c08908, 39791bf. Both reviews then passed |
| F4 | `dotnet test` of SDK 10.0.116 refuses a solution without `--solution` when the project uses Microsoft.Testing.Platform | 2d04ca4 |
| F5 | Petclinic's own check (nohttp) reads every file and fails on zforge's. Its settings have to leave out zforge's folders | the set-up now warns (5594b69); the change in the project is made by hand |
| F6 | After `/dismiss stop` zforge said that new commits were not scanned, though the only one was its own record. One more `/zforge` was needed | c177623, shown by a test; the real case was not repeated |

**Open, small:** after a person cancels a run, the comment says that the run failed. A .NET project that loads files at build time needs those hosts in `network.tests` (here api.cdnjs.com and cdnjs.cloudflare.com).

**Not seen:** Gradle, a ticket with the network limit on in Java or Go, and a vulnerable package held by the scan in a language other than npm.

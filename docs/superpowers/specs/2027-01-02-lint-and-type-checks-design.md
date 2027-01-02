# Lint and type checks

Status: built, pull request open, not yet tried on real GitHub. The owner chose the rule on 2027-01-02 ("Only new problems stop it") and approved this text the same day; it was brought up to date with the code afterwards. Plan: `../plans/2027-01-02-lint-and-type-checks.md`.
Short version for the owner: https://claude.ai/artifact/U7f8o6opwsRsmDSXQCD9Sd. The frontend part is `2027-01-02-frontend-checks-design.md`; it uses the machinery described here.

## Why

zforge has no setting for a linter or a type check, and setup does not propose one. Such a check only runs when a person adds it to the test or build command, and it then fails for old problems as well as new ones. AI-written code needs it more than most: one study counted 2.16 uses of `any` per AI pull request against 0.24 for people (arXiv 2602.17955).

## Goals

- The project's own linter and type checker run on every change.
- A problem that the change brings in stops it before the verification. The agent repairs it, in at most two rounds. Then a person decides.
- Problems the project already had are counted and never stop a change.
- It works by configuration alone, and setup fills that in.

## Not in this design

- Rules or tools that the project does not have. Setup names one it could add, and adds nothing.
- Repairing old problems.
- A linter of zforge's own. Style stays with the project and its formatter.

## Approaches

| | Trade-off |
|---|---|
| **A. Only new problems stop (chosen by the owner)** | Works on old projects from day one. zforge must check two versions and compare |
| B. Every problem stops | Simplest. A project with old problems must clean up first |
| C. Only a list | Holds nothing up, and problems pile up |

## Settings

```yaml
stack:
  lintCommand: npm run lint       # not set: no lint check
  typeCommand: npm run typecheck  # not set: no type check
```

- Plain command lines, under the same rule as the other `stack` commands (`src/ci/prefixes.ts`). A change needs a new install. Both are read from the default branch.
- They join the commands the agent may run, so that the builder runs them before it pushes. The skill `zforge-build` says so.
- Under network limits they use the list of `network.tests`.

**Setup** proposes them from what it finds. `zforge update` names them to a project that has none, and changes nothing.

| Found | Lint | Types |
|---|---|---|
| `package.json` with a script `lint`; `typecheck`, `type-check` or `tsc` | that script | that script |
| `tsconfig.json` and no such script | | `npx tsc --noEmit`, only when `typescript` is a dependency |
| `tsconfig.json` that only names other projects | | `npx tsc -b --noEmit` with `typescript` 5.6 or later, else nothing; a plain `tsc` script on it is not proposed |
| ruff, flake8 or mypy, pyright configured (own file or `pyproject.toml`) | `python3 -m ruff check`, `python3 -m flake8` | `python3 -m mypy .`, `pyright` |
| `go.mod` | `go vet ./...` | the build does it |
| `Cargo.toml` | `cargo clippy -- -D warnings` (without it clippy ends with 0) | the build does it |
| Java, .NET, others | nothing; setup says how to set one | the build does it |

Setup proposes only a tool that the project installs itself or that comes with the language. For a configured tool that nothing installs, such as golangci-lint, it says what is missing and sets nothing: a command that is not found would stop every change. uv, poetry and pnpm projects get the same prefix as their test command (`src/install/detect.ts`). Setup shows each command and the person confirms it, as with the test command. A script that rewrites files or never ends is not proposed. A script with `&&`, and `pnpm -r` without `--no-bail`, are proposed with a note.

## How it works

### 1. Where it runs

The checks have their own trusted record, `zforge-evidence/<id>/checks.json`, bound to the CODE SIG of the code they ran on. At the head of the run loop, next to `scan_branch`, zforge runs them when the change is built and the record is not for the tip's code. So a build, a fix of any kind, a person's push, a push from a local run and a turn of the merge line are all covered by one call.

**In a tree of its own.** Each side, the change and the base, gets a fresh copy of its commit outside the work folder, with its own home and package folders (`PYTHONUSERBASE`, `CARGO_HOME` and the others of `stackEnv`; a home of its own under network limits). There zforge runs `stack.installCommand`, `stack.buildCommand` when set, then lint, then types. Two reasons:

- The work folder keeps ignored files (`sync_to_pushed`), so an agent could change `node_modules/eslint` there and make the check clean. In the fresh copy only committed files count.
- With shared package folders `pip install -e .` of the base would make the tests of the change run the old code.

It costs one more install and build for each version of the code. The build comes before the checks because type checks often read generated files: in the pastebin trial `eslint` and `tsc` fail until the frontend is built. A failed install gives no result. A failed build is judged against the base (section 2).

With network limits, each command also runs in mount, IPC and process namespaces of its own, with the work tree read-only and private `/tmp`, shared memory, locks, mail, message queues and home.

The deploy job does not run the checks again. It refuses when the record is not for the code it deploys, or is not clean or allowed. A tier without a deploy gate reaches `done` only past the same rule, since both new stages come before `verify`.

**Time.** The run job has 60 minutes (90 with the reviewer). The record is saved after each check. When too little time is left for a check, the base, a fix round or the verification, the run saves and goes on in a new run. The `restart` job is rendered for the checks too. Restarts are counted over the whole change, at most 4, and only a run that a person or a push started sets the count back; then zforge stops and asks for `/zforge`. A change whose two sides never fit into one run cannot finish.

### 2. Old or new

1. Run the command on the change. Exit 0: nothing to do, and the other side is never run. This is the usual case, so a clean change pays for one run only.
2. Otherwise run it on the **base**: the newest commit of the default branch that the change contains (`git merge-base`). The result is kept in the record with the base commit and the command, and used again while both stay the same.
3. Compare:

| Base | Output readable | Result |
|---|---|---|
| passes | | every problem is new and stops |
| fails, readable | readable on the change too | what only the change has is new and stops |
| fails, readable | not readable on the change | no result: stops, a person decides. Else a change could turn a stop into a warning with a new output format |
| fails, not readable | | "could not be compared": a warning, never shown as clean |
| passes | not readable | `fixable`: the command fails only on the change, so the builder gets the end of the output |
| the build passes | the build fails | `fixable`, for both checks. Fails on the base too: "could not be compared" |
| fails, readable, and nothing new | another exit code than the base | no result |
| fails, readable, and nothing new | shows a part did not run (cargo `could not compile`, `ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL`, a script header with `&&`) | "could not be compared". New problems that were read still stop |
| could not be run (install or build fails) | | "could not be compared": a warning with the reason |

A check that gives no result on the change (not found, exit 126 or 127, timeout of 10 minutes, a full disk) stops the change and says so, and a person decides. `/zforge` tries again. The end of each failing command of both sides is printed to the log of the run.

**Readable** means that `src/checks/lint-output.ts` knows the shape. It reads text, not a format option, because the command is usually a script of the project:

- `path:line:col: message` and `path(line,col): message` (tsc, mypy, ruff concise, flake8, golangci-lint, go vet, dotnet);
- ESLint's default: a path on its own line, indented `line:col  level  message  rule` below it;
- ruff's default: a message line, then `--> path:line:col`; clippy has the same shape;
- pyright, pylint, golangci-lint, MSBuild (dotnet), and the file lists of `prettier --check` and `ruff format --check`.

A problem is the file, the level and the message with its rule, without line and column. Problems are counted, so a second one of the same kind in the same file is new. Files that git sees as renamed are compared under their new name. Warnings count only when the command fails with no error among its problems (ESLint's `--max-warnings`). Summary lines are left out: a trial on 2027-01-02 showed ruff's `5 fixable` as a false new problem. Where the tool prints a total, it must equal the number read; if not, or when the output was cut, it is not readable. `runOne` cuts at 256 KB today and needs a limit of its own here (4 MB).

### 3. Repair, then a person

Two stages, made like `scan-fix` and `await-scan`, after them and before `verify`:

| Stage | When | What happens |
|---|---|---|
| `checks-fix` | new problems or a `fixable` result, and fewer than two rounds spent | one run of the builder with `zforge-work/checks.md`: file, line, message or the end of the output, under the header for untrusted data |
| `await-checks` | two rounds spent, or a check gave no result that is not `fixable` | a comment with the problems, what to do and a link to the run; no agent runs |

The comment ends with the line to send: `/zforge allow lint-3f9a2c1d07be <reason>` (or `types-…`; 12 hex digits). The id stands for the list shown: it is a hash of its problems. So one comment accepts all of them, and it does not count when a push has changed the list since. The rules are those of the existing `allow` (write access, unedited, handled once). A new problem after it stops again. A check without a result, `fixable` or not, gets an id too, a hash of the code and the command, so that a person can accept a rightful change of the output. Such an allow ends with the next version of the code.

`readAllows` (`src/github/command.ts`) answers every id it does not know as an error, and refuses every `allow` while the security scan is off. The new ids must be told apart before both, and the record keeps its own `readTo`.

### 4. Rules that are switched off

Trusted code counts in the change's diff:

- new ignore comments: `eslint-disable`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `# noqa`, `# type: ignore`, `# pyright: ignore`, `//nolint`, `#[allow(`, `@SuppressWarnings`, `#pragma warning disable`; new `any` types in TypeScript;
- changed files that set the rules: the config files of the tools in the table above, `tsconfig*.json`, and a changed `lint` or type check script in `package.json`.

They are shown on the pull request and given to the AI reviewer, as the skipped tests are today (`src/evidence/test-integrity.ts`). They do not stop a change: some are right. The skill tells the builder to repair the cause and to give a reason with each ignore comment. The reviewer treats one without a good reason as a medium finding.

This is a help, not a protection. A changed config can hide a new problem. So when a file that sets the rules, or the script behind a check, changed, the row never says "Nothing new" alone: it says "Nothing new, but the change edits the rules: `eslint.config.js`".

### 5. What a person sees

Rows in the table of checks in the pull request description, written by trusted code:

> | Lint | Nothing new. The project already had 412 |
> | Types | 1 new, repaired |
> | Rules switched off | 1: `eslint-disable no-console`, `src/mail.ts` line 8 |

Other texts: `2 new, open`; `3 new, allowed by iAveshh: "generated code"`; `fails on this change, open`; `the build fails on this change, open`; `no result: <why>`; `no result, allowed by …`; `could not be compared with the default branch: <why>`; `not set up`; `not run yet`; `not checked yet for the newest code. For an earlier version: …`. Old problems are only known, and only shown, when the base was run.

### 6. Local runs

`zforge run` lets the agent use the commands, and runs no check of its own, as with the tests today. GitHub checks after the push. In a local change `checks-fix` waits for the member's next run, as `ai-fix` does.

## For the builder

- The logic belongs in the trusted CLI (`zforge checks run|start-fix`); the shell only calls it. The commands run through `runOne` with the test run's environment, accounts and masking, and with the evidence folder hidden.
- `checks.json` goes into every list `security-scan.json` is in (`RECORD_NAMES`, `TRUSTED_RECORDS`, `zforge settle`, the records only CI may write), and the two stages into every file that lists stages (`src/gates/gates.ts`, `src/github/gate.ts`, `src/cli/pr-state.ts`, `src/ci/stop-shell.ts`, `src/local/`, `src/evidence/spend.ts`, `src/status-app/`).
- `src/checks/` already holds the reader of the client's own CI (`state.ts`). Use clear names beside it.
- With neither command set, nothing is rendered or run, and the workflow is byte for byte the one of today except for what is shared.
- The base tree holds code of the default branch, and the install runs its scripts, as the normal install does. It gets no secret.
- The short road for small tickets runs the checks too.
- Docs that change with it: `settings.md` (generated), `get-started.md`, `best-practices.md` (it tells people today to put lint into the other commands), `daily-use.md`, `workflow.md`, `security.md`, `status.md`, `handoff.md` and the master plan.

## How it is tested

1. Unit tests, each seen failing first: every row of the tables; real saved output of ESLint, tsc, ruff (both forms), mypy, flake8, golangci-lint, go vet, clippy and dotnet; moved lines, renamed files, a second problem of the same kind, a cut output, a wrong total.
2. Pipeline tests: clean; new problem repaired; two rounds and then a person; `allow`, then a new problem; a push between the comment and the `allow`; a changed `lint` script; a changed tool in `node_modules`, which must not count; an editable Python install on both sides; a restart for lack of time, with and without the reviewer; a person's push; an update from the default branch that brings problems in (they are not the change's); a turn of the merge line; the short road; no settings.
3. Real GitHub: in `zforge-trial-pastebin` one ticket that leads the agent to write an `any`, and one on a copy of the default branch with old problems; one ticket in `zforge-trial-python` with ruff and mypy.

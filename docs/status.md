<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <a href="daily-use.md">Daily use</a> · <a href="best-practices.md">Best practices</a> · <a href="how-it-works.md">How it works</a> · <a href="technical-overview.md">Technical overview</a> · <a href="security.md">Security</a> · <a href="README.md">All pages</a></p>

# zenith-forge status: what is proven and what is not

Up to 1.4.0 the product was called adaptive-software-factory and its command `factory`; this page uses the new name throughout.

This page says what was seen on real GitHub, what is untested and why, and what is proven only offline. It describes `main` at f9a5621e (version 2.4.1, the last published release). **New to this project?** Start with [`handoff.md`](handoff.md).

**Read this first:** most runs below were made before the rename. For version 2 the releases, the move of our three repositories to 2.0.0, `zforge check`, a `zforge update` from 2.0.0 to 2.0.1, two tickets from start to merge, one from Jira, and on 2.1.0 the setup of a new repository with its first ticket, on 2.2.0 one ticket from start to merge, and on the code of 2.3.0 one more, are seen; the team trial reports more (`acceptance/zenith-forge.md`). The details of each run are in the files under `acceptance/`.

The agents are Claude Code and Copilot. Cursor stays deferred. OpenCode support was removed on 2026-12-16 ([`decisions.md`](decisions.md)).

## Built, not released: alert tickets

Production errors from Sentry, GlitchTip or a project's own script (`source: command`) become GitHub issues ([guide](guides/alerts.md)).

- **Seen:** on 2027-01-02 a real GlitchTip (image `c25e1eb4cfda`) with errors sent by `@sentry/node` 11.30.0: `alerts fetch` and `write` of the built CLI, run by hand over https, with a stand-in `gh` (`acceptance/alerts.md`). Run again after `alerts write` began to check records against the repository. GlitchTip gave no number of users.
- **The guide's example script:** run on 2027-01-02 through the rendered workflow scripts and the built CLI on Linux, against a local stand-in tool (the address replaced) and a stand-in `gh`: one ticket for one error, and a failed read with a wrong key. No real tool and not real GitHub.
- **Seen on real GitHub:** on 2027-01-02 in `zforge-trial-pastebin`, which is public, with `source: command` and a script that prints five made-up errors: the workflow started by hand, both jobs, two tickets and the overview, no word of the hostile one in its ticket, no run of the main workflow, and a silenced ticket (`acceptance/alerts.md`). A second read wrote comments with the same numbers; that is repaired since.
- **Only tests show:** the rest of `source: command` (limits, a left-behind process), the repair of the comments, the whole way from an error to the ticket that the agent reads, the limits, the failures (an unreadable event, a rate limit, an unknown form), install, update and check.
- **From documents, not seen:** the names of the other kinds of issue that are left out on purpose (`default`, `csp`, `transaction`, `generic` and the like). An unknown name is counted as not understood.
- **Not seen:** Sentry itself (its free plan has no API access). On real GitHub: GlitchTip, a private repository, the environment with a key, "came back", a person's label and a change built from such a ticket, and the hourly schedule (`acceptance/alerts.md`).

## Built, not released: lint and type checks

`stack.lintCommand` and `stack.typeCommand` run on every change, and only new problems stop it ([daily use](daily-use.md#lint-and-type-checks)). The pull request is not merged yet.

- **Tested:** unit tests and whole pipeline tests against stand-ins for GitHub and the agent. The output reader is tested on saved real output of ESLint, tsc, ruff (check and format), mypy, flake8, pyright, pylint, Prettier, golangci-lint, go vet, clippy and `pnpm -r`. The `dotnet build` sample was written by hand from its documented format.
- **Not tried on real GitHub.** No real agent has repaired a finding, and the clean copy under network limits has not run on a real runner.

## New in 2.3.0

The changelog lists what is new. The trial before the release ran five tickets on real GitHub on 2026-12-31 (`acceptance/release-2.3.0-trial.md`).

- **Seen on real GitHub:** approving a spec answers its questions; the checks before a person reads and project notes; `settle` after a cancelled run and after runs stopped at the time limit (W128); small repairs that land without a second `/zforge merge`, and the cases that must still ask; the cheaper round after an answer (W112); numbered files (`acceptance/merge-line.md`); the repairs RT3 and RT4 of the trial, once each; the short road for small tickets, about 40 percent cheaper than one similar ticket on the normal road (`acceptance/small-tickets.md`); the faster network set-up.
- **Only tests show:** the repairs of the faults that these trials found (SR1 to SR4, RT1 and RT2), a plain `git rm` by an agent, the setting for the thinking effort, "Answered" lines in a spec. RT2 and SR4 change only the agents' instructions; no test shows that an agent follows them.
- **Left open in `settle`:** a workflow that is force-cancelled (no further job runs), a settle job that fails (it says so on the pull request), a run of the same change that reads the branch before the settle job has pushed, and a run that started on a killed job's records whose agent force-pushes the settle commit away and ends with success. With `network.mode: off` an agent runs as the same user as the job's own scripts and can make the job end with success without its later checks, so `settle` does not run then; with the limit on, the agent has its own account. `deploy.json` is not yet one of the run job's trusted records: a successful run job keeps one its agent pushed.

## On main, after 2.4.1

- **The package scan names what it could not check.** In 2.4.0 and 2.4.1 it said "nothing open" for a package whose version stands in another file, as with Spring Boot and .NET central versions. Now .NET central versions are checked, and every package without an exact version is counted and named as not checked. Seen on real GitHub on 2027-01-02 in a Java and a .NET ticket (`acceptance/portability.md`); a held package there is shown by tests only.
- **.NET:** test folders such as `Shop.UnitTests`, a solution in `src/`, and the names of failing tests, also with Microsoft.Testing.Platform, whose `--solution` form was run with .NET SDK 10.0.116 here and 11.0.101 on GitHub. The rest is shown by tests only.
- **Two project types at the root:** the set-up says which tests its command does not run. Shown by tests only.
- **Real runs:** with the limit on, `dotnet` works for the agent, and a Java test in a class marked `@DisabledInNativeImage` is no longer refused as skipped. Nor is a test with a variable named `skip` or `pending`.
- **Network limit:** the agent gets the packages the install step downloaded. Before, with the limit on, a builder could run no test of a project whose packages are kept outside the work tree (seen on real GitHub with Rust). Seen on real GitHub with Rust on 2027-01-02; Go and .NET with real separate accounts only.
- **After `/dismiss`** zforge no longer says that its own record was not scanned. Shown by a test.

## New in 2.4.1

For a private zenith-forge repository (`superpowers/specs/2027-01-02-private-repository-design.md`). Published and checked on 2027-01-02 while the repository was public.

- **A release carries its signed proof** and `zforge update` checks against it. Seen on 2027-01-02: the release run signed 2.4.1 and checked it before publishing, the signed file passed `gh attestation verify --bundle` on Windows, a copy with one more byte was refused, and the 2.4.0 program updated the pastebin trial to 2.4.1 (its pull request 196). Not seen yet: zforge itself checking a signed file, because 2.4.0 asks GitHub and there is no release after 2.4.1.
- **Install with `gh release download`,** then `npm install -g` of the file. Both commands worked in Windows PowerShell 5.1 with releases 2.4.0 and 2.4.1 on 2027-01-02.
- **The logo loads from the App's picture.** Not seen in a comment on real GitHub.
- **The weekly test run** does nothing on a commit with a green run. Not seen yet.
- **The repository was private for a short time on 2027-01-02 and is public again.** The tag rule and the immutable releases stayed, and the new logo address answered without a login. No release was made while it was private.

## New in 2.4.0

- **Your answer on a pull request reaches the agent that asked** ([daily use](daily-use.md#if-you-approve)): seen on real GitHub on 2027-01-02 for a build that was cancelled (Go ticket, `acceptance/portability.md`). The other stages are shown by tests, with the whole pipeline against stand-ins.
- **Approved tests in a merge conflict** (PR 127): ML-32 half seen on real GitHub, ML-33 and ML-34 shown by tests only (`acceptance/merge-line.md`).

- **The scan for leaked keys** ([security](security.md#keys-and-passwords)): built (PR 129), with tests against stand-ins and with the real program on Linux. Seen on real GitHub on 2027-01-01 on two tickets in the pastebin trial, with a made-up key that was found, taken out, held and allowed (`acceptance/security-scan.md`). Merged on 2027-01-01, after release 2.3.0. On Windows a local run that found a key and pushed nothing, a clean one and the hook with a real agent were seen on 2027-01-02. Typing the answer to the question before the push was not tried for real.
- **The scan for vulnerable packages** ([security](security.md#packages-with-known-problems)): built (PR 130), with tests against stand-ins and with the real OSV-Scanner 2.8.1 on Linux. Seen on real GitHub on 2027-01-01 on two tickets in the pastebin trial: a vulnerable package was found, repaired by the agent in one ticket and allowed by a person in the other (`acceptance/security-scan.md`). Only npm packages were tried there. Merged with PR 130, after release 2.3.0. Nothing was run on Windows or macOS.

## Seen on real GitHub

| Area | What was seen |
|---|---|
| Claude Code with an API key | tickets from issue to sandbox deploy and merge, including a high-risk change, a stale approval, the guard that stops before the agent and the rewind of a protected-file change (`acceptance/phase1-results.md`, `acceptance/ci-agent-trial.md`) |
| Claude Code with a licence in CI | one ticket from start to merge, with the model changed by one line on the way (`acceptance/front-door.md`, FD2); another up to the deploy approval, with one CI fix round (`acceptance/cloud-local.md`, R6) |
| Many tickets at once | 52 tickets on the licence, 49 merged; one account played three developers and an owner, so nothing about people with different rights (`acceptance/team-trial.md`) |
| Claude Code with OpenRouter | the early stages of one run only |
| Local runs | tickets from issue to merge on a member's login, on Linux and on Windows, with no AI secret in the workflow (`acceptance/phase1-results.md`, rows L1 to L7; `acceptance/cloud-local.md`) |
| Deploy approval | `label` many times; `environment` with a required reviewer once, on a public repository |
| AI review | rounds posted as one review, findings fixed and re-checked, `/decide` answers, refused edited comments, a browser screenshot, the override label, a licence round on Windows (`acceptance/ai-review.md`, 10 of 12 round 3 rows) |
| Trusted copy | a CLI changed during a run is not run; all eight rows pass (`acceptance/trusted-copy.md`) |
| Network limits | the rows on a real runner pass, except where noted below (`acceptance/network-limits.md`) |
| Your CI in the loop | checks read and counted, fix rounds, the deploy refused after a check turned red, a required check from classic protection; one from a ruleset, read with a person's token only (`acceptance/cloud-local.md`) |
| Outside services | Testcontainers, local service containers with `environments` and `needs`, a service in the project's own CI (`acceptance/cloud-local.md`) |
| Languages | Python, Go, Rust, Java and .NET set up on GitHub's runner; whole tickets from label to merge on Python, Java, .NET, Go and Rust projects (`acceptance/portability.md`) |
| A project's own `.github` | a Conventional Commits title, the project's pull request template, Dependabot leaving `zforge.yml` alone |
| Trusted format | `stack.formatCommand` formatted a change's files |
| Jira | tickets started by dispatch and reported on, with a CI agent and in a local run (`acceptance/jira.md`) |
| Status app | cards in the Claude Code tab of the desktop app (`acceptance/status-app.md`) |
| Releases | 1.3.0, 1.4.0, 2.0.0, 2.0.1, 2.1.0, 2.2.0, 2.3.0, 2.4.0 and 2.4.1 published and checked, also on Windows |
| `zforge` commands | `settings set` and part of `update` on the trial repository (FU1 to FU4), `check` on Windows (FC4), `setup` on a new private repository and its first ticket, without a terminal (`acceptance/zenith-forge.md`, Z5) |
| Assistant | rows FA2 to FA6 passed with a real model and the licence, on Linux and Windows (`acceptance/assistant.md`) |
| Scheduled health job | GitHub started it once, late, and it passed |

A trial install on a copy of a real application, with branch protection and its own CI, took two tickets to merge (`acceptance/trial-install-results.md`).

## The AI reviewer's quality

The known-bug set has planted bugs in a toy app, so it is easier than real work. A model judged the findings, not a person (`acceptance/review-bench-results.md`).

- Sonnet 5.5, `balanced`: every planted bug found, no high or medium on clean cases. The set cannot tell better from good.
- Sonnet 5.6, `balanced`: 100 of 100 bug runs found. 7 of 30 clean runs had a high or medium finding (true, but rated too high).
- Haiku 5.5, `low`: found nearly as many on the hard cases, so the set shows little difference.

## Still untested, and why

| What | Why |
|---|---|
| zforge's own name and logo: the zforge line, `say.md`, `zforge identity`, `github.app` | built, seen on real GitHub on 2026-12-31 in the pastebin trial, on two tickets. Still open: a wrong key, a renamed App, an approving review by the App, the search for its token, switching it off, a second repository (`acceptance/github-identity.md`) |
| Clearer text on GitHub (the layout the owner chose on 2026-12-25) | in 2.2.0; the description, the stage comments and the AI review were seen on one real pull request on 2026-12-27, and the owner found the look good. A second run the same day showed a stop on a ticket, a question of the AI review and the repaired table cells (that repair is in 2.3.0). The owner also looked at it in dark mode and on a phone, "looks good". Not seen: a reply, an inline comment, the email (`acceptance/github-text.md`). A status app must be built again to know the new texts |
| Whole tickets with the API key since the rename | one small ticket went from issue to merge on 2026-12-31 (2.3.0, Haiku 5.5, 0.07 USD; row Z3 in `acceptance/zenith-forge.md`). Not run since the rename: a high-risk ticket, or a larger one, with the key |
| Tokens and spend on the pull request and in the status app | built after 2.0.1; one small ticket with real agents on a Claude licence: tokens and dollars equal to what Claude Code reported, subagents included (trial run 51480328552; GitHub itself was a stand-in). Seen on a real pull request with a licence (`zforge-trial-setup` PR 3: spend per agent, 5 runs, 1.02 USD) and with an API key (`zforge-trial-key` PR 5: 5 runs, 0.07 USD). Not seen yet: these figures in the status app for a real pull request, a whole `zforge run` on a machine, a failed run |
| Copilot, every sign-in (`copilot-licence`, `copilot-org`, `openrouter-key`, `openai-compatible`) | no Copilot licence |
| `zforge setup`: a deploy secret on a plan without environments (FS4), and the token prompt with a subscription (FS3) | the questions, the API key prompt and a clean second run were seen in a Windows terminal on 2026-12-27 (`acceptance/front-door.md`). The rest: no such plan, not typed there |
| Other front door rows: FD1, FD4, FD5, FC1 to FC3, FC5, FU5 and FU6 | not run |
| With an API key: the assistant's forbidden requests and planted text (FA3, FA4), and a model change in the middle of a ticket (FD2) | passed with the licence only; not run with a key |
| Assistant on macOS, and on the oldest allowed Claude Code 2.1.248 | no such machine or run |
| Claude Code on OpenRouter past the early stages; a person removing and re-adding the label (scenario h) | OpenRouter credit; not run |
| AI review: a `/dismiss`, a second look that has a finding to check, `reviewer-changed-files`, a pending-review reply, `/decide` without write access or empty, a reopened finding, a self-restart, an approval before green, `levelByTier` with two levels, `/zforge` after a failed app start | tested offline or partly seen; no run yet |
| Known-bug set: a full pass with the licence, level `max`, second look on | costs money; not run |
| Your CI: required checks on a private repository | needs a private repository |
| Your CI: required checks from a ruleset, read with the job token | not run |
| Your CI: a `skipped` required check beside a failed job | tested offline only |
| An approval that holds until the deploy with "dismiss stale approvals" on | not run |
| Refusal of a `zforge` label from someone without write access | tested offline only |
| `/zforge` running the reviewer again after the "port in use" pause | not run |
| Jira rows a free site could still show: the health check, a scoped token with `jira.cloudId`, a company-managed project, a moved ticket, a parent in another project, text from the real editor (`acceptance/jira.md`) | not run |
| Network limits: IPv6 | the hosted runner has no IPv6 route |
| Status app: each element of the cards, the board with spend (tabs, filters, merged changes, theme switch), the AI review cards, the Jira card, Claude Desktop chat, VS Code | not tried |
| Jira: project permissions, issue security, a service account, paid rate limits | a free Jira site cannot show them |
| Features in several pull requests and the `/zforge` commands | partly seen (`acceptance/workflow-gaps.md`) |
| A whole change in a project whose agent files are links; a project whose own title check judges zforge's title | not run |
| Windows: timeouts and Ctrl-C of a local run | unit tests with fakes only |
| The merge line (`/zforge merge`, conflicts solved by the builder) | built, tested against stand-ins, partly seen on real GitHub between 2026-12-25 and 2026-12-31 (`acceptance/merge-line.md`) |
| Real cloud accounts (sandbox, deploy, promotion) | put off; not built |
| Lint and type checks on real GitHub | built and tested offline; the trial waits for the owner's yes |
| Alert tickets: Sentry itself; on real GitHub GlitchTip, a private repository, a key, "came back" and a change from such a ticket | no Sentry plan with API access; the GitHub run used a script with made-up errors |

## Known gaps and open defects

- GitHub does not start your own CI on zforge's pushes. A person pushes to the branch or closes and reopens the pull request. GitHub also lists those pushes as runs that never start.
- With "dismiss stale approvals" on, zforge's own push after a deploy dismisses the approval of a high-risk change. zforge still counts it for the same code, but a GitHub rule that requires an approval needs a new one.
- A local run posts no "spec ready" notice on a Jira ticket. CI mode does.
- On Windows, a process left behind by the app, the install or the agent can survive if it names neither the run folder nor the ready port.
- Redaction has small gaps: a command killed while writing a secret records the part already written, and two error texts are cut after only a partial scrub (`describeRun` in `src/cli/facts.ts`, the GitHub client).
- With network limits on, the limited account can still read the workflow's step scripts by name (AN4, `acceptance/network-limits.md:61`).
- The generated workflow is large. GitHub refuses a workflow over 500 KB, and the renderer refuses to produce one.

## What is tested offline

How to run: `npm test` (or `npx vitest run`), `npx tsc --noEmit` (or `npm run typecheck`), `npm run bundle`. Run `npm test` for the current file and test counts; this page deliberately records none.

- `test/workflow-exec-pipeline-*.test.ts` run the whole pipeline as separate jobs, each from a fresh clone, with the real bundled CLI and stand-ins for `gh` and `claude`.
- `test/workflow-exec-scripts-*.test.ts` and `test/workflow-exec-ai-review.test.ts` run the generated shell scripts, including the guard, the rewind and tampering cases.
- `test/conformance.test.ts` holds every agent to the same install output, permissions and workflow security, with one protected-path list.
- `test/acceptance-runbook.test.ts` fails when an `UNVERIFIED` assumption in the source has no runbook row.
- The rest covers config, risk, gates, evidence, deploy, the commands and the installer.

Offline tests prove the code behaves as designed against stand-ins. They do not prove anything about the real command line tools or GitHub.

## What is NOT verified (every UNVERIFIED family)

Each id appears in the source as `UNVERIFIED(<id>)` and has a step in the runbook named here.

| Family | Ids | Runbook step |
|---|---|---|
| Claude Code npm package name and pinned version | `cc-npm-pkg` | phase1 0.ii |
| `gh api --paginate --slurp` returns GraphQL pages as an array | `cc-graphql-slurp` | phase1 mapping table, `acceptance/ai-review.md` |
| The reviewer's shell-operator deny rules match as intended | `cc-operator-deny` | phase1 mapping table, `acceptance/ai-review.md` |
| WebSockets are not covered by the browser route guard | `cc-pw-websocket` | phase1 mapping table, `acceptance/ai-review.md` |
| `total_cost_usd` on a successful run | `cc-cost-field` | phase1 0.i |
| Claude Code on an OpenRouter key | `cc-openrouter` | phase1 0.xvii |
| Environment protection rules: response shape, readable with the job token | `cc-env-rules` | phase1 0.xix |
| The `review_dismissed` issue event carries `dismissal_commit_id` only when a push dismissed the review | `cc-review-dismissed` | `acceptance/merge-line.md` MC-5 |
| Claude Code writes the advisor's answer in the run output and the transcript as zforge reads it; an answer it does not recognise does not count | `cc-advisor-blocks` | phase1 0.v |
| Also in Phase 1: the `advisor` tool in `dontAsk` mode; the install warning for unpinned actions | (research file) | phase1 0.v, 0.vii |
| REST review `commit_id` and fetching a review commit by SHA | (`workflow.md`, "Verified code") | phase1 0.xvi |
| Which plans offer required reviewers on a private repository (seen once: HTTP 422 on a non-Enterprise account); assumed none on GitHub Free, Pro or Team | `cc-env-plans` | phase1 0.xx |
| Copilot: everything the research marks unverified | `cp-legend` | phase1b 0.1 to 0.24 |
| Shell prefix matching; comma-joined `--allow-tool` form | `cp-shell-match`, `cp-allow-sep` | phase1b 0.9 to 0.12 |
| `copilot version` output format | `cp-version-output` | phase1b 0.3 |
| No turn or budget flag | `cp-no-budget-flag` | phase1b 0.6 |
| JSONL event schema of `--output-format json`; no USD cost | `cp-jsonl-schema` | phase1b 0.5, 0.7 |
| Hook payload and matcher support (no Copilot hooks installed) | `cp-hooks` | phase1b 0.13, 0.21 |
| Copilot on another provider's key | `cp-byok` | phase1b 0.23 |
| Copilot billed to the organisation through the job token | `cp-org-token` | phase1b 0.24 |
| Cursor CLI, hooks, everything | (none, no adapter) | not applicable, DEFERRED (owner decision) |

## Owner actions to complete acceptance

1. Before a first client: run `acceptance/phase1.md` and record it in `acceptance/phase1-results.md` (partly filled). For Copilot, run `acceptance/phase1b.md` the same way. `acceptance/phase1c.md` (OpenCode) is history and is not run.
2. In each project: the repository setting "Allow GitHub Actions to create and approve pull requests", `reviewers` in `zforge.yaml` when a high tier is configured, and `deploy.secrets`. See [set up by hand](guides/set-up-by-hand.md).
3. Where GitHub refuses required reviewers, set `deploy.approval: label` and create `zforge:deploy-approved`. See [updating](guides/updating.md).
4. Claude Code license and terms were reviewed on 2026-12-19 ([`third-party.md`](third-party.md)). Read the [sign-in guide](guides/sign-in.md) before each new install.
5. Copilot: choose and test one version, set it as `agents[0].version` (or the older `harnessVersion`) in `zforge.yaml`, and install again.
6. A project installed with OpenCode: switch `zforge.yaml` to `claude-code` or `copilot`, install again, and delete `opencode.json` and `.opencode/` in a reviewed commit.
7. Decide Cursor: stay deferred, or complete the checklist in `harness-research/cursor.md`.
8. Keep the third-party registry fresh (the 180-day rule below).

## Deviations from the spec

The design spec (`superpowers/specs/2026-12-09-adaptive-software-factory-design.md`) was built with these deliberate differences (reasons in [`decisions.md`](decisions.md)):

- Only one `agents` entry is used. There is no fallback between entries and no `approvals.secondPerson`.
- Projects get files from `zforge install` or `zforge setup`, not a Claude Code plugin.
- The minimum Claude Code version is 2.1.300. CI installs the pinned 2.1.354.
- The evidence folder is `zforge-evidence/<id>/`. It is also uploaded as an artifact.
- superpowers is referenced, not installed: skills name it "where available" and fall back to inline steps.
- No `--bare` flag for headless runs, because it would skip hooks and settings.
- Cursor is DEFERRED (owner decision): `getAdapter('cursor')` refuses with `adapter not implemented: cursor`.
- Copilot has a weaker posture than Claude Code; the workflow guard enforces its write limits.
- The deploy job deploys the pull request branch to staging or a sandbox before merge. A production flow after merge is out of scope.
- The low tier has no deploy gate by default (`gates.low: [spec]`), so a low-tier change never deploys.

## Honest limits

- Evidence files are records, not security gates: the agent can write `meta.json`, `checkpoints.json`, `deploy.json`, `cost.json` and the test results with its file tools. The security gates are the human approval labels (a non-bot with write permission), the deploy approval, the tier re-derived by trusted code each iteration, the verified-code check at deploy time and the high-tier human review. The trusted test run is a QUALITY CONTROL, not a security gate (it runs agent-written code). Checkpoints are quality controls. See [`workflow.md`](workflow.md), "Evidence records versus security gates".
- The tests get a minimal environment, but this is not a sandbox. Code under test can read the tokens of its parent processes through `/proc/<pid>/environ` and can leave a daemon running. `deploy.secrets` reach agent-written code in the deploy step.
- The agent and the trusted steps share one user and machine. The guard is a strong tripwire, not a sandbox. Ephemeral runners (GitHub-hosted, or ephemeral self-hosted) are required.
- Copilot cannot limit writes by path, so only the workflow guard protects `.git`, workflows and `.zforge`. Use it on ephemeral runners with a low-privilege token.
- `AGENTS.md` and `CLAUDE.md` at the repository root are protected. Nested or variant instruction files stay writable by the agent and are covered only by code review.
- `deploy.approval: label` is weaker than a protected environment. A forged, backdated verification record on `zforge/<id>` can make an earlier label count for new code.
- `deploy-gate` only checks that a required-reviewers rule exists, not self-review prevention or admin bypass.
- Agent code in another change's job may be able to push to `zforge/<id>` between runs.
- With `openrouter-key` or `openai-compatible`, `GH_TOKEN` can reach the third-party model provider.
- `claude-licence` and `copilot-licence` make one person's licence pay for every run.
- A third-party registry entry not reviewed again within 180 days fails `third-party check`, which blocks install and `validate-config`.
- Local runs are only as trustworthy as the member's machine. There is no sandbox, so use a container. Code the agent writes and runs can use the member's `gh` login and add approval labels as that member. A container does not stop this. Use `deploy.approval: environment`. See [local runs](guides/local-runs.md).
- Rule matching in both agents is partly unverified (table above). The workflow guard is the backstop.

## History

The order of work, with the test results of each step, is in the master plan (`superpowers/plans/2026-12-13-close-decisions-and-real-system-checks.md`) and in git. OpenCode (removed) once took one ticket to a sandbox deploy (`acceptance/phase1c-results.md`).

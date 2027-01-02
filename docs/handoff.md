<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <a href="daily-use.md">Daily use</a> · <a href="best-practices.md">Best practices</a> · <a href="how-it-works.md">How it works</a> · <a href="technical-overview.md">Technical overview</a> · <a href="security.md">Security</a> · <a href="README.md">All pages</a></p>

# Handoff: zenith-forge

This page brings a new session up to speed: what the project is, where it stands, what is pending and how to work here. It describes `main` at f9a5621e (version 2.4.1, the last published release).

Where this page and another disagree, trust the code first, then [`status.md`](status.md) and the master plan (`superpowers/plans/2026-12-13-close-decisions-and-real-system-checks.md`, called "the plan" below).

**Contents:** [Short version](#1-the-short-version) · [What we are building](#2-what-we-are-building-and-why) · [How it works](#3-how-a-change-moves-through-zforge) · [What is completed](#4-what-is-completed) · [What is proven](#5-what-is-proven-and-how) · [What is pending](#6-what-is-pending) · [Decisions](#7-decisions-already-made) · [Rules for working here](#8-rules-for-working-here) · [Repositories](#9-repositories) · [Working on the code](#10-working-on-the-code) · [Where to read more](#11-where-to-read-more) · [History](#12-history)

## 1. The short version

- **What:** a delivery pipeline that is installed into a client's GitHub repository. A person writes a ticket. An AI agent writes the spec, the plan, the code and the checks. People approve the steps that matter. The workflow tests and deploys, and a person merges or asks zforge to (`/zforge merge`, since the owner's card of 2026-12-24).
- **Where it stands:** it works on real GitHub with Claude Code, with an API key and with a licence. It has the `zforge` commands, an assistant, Jira tickets, an AI reviewer and local runs. No client uses it yet.
- **What is next:** the open rows in [`status.md`](status.md) and the list in section 6.
- **Biggest limits:** Copilot has never run against the real service (no licence). Real cloud accounts are put off. Phases 2 and 3 are not started.

## 2. What we are building, and why

The owner is an independent consultant who builds and deploys software in clients' workspaces. They want one reusable zforge, not a new setup for every client.

"Adaptive" means two things:

1. **Per client:** one file, `zforge.yaml`, fits zforge to the client's commands, agent, sign-in, reviewers, risky paths and deploy target. No forks.
2. **Over time:** zforge should improve from one client to the next, with every improvement tested before it ships. This is Phase 2 and is not built.

The main constraint: **nothing passes through the consultant's systems.** zforge runs in the client's repository and CI, with the client's credentials. A hosted central service was considered and rejected.

| Phase | Content | State |
|---|---|---|
| 1 | The pipeline on GitHub with Claude Code, one deploy adapter, evidence, installer | built, proven on trial repositories |
| 1b | Other agents: Copilot and Cursor | Copilot built but tested only against stand-ins; Cursor deferred. OpenCode was added later, then removed |
| 2 | The "lab": a fixed set of test tasks, an evaluation runner, an improvement agent, a release gate | only the test sets and runners exist; the first step, a test that compares two versions, is designed (`superpowers/specs/2027-01-02-self-improvement-design.md`) |
| 3 | More code hosts and deploy adapters, opt-in metrics, reporting across clients | not started |

## 3. How a change moves through zforge

One ticket is one branch (`zforge/<change-id>`, for example `zforge/issue-12`), one pull request and one evidence folder (`zforge-evidence/<change-id>/`).

| Step | Who | What happens |
|---|---|---|
| 1. Ticket | person | opens an issue and adds the label `zforge` |
| 2. Spec | agent | writes `spec.md`; the workflow opens the pull request |
| 3. Approve spec | person | adds `zforge:spec-approved` to the **pull request** |
| 4. Plan | agent | writes `plan.md` |
| 5. Approve plan | person | adds `zforge:plan-approved` |
| 6. Build | agent | writes code and tests; the workflow runs the tests itself |
| 7. Verify | agent | checks its work; the workflow tests again and records which code was verified |
| 8. AI review (on by default with Claude Code; `aiReview.enabled`) | reviewer agent | comments on the pull request; the builder fixes; repeats until nothing serious is open and people have answered every decision |
| 9. Review (high risk only) | named person | approves the pull request on GitHub |
| 10. Approve deploy | person | approves the GitHub environment, or adds `zforge:deploy-approved` |
| 11. Deploy | workflow | deploys the verified code to staging or a sandbox, **before** merge |
| 12. Merge | person, or zforge after `/zforge merge` | merges; `Closes #n` closes the ticket (after a merge by zforge, zforge closes a GitHub issue itself) |

**Risk tiers** (from paths and labels; the agent can raise a tier, never lower it):

| Tier | Approvals needed |
|---|---|
| low | spec; it does not deploy |
| medium (default) | spec, plan, deploy |
| high | spec, plan, a named reviewer, deploy |

With `approvals.reviewersOnly: true` in `zforge.yaml`, only the logins in `reviewers` approve a spec or a plan (steps 3 and 5). It is off by default.

**Commands** in a pull-request comment: `/zforge` (run the stage again), `/zforge revise` (redraft the spec or plan), `/zforge fix` (fix after verification), `/zforge update` (merge the default branch in), `/zforge merge` (put the finished change in the merge line), `/zforge merge off` (take it out), `/decide <id> <answer>` (answer an AI reviewer's decision; in the decision's thread, `/decide <answer>`; never a plain reply, never edited), `/dismiss <id> <reason>` (close one AI reviewer finding; a person with write access, one finding per comment). With a CI agent a `/dismiss` run only records the dismissal and ends; `/zforge` lets the change go on.

**Two ways to run the agent:**

- **CI agent:** in GitHub Actions, with a secret stored in the repository.
- **Local run:** `node .zforge/zforge.mjs run <id>` (or `run --issue 12`) on a member's computer with their own login. CI still runs the tests, records and deploys, without an AI credential. `agents: []` means there is no CI agent at all.

**The trust model, which every change must respect:** the agent is untrusted. It writes files on its own branch and nothing else. Trusted shell code (`src/ci/script.ts`) and the zforge CLI, both taken from the **default branch**, do everything on GitHub: comments, records, tests, gates, deploy. If the agent touches a protected file, the branch is rewound and the run fails. Ticket text is passed as data, never as instructions. Full text: [`workflow.md`](workflow.md).

The second look of the AI reviewer and the other review rules are trusted code too. See "AI review" in [`workflow.md`](workflow.md).

## 4. What is completed

Everything here is merged into `main`.

| Piece | What it gives | Read |
|---|---|---|
| Core pipeline | stages, gates, risk tiers, evidence, checkpoints, deploy, installer | [`workflow.md`](workflow.md) |
| `zforge` commands and releases | `setup`, `check`, `settings`, `update`, the assistant, attested release packages | [`cli.md`](cli.md) |
| Sign-in choices and deploy approval | API key, licence, OpenRouter or a compatible endpoint; approval by environment or label | [sign-in](guides/sign-in.md), [deploy](guides/deploy.md) |
| Local runs | the agent on a member's own login, on Linux and Windows | [local runs](guides/local-runs.md) |
| AI reviewer | a read-only reviewer that can run the app; findings, decisions, `/dismiss`, levels, an optional second look | [AI review](guides/ai-review.md) |
| Jira tickets | start by dispatch, report back on the ticket | [Jira](guides/jira.md) |
| Your CI in the loop, outside services, network limits | checks of your own CI, service containers, limits on where agents can connect | [your CI](guides/your-ci.md), [services](guides/services.md), [network](guides/network.md) |
| Any project by configuration | language detection, `stack.tools`, one `model` setting. Whole tickets seen on TypeScript, Python, Java, .NET, Go and Rust projects | [settings](settings.md) |
| Status app | read-only cards: the changes in flight, spend for each pull request and each agent, 14-day figures; the board with spend (2026-12-24) is not yet seen in a host | [`status-app.md`](status-app.md) |
| Merge line | finished changes land one after another, tested together; the builder solves text conflicts. Tested against stand-ins, partly seen on real GitHub on 2026-12-25 and 26 (`acceptance/merge-line.md`) | [merge line](daily-use.md#the-merge-line), design `superpowers/specs/2026-12-24-merge-line-design.md` |
| zforge's own name | the zforge line on every post; optionally your own GitHub App as author (`zforge identity`). Seen on real GitHub on 2026-12-31 in the pastebin trial, on two tickets | [guide](guides/identity.md) |
| Tokens and spend | what each agent used, on every pull request and in the status app; checked against real agents on a licence, and seen on a real pull request | [what a change used](daily-use.md#what-a-change-used) |
| Evaluation | a known-bug set for the reviewer and a test-ticket bench | [maintainers](maintainers.md) |
| Docs rewrite | new user pages, guides and picture | merged 2026-12-23, PR 57 (plan `superpowers/plans/2026-12-24-docs-and-onboarding.md`) |

## 5. What is proven, and how

Keep these levels apart: seen on real GitHub, tested offline only (against stand-ins for GitHub and the agent), and never run. Never describe the second as the first. The full lists are in [`status.md`](status.md).

Most real tickets were run before the rename. What ran since then is in `acceptance/zenith-forge.md`.

## 6. What is pending

### Waiting for the owner

1. **A Copilot licence**, needed for every Copilot test (`acceptance/phase1b.md`).
2. **The rest of `zforge setup`:** small rests of FS3 and FS4 are in `acceptance/front-door.md`. FS1 and FS5 passed on the owner's computer on 2026-12-27, FS2 on 2026-12-31.
3. **Real cloud accounts:** put off. It needs a first cloud and a monthly spending limit.
4. **Two real developers, and an API key with credit,** for round 2 of the team trial. The owner chose the full week on 2027-01-02; the preparation is under way (`superpowers/plans/2027-01-02-team-trial-round-2.md`).

### The name zenith-forge

The rename is done: this repository, every part of the product, our projects and the names of the trial and bench repositories (releases 2.0.0 to 2.4.1). Every row in `acceptance/zenith-forge.md` was run; Z1 passed in part. The two tests with an API key (Z3, Z7) passed on 2026-12-31 for under 0.10 USD on Haiku 5.5. That key is stored in `iAveshh/zforge-trial-key`; the older one in the pastebin trial belongs to an account without credit. The plan `docs/superpowers/plans/2026-12-23-zenith-forge-rename.md` also lists what is left on the owner's computer. Design: `docs/superpowers/specs/2026-12-23-zenith-forge-rename-design.md`.

### Docs

The docs were redone in zforge's own style on 2027-01-02 (plan `superpowers/plans/2027-01-02-docs-in-zforge-style.md`): a docs front page (`docs/README.md`), a [technical overview](technical-overview.md) with a detailed architecture picture, [best practices](best-practices.md), and four guides split out of `daily-use.md`. The rewrite before it was PR 57. That one carried out the docs reminder (added 2026-12-21) in the plan `superpowers/plans/2026-12-13-close-decisions-and-real-system-checks.md`.

### Still to build or fix

- A private repository (owner, 2027-01-02; design `superpowers/specs/2027-01-02-private-repository-design.md`): release 2.4.1 is built for it. This repository was private for a short time on 2027-01-02 and is public again. Before it goes private again, read [maintainers](maintainers.md#when-the-repository-is-private). Open for that case: a release made there shows whether signing works, and `zforge-bench` needs a token and a changed fetch.
- Security scans (`superpowers/specs/2026-12-31-security-scans-design.md`): part 1, leaked keys, is built (PR 129), tried on real GitHub on 2027-01-01 (`acceptance/security-scan.md`) and merged. Part 2, vulnerable packages, is built and merged with PR 130 (`superpowers/plans/2027-01-01-security-scan-packages.md`) and was tried on real GitHub on 2027-01-01 with npm packages. Both are in 2.4.0. The gap that both tries showed, a plain reply that did not reach a build run, is repaired there too (`superpowers/specs/2027-01-01-answers-reach-the-build-design.md`), shown by tests only.
- zforge's own name and logo on GitHub, in place of `github-actions[bot]`: built (`superpowers/specs/2026-12-24-github-identity-design.md`, [guide](guides/identity.md)), seen on real GitHub on 2026-12-31 in the pastebin trial, on two tickets with the App `zforge-iaveshh`. The rows that are still open are in `acceptance/github-identity.md`; the wrong key, the rename and the second repository need the owner.
- Clearer text on GitHub (design `superpowers/specs/2026-12-25-github-text-design.md`): one layout for everything zforge writes, chosen by the owner on 2026-12-25. In 2.2.0 and seen on one real pull request on 2026-12-27; the owner found the look good. Open: the other rows of `acceptance/github-text.md`. The small fault of 2.2.0 there (a doubled backslash in a table cell, GT3) is repaired in 2.3.0 and was seen right in a second real run. A status app must be built again to know the new texts.
- The learnings of the stress test (`acceptance/stress-test.md`, W1 to W130, all five waves are done). Owner, 2026-12-24: run all waves first, then decide on the repairs together; since 2026-12-25 bugs are repaired before the next release, and new features come after it. Owner, 2026-12-27: the first is cheaper small tickets (design: `superpowers/specs/2026-12-27-small-tickets-design.md`, built and tried, see the next point). The State column says which repairs were seen working on real GitHub. The last retest on the real laptop (2026-12-27 IST, main 33ac14a) showed the repairs of W90, W95 and W96 working. W109 (PR 95) did not come up there; only its tests show it. W113 (an approval counted for a text the person had not seen) is repaired in PR 100; only its tests show it. See "Stress test: learnings and repairs" in the plan.
- The short road for small tickets (W74) and the setting for the thinking effort: on `main` since PR 111, in 2.3.0 (`superpowers/specs/2026-12-27-small-tickets-design.md`, [daily use](daily-use.md#small-tickets)). The trial with six tickets on 2026-12-28 went well (`acceptance/small-tickets.md`). Agents may delete a file (W129): the owner said yes on 2026-12-28; it is merged (PR 113) and not yet seen on real GitHub. Open from the trial: the setting for the thinking effort on real GitHub. The cheaper round after an answer (W112) was seen on real GitHub on 2026-12-31.
- W128 (records of a killed run counted as verified and reviewed): repaired in 2.3.0 with the `settle` jobs ([workflow](workflow.md#after-a-job-that-did-not-end-with-success), plan `superpowers/plans/2026-12-30-settle-after-a-dead-run.md`), seen on real GitHub on 2026-12-31 after a cancelled run and after runs stopped at the time limit (`acceptance/release-2.3.0-trial.md`). Left open: a workflow that is force-cancelled (no further job runs), a settle job that fails (it says so), a run of the same change that reads the branch before the settle job has pushed, a run whose agent force-pushes a settle commit away and ends with success, and an agent that makes its job end with success without the later checks (`network.mode: off`); `deploy.json` of a successful run job and the other `Zforge-*` lines are not covered.
- Less waiting in the GitHub runs: in 2.3.0 (`superpowers/specs/2026-12-27-less-waiting-design.md`). On real runners the network limit is set up in 10 to 21 seconds, 37 to 59 with Rust or .NET. A whole ticket in `zforge-trial-pastebin` (its PR 174) went from ticket to sandbox deploy: 13 to 22 seconds per run. Still open on real GitHub: a whole run in a Rust and in a .NET project, and the reaction on a reply in a review thread.
- Changes that meet (`superpowers/specs/2026-12-27-changes-that-meet-design.md`, approved by the owner on 2026-12-27): all three pull requests are on `main` since 2026-12-30 (PRs 114, 116, 117) and are in 2.3.0. A trial with six small tickets on real GitHub ran the same day (`acceptance/merge-line.md`, ML-25 to ML-31 and CM1 to CM7). New numbers, the question about a deployed number and the comment after a merge by hand worked; the faults it found are repaired in PR 119. A small repair at a turn asked a person in three of three cases (CM5): repaired by `superpowers/specs/2026-12-30-repairs-without-asking-design.md` (plan `superpowers/plans/2026-12-30-repairs-without-asking.md`), seen on real GitHub on 2026-12-31 (ML-25, CM5).
- Repeated mistakes (questions asked again after an approval, checks before a person reads, project notes; `superpowers/specs/2026-12-27-repeated-mistakes-design.md`, approved by the owner on 2026-12-27). Part 1, approving a spec answers its questions, is in main with PR 120; parts 2 and 3, the checks and the project notes, with PR 122. All were seen on real GitHub on 2026-12-31 (`acceptance/release-2.3.0-trial.md`); the trial of spec and plan is in `acceptance/repeated-mistakes.md`. `lessons` stays parked.
- From the trial before 2.3.0 (`acceptance/release-2.3.0-trial.md`): the step that solves conflicts could change the test of an approved criterion (RT6), zforge said "Your turn" just before a held change landed by itself (RT5), and an advisor without a verdict was asked several times (RT7). All three are repaired after 2.3.0 (`superpowers/specs/2026-12-31-approved-tests-in-conflicts-design.md`), shown by tests only. Open: see it on real GitHub (ML-32 to ML-34 of `acceptance/merge-line.md`). RT7 is only an instruction to the agent.
- Lint, type and frontend checks: the owner chose the rules on 2027-01-02. Designs `superpowers/specs/2027-01-02-lint-and-type-checks-design.md` and `superpowers/specs/2027-01-02-frontend-checks-design.md`, both approved the same day. Lint and types are built, with tests, not yet tried on real GitHub (plan `superpowers/plans/2027-01-02-lint-and-type-checks.md`). Its pull request waits for the owner's yes, and so does the trial on real GitHub. The frontend part is next, in three pull requests.
- The open points T1 to T13 of the team trial (`acceptance/team-trial.md`). T1 (a clear message at the usage limit), T8 (missed questions) and T9 (a second deploy request) are in 2.2.0; T8 and T9 were seen working on real GitHub on 2026-12-24. T2 and T3 are built too (the merge line) and were seen on real GitHub in wave 3 of the stress test (`acceptance/merge-line.md`).
- A local run posts no "spec ready" notice on a Jira ticket.
- `zforge setup`: what a new user stumbled over is repaired in 2.3.0 (`acceptance/zenith-forge.md`, "What a new user stumbles over"). The owner ran it in a Windows terminal on 2026-12-27; three more faults came up and are repaired (seen in a dry run on real GitHub, the secret prompt offline only). Test repositories: `zforge-trial-key` (made-up key) and `zforge-trial-licence`, both private.
- A second user account for untrusted code would close the last gap of the trusted copy: a process that outlives its run could swap a file between the check and its use.
- zforge improves itself (`superpowers/specs/2027-01-02-self-improvement-design.md`; the owner chose the guided loop with the test first on 2027-01-02). The owner approved the design on 2027-01-02. The draft test is built (`test/bench/drafts/`, described in its README): it compares the specs and plans of two versions by counting faults. Shown with stand-ins only; no paid run yet. Open: the ticket set and the workflow in `zforge-bench`, then the paid parts and the first repair.
- Known-bug set: fix four case faults, and decide how a pull request line that names a wrong test is rated (`acceptance/review-bench-results.md`, "Next").
- When you change `src/ci/script.ts`, watch the workflow size. GitHub refuses a file over 500 KB and the renderer refuses to make one. Our tests stop at 460,000 bytes. Do not raise that limit.

### Before a first client

- Read [sign-in](guides/sign-in.md): the repository owner's own credential pays, and nothing is resold. Re-read Anthropic's page before each install.
- Have a second code owner: one person cannot merge their own zforge update or approve a change they ran themselves.
- Use ephemeral runners only, and turn on "Allow GitHub Actions to create and approve pull requests" ([set up by hand](guides/set-up-by-hand.md)).
- Confirm the `@modelcontextprotocol/ext-apps` licence before you give a client the status app ([`third-party.md`](third-party.md)).

### Parked on purpose

- **Lessons** (the agent writes one lesson per change, later agents read it). Built on the branch `lessons`, not merged. Parked because ticket text could influence later agents, and no need was shown. Look again when a client project shows the same mistake twice (item 6 of the plan).
- **The status card as a web page.** Designed, not built (owner, 2026-12-24); see "To do later: the status card as a web page" in the plan. Open: who may see it, as a Pages site is public outside Enterprise Cloud.
- **Cursor** support, a fallback to a second agent, and a required second approver.
- The builder disputing a high or medium finding of the reviewer (`decisions.md`).

### Designed, not built

- **Alert tickets: what is not seen yet** ([guide](guides/alerts.md), item 7 of the plan, [design](superpowers/specs/2027-01-02-alert-tickets-design.md)). Both parts are built and not released. A script with made-up errors was tried on real GitHub (`acceptance/alerts.md`). Sentry itself was not, nor GlitchTip, a private repository with a key, "came back" or a change from such a ticket on real GitHub.

### Later, not designed

Feature flags, and deploys after the merge behind them (item 13 of the plan, after the alerts; design: `docs/superpowers/specs/2027-01-02-feature-flags-design.md`); Phase 3; the later steps of Phase 2.

## 7. Decisions already made

Do not reopen these without a new reason. Each is recorded with its cost in `docs/decisions.md` or in the named document.

| Decision | Why |
|---|---|
| Install per client; no hosted service | client code stays with the client |
| OpenCode removed (2026-12-16) | its workflow had reached 495 KB of GitHub's 500 KB |
| People approve with labels and reviews on the pull request; bots never count | approvals must be human and checkable |
| Config and CLI always come from the default branch | the change under review cannot change its own judge |
| zforge deploys the branch before merge, to staging or a sandbox only | Phase 1 has no production release flow |
| zforge never rebases; it merges the default branch in | it never rewrites people's commits |
| No stacked pull requests; a feature is a parent issue with sub-issues | one ticket is one pull request |
| One queue per change (2026-12-19) | two runs undid each other |
| Evidence scrubber may hide too much (T11, won't fix) | narrowing it let real credentials through |
| Lessons parked (2026-12-19) | security risk, no proven need |
| zforge merges after a person comments `/zforge merge` (owner, 2026-12-24, by a card; before: a person merges) | finished changes conflicted and broke together in the team trial |
| AI reviewer on by default where the harness can run it (owner, 2026-12-19) | the owner wants every change reviewed; Copilot cannot run it, so it stays off there |

## 8. Rules for working here

From the owner. They still apply.

**Ask first**
- Merging into or pushing zforge's `main`, every time.
- Any fix that gives the agent more rights.
- Adding an approval label or review in the owner's name.

**Allowed without asking**
- Pushes, merges, labels, issues and pull requests on the **trial** repository. Restore its protection afterwards if you change it.

**Secrets and money**
- The owner stores secrets with `gh secret set`. No key goes into a chat, a file or a command line.
- Every paid pass has an explicit ceiling (`REVIEW_BENCH_CEILING_USD` for the known-bug set).
- Say the expected cost before a run.
- Sonnet 5.6 builds. Opus 5.6 plans, tests and reviews. The reviewer is never the builder.
- Test both ways of paying end to end: the API key in CI and the licence in a local run.

**Honesty of results**
- Record a result only if you saw it. An empty cell stays empty. "Not testable" needs a reason and is never a pass.

**Way of working**
- Design, then plan, then build, with a review of each by an agent other than the builder.
- Update the plan and `docs/status.md` whenever work lands.
- Write to the owner in short, simple English.

## 9. Repositories

| Repository | Visibility | What it is for |
|---|---|---|
| `iAveshh/zenith-forge` | public | zforge; default branch `main` |
| `iAveshh/zforge-trial-pastebin` | public | the trial: a copy of a real app with branch protection and its own CI; default branch `goshujin` |
| `iAveshh/zforge-trial-python` | private | a whole ticket on a Python project |
| `iAveshh/zforge-trial-java`, `-dotnet`, `-go`, `-rust` | public | six whole tickets on copies of open source apps, 2027-01-02 (`acceptance/portability.md`) |
| `iAveshh/zforge-bench` | private | the test-ticket set |
| `iAveshh/zforge-trial-setup` | private | a project set up from nothing with `zforge setup` |
| `iAveshh/factory-acceptance-env` | public | tests of the GitHub environment approval |
| `iAveshh/factory-acceptance` | private | early acceptance runs |
| `iAveshh/factory-acceptance-opencode` | private | history only |

The three acceptance repositories keep their old names. Do not create a repository under zforge's old name: that would end GitHub's redirect from the old address.

A cloud session starts from GitHub. It does not have the owner's local branches, work logs, logins or the status app's desktop setup, and may not reach every repository. Local runs and the status app need a person's own computer.

## 10. Working on the code

The commands, the layout and the release steps are in [`maintainers.md`](maintainers.md). Also useful:

- Read `src/ci/script.ts` for the reasons behind the shell code. Its comments are left out of the generated workflow.
- Run the tests as a normal user. As root, some file-lock tests fail because root ignores the locks.
- To split the test run: `npx vitest run --exclude 'test/workflow-exec-pipeline-*.test.ts'`, then `npx vitest run test/workflow-exec-pipeline-`.
- `test/workflow.test.ts` holds sha256 hashes of the rendered workflow. A change to `src/ci/script.ts`, `src/ci/workflow.ts` or an agent adapter changes them. Check that the difference is only what you meant, then update them.
- Changing the agent's allow or deny rules also changes pinned command lines in `test/__snapshots__/`.
- A config without `aiReview.enabled` gets the AI reviewer on with Claude Code. A test about behaviour without the reviewer sets `aiReview: { enabled: false }`.
- A client repository holds its own copy of zforge. After a change, install again there to see it.
- Wide test runs at the same time on one machine can make time-based tests fail.

## 11. Where to read more

Read in this order:

1. This page.
2. [`status.md`](status.md): what is proven, untested and why.
3. The plan: `superpowers/plans/2026-12-13-close-decisions-and-real-system-checks.md`.
4. [`technical-overview.md`](technical-overview.md): features, parts and trust model in short.
5. [`workflow.md`](workflow.md): the workflow and trust model. Read it before you touch `src/ci/`.
6. [`decisions.md`](decisions.md): decisions and their costs.

Also: [`cli.md`](cli.md) (every command), `superpowers/specs/` (designs), `acceptance/` (real results).

### A first message for the new session

> Read `docs/handoff.md`, then `docs/status.md` and the plan it names. Tell me in short what is done and what waits for me. Do not change, merge or push anything yet.

## 12. History

- 2026-12-09 to 19: the core pipeline, local runs, the status app, the documentation standard, the AI reviewer and the workflow gaps. The first trials on real GitHub.
- 2026-12-20 to 21: Jira tickets, AI reviewer hardening, the known-bug set, network limits, outside services and your CI in the loop.
- 2026-12-22 to 23: the `zforge` commands and releases 1.3.0 and 1.4.0, any project by configuration, the trusted copy.
- 2026-12-23: renamed to zenith-forge, version 2.0.0.
- 2026-12-24: version 2.0.1, deploys work again with the network limit on; version 2.1.0, spend for each pull request and `approvals.reviewersOnly`.
- 2026-12-25 to 26: waves 1 to 3 of the stress test, and the repairs of the serious bugs they and an independent review found.
- 2026-12-26: wave 4 of the stress test (unclear tickets, planted bugs, faults on purpose), the first with Sonnet 5.6 as builder and Opus 5.6 as reviewer.
- 2026-12-26 to 27: wave 5 of the stress test (a second real account, a real laptop, an update of zforge under open changes), and the first repairs of the serious bugs it found (W95 in PR 93, W96 and W109 in PR 95), with one last retest on the laptop.
- 2026-12-27: version 2.2.0 published (merge line, proof in the AI review, zforge's own name, repairs), after one real ticket on it in the pastebin trial.
- 2026-12-28 to 30: small tickets, less waiting, changes that meet, repeated mistakes, `settle` after a killed run.
- 2026-12-31: the trial before 2.3.0 with four tickets, its repairs, two of them seen on a fifth ticket, and version 2.3.0 published. The same day, zforge posted under its own name and logo in the pastebin trial.
- 2027-01-01 to 02: the scans for leaked keys and vulnerable packages, a person's answer reaches the build, and version 2.4.0 published.
- 2027-01-02: version 2.4.1 published, so that zforge can be released from a private repository.

Pull requests and test results for each step are in git, the plan and the files under `superpowers/`.

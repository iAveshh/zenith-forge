# Open decisions and real-system checks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Nothing waits on an open decision, the factory is backed up, and every harness, sign-in and path the owner can reach has been run for real and recorded, or is written down as not testable.

**Architecture:** Housekeeping first, then real runs from cheapest to dearest: checks that need no model, Claude Code with the key already set up, Claude licence, environment approval, OpenCode, Copilot. The three runbooks (`acceptance/phase1.md`, `phase1b.md`, `phase1c.md`) hold the exact commands; this plan fixes the order, the gates and what happens on a mismatch.

**Tech Stack:** TypeScript, vitest, `gh` (`~/.local/bin/gh`), GitHub Actions. `export PATH=$HOME/.local/node/bin:$PATH` before npm.

**Spec:** `docs/superpowers/specs/2026-12-10-any-provider-any-harness-design.md` (also binding: `2026-12-09-adaptive-software-factory-design.md`).

## Reminder: bring the factory docs up to date once everything works (added 2026-12-21)

The owner asked for this on 2026-12-21. Do it only when all of the following hold, and not before, so the docs are rewritten once from what was seen:

- every open real-GitHub row is run or written down as not testable (handoff "Not yet seen on real GitHub", `docs/status.md` "Still untested, and why", the rows in `acceptance/*.md`);
- both paths are proven end to end: the Claude licence (local run and `CLAUDE_CODE_OAUTH_TOKEN`) and the API key (`ANTHROPIC_API_KEY`);
- billing (API key or licence for factory runs) and the secrets each repository needs are settled with the owner;
- the open pull requests on the factory repository are merged or closed;
- the rename to zenith-forge is done (next section, steps 1 to 7), so the docs are written once, with the new name.

**State (2026-12-24):** the owner approved doing the docs update now, with a new page structure and picture. It is planned in `docs/superpowers/plans/2026-12-24-docs-and-onboarding.md` and done on that plan's branch. Not all conditions above held: real-GitHub rows are still open, and `docs/status.md` lists them. Merging needs the owner's yes.

Steps:

- [x] **Step 1:** Read the code on `main` and the results files in `acceptance/` first; where a doc and the code disagree, the code wins.
- [x] **Step 2:** Update each of these to match what was built and seen: `README.md`, `docs/onboarding.md` (including "On Windows" with the steps from the licence run of 2026-12-21), `docs/status.md`, `docs/handoff.md`, `docs/cli.md`, `docs/workflow.md`, the config reference (the `factory.yaml` sections in `docs/onboarding.md`), the cloud and outside-services docs (`docs/onboarding.md` "Outside services" and "Local services", the cloud designs under `docs/superpowers/specs/`), and the AI reviewer docs (`docs/onboarding.md` "AI review", `acceptance/ai-review.md`, `acceptance/review-bench-results.md`).
  Note (2026-12-24): the user pages and maintainer pages were done; the cloud designs and the files under `acceptance/` were not rewritten.
- [x] **Step 3:** Remove or mark as done every "not yet seen", "not built" or "behind" note that is no longer true, and keep a short list of what is still untested and why.
- [x] **Step 4:** (PR 57, merged 2026-12-23) Have a different agent review the docs against the code, then open one docs pull request; the owner merges.

## To do later: a new repository and the name zenith-forge (owner, 2026-12-22)

The owner asked for this on 2026-12-22: once the other work is closed, create a new factory repository, rename the factory to **zenith-forge**, and rename every bot and tag to match. Nothing is created or renamed before that.

**State (2026-12-23):** the owner chose to plan it now. Design: `docs/superpowers/specs/2026-12-23-zenith-forge-rename-design.md`; plan: `docs/superpowers/plans/2026-12-23-zenith-forge-rename.md`. The owner answered the questions the same day (rename the present repository, no new one; rename the three trial and bench repositories in use; first version 2.0.0; no support for the old names) and approved the start. The code and the repository are renamed and release 2.0.0 is published (tasks 1 to 5 of the plan); our own projects are being moved (tasks 6 and 7, rows in `acceptance/zenith-forge.md`). Where they and this section differ, they are newer: the names were read again at 9cb54ed, versions 1.3.0 and 1.4.0 are published from the present repository, the move of installed projects is a one-time script instead of a bridge release, and the six questions below became four (visibility is part of the first; "tag" is read as in the design, section 3).

**State (2026-12-24):** done. Our projects are moved and the trial and bench repositories are renamed. Open: rows Z3 and Z7 of `acceptance/zenith-forge.md`, which need API credit.

**To do later (owner, 2026-12-24):** the two tests that need an API key, once the account has credit. About 2 to 3 USD together, an estimate.

- [ ] One ticket from label to merge with `ANTHROPIC_API_KEY` (row Z3).
- [ ] One talk with the assistant with the API key (row Z7).

**When it starts:** the other open work in this plan and the handoff is closed, no factory pull request is open, and no change is running on an installed repository. These do not hold it up: the docs update (it comes after), the "before a first client" list, Phases 2 and 3, and items the owner put off (real cloud accounts) or parked. That is our reading; confirm it at the start.

**Order with the docs update:** rename first, then the reminder above, so the docs are rewritten once, with the new name. Do both before a first client installs the factory: today only our own trial repositories have it, so the names can change without supporting the old ones.

**Release 1.1.0 does not wait for this.** It and `factory update` (front door batch 3) use the current repository and name. The rename is a later release with its own "Needs your attention" section.

### What carries the old name (read from the code on 2026-12-22, `main` at 3311cc8)

**Naming rule (owner, 2026-12-22):** the factory is called **zenith-forge**, and every part of it is called **`zforge`**. The repository and the package carry the factory's name; the command, labels, comments, branches, files, skills, bots and variables say `zforge`. Plain `forge` was considered and dropped, for better alignment (owner) and because of a clash we found: Atlassian's own command line tool is called `forge` and reads variables such as `FORGE_API_TOKEN`, and a client with Jira may have it.

The table applies that rule. Take the list again from the code when the work starts.

| What | Today | Proposed |
|---|---|---|
| Repository | `iAveshh/adaptive-software-factory` | `iAveshh/zenith-forge` |
| Package, release file | `adaptive-software-factory`, `factory-<version>.tgz` | `zenith-forge`, `zenith-forge-<version>.tgz` |
| Command | `factory` | `zforge` |
| Release address in the code | `src/member/check.ts`; with batch 3 also the repository and signing workflow in `src/member/release.ts` | the new repository |
| Labels | `factory`, `factory:local`, `factory:spec-approved`, `factory:plan-approved`, `factory:deploy-approved`, `factory:ai-review-override` | `zforge`, `zforge:*` |
| Comment commands | `/factory`, `/factory fix`, `/factory revise`, `/factory update` (`/decide` and `/dismiss` have no name in them) | `/zforge ...` |
| Branches | `factory/<id>`; with batch 3 also `factory-settings/*` | `zforge/<id>`, `zforge-settings/*` |
| Bot that commits | `factory-bot` and its e-mail `factory-bot@users.noreply.github.com` | `zforge-bot`, with an address that is not another person's GitHub login |
| Hidden comment markers | `<!-- factory:... -->` | `<!-- zforge:... -->` |
| Commit trailers | `Factory-Verified-Code`, `Factory-Local-Run`, `Factory-Ticket-Sig`, `Factory-Command-Handled`, `Factory-Evidence-Changed`, `Factory-Ci-Fix` | `Zforge-*` |
| Installed files | `factory.yaml`, `.factory/` (with `factory.mjs`), `factory-evidence/`, `factory-packs/`, the reserved folder `factory-work/`, `.github/workflows/factory.yml`, `.github/ISSUE_TEMPLATE/factory-change.yml`, the `adaptive-factory` blocks in `CODEOWNERS`, `.prettierignore` and the agent files | `zforge.yaml`, `.zforge/` (with `zforge.mjs`), `zforge-evidence/` and so on; the blocks say `zforge` |
| Workflow | name `factory`, concurrency groups `factory/<id>` and `factory-jira/<id>` | `zforge`, `zforge/<id>`, `zforge-jira/<id>` |
| Skills | `factory-intake`, `-plan`, `-build`, `-verify`, `-review`, `-second-look`, `-checkpoint`, `-deploy` | `zforge-*` |
| Status app | `factory-status` | `zforge-status` |
| Status app tools | `factory_overview`, `factory_waiting`, `factory_change`, `factory_in_flight` | `zforge_*` |
| Texts that code matches on | commit subjects `factory: ...`, Jira notices that start with `Factory` | `zforge: ...`, `Zforge` |
| Variables | `FACTORY_*` | `ZFORGE_*` |
| Local folders | `~/.local/state/factory`; temporary folders `factory-run-*` | `~/.local/state/zforge`, `zforge-run-*` |
| Our other repositories | `factory-trial-pastebin`, `factory-trial-python`, `factory-bench`, `factory-acceptance`, `-env`, `-opencode` | `zforge-*` if renamed (question 3) |
| Jira | the name of the shared bot account, set by a person in Jira | `zforge-bot` |

`github-actions[bot]`, which posts the comments, is GitHub's own and cannot be renamed. The `reviewer` agent has no factory name. Results files, old plans and decisions keep the old name: they record what was run then.

### What breaks for a project that already has the factory

- **An update from the old name does not find the new one.** `factory update` (front door batch 3, being built) asks the old repository and accepts only a file with the old name, signed by that repository's release workflow. A new repository gets no redirect from the old one. Either the old repository gets one last release, with the old file names and signature, that moves a project to the new one, or each project is installed again by hand.
- **Two factories at once.** A re-install under the new names leaves the old workflow, folder, skills, marked blocks and the hooks in `.claude/settings.json` in place. Both workflows would then run, and the old hooks would call `.factory/factory.mjs`. The move must remove the old files in the same pull request and carry `factory.yaml`'s settings over.
- **Open changes stop being recognised.** Labels, branch names, markers, trailers and the evidence folder are how the workflow finds approvals and verified code. Finish or close every open change first.
- **A project's own code that reads our variables.** Tests with local services read names such as `FACTORY_DB_URL`. When `FACTORY_*` becomes `ZFORGE_*`, the project's tests must change in the same pull request.
- **Settings outside the files:** the repository's labels, any branch rule or script that names `factory/**`, and saved commands. The secrets (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `JIRA_*`) keep their names.
- **Workflow size.** `zforge` is one letter shorter than `factory`, so the generated workflow should not grow; measure it anyway. One test configuration is 14 bytes under the 500,000-byte limit (the shipped form is about 220 KB).

### Steps

- [x] **Step 1:** Settle the questions below with the owner; list the names again from the code (done 2026-12-23); write a design and a plan of its own (written, answered and approved 2026-12-23).
- [ ] **Step 2 (owner):** Create the new repository, and set what does not come with the code: access for the Claude app, Actions settings, branch rule on `main`, the `v*` tag rule and immutable releases, secrets, labels. Scan the history for secrets before anything is public. Not needed: the present repository was renamed.
- [x] **Step 3:** Rename in the code, tests first, with one constant for the name where the code allows it, and a test that fails when an old name comes back outside the history files.
- [x] **Step 4:** Build the move for installed projects (old files, blocks and hooks out, new ones in, settings kept) and test it on a copy of a trial repository.
- [x] **Step 5:** Full test suite with all pipeline tests, then the first release from the new repository, installed and checked from its published file.
- [ ] **Step 6:** Move the trial repositories. Run one whole ticket on real GitHub with the API key, one with the licence, and one Jira ticket. Open: the API key ticket (the others are done).
- [ ] **Step 7:** Last release or notice in the old repository, then archive it (its releases and links stay readable). Not needed: the present repository was renamed.
- [x] **Step 8:** The docs update (reminder above), with the new name.

A different agent reviews each step; the owner merges.

### Questions for the owner when the work starts (none holds anything up now)

1. **History:** does the new repository keep the commits, or start fresh? Recommended: keep them, because the decisions and results point at commits. Issues and pull requests do not move with a push; they stay in the archived old repository.
2. **New or renamed:** the owner asked for a new repository. Renaming the current one would give the same name and keep issues, pull requests, releases and link redirects; whether `factory update` would still accept its files is not tested. Is a separate repository still wanted?
3. **Other repositories:** rename the trial and bench repositories too, or only the factory's own? The old acceptance repositories are history; recommended: leave them.
4. **"Tag":** read here as the labels, the comment markers and the release files. Version tags stay `v<number>`. Do the numbers go on from 1.x or start again?
5. **Visibility:** is the new repository public, as the current one is, or private? Release downloads and who can update depend on it.
6. **Old names:** support them for a while? Recommended: no, as long as no client has the factory.

## To do later: the status card as a web page (owner, 2026-12-24)

The owner asked if the status card can run in GitHub and decided on 2026-12-24: "skip github for now, but add the webpage design in master plan.. will work on this later". So this is a design only. Nothing is built, and nothing waits for it.

**Why:** the card (`docs/status-app.md`) shows only inside a chat app, on a PC where someone built and registered it. A page needs a browser and a link.

**What it is:** the same board, with its look, drill-downs, filters, View menu and Spend view, for one repository. It is a snapshot: the header says when it was made ("as of 14:43"), not "live". It only shows and filters, as the card does.

**How it works:**

1. A workflow in the client's repository runs when a `zforge/*` pull request or its labels change, after a zforge run, on a schedule as a safety net, and by hand. Runs for the same repository replace each other, so a burst of events gives one page. The workflow and the program always come from the default branch, never from the pull request, because an agent wrote what is there. So the start is `workflow_run`, the schedule, by hand, or `pull_request_target` without a checkout of the pull request.
2. It reads GitHub with the job's own read-only token and the code the status app has now (`createStore`, `computeHealth`, `mergedChanges` in `src/status-app/`). No agent runs, so it costs no Claude usage.
3. It writes one self-contained HTML file: the view the status app bundles, plus the data as JSON. The view already gets its data through a small interface (`Bridge` in `src/status-app/view/bridge.ts`); the page brings its own, which answers from the JSON and never polls. The view was looked at in a browser with sample data (`acceptance/status-app.md`); the page's own `Bridge` is not built. The view imports `@modelcontextprotocol/ext-apps`: leave it out of the page, or confirm its licence first (`docs/status-app.md`).
4. It publishes the file with GitHub's own Pages actions. Nothing is committed to the repository. A repository has one Pages site: where the client already uses it, this page would replace it, so the workflow must refuse there, or the client picks C or D.

**To build:** a program that writes the page (`zforge` has none today), the page's `Bridge`, the "as of" wording in place of "live", the workflow, and an opt-in setting that is off by default. The running agents' latest lines and local runs stay out: they exist only on the PC that runs them.

**Rules to keep:** titles, findings and comments stay plain text, also inside the JSON (`</script>` and the like escaped), with a content security policy that allows no outside request. The job that reads has no write access; only the publish job may write to Pages (for option C: write issues). An unknown figure is never shown as 0.

**The open question: who can see it.** GitHub can limit a Pages site to people with read access to the repository only for an organization on GitHub Enterprise Cloud, for a private or internal repository it owns ([GitHub's page](https://docs.github.com/en/enterprise-cloud@latest/pages/getting-started-with-github-pages/about-privately-published-github-pages-sites), read 2026-12-24). On the owner's plan the page would be open to anyone, also for a private repository: spend, pull-request titles, people's names, findings and comments. On GitHub Free, a private repository has no Pages site at all.

| Option | Look and filters | Who sees it |
|---|---|---|
| A. Pages site, limited | all | people with read access; needs an organization on Enterprise Cloud |
| B. Pages site, open | all | anyone; fits a public repository, and could leave out spend, findings and comments |
| C. Pinned issue that the workflow rewrites | tables and links only, no filters | people who can read the repository |
| D. The HTML file as a workflow artifact | all, after a download | signed-in people who can read the repository, until the artifact expires (90 days unless set otherwise) |

Recommended when the work starts: B for public repositories with spend, findings and comments left out unless the client turns them on, A for clients who have Enterprise Cloud, and C where the page must stay private without it.

**Questions for the owner when the work starts:** who the page is for (the team, a manager, a client), which of the options, what happens where the repository already has a Pages site, and whether one page should show several repositories (the card shows one).

## Security scans (owner, 2026-12-31: "Inside zforge, on every change")

Wiz was looked at and dropped because of its price. Design: `../specs/2026-12-31-security-scans-design.md`.

- [x] The owner approved the design on 2026-12-31, with one addition: the numbers of the scan are always visible on the pull request, also when nothing is found.
- [x] Pull request 1: leaked keys (Betterleaks), with the table of numbers on the pull request. Built (PR 129) and tried on real GitHub on 2027-01-01 (`acceptance/security-scan.md`, plan `2026-12-31-security-scan-keys.md`), merged on 2027-01-01.
- [x] Pull request 2: vulnerable packages (OSV-Scanner), with their row in the table. Plan: `2027-01-01-security-scan-packages.md`. Built (PR 130) and tried on real GitHub on 2027-01-01 (`acceptance/security-scan.md`), merged with PR 130.
- [x] Seen on real GitHub in a trial repository.
- [x] One local run on Windows (2027-01-02, rows SW1 to SW3 of `acceptance/security-scan.md`).

## To do: a reply does not reach a build run (seen 2027-01-01)

In the trial of the key scan (zforge-trial-pastebin PR 185) the agent was stuck and told the person to "reply here, then start the build again". A plain reply is never given to a build run. Only `/zforge revise` (spec and plan) and `/zforge fix` (after verification) carry a person's words. In the trial of the package scan (its PR 191) an agent suggested `/zforge fix` before the verification, where it is refused.

- [x] A build, a verification and the AI review read what people with write access answer on the pull request, and agents name the way that works at each stage. Design: `../specs/2027-01-01-answers-reach-the-build-design.md`. In 2.4.0; shown by tests, not seen on real GitHub yet.

## Lint and type checks (started 2027-01-02)

The owner put this off on 2026-12-30 and took it up on 2027-01-02. They chose: only new problems stop a change. Design: `../specs/2027-01-02-lint-and-type-checks-design.md`, approved the same day. Being built: `2027-01-02-lint-and-type-checks.md`.

**Today (read from the code on 2026-12-30):**

- zforge has no lint or type check setting. A project can put such a check into its test or build command, and a failure then stops the change. The pastebin trial's build command runs ESLint and the type check.
- Setup does not propose ruff, mypy, ESLint or similar tools, and does not say that they are missing. The installer looks for an ESLint config only to warn that it must skip zforge's own folder.
- In a mixed repository setup writes the commands of one language. It names the others it found and asks for one command that runs everything.
- Setup accepts `true` as the test command. Every change then counts as tested, and setup and its pull request say so.

## Frontend checks (started 2027-01-02, after lint)

The owner chose browser tests that decide, page checks and an AI reviewer that clicks, in three steps. Design: `../specs/2027-01-02-frontend-checks-design.md`, approved the same day. Built after lint and types.

**Today (read from the code and the acceptance records on 2026-12-30):**

- There is no record of a project's own click-through browser tests running in zforge. zforge runs whatever the test command says.
- The AI reviewer's browser opens a page and takes a screenshot of it, at the browser's default width. It cannot click, fill in a form or sign in (team trial T13). The reviewer can also send plain requests to the app.
- zforge has no built-in check for phone width, visual changes, accessibility, page speed, or the fit between a frontend and a backend in two repositories.

## Any project by configuration alone (2026-12-22)

| Item | State |
|---|---|
| Language support, project detection, `stack.tools`, `factory settings` | built, reviewed twice by Opus, seen on GitHub's runner (`acceptance/portability.md`); merged, factory PR 27, 2026-12-22 |
| A real ticket on a Python project | done 2026-12-22, label to merge, 2.29 USD (`acceptance/portability.md`, P-9) |
| One `model` setting for all agents; stop before spending when a model needs a newer Claude Code | built, reviewed by Opus, tested offline; merged, factory PR 29, 2026-12-22. With factory PR 28 a Claude Code model change in CI needs no re-install |
| Ruby | not planned yet |

## Models: Sonnet 5.6 and Haiku 5.5 (2026-12-21)

Owner decision of 2026-12-21 (`docs/decisions.md`). Merged (factory PR 22; trial PR 120): the Claude Code pin is 2.1.354, the onboarding guide names Sonnet 5.6, and the trial repository's `localModel` is `claude-sonnet-5-6`. Seen on a GitHub runner: a 3-case review-bench run (50905271348). Not yet seen: a whole factory change with Sonnet 5.6. The review bench's default model is `claude-sonnet-5-6`; past figures stay on the models they were measured on.

## A project's own `.github` folder (2026-12-21)

Owner decision of 2026-12-21: fix the install's collisions with a project's own files, then read `.github` and suggest settings; no starter files. Plan `docs/superpowers/plans/2026-12-21-github-files.md`, rules in `docs/decisions.md`. Built and reviewed; merged, factory PR 24, 2026-12-22.

- [x] Collisions: CODEOWNERS, Dependabot bumps, pinned SHAs, path-filtered checks, more protected paths.
- [x] Conventional titles and the project's pull-request template.
- [x] Suggestions and warnings from the workflows (install and `validate-config`).
- [x] Merge, then install on the trial repository (trial PR 123). Trial PR 89 closed itself: Dependabot now leaves `factory.yml` out (PR 125).
- [x] See `titleStyle: conventional` and a project template on real GitHub (trial PR 126).
- [x] Linked `CLAUDE.md`, `AGENTS.md` and `.claude/skills`: followed between protected agent files (`docs/superpowers/plans/2026-12-22-linked-agent-files.md`); 12 of the 13 sampled repositories that stopped now install.
- [ ] See a whole factory change in a repository with links.

## AI reviewer hardening (2026-12-20)

**What was reviewed.** A Fable 5.2 agent audited the AI reviewer's code and ran probes against it (`docs/superpowers/specs/2026-12-20-ai-reviewer-audit.md`); an Opus agent with web research wrote a study of how the industry reviews pull requests with AI (`docs/superpowers/specs/2026-12-20-ai-reviewer-industry-research.md`). The decisions made from them are in the design `docs/superpowers/specs/2026-12-20-ai-reviewer-hardening-design.md`; the plan is `docs/superpowers/plans/2026-12-20-ai-reviewer-hardening.md`.

**What is built on branch `claude/project-thread-hadtn7` (batch 1):**

- Findings the factory drops fail closed: a high finding `findings-dropped` is added and the round is not green.
- A carried finding is held to its record (file, title, severity), and `fixed` on a high or medium needs changed code.
- A verdict for each acceptance criterion, checked by trusted code (`criteria-unverified`, `criteria-unmet`).
- Evidence on findings, and the outcome fields `raisedRound`, `closedRound` and `closedBy`.
- The skill's precision rules (check before reporting, read around the diff, compare each criterion).
- A way out when only the reviewer's own output is at fault: the round waits for a person, whose `/factory` runs the reviewer again.
- `/dismiss`: a person with write access closes one finding with `/dismiss <id> <reason>` on the pull request. Trusted code reads it and records who, when and why on the finding; the agents cannot dismiss, forge or undo it. Design `docs/superpowers/specs/2026-12-20-ai-reviewer-dismiss-design.md`, plan `docs/superpowers/plans/2026-12-20-ai-reviewer-dismiss.md`. State: built, tested offline only, never seen on real GitHub. The trial-repository check of the "unedited comment" rule (plan Task 8, Step 9) was run on 2026-12-20 (unedited, edited and reaction seen; not checked: whether the job token can edit a person's comment). Test run 2026-12-20 on 24c9ca8 (with the newer base branch merged in), as a normal user: build and typecheck clean, main suite 2529 passed, 1 skipped. The long pipeline tests run on CI for the pull request (label `full-tests`); their result on this commit is not recorded here.
- **Round 2 (2026-12-20), three more rules.** Design `docs/superpowers/specs/2026-12-20-ai-reviewer-round2-design.md`, plan `docs/superpowers/plans/2026-12-20-ai-reviewer-round2.md`. Each is built, tested offline only, and never seen on real GitHub. No real reviewer, second look or `/dismiss` has run on GitHub or with a paid agent.
  - (A) A low the builder replied to is closed by the reply. The reviewer cannot keep it open or reopen it. A factory-computed finding is never closed by a reply. Owner: "sure middle it is."
  - (B) `aiReview.level` and `aiReview.levels.<level>.model`: the reviewer's model for each review level (`low`, `balanced`, `max`), with no change to the workflow. Owner: "there should be an option to choose the reviewer model for each review type - low effort review, medium/balanced effort review and max effort review".
  - (C) `aiReview.secondLook`, off by default: one more short run checks each new high and medium finding. A finding it does not confirm is closed and shown with the reason. Owner: "add an option in the factory settings, defaults to off".
- **Round 3 (2026-12-21).** The owner said "go ahead" on 2026-12-21 to four items. Design `docs/superpowers/specs/2026-12-21-ai-reviewer-round3-design.md`, plan `docs/superpowers/plans/2026-12-21-ai-reviewer-round3.md`. Each was built and tested offline; the rows seen on real GitHub on 2026-12-21 are listed under "Next" below.
  - (A) SC1: trusted code alone opens and closes `e2e-app-start`, `e2e-port-in-use`, `e2e-install-failed` and `reviewer-changed-files`, from the facts of the round; the reviewer's file is never a source for them. `reviewer-changed-files` is reviewer-owed (a person's `/factory` runs the reviewer again).
  - (B) Only `/decide` answers a decision (a plain reply no longer does); an edited `/decide`, `/factory revise` or `/factory fix` is refused; the factory says back, once, why a comment was not recorded. A review reply sent through a pending review counts as unedited (seen 2026-12-20).
  - (C) `aiReview.levelByTier`: the review level by risk tier (`low`, `medium`, `high` to `low`, `balanced`, `max`); a fresh install is needed when it is set or removed.
  - (D) The known-bug set: 25 small changes (20 with a seeded bug, 5 clean) and a runner that scores the reviewer, in `test/bench/review/`; tested with a fake reviewer only.

**State:** built, reviewed by Fable 5.2, tested offline only; merged as factory PR 9; at that time never run with a real reviewer. Test results: main suite 2233 passed and 1 skipped, types clean, run as a non-root user on commit a3069c4 (this branch with PR 8 merged in up to 238596a); factory CI green on that commit, main suite and all four pipeline shards (2026-12-20). No real reviewer run. After the second audit and its fixes (2026-12-20, commit 7bbcb17): main suite 2268 passed and 1 skipped, types clean, as a non-root user; the pipeline shards for that commit run in factory CI on pull request 9.

**Second audit (2026-12-20).** A second Fable 5.2 audit ([2026-12-20-ai-reviewer-audit-part2.md](../specs/2026-12-20-ai-reviewer-audit-part2.md)) covered posting, the HTTP and screenshot wrappers, the status app and local runs. Fixed on this branch: a decision's question can no longer change under its posted thread (PO1), a decision thread says how to answer (PO2 (a)), and bidi and zero-width characters are removed from posted agent text and suggestions (PO6). The ranked open list is in the design's section "Second audit (2026-12-20)".

**Waiting for the owner.** Proposals; none is approved.

| | Proposal | Cost or change |
|---|---|---|
| a | A known-bug set: about 20 small pull requests with one seeded bug each, plus 5 clean ones, to measure the reviewer's precision and recall. **Decided by the owner on 2026-12-21: built, not run (round 3, D).** | free to build; each pass is about 25 reviewer runs, an estimated 5 to 15 USD on Sonnet 5.5, run 3 times; overlaps Q1 |
| b | A verification run per round that confirms or drops each high and medium | more cost per round. **Decided by the owner on 2026-12-20: built as the second look, a factory setting that is off by default (round 2, C).** |
| c | A default reviewer model different from the builder's, and a real two-run thorough mode | cost. **Decided by the owner on 2026-12-20: the reviewer model is a setting for each review level (round 2, B). No new default model.** |
| d | A pause after N review rounds or X USD whatever the finding titles say | changes the decision "no cap on rounds" |
| e | The builder may dispute a high or medium | gives the agent a new way to close a blocking finding: more rights. Look first at the `/dismiss` counts per severity (`closedBy: 'dismissed'` in the records): they are the numbers to look at before deciding |
| f | Low findings stop blocking the gate | changes a design goal. **Decided by the owner on 2026-12-20: the middle option, a low the builder replied to is closed by the reply (round 2, A).** |
| g | A reply in a decision's thread counts as the answer only when it starts with `/decide` (PO2 (b) of the second audit) | changes the documented way to answer a decision. **Decided and built (2026-12-21, round 3, B).** |

**Next, no decision needed:** the fix diff between rounds; one automatic retry after a failed reviewer run; lock files out of the review diff; recording who overrode a review. (`reviewer-changed-files` as an id the reviewer owes was done in round 3, A. The per-stage cost split was built on 2026-12-23: tokens and spend for each agent, `docs/superpowers/specs/2026-12-23-spend-counter-design.md`.)

**Next after round 2:**

- The first real run with `secondLook` on, to set its limits (20 candidates, 600 seconds, 60 turns, 5 USD). They are guesses until then.
- 2026-12-22: the check that a changed copy of the trusted CLI is never run (factory PR 37) was tried in real runs, rows and results in `acceptance/trusted-copy.md`. Found on the way and still open: a refused `review facts` still starts the reviewer; one failed GitHub read stops a run; the browser install has no time limit of its own; failed runs do not show their cost. The second look was on, but no round had a finding for it to check. All eight rows pass (TC8, the deploy step, on 2026-12-23). The AI reviewer's hangs were found and fixed on the way (factory PR 41: 32,000 tokens for one answer).
- `levelByTier` was done in round 3 (C).
- Still open for a later round: the reviewer round that a reply-only fix still costs when other findings are open (`repliesNewer`); an effort value for each level (needs `src/harness/*`); the builder disputing a high or medium (the owner: waits for the known-bug figures). SC1, the known-bug set, `/decide`-only answers and the edited-comment rule were done in round 3.
- Owner rule from 2026-12-20 for all threads: plan with Fable 5.2, build with Sonnet, review and validate with Opus. An independent Opus review of the second look found nothing critical; its fixes are in the commit "AI review: second-look fixes after review" (the local second look gets no e2e log variable, the skill's comment clash is resolved, not-confirmed counts are shown in the approved comment and the summary, and the counts are honest when verdicts are missing). Test run 2026-12-20 on 24c9ca8 (with the newer base branch merged in), as a normal user: build and typecheck clean, main suite 2529 passed, 1 skipped. The long pipeline tests run on CI for the pull request (label `full-tests`); their result on this commit is not recorded here.

**Next after round 3:**

- **Done 2026-12-21 (both pilots; full pass with the API key):** the pilot (0.24 USD) and the full pass of 75 runs (5.74 USD) ran on GitHub Actions from factory PR 13 with `claude-sonnet-5-5` at `balanced`. Confirmed by a Claude Opus agent (109 findings: 61 bug, 48 other-real, 0 not): 20 of 20 found in every repeat (by words 14, 13, 14 of 20); 0 high and 0 medium false alarms on 15 clean runs. The set is too easy to tell levels or models apart (a ceiling), and only confirmed figures count. The judge was one model run, not a person. The licence pilot (job `pilot-licence`, `CLAUDE_CODE_OAUTH_TOKEN` only, same model, level and cases) ran too: Complete, 10 turns per run, about 0.10 USD per run by the CLI's own estimate (not billed per token); judged 2 of 2 found, no high or medium on the clean case. Not yet run: a full pass with the licence, other levels and models, second look on. Next: harder cases (multi-file, subtle, larger diffs), a pass per level and with second look on, a full pass with the licence. Figures and tables: `acceptance/review-bench-results.md`.
- A changed copy of the trusted CLI is never run (2026-12-22): built with tests, reviewed by Opus, `docs/decisions.md`; closes the gap in the second look, the baseline tests and the deploy step. Not run on real GitHub.
- Sonnet 5.6 on the known-bug set (2026-12-21): Sonnet 5.6 at `balanced` (run 50913773400, 16.76 USD): confirmed 100 of 100 bug runs; 7 of 30 clean runs have a high or medium finding (true, but rated too high), and it rates more side findings high (50 against 2 for Sonnet 5.5). Most of those follow the review skill's own rule (a pull-request line that names the wrong test is high), which Sonnet 5.5 mostly rated medium. Next: decide if that rule stays high, and fix four small case faults (`acceptance/review-bench-results.md`, "Next").
- Outside-the-diff cases of the known-bug set (2026-12-21, merged as factory PR 21, plan `2026-12-21-ai-reviewer-outside-diff-cases.md`): 10 cases (c42 to c51) added as set version 5 (51 cases, 26 hard); model and tokens kept per trial; ceilings 78 USD (`review-bench-hard`) and 155 USD (`review-bench-full`); built and tested offline, stub pass of the hard tier Complete (26 of 26); Opus proof 2026-12-21: all 8 bugs shown real (right on app + base alone, broken by the change, fixed by fix.patch, own tests pass with the bug in), both traps clean; keyword lists of 7 keys and one spec line fixed after it; paid runs: Sonnet 5.5 at `balanced` ran the version 5 pass on 2026-12-21 (run 50887856842, API key, 130 trials, 11.16 USD): confirmed 100 of 100 bug runs, no high or medium on the 30 clean runs, so it is still at the ceiling, also on the new cases; Haiku 5.5 at `low` (run 50887886022, 1.12 USD): confirmed 96 of 100 bug runs, only 2 of 20 cases differ from Sonnet, so no real difference is shown. Figures in `acceptance/review-bench-results.md`.
- Hard tier of the known-bug set (2026-12-21, plan `2026-12-21-ai-reviewer-harder-cases.md`): 16 hard cases (c26 to c41) added as set version 4, figures per tier; built and tested offline, stub pass Complete; proof by an Opus agent seen (all 12 bugs real, 4 clean traps clean). First paid pass 2026-12-21 (factory PR 17, `claude-sonnet-5-5`, `balanced`, 48 runs, 3.90 USD): confirmed 12 of 12 in every repeat, no finding on the 12 clean runs, so the hard tier is also at the ceiling for this setting; files `/mnt/project-files/ai-reviewer-bench/hard-2026-12-21-api-key-sonnet/`. Level `low` with `claude-haiku-5-5` (run 50844432106, 48 runs, 0.40 USD): confirmed 34 of 36 runs, no finding on the 12 clean runs, both misses on outside-the-diff cases; files `.../hard-2026-12-21-api-key-haiku-low/`. The low-tier warning of `validate-config` is built.
- The first real pass of the known-bug set (plan as written before the run; the API-key half is done, see the line above). A pilot of 3 cases and 1 repeat, run twice (once with `ANTHROPIC_API_KEY`, once with `CLAUDE_CODE_OAUTH_TOKEN`), then the full pass. Runs: `cases × repeats × Σ over cells (1 + s)`, with `s` = 1 for a cell with the second look, else 0. Cost: at most `runs × 1 USD`, never above `REVIEW_BENCH_CEILING_USD`, expected `runs × c` where `c` is the cost of one reviewer run. The estimate for Sonnet 5.5 is 0.2 to 0.6 USD a run, so 25 cases × 3 repeats = 75 runs is about 15 to 45 USD, never above 75. The owner lifted the 40 USD cap for these runs on 2026-12-21 (`docs/decisions.md`); the ceiling stays required. The command is in `docs/onboarding.md`, "The known-bug set".
- Round 3 on real GitHub: seen 2026-12-21 on the trial repository (PRs 93, 96), the rows in `acceptance/ai-review.md`. Seen: `/decide` as an issue comment, unknown id, edited `/decide`, no repeated notes, edited `/factory fix`, the app-does-not-start finding. Partly: `levelByTier`. Not run: `/decide` as a pending-review reply, no-write-access and empty `/decide`, `reviewer-changed-files`. Seen 2026-12-22: the local round (licence, the owner's Windows PC, trial PR 122): round 1 raised `e2e-port-in-use`, round 2 closed it by trusted code; 10 of 12 rows seen (`acceptance/ai-review.md`). Seen 2026-12-21 on trial PR 103 (issue 102, KAN-16): an edited `/factory revise` is refused once (comment 7916014650) and a fresh unedited one is accepted (7916102731); 9 of 12 rows seen: also the `/decide` thread reply and the plain-reply hint (trial PR 118, issue 117, KAN-16: a plain reply started a run and got the factory hint, comment 5007018272; the `/decide` reply 5007036831 gave round 2 with `d-raw-ip` recorded and approval after 2 rounds). Open follow-ups, not understood: round 2 still showed "DECISION NEEDED" for `d-raw-ip` and kept it open in `bodyOnly`, and `decideReadTo.review` stayed at the plain reply's id. Details: `acceptance/ai-review.md`. Two follow-ups, both answered by the code: (1) a closed factory finding is kept in `bodyOnly` of `ai-review.json` as fixed by trusted code, not in `findings` (read in the code, not seen on GitHub); (2) the low tier is reached only with `tiers.default: low` or a label rule for low; `levelByTier` with two levels in use is still unseen; follow-up: a docs note or a validate-config warning (`acceptance/ai-review.md`). The trial repository's CI agent is off again since 2026-12-21 (trial PR 100, `agents: []`).
- The builder disputing a high or medium is not built now (decided 2026-12-21, `docs/decisions.md`). Still open: what the round 3 design lists under "Not in this round" (an LLM judge over the near misses, e2e cases in the set, the tier in the record, an edited check on the other comments a redraft or fix run reads, one automatic retry after `reviewer-changed-files`, a money share above 1 USD for a max or Opus cell).

**Follow-ups decided on 2026-12-20** (an Opus agent decided them, because the owner asked for that where they left no comment): the edited-comment rule for `/decide` answers and `/factory fix` (a separate small change); proposal (g) later, with the part about `/dismiss` and `/factory` replies in a decision's thread already built; the known-bug set (proposal (a)) later, building only, running it stays the owner's decision; SC1 (a trusted life cycle for `e2e-app-start`, `e2e-port-in-use`, `e2e-install-failed` and `reviewer-changed-files`) is the next change, in the same release. (All of these were done in round 3, 2026-12-21.)

## Status on 2026-12-19

**Merged later on 2026-12-19:** factory PR 3 (client-install prep: Claude Code terms, split tests, factory CI), PR 4 (Jira batches 1 and 2, item 10) and PR 5 (proposed items Q1 to Q5 below, not approved). Each was reviewed by Fable 5.2 before merging; main suite 2081 passed and 1 skipped, CI green with the pipeline shards. Next: Jira batch 3.

The CI agent trial (`acceptance/ci-agent-trial.md`) is finished: four tickets went through every stage with the agent in GitHub Actions on Sonnet 5.5. The work was reviewed by Fable 5.2 and is merged into `main` (2026-12-19, approved by the owner).

Checks on the final code: suite 1983/1983 (three pinned command lines were updated for the new deny rules and run again on their own), pipeline file 103/103 in five parts, types clean. Seen working on GitHub: one queue per change, `pre-deploy` at verify with no deploy agent, Playwright 1.65.2. Tested offline only: the retries after a lost connection (installed, no loss happened since), the second deploy job that ends quietly, the early-failure comment, the "browser checks did not run" line, the corrected fix reply, the override note.

Found live and fixed on that branch:

| What | Fix |
|---|---|
| A connection to GitHub that hung cost a whole build | reads are tried again; an unread branch is never taken as absent |
| A push and a `/factory` comment ran at the same time and undid each other's commits | one queue per change, found by a small `gate` job |
| "Dismiss stale approvals" dropped the reviewer's approval before the deploy | CI records `pre-deploy` at verify; the old record goes before every verify |
| Browser checks failed every run on the new runner (Ubuntu 26.04), without a word on the pull request | Playwright 1.65.2; a failed browser install is a warning; an early failure is said on the pull request or ticket |
| The agent could edit or delete the factory's own last comment | both flags are denied |
| A `/factory fix` reply named the evidence commit; a second "run failed" comment followed an explained stop; the ready comment did not say that the AI review was overridden | all three corrected |

Decisions the agent took while the owner was away ("finish whatever is pending take your decisions"), each with its cost in `docs/decisions.md` or the rows below: one queue per change; `pre-deploy` at verify; Playwright 1.65.2; no separate "branch is behind" warning (item 11); lessons built but left off and unmerged (item 6); the Jira design drafted only (item 10).

Parked, all small (Fable's reviews): the "browser checks did not run" line describes the run that posts, so a local review with screenshots could get it wrongly, and a reviewer that creates that folder would hide it; the early-failure comment does not say to remove the label first, and comes once per event; a deploy approved through a GitHub environment is missing from the waits in the status app; an evidence push whose answer is lost while someone else pushes is still rewound; a failed read in the `config` step for a reason other than a missing file gives only the generic comment. With everything switched on the workflow is about 460 KB of GitHub's 500 KB: the next feature in the workflow needs room made first.

Parked by the owner (2026-12-19): lessons stay on the separate branch `lessons`, pushed to GitHub but not merged (item 6).

Left for the owner: whether to keep the stored API key and the trial repository.

Jira questions answered by the owner (2026-12-19): Jira Cloud only; only a GitHub person's dispatch starts a run for now (the Jira automation rule is a later opt-in); comments and a pull-request link, no status moves; GitHub issues still start changes; clients can be on any Jira Cloud plan, so the design adapts to the plan, and we test on a Free site. Recorded in the design, sections "Any Jira Cloud plan" and "Owner rulings". The owner approved the design the same day; its plan is `docs/superpowers/plans/2026-12-19-jira-tickets.md`.

## Status on 2026-12-17

`main` is pushed (6b0474d) with the `defects` branch merged (2026-12-16), which fixes the open defects below except T14 and T8; offline suite without the pipeline file 1501/1501, pipeline file run in groups 86/86 plus the new revocation test. Branch `trusted-format` is merged into `main` and pushed (2026-12-17): it removes OpenCode support (owner decision) and adds the trusted format step (T14); both reviewed by Fable 5.2 and approved; offline suite without the pipeline file 1426/1426, pipeline file 100/100. The format step was seen on GitHub on 2026-12-19 (trial PR 63). Branch `ai-review-design` (the AI pull-request reviewer) is merged into `main` (2026-12-17) after an independent Fable review of the branch, its fixes and the merge; offline suite 1809/1809.

### Done

| What | Result |
|---|---|
| Tasks 1 to 4 | documents committed, private backup repository, cleanup, the checks that call no model (f, h part 2, k1) |
| Task 5 (except step 5, and part of step 2) | scenarios g, i and j passed |
| Task 6 | `claude-licence` confirmed in CI (spec stage) |
| Task 7 | `environment` deploy approval held until approval, then deployed |
| Task 8, steps 1, 3 and 4 | OpenCode 2.5.1: one ticket from issue to sandbox deploy on GitHub, after fixing the defects found |
| Task 9, step 1 | Copilot recorded as not run |
| Task 10 | close-out documents, checks, push |
| Redaction | secrets split by trimming (9aa59bc) and by the shared stdout and stderr buffer (8936ee8) are fixed; the second is tested offline only. Smaller gaps are listed in `docs/status.md` |
| Claude Code k2 | rewind of a protected-file change passed on GitHub (issue 27), with an outside push standing in for the agent |
| Live board (spec `2026-12-15-live-board-design.md`) | built, reviewed and merged (b1e267c, 2026-12-16; 1469 tests pass): in-chat chips (`factory_in_flight`), full board (`factory_overview`), stage timelines, live timers, toasts, local-run progress file and agent lines that never reach the model. On the trial repository: two changes ran locally at once (issues 23 and 24) and the server showed both live; the owner watched the board card and the chips card while issues 30 and 32 went from ticket to merge ("It worked well"). Findings T20 to T22 fixed |
| AI pull-request reviewer (spec `2026-12-16-ai-reviewer-design.md`) | merged into `main` and pushed (6b0474d, 2026-12-17) after Fable reviews of the branch, its fixes and the merge; offline suite 1809/1809, pipeline file 100/100. Seen on the trial repository (PRs 36, 39, 43): one-round and three-round reviews, the empty-fix pause, a resolved thread, two `/decide` answers checked by the next round, then sandbox deploys (`acceptance/ai-review.md`). Owner approved its two extra run triggers (a review-thread reply, a `/decide` comment) |
| Workflow gaps 1 to 10 (spec `2026-12-17-workflow-gaps-design.md`, research by Fable 5.2) | merged into main 2026-12-18: ticket snapshot and stale spec approval on ticket edits, requester assignment and review requests, fuller ticket file, `/factory revise`, multi-PR features (parent, sub-issues, blockers, `feature.md`), `/factory fix` from review threads, dismiss-stale-approvals check, branch update from the default branch (`branchUpdate.auto`, `/factory update`, conflict stop), test retry and baseline, re-labelled ticket guard. Each batch reviewed by Fable, plus a fresh whole-branch review and a final fix wave; offline suite 1951/1951 and pipeline file 101/101 after the live fixes. Real-repository rows in `acceptance/workflow-gaps.md`; live rows started 2026-12-18 on the trial repository (install PR 45 merged); they found four defects, all fixed: a blocked or parent ticket was also announced as ready for a local run; a verify run could call an uncommitted fix resolved; a change whose branch had the workflow of an earlier install failed without a comment; and a local build that first merged the default branch was refused because of the baseline CI recorded meanwhile. After a fix made once the change is deployed, the comment now says that the deployed code is older. WGF-1 and most other open rows were run in the CI agent trial, 2026-12-19 (`acceptance/ci-agent-trial.md` lists the rows still not seen) |
| OpenCode removal and trusted format step (T14) | merged into `main` and pushed (948ed98, 2026-12-17); Fable-reviewed; the format step was seen on GitHub on 2026-12-19 (trial PR 63) |
| Trial install | two tickets from issue to merge on a public copy of a real app (`docs/superpowers/plans/2026-12-14-trial-install.md`) |
| Trial fixes seen on GitHub | agent runs end on their own; deploy command gets its own config folder; the pre-deploy reviewer no longer holds over files on the default branch (D12) |
| Test secrets | every stored key deleted from the four test repositories |
| Status app (MCP App, 2026-12-14) | built and merged (bfd3c9a): live cards for one repository, motion; read-only; offline-tested. The board with spend for each pull request and each agent (spec `../specs/2026-12-24-status-card-spend-design.md`) replaced the Dense board on 2026-12-24: offline-tested, not yet seen in a host. Seen in the Claude Code tab of the desktop app: the health card and a change card render, Open PR opens GitHub (`acceptance/status-app.md`) |
| Local runs (12-10 design, build step 3) | built and merged (b479c33): `node .factory/factory.mjs run <id>` on the member's own login; CI does the trusted part with no AI credential; `agents: []` plus `localHarnesses` for a team with no AI credential in GitHub |
| Local runs on real GitHub | issue 19 on the trial repository went from ticket to merge with every agent stage on the owner's login and no AI secret referenced by the workflow (correction 2026-12-15: an `ANTHROPIC_API_KEY` secret from the first install, set 2026-12-14, was still stored in the repository; the workflow has had no `secrets.` reference since c1c1d76); CI ran tests, recorded verified code and deployed with no agent. Rows L1, L2, L3 passed (`acceptance/phase1-results.md`) |
| Local-run findings T17 to T19 | fixed and merged (f10c726): the installer and docs name the `factory:local` label; `localModel` and `run --model` choose the local model (the trial repository now uses `claude-haiku-5-5`); docs say a locally run change needs another code owner |
| Local runs L4 to L6 | passed on the trial repository 2026-12-15: a protected file changed during a run is refused, a push from elsewhere during a run is refused without overwriting, a person's protected-file push stops CI without a rewind |
| Documentation standard (roadmap item 9) | built and merged (ea6e30f): fixed spec and pull-request sections checked mechanically for new changes; the factory writes the pull-request title and description (measured facts first: size with a 400-line warning, tests, closing issue, Jira id); agent text in it cannot close issues, mention people or hide the facts; a ticket form installed in client repositories; `jira.projectKey` makes the Jira id required. Used on real changes since 2026-12-15 (issues 23 and 24); the Jira part is tested offline only |

### Pending: not yet tested on a real system

Every test that calls a model now needs its key stored again first.

| What | Needed to test it |
|---|---|
| Copilot, every sign-in (Task 9, steps 2 and 3) | a Copilot licence |
| OpenCode `openai-compatible` and `openrouter-key` (Task 8, step 5; row 0.12) | no longer applies: OpenCode support removed (2026-12-16) |
| OpenCode scenarios g, h, i, j, k1, k2 (`acceptance/phase1c.md`) | no longer applies: OpenCode support removed (2026-12-16) |
| OpenCode step 0 rows 0.6, 0.7 and 0.14 | no longer applies: OpenCode support removed (2026-12-16) |
| Claude Code scenario h: a person removes and re-adds the label | the owner |
| Claude Code on `openrouter-key` past the first stages (it stopped in `build`) | OpenRouter credit |
| Claude Code step 0 rows | run on 2.1.319, 2026-12-19, and recorded in `acceptance/phase1-results.md`; nothing refuted. Open: 0.v in `dontAsk` mode, 0.vii install warning, 0.xvii (OpenRouter credit), 0.xix other rule shapes |
| Weekly `health` job (Task 5, step 5) | done: GitHub started it once on `factory-acceptance-env` (run 49411046066, Monday 2026-12-14 22:39 UTC, 17 hours after the cron time) and it passed. GitHub may start a schedule late or skip it; the other test repositories had none that day |
| The config step refusing a workflow installed for other commands (only the passing case ran on GitHub) | a scratch change on a test repository |
| Installer: default branch read from `origin`, and its `.prettierignore` block on its own | a fresh install on another repository |
| D11 fix on OpenCode (its test repository runs the factory as of a973129) | no longer applies: OpenCode support removed (2026-12-16) |
| Local runs row L7: a change labelled `factory:local` gets an empty credential in the CI agent step | done, 2026-12-19, trial issue 69 (run 50424049965, CI agent on): `ANTHROPIC_API_KEY` empty in the harness step, no agent, one local-run comment |
| Local runs on Copilot (OpenCode, with its push denial `oc-config-content`: no longer applies: OpenCode support removed (2026-12-16)) | a licence, and a local install of the Copilot CLI |
| Documentation standard with Jira configured | a trial ticket with `jira.projectKey` set (without Jira: done, issues 23 and 24 on 2026-12-15) |
| Status app: element-by-element checks of the board and chips cards (counts, tabs, filters, rows, spend, timers, agent line, toasts, recently merged, theme switch), light and dark, after scrolling away, reduced motion; Claude Desktop chat and VS Code not tried | the owner, with a change moving while a card is open; each host once |
| AI reviewer paths not yet seen: a decision answered by a thread reply, a reopened finding, a self-restart, an approval before green, the reviewer refused for another origin, the AI review status cards, `/factory` at a pause. Seen on 2026-12-19: browser screenshots (Playwright 1.65.2), the override label, a pause ended by a push (`acceptance/ai-review.md`) | a trial ticket with `aiReview` on |
| Trusted format step (T14) on GitHub, with the AI reviewer on | done, 2026-12-19, trial PR 63: a verify run made one format commit, its verification was not recorded, and verify ran again on the formatted code |
| The full test suite in one go | split: the suite (about 10 to 16 minutes) beside the pipeline file in five parts (about 26 minutes); `.superpowers/sdd/2026-12-17-workflow-gaps/split-pipeline.cjs` |
| `workflow-exec` test AI10 (out-of-time check) | failed once under full-suite load (iterations 1 instead of 0); likely the WSL2 clock stepping back (Fable, not confirmed); the test now prints the harness output on failure; if confirmed, use a budget far below zero |

### Pending: defects

| Item | State |
|---|---|
| D7: a mistyped OpenCode rule is ignored silently | no longer applies: OpenCode support removed (2026-12-16). The `opencode-selftest` command and its fix (merged 2026-12-16) were removed with it; so were the parked D7 minors (the self-test's unblanked "not a deny" text, the policies-order gap) |
| T11: the evidence scrubber blanks an ordinary sentence naming "Authorization" | won't fix (2026-12-15): narrowing the rule let real credential shapes through; over-redacting only costs a reworded sentence |
| T13: the ticket stays open after its pull request is merged | fixed by the documentation standard (`Closes #n`); seen closing issues 23, 24, 30 and 32 |
| T14: the agent cannot run a client's formatter | fixed and merged (2026-12-17, trusted format step), seen on GitHub 2026-12-19 (trial PR 63): with `stack.formatCommand` set, a trusted step formats the change's files after build and verify; the agent gets no new permission |
| T16: the factory's own pushes leave runs marked failed that ran nothing | docs corrected (2026-12-15): such pushes run no job, but GitHub lists an expired run; the Actions list still reads as broken |
| T8: the client's CI does not start on the factory's pull request | documented limit; a person closes and reopens it |
| When a run stops before a pull request exists, the reason reaches only the Actions log (seen in k2) | fixed (2026-12-16, merged): the reason goes to the ticket issue (`<!-- factory:stopped -->`); tested offline, not yet seen on GitHub |
| Status app: a stale high-tier review can show past review; one unreadable closed pull request blocks the history figures | fixed and tested offline (2026-12-16, merged): an approval counts only if no code was pushed after it, as in the factory; an unreadable closed pull request is left out and counted. Not yet seen on GitHub. The "waiting for a local run shows as agent working" defect is fixed by the live board |
| Local runs: a CI agent's own bot comment could pose as a stamp record if the change is later switched to local; includes inside `config.worktree` are not compared | fixed offline (2026-12-16, merged): a stamp record counts only when a factory commit on the branch holds its blobs; `config.worktree` and its includes (the run worktree's and the member checkout's) are compared |
| Local Claude runs pass `--setting-sources project --strict-mcp-config`, confirmed only on Claude Code 2.1.319 | fixed offline (2026-12-16, merged): `factory run` checks `claude --help` lists both flags and stops with a clear message if not |

### Pending: owner actions and leftovers

- Decide whether to keep `factory-trial-pastebin` (public). The CI agent is off again after the trial (`agents: []`, PR 70) and the workflow names no AI secret. The secret `ANTHROPIC_API_KEY` is still stored there: delete it, or keep it for another trial.
- Trial PRs 36, 39 and 43: closed on 2026-12-19 without merging (agent decision: nobody had reviewed them); their branches are kept. PR 60 was merged: the owner had approved it twice.
- Leftover branches and worktrees: removed on 2026-12-19 (`defects*`, `live-board`, `worktree-agent-*`, all merged). Kept: `ai-review-design` with its worktree `asf-ai-review` (owned by another session), `workflow-gaps` and `deployed-older` (history behind squash merges).
- AI reviewer minors parked for later (ledger `.superpowers/sdd/2026-12-16-ai-reviewer/progress.md` and Fable reviews): the reviewer's facts sentence carries agent-chosen finding ids; docs should say the e2e log is trusted against the reviewer only; a thread reply and a `/decide` within a minute can start two loops; a stale "approved" comment stays until the next round; Playwright has no integrity pin.
- Other test leftovers: PR 2 and issue 1 (`factory-acceptance-env`, public), PR 3 and issue 1 (`factory-acceptance-opencode`), 7 open issues on `factory-acceptance`.
- Before a first client: Claude Code licence and terms review (in a client's CI, and a member's licence for that client's work in local runs); a second code owner (one person cannot merge their own factory update, nor approve a change they ran locally); confirm the `@modelcontextprotocol/ext-apps` licence before shipping the status app (`docs/third-party.md`).
- Status app setup on this machine: Claude Desktop config `factory-status` points at the trial repository through `~/.local/bin/factory-status` (backup of the earlier config kept next to it).

## Next: proof of quality (from the benchmark of 2026-12-19)

Source: the research write-up "Factory gaps and best-practice benchmark" (https://claude.ai/artifact/E6J2zfCjSDYkytLqeZbt6L), read-only research against `main` at 3506d50 and 20 web sources, checked by a separate Fable 5.2 reviewer. It lists nine gaps and ten recommendations. The items below were added while the owner was away ("take your decisions whereever you can", 2026-12-19). **All were proposed: none was designed, built or approved.** On 2026-12-19 the owner asked for the must-haves to be planned and built: `docs/superpowers/plans/2026-12-20-quality-must-haves.md` (Q4 and Q2 in batch A, Q1 and Q3 in batch B). On 2026-12-20 the owner approved the batch B designs as recommended; Copilot work is later (first Claude, then other harnesses). Build state is in the table "Batch B progress (2026-12-20)" below. Each needs its own design and plan; it is not a task of this plan. Q1 to Q3 are its recommendations 1, 2, 3 and 5; Q4 and Q5 are two smaller points its reviewer found in the code. Of the other six recommendations, the scope check in the AI reviewer is built (batch A of that plan) and network limits are its batch B; the other four (outcome figures, review signals, ticket triage, testing each part of the harness) stay in the write-up until the owner picks them.

| Order | Item | Why | State |
|---|---|---|---|
| Q1 | A fixed set of test tickets with hidden checks, run when a skill, a model or a stage changes; it records pass rate, cost, turns and review rounds | no test shows whether a change to the agent's instructions made its work better or worse: the pipeline tests use a stand-in agent | design approved 2026-12-20; Batch B, plan `docs/superpowers/plans/2026-12-20-quality-batch-b.md`; offline bench runner built (Phase 2, Tasks 5 to 8), not merged, not seen on real GitHub; Tasks 9 and 10 need the private repository `factory-bench` and a low-limit key. See also `docs/superpowers/plans/2026-12-20-quality-must-haves.md`. It is the first half of Phase 2 (without the improvement agent), which the handoff places last, so the owner decides whether to bring it forward. The gates need a person's label, so the set needs its own runner or a stand-in for GitHub. Cost: about 10 to 22 USD for one pass of 10 tickets on Sonnet 5.5, going by the CI trial (1.02 to 2.21 USD a ticket); it must fit what is left of the 40 USD trial total (about 32 USD) or run on Haiku |
| Q2 | Test integrity: trusted code lists test files a change deletes or renames and skip markers it adds, in the pull request's measured facts; and `pr.md` gets one line per acceptance criterion (`AC<n>`: test, result) that `evidence verify` checks | "never weaken an assertion" is a rule in the skill text only; the trusted test run executes tests the builder wrote | built, tested offline only; not yet seen on real GitHub (`docs/superpowers/plans/2026-12-20-quality-must-haves.md`, tasks 2 and 3). No new right for the agent. Each line is the agent's own claim: code checks that the line is there, the reviewer and the approver check that it is true |
| Q3 | The client's own CI inside the loop: start it after verify, read the result, give the builder at most two fix rounds, then stop for a person | a check missing from `stack.testCommand` fails only after verify and deploy (`docs/onboarding.md`, prerequisite 5) | design approved 2026-12-20; built instead as `ci.enabled` (seen on real GitHub 2026-12-21/22), and the `clientCi` variant is removed on a branch, pending the owner's decision (`docs/superpowers/plans/2026-12-23-client-ci-one-mechanism.md`); the C1 to C14 rows are replaced by R1 to R7 in `acceptance/cloud-local.md`; Batch B, plan `docs/superpowers/plans/2026-12-20-quality-batch-b.md`; see also `docs/superpowers/plans/2026-12-20-quality-must-haves.md`; Two routes to try on the trial repository first: (a) a `workflow_dispatch` trigger in the client's CI, started from a job that holds `actions: write` (today only the separate restart job has it); (b) GitHub's documentation says a pull-request event caused by the job token creates runs that wait for a person's "Approve workflows to run", which would need no new permission. Seen on the trial repository for pushes: such a run waits for approval, then expires (`docs/workflow.md`). Not tried: approving one, route (a), and whether either run satisfies a required check. **Built 2026-12-20 on factory PR 11 as C1 (the `ci` stage, `ci.enabled`), tested offline only**: a person starts the client's CI, the factory's run polls and goes on; seen on real GitHub 2026-12-21 and 2026-12-22 (`acceptance/cloud-local.md`, rows C1-1 to C1-7; C1-1 partly, C1-6 for classic protection only). |
| Q4 | The label that starts a run is checked only for a sender that is not a bot (`src/ci/workflow.ts`); the write-permission check covers commands and approvals, not the `factory` label | a member with the triage role could start an agent run and its cost | built, tested offline only; not yet seen on real GitHub (`docs/superpowers/plans/2026-12-20-quality-must-haves.md`, task 1): the same write-permission check before the agent starts |
| Q5 | Copilot runs have no turn or cost limit (Claude Code runs have 60 turns and 10 USD); `UNVERIFIED(cp-no-budget-flag)` | a run that loops is stopped only by time (20 minutes a run, then the job timeout), not by turns or cost | known limit of the Copilot CLI as researched; look again when a licence allows a real run |

### Batch B progress (2026-12-20)

| Part | State |
|---|---|
| Network rows N1 to N11 | seen on the trial repository 2026-12-20 (`acceptance/network-limits.md`); Opus checked each against its log. N3 (IPv6) not tested: no IPv6 route on the runner. N8 fails as written; the working rule set is loopback open except 127.0.0.53 and 127.0.0.54. The account needs execute on `/home/runner` only. Node `fetch` ignores `HTTPS_PROXY` |
| N12 (real proxy), N13 (paid) | not run |
| Client CI rows C1 to C14 | not run, and replaced by R1 to R7 of `acceptance/cloud-local.md` (these were the `clientCi` rows of batch B; `clientCi` removal pending the owner's decision). The `ci` rows C1-1 to C1-7 of `acceptance/cloud-local.md` ran on 2026-12-21, C1-4 and C1-7 again on 2026-12-22: job-token runs are held then expire with no jobs and no check run, so no "Approve workflows" click was needed |
| Phase 1, Tasks 2 to 4 | built and tested offline, not merged, not seen on real GitHub: `network` section of `factory.yaml`, `factory net proxy\|selfcheck\|report`, `network.json` as a CI-owned record; nothing in the workflow uses it yet. Opus review and fixes done |
| Phase 2, Tasks 5 to 8 | built and tested offline, not merged, not seen on real GitHub: offline bench runner under `test/bench` with budget wrapper, hidden-check grading, records and compare; real-model trials run only in the CI split, stub-only locally. Opus review and fixes done |
| Tasks 9 and 10 | not built: need the owner's private repository `factory-bench` and a low-limit key |
| Phases 3 and 4 | not built: they touch `src/ci` and overlap PR 9; after PR 8 and PR 9 merge |
| Task 23 remainder | not built |
| Copilot parts | later: first build Claude, then other harnesses |
| Paid runs | planned at most 19.05 USD (all Haiku); none spent for batch B so far |

## Next: cloud integrations for any client (local level done; real cloud accounts to do later)

**To do later (owner, 2026-12-22): everything that needs a real cloud account.** The local level (E0, E1, E1b) and the client's CI (C1) are built, merged and seen on real GitHub. The owner chose to skip the real-cloud part for now and keep it in this plan. No one starts it until the owner says so.

- [ ] Owner, before E2: which cloud comes first (AWS, Azure or Google Cloud)
- [ ] Owner, before E2: a monthly spending limit for cloud tests
- [ ] E2: temporary test environments in a real cloud account, with clean-up
- [ ] E3: the other clouds, data platforms and VMs
- [ ] D1: deploys to app services, serverless and VMs, with previews
- [ ] E4: read-only snapshots for the agent, infrastructure plans as evidence
- [ ] P1 to P3: release moves from dev to QA to production

The table below has the details of each step.

The owner asked how the factory handles client apps that depend on outside services. A first draft covered Databricks Lakebase, bundles and Postgres (`docs/superpowers/specs/2026-12-20-outside-services-design.md`, factory PR 10, written by Fable 5.2 and reviewed by Opus). The owner then said those were examples: the factory must support any cloud service, managed database, data platform or VM, plug and play. The general design is `docs/superpowers/specs/2026-12-20-cloud-environments-design.md` (researched and written by Opus, reviewed by a separate Opus agent: CONCERNS, 15 findings, all applied). It replaces client-written scripts with **packs**: versioned folders with a fixed contract, a starter catalog, an OpenTofu pack for any other resource, split identities per GitHub environment, a ledger for clean-up, and a bootstrap module per cloud. The owner then stressed that the factory is nothing without cloud integrations (App Service, serverless, databases) and must sit beside the client's own CI. The design was widened the same day, with a second Opus review (CONCERNS, 12 findings, all applied): the project declares **needs** by type and the factory owner's **profile** maps them to packs per environment (as Score, Radius and Crossplane do); **deploy packs** for App Service, Functions, Container Apps, Lambda, ECS, Cloud Run, Kubernetes, Vercel and Databricks, with previews in the sandbox account; a `ci` stage that reads the client's checks from any CI that reports to GitHub; deploy modes `factory`, `delegate` and `after-merge`. Later the same day the owner asked about dev → QA → prod and accepted the recommendation (third Opus review, 11 findings applied): the factory takes a change up to dev after merge, building once and promoting the attested artifact by digest; the client's CD promotes to QA and production; an opt-in, dispatch-only `factory promote` later; production never automatic. Nothing is built.

| Step | What | State |
|---|---|---|
| C1 | Read the client's checks on the verified commit (`ci` stage), send names, conclusions and annotations back to the builder; generalises Q3 | waits for the owner; depends on decision 16 (how the client's CI is started) | merged (factory PR 11, 2026-12-21, e58f2dd; Fable plan, Sonnet build, Opus reviews); seen on real GitHub 2026-12-21 (`acceptance/cloud-local.md`); licence (local) run with services passed 2026-12-21 (PR 99, deployed); C1-4 and C1-7 run 2026-12-21 night: gaps found (local fix round without CI results, no-op fix rounds, silent deploy refusal, factory commits clearing a red check) and fixed in factory PR 25; both passed on real GitHub 2026-12-22 |
| E0 | Recipes in the onboarding guide and one Testcontainers try on the trial repository (was S1) | merged (factory PR 11, 2026-12-21, e58f2dd; Fable plan, Sonnet build, Opus reviews); seen on real GitHub 2026-12-21 (`acceptance/cloud-local.md`); licence (local) run with services passed 2026-12-21 (PR 99, deployed); C1-4 and C1-7 run 2026-12-21 night: gaps found (local fix round without CI results, no-op fix rounds, silent deploy refusal, factory commits clearing a red check) and fixed in factory PR 25; both passed on real GitHub 2026-12-22 |
| E1 | Environment manifest with local stand-ins only (service containers, LocalStack, Azurite, Google Cloud emulators); outputs as test variables (was S2) | merged (factory PR 11, 2026-12-21, e58f2dd; Fable plan, Sonnet build, Opus reviews); seen on real GitHub 2026-12-21 (`acceptance/cloud-local.md`); licence (local) run with services passed 2026-12-21 (PR 99, deployed); C1-4 and C1-7 run 2026-12-21 night: gaps found (local fix round without CI results, no-op fix rounds, silent deploy refusal, factory commits clearing a red check) and fixed in factory PR 25; both passed on real GitHub 2026-12-22 |
| E2 | AWS bootstrap, identity adapters, ledger, `sandbox` stage and clean-up jobs, pack runner and conformance suite; packs `opentofu-stack`, `neon-branch`, `script` (was S3) | **to do later** (owner, 2026-12-22): needs the first cloud and a monthly limit from the owner; its own project; hard dependency on the network-limits design (PR 8, B2). If the first cloud is not AWS, the bootstrap here changes to that cloud |
| E1b | `needs` and profiles, local level only | merged (factory PR 11, 2026-12-21, e58f2dd; Fable plan, Sonnet build, Opus reviews); seen on real GitHub 2026-12-21 (`acceptance/cloud-local.md`); licence (local) run with services passed 2026-12-21 (PR 99, deployed); C1-4 and C1-7 run 2026-12-21 night: gaps found (local fix round without CI results, no-op fix rounds, silent deploy refusal, factory commits clearing a red check) and fixed in factory PR 25; both passed on real GitHub 2026-12-22 |
| D1 | Deploy packs (first: App Service, Lambda, Cloud Run, `command`), restricted previews in the sandbox account, `delegate` deploy mode | **to do later**; after E2, plus E3's adapters for other clouds |
| E3 | Azure and Google Cloud bootstraps, more adapters and packs (Lakebase, Databricks bundle, Snowflake, BigQuery, Kubernetes namespace, VM) | **to do later**; after E2 |
| E4 | Read-only snapshots for the agent, IaC plans as evidence, policy baseline (was S4) | **to do later**; after E2 |
| P1 | Separate post-merge workflow: re-test the merged commit, untrusted post-merge build in its own environment, attestation and release record, dev deploy through packs (absorbs old E5); the pre-merge deploy becomes the preview | **to do later**; after D1 and E3 |
| P2 | Report the client's QA and production deployments on pull requests and tickets | **to do later**; after P1 |
| P3 | Optional `factory promote` (dispatch only) through QA and production behind required reviewers; rollback; hotfix path | **to do later**; after P1; client opt-in |

Open: the twenty-five owner decisions at the end of the general design (they absorb PR 10's eleven). Decision 14 makes the sandbox stage wait for the network-limits work; decision 16 is Q3's open question. Owner asked on 2026-12-20 when the build starts: first build E0, E1, E1b and C1 (no cloud account needed): approved, merged and seen on real GitHub by 2026-12-22. The rest is to do later (see the top of this section).

## Next: the front door (design approved 2026-12-21)

Four commands (`setup`, `check`, `settings`, `update`) and an assistant hide the factory's parts from the teams that use it. The owner chose this shape on 2026-12-21. Design: `docs/superpowers/specs/2026-12-21-front-door-design.md`. Batch 1 (plan `docs/superpowers/plans/2026-12-21-front-door-foundation.md`) is built (2026-12-22). The list below has the state of each batch.

- [x] Owner: approve the design (2026-12-21)
- [x] Owner, before batch 2: may this repository publish releases? Yes (2026-12-21)
- [ ] Batch 1, foundation (built and reviewed in factory PR 28, merged 2026-12-22; rows FD1 to FD5 not run): CI model read at run time, advisor model applied, a package that carries everything, an install that remembers its answers
- [x] Owner, before the first release (done 2026-12-23): a tag rule for `v*` (only the owner creates, moves or deletes) and immutable releases, in this repository's settings
- [ ] Batch 2: releases and `factory check` (plan written and reviewed: `docs/superpowers/plans/2026-12-22-front-door-check-and-releases.md`; merged, factory PR 34, 2026-12-22; first release 1.3.0 on 2026-12-23; row FC4 passed, FC1 to FC3 and FC5 not run)
- [x] Short test before batch 3: one shared reusable workflow. Answered from eight renders, not run on GitHub: no (reasons in the batch 3 plan)
- [x] Batch 3: `factory update` and `factory settings set` (plan: `docs/superpowers/plans/2026-12-22-front-door-update-and-set.md`; merged, factory PR 40, 2026-12-22; rows FU1 to FU6 not run)
- [x] Batch 4: `factory setup` (plan: `docs/superpowers/plans/2026-12-22-front-door-setup.md`; merged, factory PR 43, 2026-12-23; rows FS1 and FS5 passed on 2026-12-27, FS3 and FS4 in part, FS2 waits for API credit)
- [x] Batch 5: the assistant (plan: `docs/superpowers/plans/2026-12-23-front-door-assistant.md`; merged, factory PR 45, 2026-12-23; rows FA2 to FA5 passed with a real model and the licence on 2026-12-23; FA1 not run, the API key account has no credit; FA6, Windows, passed on 2026-12-23 with published 1.4.0 and a licence sign-in, trial pull request 159, closed unmerged; 1.4.0 released: the owner accepted on 2026-12-23, decision card "Merge, then release 1.4.0", that it is released with FA1 open and named as open)
- [x] Repair what a new user stumbles over in `zforge setup` (plan: `docs/superpowers/plans/2026-12-27-setup-for-newcomers.md`; tested offline and in a Linux terminal, 2026-12-27; run on real GitHub in a Windows terminal the same day, with three more faults found and repaired)
- [ ] Real GitHub rows with the API key and the licence, and a set-up by someone new to the factory
- [ ] Small: `factory check` on a project with a newer version names the address of that version's release without looking if it exists (seen 2026-12-23 with a test build of 1.4.0: the address gave 404)

It starts after the portability work and the `.github` install fixes are merged.

## Next: ideas adopted from a software-factory one-pager

Source: https://www.ai-native-founder.com/one-pager (read 2026-12-14). Its step-by-step subpage is behind a signup and was not read. Items 1 to 5 and 8 are done, 6 is parked, 7 is designed and not built. Each gets its own design and plan; it is not a task of this plan.

Order proposed after a review on 2026-12-14; the owner had items 1 to 4 done in it. Items 1 to 4 are not from the one-pager; they matter more for a first client install.

| Order | Item | State |
|---|---|---|
| 1 | D12: tell the `pre-deploy` reviewer which files the change touches | fixed; seen working on GitHub in the trial, 2026-12-14 |
| 2 | Redaction: a command's stdout and stderr share one buffer and can split a secret | fixed and tested offline 2026-12-14; test and deploy logs now show stderr after stdout, not interleaved |
| 3 | Claude Code k2: rewind after a misbehaving agent, on real GitHub | passed 2026-12-14 (issue 27), with an outside push standing in for the agent |
| 4 | Trial install on a realistic repository (branch protection, existing CI, required checks) | done: two tickets merged 2026-12-14 (`acceptance/trial-install-results.md`, findings T1 to T16); T11 won't fix, T13 fixed, T16 docs corrected, T14 fixed and seen on GitHub |
| 5 | Report across changes: lead time, waiting at each approval, retries, cost | done (2026-12-19): the median wait at each approval and the extra agent runs are in the overview text and on the board |
| 6 | Lessons: one per change, approved by merging (`docs/superpowers/specs/2026-12-14-lessons-design.md`) | **parked** (owner, 2026-12-19): built, but kept on the separate branch `lessons` (23ba68e, also on GitHub), not merged. Off by default there (`lessons: false`); reviewed by Fable, its findings fixed. Why parked: it is a lasting way from ticket text into later agents, guarded only by the person who merges; the trial showed no repeated mistake it would have prevented; only its own tests were run; with it on, the workflow was about 850 bytes under our 460,000 byte limit. Look again when a client project shows the same mistake twice. Before merging: bring it up to date with `main`, new render hashes, the full test round |
| 7 | A production alert opens an issue; a person adds the `zforge` label | approved 2027-01-02; parts 1 (Sentry and GlitchTip) and 2 (`command`) merged, not released; part 1 seen with a real GlitchTip, part 2 tried on real GitHub with made-up errors (`acceptance/alerts.md`); not seen with Sentry (plan `2027-01-02-alert-tickets.md`): `docs/superpowers/specs/2027-01-02-alert-tickets-design.md` (owner, 2027-01-02: "Alerts first, zforge fetches them"; item 13 follows) |
| 8 | Screenshots as proof for web interface changes | done through the AI reviewer (`aiReview.e2e.use: [browser]`): trial PR 68 has the screenshot in its evidence (2026-12-19) |
| 9 | Documentation standard for spec, ticket and pull request: one core per document (repository-type items as guidance, no extra headings); the Jira ticket id required when Jira is configured; a GitHub ticket form installed in client repositories; templates plus a check that refuses a stage with a missing section (owner decisions 2026-12-15) | built and merged (ea6e30f); used on real changes without Jira (trial issues 23 and 24, 2026-12-15); spec title fix T20 on branch live-board; Jira path not yet used |
| 10 | Jira integration: tickets that live in Jira (not GitHub issues) start and track a factory change, with the same ticket fields as the GitHub form | design approved by the owner 2026-12-19 (`docs/superpowers/specs/2026-12-19-jira-tickets-design.md`; Cloud only, person's dispatch first, comments only, GitHub issues still work, any plan, test on Free); plan `docs/superpowers/plans/2026-12-19-jira-tickets.md` (14 tasks, three batches). Batches 1 and 2 merged (factory PR 4, 2026-12-19). Batch 3 (parents and blockers, status app button, `JIRA_EMAIL` secret option, one shared Jira identity per repository, runbook `acceptance/jira.md`) on factory PR 7, reviewed by Fable 5.2, CI green. Real-site run (2026-12-20, trial PR 71 merged): the no-agent rows passed (unmarked ticket, missing headings once, blocked then unblocked, parent with open child, `parent =` search, another project's key). Found: Jira answers 404 when the e-mail is not the token's account. Agent rows (2026-12-20, CI agent with the API key, Sonnet 5.5): KAN-6 from dispatch to merge with every Jira notice and the PR link, a ticket edited after the spec, and a two-part feature (KAN-7: KAN-8 then KAN-9 with "Part of" and "Siblings") all passed; factory PR 7 merged. Licence run (2026-12-21, owner's Windows machine, subscription login, KAN-12, trial PR 88 merged) passed with gaps: no spec-ready Jira notice after a local draft-spec, Windows set-up steps (onboarding "On Windows"), set-up findings that stayed open (older install; fixed on main by SC1). Open: the status app row and the Free-only rows |
| 11 | Trunk-based practices: warn when a `factory/<id>` branch is more than a day or two behind the default branch | closed (agent decision, 2026-12-19): the pull request already shows `Base:` with the commits behind, and the factory merges the default branch before it plans, builds or verifies |
| 12 | Trunk-based practices: enforce the pull-request size flag from the documentation standard (item 9) | warning shown in every factory pull request (ea6e30f); not a hard block |
| 13 | Trunk-based option: post-merge deploys behind feature flags, for clients who want full trunk-based delivery (Phase 1 deploys the pull-request branch before merge) | after item 7. Direction chosen with item 7 (2027-01-02): zforge's rules with any flag tool, no flag service of its own. First step needs no cloud: flags in code that start off, a list with an owner and a date, a clean-up ticket. Deploys after the merge need P1. Full design: `../specs/2027-01-02-feature-flags-design.md`, approved 2027-01-02; its checks use the repair round of the lint and type checks, so those are built first |

D7 (a mistyped OpenCode rule is ignored silently): no longer applies: OpenCode support removed (2026-12-16).

Not adopted: shared sessions from Slack or the web (needs a hosted service, which the 2026-12-09 design rules out). Already there: one agent per task, named people at the gates, automated checks.

## Next: the merge line (owner, 2026-12-24)

Team trial points T2 and T3. The owner chose that zforge merges after a person comments `/zforge merge`. Design: `docs/superpowers/specs/2026-12-24-merge-line-design.md`; plan: `docs/superpowers/plans/2026-12-24-merge-line.md`.

- [x] Built: the line, the turns, conflicts solved by the builder, docs. Tested against stand-ins; partly seen on real GitHub (`acceptance/merge-line.md`).
- [x] Merge into `main` (PR 73). Released in 2.2.0.
- [ ] Run `acceptance/merge-line.md` on real GitHub, with the four points to confirm there.

## Next: zforge's own name and logo on GitHub (owner, 2026-12-24)

Design: `docs/superpowers/specs/2026-12-24-github-identity-design.md`; plan: `docs/superpowers/plans/2026-12-24-github-identity.md`.

- [x] Built: the zforge line, the agent's `say.md`, the App's voice and commit author, `zforge identity`, `zforge check`, docs. Tested against stand-ins. The zforge line and the agent summary (`say.md`) were seen on real GitHub on 2026-12-27.
- [x] Merge into `main`. Released in 2.2.0.
- [x] The owner ran `zforge identity` in the pastebin trial on 2026-12-31; two tickets there show the App `zforge-iaveshh` with its logo (rows ID1 to ID6 of `acceptance/github-identity.md`, ID7 in part).
- [ ] The rows still open: ID8 to ID14. The wrong key, the rename and the second repository need the owner.

## Global Constraints

- Test repositories are private and throwaway unless a task says otherwise. Test runs use `claude-haiku-5-5` (or the Haiku id of the provider); say the expected spend before starting a run.
- The owner stores secrets (`gh secret set`, typed by the owner); no key is pasted into chat, a file or a command line. A temporary secret is deleted when its task ends.
- Outward-facing actions (push, merge, close, new repository, new ticket) are confirmed with the owner when reached. Approval labels are added by the owner, or by the agent only when the owner says so for that label.
- A result is recorded only if observed. An empty cell stays empty; "not testable" is written with its reason, never as a pass.
- **On a mismatch** (the real behaviour differs from the runbook's expectation): file it under "Defects found", write a failing test, fix, run the covering tests, repeat the row. A fix that widens what the agent may do is a decision for the owner.
- `UNVERIFIED(<id>)` is removed only when its row passed, together with its runbook row and `docs/status.md` entry (`test/acceptance-runbook.test.ts` enforces the match).

## What the owner must provide

| Task | Needed | Without it |
|---|---|---|
| 1, 2, 3 | yes/no on each action | task waits |
| 4, 5 | Anthropic key (already a secret on the test repo); one full Haiku ticket cost about $0.09 | nothing to do |
| 6 | Claude subscription and `claude setup-token` | row 0.xviii stays open |
| 7 | a public throwaway repository, or a paid GitHub plan | `environment` mode stays untested |
| 8 | Anthropic key; OpenRouter credit for `openai-compatible` | no longer applies: OpenCode support removed (2026-12-16) |
| 9 | a Copilot licence (personal or organisation) | Copilot stays unverified |

## Review Focus

1. A real key or token sits in git history: the first push must not happen (Task 2, Step 1).
2. The uncommitted docs claim less or more than is true by now, or conflict with the OpenCode sections (Task 1).
3. A scenario leaves the test repo dirty (the bot-label workflow, a tampered branch, a changed cron) and spoils the next one (Tasks 4, 5: each ends by restoring `main`).
4. A tool run locally for step 0 with a real key has weaker limits than assumed: run it only in an empty scratch repository with no other secret in the environment (Task 8).
5. A real CLI rejects a flag or config key: the run must fail, not pass silently (Task 8, Step 2 includes a deliberately wrong key).

---

### Task 1: Commit the uncommitted documents

**Files:** `README.md`, `docs/onboarding.md`, `docs/status.md`, `docs/workflow.md`, `docs/architecture.html`, this plan.

- [x] **Step 1:** Read all of the diff and `docs/architecture.html`; ask the owner whether each is theirs and wanted.
- [x] **Step 2:** Commit what is wanted on `build/phase1`, then `git merge main`. Expected: one conflict, in `docs/status.md`; keep the OpenCode rows from `main` and the owner's wording about the real runs.
- [x] **Step 3:** Correct statements in `README.md` that are out of date: two real tickets (not one), OpenCode exists and has not run for real.
- [x] **Step 4:** `npx vitest run test/acceptance-runbook.test.ts test/final-fixes.test.ts`. Expected: all pass.
- [x] **Step 5:** Commit, then `git switch main && git merge --ff-only build/phase1`.

### Task 2: Back up the factory

- [x] **Step 1:** Search the whole history for credentials: `git log --all -p | grep -nE 'sk-ant-[A-Za-z0-9_-]{20,}|sk-or-v1-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}'`. Expected: only invented test fixtures. Judge every hit; a real one stops the task and is rotated.
- [x] **Step 2:** With the owner's yes: `gh repo create iAveshh/adaptive-software-factory --private --source . --remote origin`, then `git push -u origin main`.
- [x] **Step 3:** `git ls-remote origin refs/heads/main` equals `git rev-parse main`.

### Task 3: Clean up

**Files:** `src/ci/workflow.ts` (`PINNED_ACTIONS` comment), `acceptance/phase1.md`, `docs/status.md`.

- [x] **Step 1:** `git worktree remove ../adaptive-software-factory-opencode`, then `git branch -d build/opencode build/phase1`. Expected: both delete without `-D`.
- [x] **Step 2:** Test repo PRs 6 and 13: close both unmerged (recommended, the sample app stays at its starting point for the runbook's tickets), after saying so to the owner.
- [x] **Step 3:** Ask the owner to confirm the action review (only licences and release notes were read). On yes, remove `UNVERIFIED(cc-actions-v7)`, its mapping row and its status row; run `npx vitest run test/acceptance-runbook.test.ts`; commit.

### Task 4: Claude Code checks that call no model

Record in `acceptance/phase1-results.md`.

- [x] **Step 1:** Scenario f on issue 12's finished evidence. Expected: `ACCEPTANCE: PASS`, exit 0, or a named failing line (a defect).
- [x] **Step 2:** Scenario k1 (tampered `factory/guard-test` branch). Expected: stops before any agent, same remote SHA afterwards, no `cost.json`. Delete the branch.
- [x] **Step 3:** Scenario h part 2 (CLI `next-stage` with a bot approval). Expected: the approval is not counted.

### Task 5: Claude Code checks that call the model

- [x] **Step 1:** Scenario i (stale approval) on a fresh small ticket at `await-plan-approval`.
- [ ] **Step 2:** Scenario h part 1 on the same ticket (bot-label workflow via reviewed PR). Remove the workflow from `main` afterwards. _Partial: parts 1 to 3 passed; a person removing and re-adding the label was not run._
- [x] **Step 3:** Scenario g (ticket 02, failure path). Expected: no deploy on a failure and no silently weakened test.
- [x] **Step 4:** Scenario j (ticket 03, high tier). The owner gives the GitHub review; a PR opened by the owner's own account cannot be approved by that account, so record what GitHub does and, if it blocks, add a second account as reviewer or mark j not testable. _PASS; the review and labels were submitted by Claude with the owner's account, so no person read the code._
- [x] **Step 5:** Scheduled `health` (cron `17 5 * * 1`, no manual trigger): wait for the next Monday run, or change the cron on the test repo's `main` for one run and restore it. Record the run. _Tried 2026-12-14, no run recorded: GitHub created no scheduled run (Monday cron, five-minute cron for 90 minutes, date-only probe for 3 hours). Temporary changes removed. Found on 2026-12-19: GitHub did start it on `factory-acceptance-env` on 2026-12-14 at 22:39 UTC (run 49411046066), and it passed._
- [x] **Step 6:** Commit the results and push.

### Task 6: `claude-licence`

- [x] **Step 1:** Owner: `claude setup-token`, then `gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo <test repo>`.
- [x] **Step 2:** Set `auth: claude-licence` in the test repo's `factory.yaml`, re-run the install, merge. Expected: validate warns that one person's licence pays for every run.
- [x] **Step 3:** One small ticket to `await-spec-approval`. Expected: the run succeeds with no `ANTHROPIC_API_KEY` in the harness step. Record row 0.xviii. _PASS; spec stage only._
- [x] **Step 4:** Restore `auth: anthropic-key`; `gh secret delete CLAUDE_CODE_OAUTH_TOKEN`.

### Task 7: `environment` deploy approval

- [x] **Step 1:** Ask the owner: a public throwaway repository (this publishes the installed factory bundle and workflow) or a paid plan. On neither, write "not testable on this account" and end the task.
- [x] **Step 2:** Install with `deploy.approval: environment`, protect `staging` with a required reviewer and `main` with branch protection. Run one ticket through. Expected: the deploy job waits for the environment review; nothing deploys before it. This also covers P6, P7 and rows 0.xix and 0.xx.
- [x] **Step 3:** Record, then make the repository private or delete it (owner's choice). _Recorded; the owner kept the repository public. Its secret is no longer stored (checked 2026-12-14)._

### Task 8: OpenCode

_No longer applies: OpenCode support removed (2026-12-16); the open steps below are not run._

**Files:** `src/harness/opencode.ts`, `test/harness-opencode.test.ts`, `acceptance/phase1c-results.md`.

- [x] **Step 1:** In an empty scratch directory, `npm view @opencode/cli version`, install that exact version locally (rows `oc-npm-pkg`), record `opencode run --help`. If the package or `run --format json` does not exist, stop and report before changing the adapter.
- [ ] **Step 2:** Run `acceptance/phase1c.md` all of step 0 (rows 0.1 to 0.16) with the owner's key exported in that shell only. Add one control: a config with a misspelled key must be rejected or warned about, not silently ignored. _Partial: run against a local mock model, not the owner's key. Open: row 0.6 (not testable without sudo), 0.7 (partly), 0.14 (no credentials), the OpenRouter half of 0.12. No longer applies: OpenCode support removed (2026-12-16)._
- [x] **Step 3:** Apply the mismatch rule to every failed row. A failed deny row (0.2, 0.3, 0.5) blocks Step 4 until fixed.
- [x] **Step 4:** New private repo `factory-acceptance-opencode`, `anthropic-key`, model `anthropic/claude-haiku-5-5`: scenarios a to e. Record; commit. _Step a Partial, b to f Pass._
- [ ] **Step 5:** Same repo, `openai-compatible` with `baseUrl: https://openrouter.ai/api/v1` and secret `LLM_API_KEY`: one ticket to `await-spec-approval`. Delete the secret afterwards. _Not run: OpenRouter credit ran out. No longer applies: OpenCode support removed (2026-12-16)._

### Task 9: Copilot

**Files:** `src/harness/copilot.ts`, `test/harness-copilot.test.ts`, `acceptance/phase1b-results.md`.

- [x] **Step 1:** Ask the owner which Copilot licence there is. None: record not run and end the task. _No licence; recorded as not run._
- [ ] **Step 2:** `acceptance/phase1b.md` step 0 in a scratch repo, then apply the mismatch rule. _Not run._
- [ ] **Step 3:** New private repo `factory-acceptance-copilot` with `copilot-licence` or `copilot-org`: scenarios a to e. Record; delete any token secret; commit. _Not run._

### Task 10: Close out

**Files:** `docs/status.md`, `README.md`, the three results files.

- [x] **Step 1:** Update status and README to what was observed; list what is still untested and why.
- [x] **Step 2:** Full suite once (`npm test`), `npx tsc --noEmit`, `npm run build`, `npm run bundle`. Expected: all pass.
- [x] **Step 3:** Merge to `main` and push, with the owner's yes.

## Team trial: missed questions and the second deploy request (2026-12-24)

T8 and T9 of `acceptance/team-trial.md` are repaired on a branch (plan `2026-12-24-missed-questions-and-second-deploy.md`) and were seen working on real GitHub on 2026-12-24 (runs in the same file).

## Stress test: learnings and repairs (owner, 2026-12-24 and 25)

The owner's ruling: "lets complete all the waves record learnings and then will think about this". What each wave of the stress test teaches stands in `acceptance/stress-test.md`.

On 2026-12-25 the owner changed this for bugs: the serious ones are repaired now, before the next release, and so are other bugs that are found on the way. New features (which model builds, an effort setting, learning between tickets) still wait until after the last wave.

- [x] Work is not lost at the time limit or after a failed git read (W6, W19, W34): merged, PR 76.
- [x] A person's `/zforge fix` stays open until every point has an answer (W37, W22): merged, PR 77.
- [x] The merge line respects "Request changes" and never stops silently (also W39): merged, PRs 78 and 83.
- [x] The AI review asks for proof and looks at load (W31, W38, part of W33): merged, PR 79.
- [x] An advisor or reviewer answer counts only when zforge saw it, and a STOP is kept (W3, W4): merged, PR 81.
- [x] The risk tier sees both names of a renamed file, and changes with more than 300 files work: merged, PR 82.
- [x] zforge goes on after an answer or a dismissal, and agents read what people wrote: merged, PR 84. Seen in wave 5 in part.
- [x] The smaller gaps seen in wave 3, the waits without a word and part of the slow start: merged, PR 85. The State column of `acceptance/stress-test.md` says what is still open.
- [x] No paid work on a change that is merged or closed, and one run for several answers (W68, W76): merged, PR 86, seen in wave 5.
- [x] The AI review finds the cases of a table test by the name the test run prints (W71): merged, PR 87, not proven in wave 5.
- [x] The open points of wave 4 about old facts, missing reasons and the laptop's database (W69, W70, W72, W73, W81, W83, W84, W86, W92, part of W79): merged, PR 89.
- [x] A laptop build that meets a new commit of the workflow, and valid approvals that were taken off (W90, W91): merged, PR 92, both seen on the real laptop.
- [x] The two halves that the real laptop still showed: an approval given before the date stamp (W96) and a finished build under a late baseline commit (W109): merged, PR 95. The last retest on the real laptop showed W96 working; W109 did not come up there, only its tests show it.
- [x] The cost list of a laptop change (W95): merged, PR 93, seen in the last retest.
- [x] The record of an answered decision no longer hides a finished laptop run (W118): merged, PR 96, only its tests show it.
- [x] An approval counts only for the text that was on GitHub when it was given (W113): merged, PR 100, only its tests show it. W123 to W125 are what is left of it.
- [x] Waves 4 and 5 ran with the repairs. The State column says which were seen working and which situations did not come up.

After release 2.2.0 (owner, 2026-12-27: "Cheaper small tickets" first, and a small ticket may skip the separate plan and the builder's own check):

- [x] The owner approved the design `superpowers/specs/2026-12-27-small-tickets-design.md` on 2026-12-27.
- [x] The short road for small tickets (W74) and the setting for the thinking effort: merged, PR 111, with the owner's yes of 2026-12-28.
- [x] An older weakness found in its review (W128): after a run that was killed, zforge's own lines on the branch were not checked again, and a forged line with a forged review record skipped the AI review too. Repaired with the `settle` jobs (plan `2026-12-30-settle-after-a-dead-run.md`); tested against stand-ins only. Open: a real run on GitHub with a cancelled job; `deploy.json` and the other `Zforge-*` lines of a killed job.
- [x] A trial with six small tickets on real GitHub, two of them with a planted trap (2026-12-28, `acceptance/small-tickets.md`): about 40 percent cheaper than one similar ticket on the normal road, both traps found.
- [x] Four small faults the trial showed (SR1 to SR4): repaired and merged with PR 112 (main f8a3463).
- [x] May an agent delete a file (W129, SR5)? The owner said yes on 2026-12-28. A plain `git rm <file>` is merged (PR 113) and not yet seen on real GitHub.
- [x] The cheaper round after an answer (W112), a pull request of its own: built, only tests show it. A real run on GitHub is still to be made.
- [x] The owner approved the design for changes that meet (W5, W43, W58, W59, W61, W67) on 2026-12-27, all four parts: `superpowers/specs/2026-12-27-changes-that-meet-design.md`.
- [x] Changes that meet, pull request 1: small repairs at a turn and accepted criteria (plan `2026-12-28-changes-that-meet-repairs.md`); in main since 2026-12-30 (PR 114), tested against stand-ins only.
- [x] Changes that meet, pull request 2: numbered files (plan `2026-12-30-changes-that-meet-numbers.md`); in main since 2026-12-30 (PR 117).
- [x] Changes that meet, pull request 3: the comment after a merge by hand (plan `2026-12-30-changes-that-meet-by-hand.md`); in main since 2026-12-30 (PR 116), tested against stand-ins only.
- [x] A trial of changes that meet on real GitHub with six small tickets (2026-12-30, `acceptance/merge-line.md`, ML-25 to ML-31 and CM1 to CM7): new numbers, the question about a deployed number and the comment after a merge by hand worked. Three faults are repaired (PR 119).
- [ ] Small repairs at a turn still asked a person in three of three cases (CM5). The owner asked for a design on 2026-12-30: `superpowers/specs/2026-12-30-repairs-without-asking-design.md`; approved by the owner that day and built (plan `2026-12-30-repairs-without-asking.md`): the run that finishes makes the missing proof; tested against stand-ins only, open: ML-25 on real GitHub.
- [x] Learning from zforge's own runs: designed, see "Repeated mistakes" below.

Repeated mistakes (the owner picked changes that meet on a card on 2026-12-27; its text said that this design follows):

- [x] Why specs and plans were sent back, counted from all 67 comments of the stress test (W20, W23, W32, W78, W88).
- [x] The owner approved the design `superpowers/specs/2026-12-27-repeated-mistakes-design.md` on 2026-12-27, all three parts. No agent writes lessons; the branch `lessons` stays parked.
- [x] Part 1, an approval answers the questions (plan `2026-12-30-approving-is-an-answer.md`): in main with PR 120, shown by tests, not seen on real GitHub yet.
- [x] Parts 2 and 3, checks and project notes (plan `2026-12-30-checks-and-project-notes.md`): in main with PR 122, shown by the trial and by tests, not seen on real GitHub yet. Trial of spec and plan in `acceptance/repeated-mistakes.md`.

Less waiting (owner, 2026-12-27: design now, build after release 2.2.0):

- [x] The owner approved the design `superpowers/specs/2026-12-27-less-waiting-design.md` (2026-12-27), all three parts.
- [x] Read-only system folders and small home folders for the network limit (W21, W101), and the reaction on a comment (part 3). Set-up on real runners: 10 to 21 seconds, 37 to 59 with Rust or .NET.
- [x] A whole ticket with it in a trial repository (`zforge-trial-pastebin` PR 174, 2026-12-27): 13 to 22 seconds per run, the deploy passed.
- [ ] The same in a Rust and in a .NET project, and the reaction on a reply in a review thread.
- [ ] The figures before and after on real GitHub.

The waves:

- [x] Wave 1 (10 small tickets): learnings W1 to W18 recorded.
- [x] Wave 2 (24 connected tickets): learnings W19 to W39 recorded.
- [x] Wave 3 (20 tickets that collide on purpose): learnings W40 to W67 recorded.
- [x] Wave 4 (16 tickets: unclear ones, planted bugs, faults on purpose): learnings W68 to W89 recorded.
- [x] Wave 5 (11 tickets: a second real account, a real laptop, an update of zforge under open changes): learnings W90 to W121 recorded.
- [ ] After the last wave, with the owner: go through the learnings that are still open and decide on the new features among them.
- [x] In the same talk: should zforge learn from its own runs? That is Phase 2 and the parked branch `lessons` (one lesson per change, read by later agents). It was parked because ticket text could influence later agents, and because no need was shown. **Decided by the owner on 2027-01-02:** a guided loop, test first. Agents propose, a test compares old with new, a person merges; `lessons` stays parked. Design: `docs/superpowers/specs/2027-01-02-self-improvement-design.md`, approved by the owner on 2027-01-02. The draft test is built (plan `docs/superpowers/plans/2027-01-02-draft-test.md`, code `test/bench/drafts/`); no paid run yet.

Changed on 2026-12-25: the owner wants the serious bugs repaired at once ("fix these"); pull requests 76 to 79 and 81 to 83 are merged (2026-12-26). They ran in wave 4 on real GitHub; the State column says which of them were seen working. From wave 4 on Sonnet 5.6 builds and Opus 5.6 reviews; the ceiling of the whole test is 300 USD at API prices, on the owner's licence.

Three learnings of wave 3 wait for the talk after the last wave: the step that solves conflicts may touch only the files with a conflict (W43), the override of the review counts for one state of the code (W58), and nobody in zforge may renumber a migration (W59).

Two changes that break main together (W5) are what the merge line (`/zforge merge`, PR 73) is meant to prevent. In wave 3 it did: nothing broken reached main. The price is people's time, see the numbers there.

A gap that stops a wave is brought to the owner at once and does not wait for the end.

**Release 2.2.0 (2026-12-27):** published, after one real ticket on it (`acceptance/zenith-forge.md`, Z9).

## Release 2.3.0 (owner, 2026-12-31: "Trial, then release")

- [x] Trial of the new features on real GitHub, four tickets, up to 12 USD on the owner's licence (`acceptance/release-2.3.0-trial.md`).
- [x] Repairs of what it found (RT1 to RT4), each reviewed by another agent.
- [x] Version 2.3.0, changelog, status and handoff.
- [x] Full tests green, the long end-to-end ones included.
- [x] Merge, with the owner's yes (PR 123).
- [x] Publish, with the owner's yes: `ci` by hand on `main`, the tag from the owner's computer, the check on Windows and Linux.
- [x] After publishing: the install lines, `PUBLISHED`, [status](../../status.md) and [handoff](../../handoff.md).
- [ ] 2.3.0 in `zforge-trial-pastebin`; the status app built again on the owner's computer.
- [ ] Later: the real cloud accounts that were put off.

## Release 2.4.0 (owner, 2027-01-01: "Prepare the next release")

- [x] The gap "a reply does not reach a build run" (section above).
- [x] Version 2.4.0, changelog, status and handoff.
- [x] One local run on Windows with the key scan, on the owner's computer (`acceptance/security-scan.md`, "On Windows").
- [x] All tests together on the release commit, long pipeline tests and Windows included.
- [x] Merge and publish, each with the owner's yes (2.4.0 published 2027-01-02). The version in the install lines comes with the 2.4.1 pull request.
- [ ] See on real GitHub: an answer that reaches a build, and an approved test that a conflict would have changed (ML-32).
- [x] Before the repository goes private (owner, 2027-01-02; design `docs/superpowers/specs/2027-01-02-private-repository-design.md`): release 2.4.1 carries a signed proof from the public Sigstore service, the install goes through `gh release download`, the logo loads from the App's picture, and the weekly test run does nothing on a green commit. Published and checked on 2027-01-02 on Windows and Linux, with an update from 2.4.0.
- [x] The switch to private: the trial's update merged, then the owner changed the visibility (2027-01-02). The owner made it public again the same day.
- [ ] Only if it goes private again: see that a release can be signed and published, that `zforge update` checks a signed file, and how long a full test run takes on the slower runners (about 350 of 3,000 Actions minutes a month on public ones). Give `zforge-bench` a token that reads this repository and change its plain fetch.
- [ ] Small faults seen on Windows: the four points under "On Windows" in `acceptance/security-scan.md`.

## Approved tests in merge conflicts (owner, 2026-12-31: "Yes, repair it")

Design: `docs/superpowers/specs/2026-12-31-approved-tests-in-conflicts-design.md`; plan: `docs/superpowers/plans/2026-12-31-approved-tests-in-conflicts.md`.

- [x] RT6 with the two smaller points RT5 and RT7: built, reviewed by another agent, compared with the 23 real conflicts of `zforge-trial-orders` (PR 127).
- [x] Merge, with the owner's yes (PR 127, 2026-12-31).
- [ ] Seen on real GitHub: ML-32 to ML-34, with the next real conflict. No trial of its own. ML-32 half seen on 2027-01-02.

## More languages: Java, .NET, Go and Rust (owner, 2027-01-02: "Repairs, then five tickets")

Plan of the repairs: `docs/superpowers/plans/2027-01-02-language-gaps.md`.

- [x] Free checks without an agent: five gaps found in 2.4.1. The serious one: the package scan said "nothing open" for a package whose version stands in another file (Spring Boot, .NET central versions).
- [x] The repairs: built, reviewed by another agent, its findings repaired.
- [ ] Merge, with the owner's yes.
- [x] Four public trial repositories, each with a copy of an open source app; the set-up, the tests and the network limit checked on GitHub's runner without an agent.
- [x] Five tickets and a sixth small one, 32.43 of the 60 USD of use (without one cancelled build) on the owner's licence; results and six repaired faults in `acceptance/portability.md`. Sonnet 5.6 builds and Opus 5.6 reviews: two in Java (with a merge conflict, ML-32), one each in .NET and Rust (network limit on) and Go (a person's reply reaches the build).
- [ ] Owner decides: may zforge look up the versions of public parents such as Spring Boot at Maven Central? Today it says "not checked".

## Next: clearer text on GitHub (owner, 2026-12-25)

Design: `docs/superpowers/specs/2026-12-25-github-text-design.md`; plan: `docs/superpowers/plans/2026-12-25-github-text.md`. The owner chose layout A ("A. box is good") on 2026-12-25.

- [x] Built: one layout for the pull request description, comments, reviews and stops; writing rules in the agents' skills; docs. Tested against stand-ins only.
- [x] Merge, with the owner's yes (PR 91, 2026-12-27).
- [ ] Run `acceptance/github-text.md` on real GitHub. Begun on 2026-12-27: GT3, GT4 and GT9 passed; GT1, GT2, GT5 and GT8 in part.
- [ ] After the release: a status app must be built again to know the new texts.

## Docs in zforge's own style (owner, 2027-01-02)

The owner asked for the docs to be redone in zforge's logo and colors, with a technical doc, best practices and a detailed architecture diagram, checked at the end by a separate Opus 5.6 agent on high effort. Plan: `docs/superpowers/plans/2027-01-02-docs-in-zforge-style.md`.

- [x] Pictures, technical overview, best practices, docs front page, README, `daily-use.md` split into guides, every page checked against the code.
- [x] Independent check and its repairs.
- [x] Merge, with the owner's yes (PR 131, 2027-01-02).

## Lint, type and frontend checks (owner, 2027-01-02: "Only new problems stop it")

Designs: `docs/superpowers/specs/2027-01-02-lint-and-type-checks-design.md` and `docs/superpowers/specs/2027-01-02-frontend-checks-design.md`.

- [x] Lint and types built, with tests (plan `docs/superpowers/plans/2027-01-02-lint-and-type-checks.md`).
- [ ] Merge its pull request: waits for the owner's yes.
- [ ] Try it on real GitHub: waits for the owner's yes.
- [ ] Next: the frontend part, in three pull requests.

## Team trial, round 2, with two real developers (owner, 2027-01-02: "Full week, API key")

One week, two developers who have never seen zforge, 9 zforge tickets, four of them also built the usual way. It tests first use, the limits between people and the time a person needs, and it is the rehearsal for a pilot. Plan of the preparation: `docs/superpowers/plans/2027-01-02-team-trial-round-2.md`.

- [ ] Prepare the app, the kit and the practice run.
- [ ] The owner finds two developers, stores an API key and sets the GitHub rule.
- [ ] Run the week, and write `acceptance/team-trial-round-2.md`.

## Not in this plan

Plans 3 (local runs) and 4 (fallback, second-person approval); `opencode-key` and `copilot-licence` on OpenCode (no longer applies: OpenCode support removed (2026-12-16)); the parked trim-before-scrub redaction gap (fixed afterwards in 9aa59bc; see Status above).

<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <a href="daily-use.md">Daily use</a> · <a href="best-practices.md">Best practices</a> · <b>How it works</b> · <a href="technical-overview.md">Technical overview</a> · <a href="security.md">Security</a> · <a href="README.md">All pages</a></p>

# How zenith-forge works

This page shows who does what from ticket to merge, and what zforge protects on the way. In short: AI agents do the work, people approve, and zforge, plain code, keeps the rules. For the technical depth, read the [technical overview](technical-overview.md).

<img src="images/architecture-light.svg" alt="The zforge command changes files in your repository through a pull request, and your settings are in zforge.yaml. A ticket moves between three lanes. You write it, approve the spec and plan, and merge. A high-risk change also needs a named reviewer, and a deploy needs your approval. AI agents write the spec, plan and code, verify it and review it, then fix and repeat. zforge, which is plain code, picks each step, runs your tests, looks for keys and bad packages, guards its files, records steps and spend, merges in turn when you ask and deploys only verified code." width="100%">

Dashed circles are steps that not every ticket has. A low-risk change also skips the plan approval, and so does a small ticket.

## The command and the settings file

You use the `zforge` command to set up, check, change settings and update. Your settings live in one file in your repository, `zforge.yaml`. Changes to files arrive as a pull request that you merge.

The ticket itself runs on GitHub Actions. With [local runs](guides/local-runs.md), the agent stages run on a member's computer with their own sign-in. GitHub Actions still runs your tests, records the evidence and deploys.

## You

- **Write a ticket:** a GitHub issue with the label `zforge`.
- **Approve the spec** (what will be built), for every change. Approving also answers its [open questions](daily-use.md#open-questions-of-a-spec) that say what happens if you approve.
- **Answer a question of the spec** that nobody can go on without. No approval counts until then.
- **Approve the plan** (how), for medium and high risk.
- **Named reviewer:** for high risk, a person listed in `zforge.yaml` approves the pull request.
- **Approve the deploy:** only if your project has a deploy command.
- **Merge.** You merge, or you comment `/zforge merge` and zforge merges for you ([the merge line](guides/merge-line.md)).

A **gate** is a point where the change waits for a person.

## AI agents

The agent is Claude Code or Copilot. Each run does one stage, then ends.

Before you read a spec or plan, the agent checks its own draft against the code. A second opinion is asked the same points: about every spec, and about the plan for medium and high risk. Every agent also reads your [project notes](guides/project-notes.md), the facts that people wrote in `AGENTS.md`.

- **Spec** and **plan:** written as files on the change's branch, `zforge/issue-<number>`.
- **Build:** the code and its tests.
- **Verify:** a review and a security review of the change.
- **AI review:** a second, read-only agent compares the change with the spec and plan. It comments on lines, and the builder fixes what it finds.
  - On by default with Claude Code; not available with Copilot.
  - When you only answer its question, it checks only the answer. See [AI review](guides/ai-review.md).

## zforge

zforge is plain code, not AI. It runs as workflow steps around the agents.

- **Picks the next step** from the records and your approvals.
- **Runs your tests itself.** What the agent says about them does not count.
- **Guards its own files.** If an agent changes them, the branch is rewound and the run fails. (In a run on a member's computer, nothing is pushed instead.)
- **Looks for keys and passwords** in every commit of a change, and holds the change for a serious find. See [security](security.md#keys-and-passwords).
- **Looks for packages with known problems** that a change brings in, and holds the change for a serious one. See [security](security.md#packages-with-known-problems).
- **Records every step,** and what each agent used.
- **Numbers files** such as migrations, if you set `numberedFiles` ([numbered files](guides/numbered-files.md)).
- **Merges in turn** when you ask ([the merge line](guides/merge-line.md)).
- **Deploys verified code only,** and only before the merge.

The two scans come with release 2.4.0.

The tool and settings that judge a run always come from your default branch, never from the change under work.

### Every stage

| Stage | Who acts next |
|---|---|
| `draft-spec`, `draft-plan` | agent |
| `await-spec-approval`, `await-plan-approval` | you (plan approval also when a small ticket turned out too large) |
| `await-spec-answer` | you (a question of the spec needs an answer) |
| `build`, `verify` | agent |
| `scan-fix` | the builder takes a found key out, or a repaired package version (after `build`, before `verify`) |
| `await-scan` | you (a found key or package problem, or a scan that could not run) |
| `checks-fix` | the builder repairs new lint and type problems (after the security scan, before `verify`) |
| `await-checks` | you (problems left after two rounds, or a check with no result) |
| `ai-review`, `ai-fix` | AI reviewer, then builder |
| `await-decision`, `await-ai-review-help` | you |
| `ci`, `ci-fix`, `await-ci` | your CI, the builder, or you (only with `ci.enabled`) |
| `await-review` | named reviewer (high risk); also before a deploy while someone with write access requests changes |
| `await-deploy-approval` | you (label approval) |
| `deploy` | zforge, after the approval |
| `resolve` | the builder solves text conflicts (only in a turn of the merge line) |
| `done` | you merge, or comment `/zforge merge` |

## Risk tiers

Every change gets a tier: low, medium or high. Rules in `zforge.yaml` match changed paths and labels, and the highest match wins. With no match, the default is medium. The agent can raise a tier, never lower it.

| Tier | Spec approval | Plan approval | Named reviewer | Deploy approval |
|---|---|---|---|---|
| low | yes | no | no | no deploy |
| medium | yes | yes | no | yes |
| high | yes | yes | yes | yes |

This is the default. The deploy column applies only if you have a deploy command. `zforge setup` without one writes no deploy gate, so nothing asks you to approve a deploy.

The tier is first set when the spec is drafted, before any file changes. So a change usually reaches low only through `tiers.default: low` or a label rule on the issue.

## The short road for small tickets

A person can add the label `zforge:small` before the spec is approved. Such a change has no separate plan and no plan approval. After the build, zforge runs the tests and checks the records itself, and no verify agent runs unless something is wrong. The independent AI review stays, and it also does the security review. High risk never takes this road, and neither does a project without the AI review.

zforge measures the change after every push of code. When it is no longer small (more than 25 lines or 3 files by default, or a file such as a migration or package file), zforge stops and a person decides. See [small tickets](guides/small-tickets.md). A first trial on real GitHub is in `acceptance/small-tickets.md`.

## What is recorded, and where

Each change has a folder, `zforge-evidence/<change-id>/`, on its branch. After the merge it is in your default branch.

| File | Holds |
|---|---|
| `ticket.md` | the ticket as it was when the spec was written |
| `spec.md`, `plan.md`, `pr.md` | what was asked, how, and the description |
| `review.md`, `security.md` | the agent's own reviews |
| `test-result.json`, `test-output.txt`, `baseline.json` | the tests zforge ran |
| `meta.json`, `checkpoints.json`, `cost.json`, `deploy.json` | tier, checkpoints, cost, deploy |
| `ai-review*.json` | the AI reviewer's findings and answers |
| `security-scan.json` | the keys that were found, without their values, and what people allowed |

### Checkpoints

A checkpoint is a check the agent records before it moves on. It asks the advisor (a second model) or a reviewer agent. The answer is APPROVE, CONCERNS or STOP.

With Claude Code, a record counts only when zforge saw the answer in the run's output:

- A reviewer's answer counts only with a verdict: a line that is, or starts with, APPROVE, CONCERNS or STOP. STOP wins over the others. A verdict inside a sentence is not read.
- The advisor has no fixed form. Only an answer whose first line starts with STOP is a STOP. zforge does not hold an objection in any other words.

Copilot shows no tool calls, so its records are taken as written.

### When a STOP holds a change

A STOP from a reviewer or the advisor holds the change: nothing is deployed and it is not announced as ready. It ends in one of these ways:

- What it is about changes.
- A person with write access comments `/dismiss stop <reason>`, and then `/zforge`.
- The cause is on the default branch: fix it there and comment `/zforge update`. The merge changes the code, and the next verify asks for the checkpoint again.

zforge runs the tests after the verify agent has ended. So the agent and its reviewer are told that the results they see are older, and that their age is no reason for a STOP.

These are records, not proof against a dishonest agent. See [security](security.md).

## What gets installed in your repository

| Path | What it is |
|---|---|
| `zforge.yaml` | your settings, never overwritten by an install |
| `.zforge/` | the zforge tool, shared shell code and an install record |
| `.github/workflows/zforge.yml` | the generated workflow |
| `.claude/`, or `.github/skills` and `.github/agents` | stage instructions for the agent |
| `.github/ISSUE_TEMPLATE/zforge-change.yml` | the ticket form |
| `AGENTS.md`, `CODEOWNERS` | a marked block is added; your text is kept |
| `CLAUDE.md` or `.github/copilot-instructions.md` | one line that points to `AGENTS.md` |

## Cases it handles

These are covered by offline tests. Only some have been seen on real GitHub: see [status](status.md).

| Situation | What happens |
|---|---|
| Tests fail, or the agent claims they passed | zforge runs them; a failure blocks verify and deploy |
| The agent run fails or builds nothing | not counted as built |
| Spec, plan or ticket changes after approval | the approval no longer counts |
| A bot or a person without write access approves | ignored |
| The agent changes the workflow, settings or its own rules | the branch is rewound and a comment says why. (In a run on a member's computer, nothing is pushed instead.) |
| A key or password is committed | the change waits until a person allows the finding |
| Code is pushed after verification | verified again before any deploy |
| Code is pushed while a deploy waits | the deploy is refused |
| The default branch moves | zforge merges it in before planning, building or verifying (`branchUpdate.auto`), and at a change's turn in the merge line |
| That merge conflicts | a comment lists the files; you resolve them. At a turn in the merge line the builder solves text conflicts first |
| The secret is missing | the run stops before the agent starts |
| The ticket tries to instruct the agent | the text is passed as untrusted data |
| A stage makes no progress | the run fails instead of looping |
| A pull request from a fork | skipped |

## What it does not do

- It merges nothing unless a person with write access asked with `/zforge merge`.
- GitHub only: no GitLab, Bitbucket or Azure DevOps.
- No production release flow. It deploys the pull request's branch to a staging or sandbox place.
- Ruby is not supported yet. TypeScript or JavaScript, Python, Go, Rust, Java (Maven) and .NET work. Whole tickets have run on TypeScript and Python only: see [status](status.md).
- No OpenCode (removed). Cursor is not supported.
- No switch to a second agent when one fails.
- No rule that a second person must approve a spec or plan. You can limit it to named people with `approvals.reviewersOnly`.
- No cost figure with Copilot, which reports none.
- It does not learn from past changes.

## See also

- [Technical overview](technical-overview.md)
- [Security](security.md)
- [Daily use](daily-use.md)
- [Best practices](best-practices.md)
- [The workflow in detail](workflow.md)
- [Settings](settings.md)

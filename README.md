<img src="docs/images/banner.svg" alt="zforge: from ticket to reviewed pull request, with a person at every gate" width="100%">

# zenith-forge

zenith-forge is for teams that want an AI coding agent to do the work while people keep the decisions. You write a ticket (a GitHub issue that says what you want). The agent writes the spec (what will be built), the plan (how) and the code, and checks them. You approve the steps that matter, and you merge the pull request. It runs on GitHub Actions in your own repository. The command you install is called `zforge`.

[Get started](docs/get-started.md) · [Daily use](docs/daily-use.md) · [Best practices](docs/best-practices.md) · [How it works](docs/how-it-works.md) · [Technical overview](docs/technical-overview.md) · [Security](docs/security.md)

<img src="docs/images/architecture-light.svg" alt="How zenith-forge works. The zforge command sets up, checks, changes and updates zforge in your GitHub repository; its file changes arrive as a pull request you merge. Your settings are in one file, zforge.yaml. You can also ask the assistant. You write a ticket. An AI agent writes the spec and you approve it. It writes the plan and you approve it. It builds, verifies and reviews the change, and fixes and repeats. A high-risk change also needs a named reviewer, and a deploy, if you set one up, needs your approval. You merge. zforge is plain code, not AI: it picks each next step, runs your tests itself, looks for keys and bad packages, guards its own files, records steps and spend, merges in turn when you ask, and deploys only verified code. Tickets come from GitHub issues or Jira. The agent is Claude Code, or Copilot (early). It runs on GitHub or your computer, uses your tests and your CI, and deploys with your command, if you have one." width="100%">

## Set it up

You need:

- a GitHub repository that you can write to, with GitHub Actions. For the GitHub settings you must be its admin, or ask one.
- [Node 22](https://nodejs.org) or later, git, and the [GitHub CLI](https://cli.github.com), signed in with `gh auth login`, then `gh auth refresh -s workflow`.
- a Claude Code sign-in to pay for the agent: an Anthropic API key or a Claude subscription.

1. Install zforge on your computer, once. You get the `zforge` command. Sign in first with `gh auth login`.

```bash
gh release download v2.4.1 --repo iAveshh/zenith-forge --pattern zenith-forge-2.4.1.tgz --dir zforge-2.4.1
npm install -g ./zforge-2.4.1/zenith-forge-2.4.1.tgz
```

Run the second only when the first worked. To check the download first, see [set up by hand](docs/guides/set-up-by-hand.md).

2. Go into a clone of your project and run:

```bash
zforge setup
```

It asks a few questions and lists the GitHub settings it would add. Type `y` to make them and to open the setup pull request.

3. Read `zforge.yaml` in that pull request, then merge it. This file holds your settings.
4. Run `zforge setup` again. It adds what is still missing, such as the rule that protects your main branch. It asks first.
5. Run `zforge check`. It lists anything missing or wrong, with the fix.
6. Open the issue address that step 4 printed, and add the label `zforge` to your first ticket.

The full walk-through, with every question and what you should see: [Get started](docs/get-started.md).

If your computer does not allow a global install, clone this repository and run `npm ci` and `npm run bundle` in it. Then write `node <zforge folder>/dist/zforge-member.mjs` wherever these pages say `zforge`.

## Use it day to day

- Approve with a label on the **pull request**: `zforge:spec-approved`, then `zforge:plan-approved`.
- Read the spec's [open questions](docs/daily-use.md#open-questions-of-a-spec) first. Approving answers those that say "If you approve". One that says "Needs an answer" you answer with `/zforge revise <answer>`.
- Comment `/zforge revise` to have a spec or plan redrafted, or `/zforge fix` to have review comments fixed.
- Read the diff, then merge. Or comment `/zforge merge`, and zforge merges it in its turn, tested with what landed before it.

```bash
zforge                 # ask in plain words (needs Claude Code 2.1.248 or later)
zforge settings        # show settings; change one: zforge settings set <name> <value>
zforge update          # move to a newer zforge version, with a pull request
```

More: [Daily use](docs/daily-use.md) and [update zforge](docs/guides/updating.md).

## What you get

- **Approvals that fit the risk.** Spec, plan, named reviewer and deploy, by [risk tier](docs/how-it-works.md#risk-tiers).
- **Tests zforge runs itself**, not the agent's word for them ([how](docs/how-it-works.md#zforge)).
- **Your linter and type checker on every change.** Only problems the change brings in stop it ([lint and type checks](docs/daily-use.md#lint-and-type-checks)).
- **An AI review** of each change against its spec and plan, with Claude Code ([AI review](docs/guides/ai-review.md)).
- **A scan for leaked keys and bad packages**, from release 2.4.0 ([security scan](docs/guides/security-scan.md)).
- **A merge line** that tests finished changes together before they land ([merge line](docs/guides/merge-line.md)).
- **A short road for small tickets**, with one approval less ([small tickets](docs/guides/small-tickets.md)).
- **Free numbers** for files such as migrations ([numbered files](docs/guides/numbered-files.md)).
- **Tickets from Jira**, and agent runs on [your own computer](docs/guides/local-runs.md) if you want ([Jira](docs/guides/jira.md)).
- **A deploy to staging before the merge**, with your command ([deploy](docs/guides/deploy.md)).
- **Spend on each pull request**, for each agent, with Claude Code ([how to read it](docs/daily-use.md#what-a-change-used)).

## What it costs

Each stage is its own paid agent run on your key or subscription, plus GitHub Actions minutes. AI review adds runs, [with a cap per run](docs/guides/ai-review.md). Set a spending limit on the key.
In our trials an ordinary change cost under 1 US dollar on average with Haiku 5.5, and 6 to 11 US dollars with Sonnet 5.6, reviewed by Opus 5.6, at API prices. Two high-risk changes cost 19 and 22. With Claude Code, each pull request shows the tokens and dollars of each agent and in total ([how to read it](docs/daily-use.md#what-a-change-used)).

## Status

zenith-forge is early. Version 2 has run whole tickets on real GitHub in trial repositories, not yet for a client. Copilot has been tested offline only. [What has been tried for real](docs/status.md).

## Limits and safety

- A person merges, or asks zforge to with `/zforge merge`. GitHub only. A deploy happens before the merge, so point it at staging or a sandbox, never production.
- The trusted test run is a QUALITY CONTROL, not a security gate.
- The two scans below come with release 2.4.0.
- zforge looks for keys and passwords in every commit of a change. It catches mistakes, not a key hidden on purpose ([what it misses](docs/security.md#keys-and-passwords)).
- zforge also looks for packages with known problems that a change brings in. It compares names and versions with a public list ([what it misses](docs/security.md#packages-with-known-problems)).
- `deploy.secrets` do reach agent-authored code during the deploy step: use narrow, low-limit credentials.
- Read the [security model and limits](docs/security.md) before you use it on work that matters.

## Read more

All pages, by reader and question: [documentation](docs/README.md).

| Your question | Page |
|---|---|
| How do I move to a newer version, or remove zforge? | [Update](docs/guides/updating.md), [remove](docs/guides/updating.md#remove-zforge) |
| Something stopped. Why? | [Troubleshooting](docs/troubleshooting.md) |
| Which settings and commands exist? | [Settings](docs/settings.md), [commands](docs/cli.md) |
| How do I set it up without `zforge setup`? | [Set up by hand](docs/guides/set-up-by-hand.md) |

For maintainers: [maintainers](docs/maintainers.md), [status](docs/status.md), [the workflow](docs/workflow.md), [`acceptance/`](acceptance/); build with `npm run bundle`, test with `npm test`.

## Coming from 1.x

If you installed the package under the old name (1.x), remove it: `npm uninstall -g adaptive-software-factory`. Its `factory update` does not lead here: it says `could not download release ...: check your network and run this again`. A project set up with 1.x keeps its old files and is not moved. Do not run `zforge setup` or `zforge install` in it while they are there: both workflows would run. First remove `factory.yaml`, `.factory/`, `.github/workflows/factory.yml`, the `factory-*` skills, the ticket form `factory-change.yml`, the hooks that call `.factory/`, and the marked `adaptive-factory` blocks in `AGENTS.md`, `CODEOWNERS` and other files. To keep your settings, rename `factory.yaml` to `zforge.yaml` instead of removing it, and rename `factory-packs/` to `zforge-packs/` if you have it; `factory-evidence/` holds old records and can stay.

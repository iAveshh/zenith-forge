# zenith-forge

You write a ticket (a GitHub issue that says what you want). An AI coding agent writes the spec (what will be built), the plan (how) and the code, and checks them. You approve the steps that matter, and you merge the pull request.

It runs on GitHub Actions in your own repository. The command you install is called `zforge`.

<img src="docs/images/architecture-light.svg" alt="How zenith-forge works. The zforge command sets up and changes one file, zforge.yaml, in your GitHub repository, through a pull request you merge. You write a ticket. An AI agent writes the spec and you approve it. It writes the plan and you approve it. It builds, verifies and reviews the change. A high-risk change also needs a named reviewer, and a deploy, if you set one up, needs your approval. You merge. zforge, plain code and not AI, picks each next step, runs your tests, guards its own files, records every step and deploys only verified code." width="100%">

## Set it up

You need:

- a GitHub repository that you can write to, with GitHub Actions. For the GitHub settings you must be its admin, or ask one.
- [Node 22](https://nodejs.org) or later, git, and the [GitHub CLI](https://cli.github.com), signed in with `gh auth login`, then `gh auth refresh -s workflow`.
- a Claude Code sign-in to pay for the agent: an Anthropic API key or a Claude subscription.

1. Install zforge on your computer, once. You get the `zforge` command.

```bash
npm install -g https://github.com/iAveshh/zenith-forge/releases/download/v2.3.0/zenith-forge-2.3.0.tgz
```

To check the download first, see [set up by hand](docs/guides/set-up-by-hand.md).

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

## What it costs

Each stage is its own paid agent run on your key or subscription, plus GitHub Actions minutes. AI review adds runs, [with a cap per run](docs/guides/ai-review.md). Set a spending limit on the key.
As one example, a small trial ticket with an API key cost about 2 US dollars. With Claude Code, each pull request shows the tokens and dollars of each agent and in total ([how to read it](docs/daily-use.md#what-a-change-used)).

## Status

zenith-forge is early. Version 2 has run whole tickets on real GitHub in trial repositories, not yet for a client. `zforge setup` has been run for real only without a terminal, and Copilot has been tested offline only. [What has been tried for real](docs/status.md).

## Limits and safety

- A person merges, or asks zforge to with `/zforge merge`. GitHub only. A deploy happens before the merge, so point it at staging or a sandbox, never production.
- The trusted test run is a QUALITY CONTROL, not a security gate.
- zforge looks for keys and passwords in every commit of a change. It catches mistakes, not a key hidden on purpose ([what it misses](docs/security.md#keys-and-passwords)).
- zforge also looks for packages with known problems that a change brings in. It compares names and versions with a public list ([what it misses](docs/security.md#packages-with-known-problems)).
- `deploy.secrets` do reach agent-authored code during the deploy step: use narrow, low-limit credentials.
- Read the [security model and limits](docs/security.md) before you use it on work that matters.

## Read more

| Your question | Page |
|---|---|
| How do I reach my first merged ticket? | [Get started](docs/get-started.md) |
| What do I do each day? | [Daily use](docs/daily-use.md) |
| What happens behind the scenes? | [How it works](docs/how-it-works.md) |
| How do I move to a newer version? | [Update zforge](docs/guides/updating.md) |
| How do I remove zforge? | [Remove zforge](docs/guides/updating.md#remove-zforge) |
| What can the agent reach, and what must I set? | [Security](docs/security.md) |
| Something stopped. Why? | [Troubleshooting](docs/troubleshooting.md) |
| Which settings and commands exist? | [Settings](docs/settings.md), [commands](docs/cli.md) |
| How do I set it up without `zforge setup`? | [Set up by hand](docs/guides/set-up-by-hand.md) |

Guides: [sign-in](docs/guides/sign-in.md), [Copilot](docs/guides/copilot.md), [deploy](docs/guides/deploy.md), [updating](docs/guides/updating.md), [assistant](docs/guides/assistant.md), [AI review](docs/guides/ai-review.md), [project notes](docs/guides/project-notes.md), [your CI](docs/guides/your-ci.md), [services](docs/guides/services.md), [network limits](docs/guides/network.md), [zforge's name and logo](docs/guides/identity.md), [Jira](docs/guides/jira.md), [local runs](docs/guides/local-runs.md), [set up by hand](docs/guides/set-up-by-hand.md).

For maintainers: [maintainers](docs/maintainers.md), [status](docs/status.md), [the workflow](docs/workflow.md), [`acceptance/`](acceptance/); build with `npm run bundle`, test with `npm test`.

## Coming from 1.x

If you installed the package under the old name (1.x), remove it: `npm uninstall -g adaptive-software-factory`. Its `factory update` does not lead here: it says `could not download release ...: check your network and run this again`. A project set up with 1.x keeps its old files and is not moved. Do not run `zforge setup` or `zforge install` in it while they are there: both workflows would run. First remove `factory.yaml`, `.factory/`, `.github/workflows/factory.yml`, the `factory-*` skills, the ticket form `factory-change.yml`, the hooks that call `.factory/`, and the marked `adaptive-factory` blocks in `AGENTS.md`, `CODEOWNERS` and other files. To keep your settings, rename `factory.yaml` to `zforge.yaml` instead of removing it, and rename `factory-packs/` to `zforge-packs/` if you have it; `factory-evidence/` holds old records and can stay.

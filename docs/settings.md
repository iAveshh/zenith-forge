<!-- Generated from src/settings/catalog.ts. Do not edit: npm run bundle && node dist/zforge.mjs settings --markdown > docs/settings.md -->
<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <a href="daily-use.md">Daily use</a> · <a href="best-practices.md">Best practices</a> · <a href="how-it-works.md">How it works</a> · <a href="technical-overview.md">Technical overview</a> · <a href="security.md">Security</a> · <a href="README.md">All pages</a></p>

# Settings

Every setting of zenith-forge, and where it lives. To see the settings of one project, change one, and see what is still missing, run these in the project:

```
zforge settings
zforge settings set <name> <value>
zforge check
```

Add `--all` to `zforge settings` to see the settings you did not set too.

### Without the installed command

```
node .zforge/zforge.mjs settings --remote --repo <owner>/<repo>
```

To change a setting by hand, edit `zforge.yaml`, and when the last column of a setting says **yes**, run the zforge install again and commit what it writes.

## Where settings live

| Place | What is there | How you change it |
|---|---|---|
| `zforge.yaml` | everything in the tables below | `zforge settings set <name> <value>`, which opens a pull request; or edit it by hand. It applies once it is merged into the default branch, the only copy the workflow reads |
| Repository secrets | the sign-in of the agent, the Jira token | `gh secret set` |
| Environment secrets | the secrets of your deploy command | `gh secret set --env` |
| Labels | how people start and approve changes | `gh label create` |
| GitHub repository settings | the deploy environment, pull request rights, branch protection | the Settings pages of the repository |

`zforge settings set` opens a pull request, and when the last column of a setting says **yes** that pull request holds the files the install writes too. `zforge settings unset <name>` puts a setting back to its default.

## Commands for your language

Each command is a plain command line, without `;`, `|`, `&`, `$` or redirects. Put the `stack:` block of your language in `zforge.yaml`.

### Node

```yaml
stack:
  language: typescript
  installCommand: npm ci
  testCommand: npm test
  buildCommand: npm run build
```

### Python

```yaml
stack:
  language: python
  installCommand: python3 -m pip install -r requirements.txt
  testCommand: python3 -m pytest
```

### Go

```yaml
stack:
  language: go
  installCommand: go mod download
  testCommand: go test ./...
  buildCommand: go build ./...
```

### Rust

```yaml
stack:
  language: rust
  installCommand: cargo fetch
  testCommand: cargo test
  buildCommand: cargo build
```

### Java

```yaml
stack:
  language: java
  testCommand: mvn -B test
```

### .NET

```yaml
stack:
  language: csharp
  installCommand: dotnet restore
  testCommand: dotnet test
```

The install finds a solution or project file at the root, or else the one solution in `src/`, which the commands then name (`dotnet test src/Shop.sln`). With several solutions or projects at the root it names one solution, the first by name, and warns about the others. With several projects and no solution, or with a name that cannot go into a command as it is, it writes no command and says why. When `global.json` names the Microsoft.Testing.Platform test runner, the test command is `dotnet test --solution src/Shop.sln` (`--project` for a project file).

## Project

| Setting | What it does | Default | Install again |
|---|---|---|---|
| `pullRequest.titleStyle` | How pull request titles look: `conventional` for a project whose check asks for Conventional Commits titles. Example: `conventional`. | not set (plain) | no |
| `client` | A name for the project or customer, kept in zforge.yaml; no step of zforge reads it today. Example: `acme-shop`. | none (required) | no |
| `codeHost.kind` | Where the code lives; `github` is the only value. | none (required) | no |
| `codeHost.defaultBranch` | The branch that local runs, the pull request facts, the CI check reader and `validate-config --remote` treat as the default (the workflow takes it from GitHub itself); it must be GitHub's default branch. Example: `main`. | none (required) | no |
| `github.app.enabled` | Whether zforge posts under the name and logo of your GitHub App, which `zforge identity` sets up and which needs `network.mode` `report` or `enforce`. | not set (true) | yes |
| `github.app.slug` | The short name of your App, which then posts as `<slug>[bot]`. Example: `zforge-acme`. | not set | yes |
| `github.app.clientId` | The client id of your App, which goes with its private key. Example: `Iv23liAbCdEf`. | not set | yes |
| `github.app.botId` | The numeric id of the App's bot user, by which zforge knows its own comments, also after a rename. Example: `123456789`. | not set | yes |

## Agent and sign-in

| Setting | What it does | Default | Install again |
|---|---|---|---|
| `model` | The model every agent uses, unless a setting below names another. Example: `claude-sonnet-5-6`. | not set (each agent picks) | yes, with Copilot only |
| `effort` | How hard every agent but the reviewer thinks, `low`, `medium`, `high`, `xhigh` or `max`, which Claude Code takes and Copilot does not. Example: `medium`. | not set (the model's own) | no |
| `agents[].harness` | The agent program that runs in CI: `claude-code` or `copilot` (`agents` takes one entry, or none for a team that runs agents on its own machines). | not set | yes |
| `agents[].auth` | How the agent signs in (`anthropic-key`, `claude-licence`, `openrouter-key`, `openai-compatible`, `copilot-licence` or `copilot-org`), which decides the repository secret you need. | not set | yes |
| `agents[].model` | The model the CI agent runs on; `openrouter-key` and `openai-compatible` require it, and with Claude Code each run reads it from the default branch. Example: `claude-haiku-5-5`. | not set (`model`, else the harness picks) | yes, with Copilot only |
| `agents[].version` | The exact Copilot CLI version CI installs; required for `copilot` and not used to install `claude-code`. Example: `1.2.3`. | not set | yes |
| `agents[].baseUrl` | The https address of your own model endpoint, for `openai-compatible` only. Example: `https://llm.example.com/v1`. | not set | yes |
| `agents[].secret` | The name of the repository secret that holds your endpoint key, for `openai-compatible` only. Example: `LLM_API_KEY`. | not set | yes |
| `localHarnesses` | The agent programs members may run on their own machine with `zforge run`, whose files the install also writes. Example: `["claude-code"]`. | [] | yes |
| `localModel` | The model local runs use, unless `zforge run --model` names another. Example: `claude-haiku-5-5`. | not set (`model`, else the harness picks) | no |
| `harness` | The older way to name the agent: give this or `agents`, not both. | not set | yes |
| `harnessVersion` | The older way to pin the Copilot CLI version, used together with `harness`. | not set | yes |
| `advisor.enabled` | Lets the agent ask a second model for advice at checkpoints, when the sign-in supports it. | true | yes |
| `advisor.model` | The model of that advisor, written to `.claude/settings.json` (`advisorModel`) by the install, which replaces the value there (after removing it here, delete `advisorModel` there by hand). | not set | yes |

## Commands

| Setting | What it does | Default | Install again |
|---|---|---|---|
| `stack.language` | The main language of the project, which for now only decides the default package registry of `network`. Example: `python`. | none (required) | yes |
| `stack.testCommand` | The command that runs your tests, which zforge runs itself after each build. Example: `npm test`. | none (required) | yes |
| `stack.installCommand` | The command that installs dependencies before the agent starts, run without any secret; whatever it writes in the repository must be in `.gitignore` or committed, or the deploy refuses. Example: `npm ci`. | not set | yes |
| `stack.buildCommand` | A build command zforge runs after the tests. Example: `npm run build`. | not set | yes |
| `stack.formatCommand` | Your formatter, which zforge runs on the files a change touches (the agent never runs it). Example: `npm run format`. | not set | yes |
| `stack.lintCommand` | Your linter, which zforge runs on every change: a problem the change brings in stops it, and problems the project already had are only counted. Example: `npm run lint`. | not set | yes |
| `stack.typeCommand` | Your type checker, which zforge runs on every change in the same way as the linter. Example: `npm run typecheck`. | not set | yes |
| `stack.tools.python` | The Python version to install, in quotes. Example: `"3.12"`. | not set (the runner image's version) | yes |
| `stack.tools.java` | The Java version to install (Temurin), in quotes. Example: `"21"`. | not set (the runner image's version) | yes |
| `stack.tools.go` | The Go version to install, in quotes. Example: `"1.24"`. | not set (the runner image's version) | yes |
| `stack.tools.dotnet` | The .NET SDK version to install, in quotes. Example: `"8.0.x"`. | not set (the runner image's version) | yes |
| `stack.tools.node` | The Node version your commands use, 22 or later, in quotes. Example: `"24"`. | not set (the runner image's version) | yes |
| `stack.testRetries` | How often a failing test command is run again (0 or 1). | 1 | no |
| `stack.baselineTests` | Runs your tests once before the first build, so failures that were already there are not blamed on the change. | true | no |

## Risk and approvals

| Setting | What it does | Default | Install again |
|---|---|---|---|
| `tiers.default` | The risk tier of a change that no rule matches (`low`, `medium` or `high`). | medium | no |
| `tiers.rules[].tier` | The risk tier this rule gives a change that matches it. Example: `high`. | not set | no |
| `tiers.rules[].paths` | File patterns that make a change match the rule. Example: `["src/payments/**"]`. | not set | no |
| `tiers.rules[].labels` | Issue or pull request labels that make a change match the rule. Example: `["security"]`. | not set | no |
| `gates.low` | The approvals a low-risk change waits for, and without `deploy` in the list it is not deployed. | ["spec"] | no |
| `gates.medium` | The approvals a medium-risk change waits for, and without `deploy` in the list it is not deployed. | ["spec","plan","deploy"] | no |
| `gates.high` | The approvals a high-risk change waits for, and without `deploy` in the list it is not deployed. | ["spec","plan","deploy"] | no |
| `reviewers` | The GitHub logins who can approve a high-risk change, which waits for one of them; at least one is needed when anything can be high risk. Example: `["octocat"]`. | [] | no |
| `approvals.reviewersOnly` | Only a login in `reviewers` (with write access, not a bot) approves a spec or a plan, instead of any person with write access; it does not change who approves a deploy, and `true` needs at least one reviewer. | false | no |
| `smallTickets.enabled` | Lets a person send a small ticket down a shorter road with the label `zforge:small`, added before the spec is approved; `false` gives the label no effect. | true | no |
| `smallTickets.maxLines` | The most added and removed lines a small change may have (1 to 500). | 25 | no |
| `smallTickets.maxFiles` | The most files a small change may have (1 to 50). | 3 | no |
| `smallTickets.notCounted` | File patterns whose changes do not count towards these two limits (a deleted file always counts), matched without regard to upper and lower case; your list replaces the whole default. | test folders and test files, `docs/` and `*.md` | no |
| `smallTickets.never` | File patterns that make a change not small however few lines it has, also when `notCounted` matches them, matched without regard to upper and lower case; your list replaces the whole default. | migrations, package and lock files, Dockerfiles, `.github/` and the files that steer the agents | no |

## Deploy

| Setting | What it does | Default | Install again |
|---|---|---|---|
| `deploy.adapter` | How a deploy runs; `command` is the only value. | none (required) | no |
| `deploy.command` | The command that deploys a verified change. Example: `node scripts/deploy.mjs`. | none (required) | no |
| `deploy.environment` | The GitHub environment the deploy job runs in. Example: `staging`. | none (required) | yes |
| `deploy.approval` | Who approves a deploy: the required reviewers of the environment (`environment`), or a person who adds a label (`label`, weaker). | environment | yes |
| `deploy.secrets` | Names of environment secrets given to the deploy command and never to the agent. Example: `["DEPLOY_TOKEN"]`. | [] | yes |
| `deploy.timeoutSeconds` | How long the deploy command may run. | 600 | no |

## AI review

| Setting | What it does | Default | Install again |
|---|---|---|---|
| `aiReview.enabled` | A second agent reviews each change after it is verified, which costs more agent runs. | true when every agent that would review is claude-code, else false | yes |
| `aiReview.depth` | The older name of the review level, where `thorough` means `max`. | balanced | no |
| `aiReview.level` | How hard the reviewer looks: `low`, `balanced` or `max` (`max` runs two passes). | not set (balanced) | no |
| `aiReview.model` | The model of the reviewer. Example: `claude-haiku-5-5`. | not set (the model of the agent, which `model` sets) | no |
| `aiReview.effort` | How hard the reviewer and its second look think, with the same values as `effort`, which they do not take over. Example: `high`. | not set (the model's own) | no |
| `aiReview.levels.low.model` | The reviewer model for reviews at level `low`. Example: `claude-haiku-5-5`. | not set | no |
| `aiReview.levels.balanced.model` | The reviewer model for reviews at level `balanced`. Example: `claude-sonnet-5-6`. | not set | no |
| `aiReview.levels.max.model` | The reviewer model for reviews at level `max`. Example: `claude-opus-5-6`. | not set | no |
| `aiReview.levelByTier.low` | The review level of low-risk changes. Example: `low`. | not set | yes |
| `aiReview.levelByTier.medium` | The review level of medium-risk changes. Example: `balanced`. | not set | yes |
| `aiReview.levelByTier.high` | The review level of high-risk changes. Example: `max`. | not set | yes |
| `aiReview.secondLook.enabled` | One more short run checks each new high or medium finding and closes those it does not confirm. | not set (false) | yes |
| `aiReview.secondLook.level` | The level whose model the second look uses. | not set (the level of the review) | no |
| `aiReview.e2e.start` | The command that starts your app, so the reviewer can try it. Example: `npm start`. | not set | yes |
| `aiReview.e2e.ready` | The localhost address that answers once the app has started. Example: `http://localhost:3000/health`. | not set | no |
| `aiReview.e2e.readyTimeoutSeconds` | How long to wait for the app to answer. | not set (120) | no |
| `aiReview.e2e.use` | What the reviewer may do with the running app: send requests (`api`), take screenshots (`browser`) or both. Example: `["api"]`. | not set | yes |
| `aiReview.e2e.command` | Your end-to-end test command, run before the review and shown to the reviewer. Example: `npm run e2e`. | not set | yes |
| `aiReview.rules[].paths` | File patterns an extra review check applies to. Example: `["src/api/**"]`. | not set | no |
| `aiReview.rules[].check` | What the reviewer must check in those files. Example: `every route checks the login`. | not set | no |

## Your CI

| Setting | What it does | Default | Install again |
|---|---|---|---|
| `ci.enabled` | zforge waits for your own CI checks after it verifies a change, and tries to fix a failing one. | false | yes |
| `ci.requiredChecks` | The names of the checks that must pass. Example: `["test"]`. | not set (the branch's required checks) | no |
| `ci.waitMinutes` | How long one run waits for those checks (0 to 30). | 10 | no |

## Jira

| Setting | What it does | Default | Install again |
|---|---|---|---|
| `jira.projectKey` | Specs, pull requests and tickets must carry a ticket id of this Jira project. Example: `ABC`. | not set | yes |
| `jira.tickets` | Jira tickets of that project can start changes by their key. | not set | yes |
| `jira.site` | Your Jira Cloud host; with `jira.tickets`, set this or `jira.cloudId`. Example: `acme.atlassian.net`. | not set | no |
| `jira.cloudId` | Your Jira Cloud id, instead of `jira.site`. | not set | no |
| `jira.email` | The e-mail of the Jira account zforge uses. Example: `zforge-bot@example.com`. | not set (the secret JIRA_EMAIL) | yes |
| `jira.people.<name>` | Maps a Jira account id to a GitHub login, so that the comments of that person count when the login has write access. | not set | no |
| `jira.blocksLinkType` | The name of the Jira link type that means one ticket blocks another. | not set (Blocks) | no |

## Alerts

| Setting | What it does | Default | Install again |
|---|---|---|---|
| `alerts.source` | Where serious production errors that become GitHub issues are read from, `sentry`, `glitchtip` or `command` (your own script); without `alerts` nothing is read. Example: `sentry`. | not set | yes |
| `alerts.url` | With `sentry` or `glitchtip`: the https address of that tool, the only host its key is sent to. Example: `https://sentry.io`. | not set | no |
| `alerts.organization` | With `sentry` or `glitchtip`: the short name of your organization in that tool. Example: `acme`. | not set | no |
| `alerts.project` | With `sentry` or `glitchtip`: the short name of the project in that tool. Example: `shop`. | not set | no |
| `alerts.command` | With `command`: the command of one line that prints one alert per line as JSON. Example: `node scripts/alerts.mjs`. | not set | no |
| `alerts.secrets` | With `command`: the names of the only secrets the command gets. Example: `["MY_TOOL_TOKEN"]`. | not set | yes |
| `alerts.environment` | Only errors of this environment count. Example: `production`. | not set (production) | no |
| `alerts.everyMinutes` | How often the tool is read: 15, 30, 60, 360 or 1440 minutes. Example: `30`. | not set (60) | yes |
| `alerts.minEvents` | How often an error must have happened before it gets a ticket. | not set (10) | no |
| `alerts.maxNewPerDay` | The most new tickets in 24 hours. | not set (3) | no |
| `alerts.maxOpen` | The most open tickets from alerts at one time. | not set (10) | no |
| `alerts.publicTickets` | Writes the tickets also when the repository is public, where everyone can see where production breaks. | not set (false) | no |

## Services

| Setting | What it does | Default | Install again |
|---|---|---|---|
| `environments.resources.<name>.local.pack` | Starts a local stand-in for a service your tests need, from this pack. Example: `container@1`. | not set | yes |
| `environments.resources.<name>.local.<input>` | A setting of that pack, such as its image or port. Example: `port: 5432`. | not set | yes |
| `environments.needs.<name>.type` | Asks the profile for a service of this type. Example: `postgres`. | not set | yes |
| `environments.profile` | The profile that decides how each need is provided. Example: `local-only`. | not set | yes |
| `environments.profileSha256` | The sha256 of the profile file, so a changed profile is noticed. | not set | yes |
| `environments.packs.<name>` | The folder hash of a pack of your own in `zforge-packs/`. | not set | yes |

## Network

| Setting | What it does | Default | Install again |
|---|---|---|---|
| `network.mode` | Limits which hosts the zforge workflow lets the code of a change reach (Claude Code only, not in `zforge run`): under `enforce` the install, tests, build and format reach only the hosts of `network.deps` and `network.tests`, the agent only its model provider and GitHub, the app under AI review only its own machine; `report` refuses no host and records what it would refuse, but the agent and these runs are already separate accounts without `sudo` or Docker; `off` is no limit. | not set (off) | yes |
| `network.deps` | Hosts the dependency install may reach under `enforce` (`registry.npmjs.org` is added for TypeScript and JavaScript). | not set (none) | yes |
| `network.tests` | Hosts the tests, build and format runs may reach under `enforce`. | not set (none) | yes |
| `network.deploy` | Hosts a deploy is expected to reach (a note for readers: the deploy is not limited and is not held to this list). | not set (none) | yes |

## Other

| Setting | What it does | Default | Install again |
|---|---|---|---|
| `securityScan.secrets` | A key or password in a commit of a change holds the change until a person allows it (`stop`), is only listed (`warn`) or is not looked for (`off`). | stop | no |
| `securityScan.packages` | A package with a serious known problem that a change brings in holds the change until it is repaired or a person allows it (`stop`), is only listed (`warn`) or is not looked for (`off`). | stop | no |
| `branchUpdate.auto` | zforge merges the default branch into the branch of a change by itself when it falls behind. | true | no |
| `mergeLine.enabled` | After a person comments `/zforge merge` on a finished change, zforge lands such changes one after another; `false` leaves every merge to a person. | true | yes |
| `mergeLine.repairLines` | At a turn of the merge line, zforge also lands its own tested and reviewed repair without a second `/zforge merge`, up to this many added and removed lines (0 to 200, and 100 characters for each); `0` always asks. | 40 | no |
| `numberedFiles[].files` | File patterns of files whose name begins with a number, such as migrations, which zforge gives a free number in each folder before a deploy; leave it out when a tool links these files to each other. Example: `["migrations/*.sql"]`. | not set | no |
| `numberedFiles[].afterDeploy` | What happens when a file that was already deployed needs a new number: `ask` waits for a person, `renumber` renames it, for a test database that is built anew at each deploy. Example: `renumber`. | not set (ask) | no |
| `telemetry.optIn` | Reserved: nothing reads it today. | false | no |
| `thirdParty[].name` | The name of a reviewed third-party component, which `validate-config` checks. Example: `image:postgres`. | not set | no |
| `thirdParty[].version` | Its exact version. | not set | no |
| `thirdParty[].license` | Its licence. Example: `MIT`. | not set | no |
| `thirdParty[].reviewedAt` | The day it was reviewed, after which `validate-config` fails once 180 days have passed. Example: `2026-12-09`. | not set | no |
| `thirdParty[].source` | The https address it comes from. | not set | no |

## Secrets

The command asks for the value; never put it on the command line. You only need the sign-in secret of your `auth`.

| Secret | Needed when | Command |
|---|---|---|
| `ANTHROPIC_API_KEY` | `auth: anthropic-key` | `gh secret set ANTHROPIC_API_KEY --repo <owner>/<repo>` |
| `CLAUDE_CODE_OAUTH_TOKEN` | `auth: claude-licence` | `gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo <owner>/<repo>` |
| `OPENROUTER_API_KEY` | `auth: openrouter-key` | `gh secret set OPENROUTER_API_KEY --repo <owner>/<repo>` |
| `COPILOT_GITHUB_TOKEN` | `auth: copilot-licence` | `gh secret set COPILOT_GITHUB_TOKEN --repo <owner>/<repo>` |
| `JIRA_API_TOKEN` | `jira.tickets: true` | `gh secret set JIRA_API_TOKEN --repo <owner>/<repo>` |
| `JIRA_EMAIL` | `jira.tickets: true` without `jira.email` | `gh secret set JIRA_EMAIL --repo <owner>/<repo>` |
| `ALERTS_TOKEN` | `alerts.source` is `sentry` or `glitchtip` | `gh secret set ALERTS_TOKEN --env zforge-alerts --repo <owner>/<repo>` |
| each name in `alerts.secrets` | your alerts command needs it | `gh secret set <NAME> --env zforge-alerts --repo <owner>/<repo>` |
| `ZFORGE_GITHUB_APP_KEY` | `github.app` is set and not `enabled: false` (optional: without it zforge posts as `github-actions`) | `zforge identity` |
| the name in `agents[].secret` | `auth: openai-compatible` | `gh secret set <NAME> --repo <owner>/<repo>` |
| each name in `deploy.secrets` | your deploy command needs it | `gh secret set <NAME> --env <environment> --repo <owner>/<repo>` |

`auth: copilot-org` needs no secret.

## Labels

| Label | Needed when | Command |
|---|---|---|
| `zforge` | always: it starts a change | `gh label create zforge --repo <owner>/<repo>` |
| `zforge:spec-approved` | a gate list has `spec` | `gh label create zforge:spec-approved --repo <owner>/<repo>` |
| `zforge:plan-approved` | a gate list has `plan` | `gh label create zforge:plan-approved --repo <owner>/<repo>` |
| `zforge:deploy-approved` | `deploy.approval: label` | `gh label create zforge:deploy-approved --repo <owner>/<repo>` |
| `zforge:local` | `localHarnesses` is not empty | `gh label create zforge:local --repo <owner>/<repo>` |
| `zforge:ai-review-override` | optional: a person accepts an AI review as it is | `gh label create zforge:ai-review-override --repo <owner>/<repo>` |
| `zforge:small` | optional: `smallTickets.enabled` and the AI review are on | `gh label create zforge:small --repo <owner>/<repo>` |

## Repository settings

- **Allow GitHub Actions to create and approve pull requests.** Open `https://github.com/<owner>/<repo>/settings/actions` and turn it on under "Workflow permissions". Without it zforge cannot open its pull request.
- **Deploy environment.** Open `https://github.com/<owner>/<repo>/settings/environments` and create the environment named in `deploy.environment`. With `deploy.approval: environment`, add required reviewers to it, or every deploy is refused.
- **Branch protection.** Open `https://github.com/<owner>/<repo>/settings/branches` and protect the default branch: require a pull request with code-owner review, require status checks, and block direct pushes. See [Protect the default branch](guides/set-up-by-hand.md#protect-the-default-branch).

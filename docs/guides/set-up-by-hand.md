<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Set up zforge by hand

This page gets zforge into your project one step at a time.

Most people do not need it: `zforge setup` does this work for you ([Get started](../get-started.md)). Use this page if you cannot run `zforge setup`, you are not an admin of the repository, or you want to see each step.

Three words used here. A ticket is the issue that describes a change. A gate is a point where zforge waits for a person's approval. The tier of a change is its risk level: low, medium or high.

## What you need

Check these first. On a private repository on a free GitHub plan, GitHub may not offer branch rules, required reviewers or environment secrets. Without admin rights you cannot change the settings below, so give an admin this page.

1. **Agent sign-in.** One repository secret, or none for one Copilot option. See [Choose how the agent signs in](sign-in.md). Use a key or token that has a low spending limit and is used only for zforge.
2. **A protected default branch.** See [Protect the default branch](#protect-the-default-branch). This is not optional: the agent may run `git push origin HEAD`, and only the branch rule keeps the default branch safe.
3. **A way to approve deploys,** if zforge deploys your project. See [Deploy a change](deploy.md).
4. **Pull requests from GitHub Actions.** The repository setting "Allow GitHub Actions to create and approve pull requests" must be on.
5. **Your own CI.** CI means the checks that run on your pull requests. Commits and pull requests that zforge makes with `GITHUB_TOKEN` do NOT trigger the client's own CI, the checks your project already has. So required checks stay unfinished on `zforge/*` pull requests until one of these happens:
   - (a) A person starts CI when the change is ready: close and reopen the pull request, or push an empty commit to its branch. RECOMMENDED: (a). zforge then needs no extra long-lived credential.
   - (b) You give zforge a GitHub App or token of its own for its pushes and pull requests.
   - (c) You do not require checks on `zforge/*` branches.

   To let zforge read your checks before review and deploy, see [Use your own CI](your-ci.md).
6. **Short-lived runners.** GitHub-hosted runners are fine. A self-hosted runner must be ephemeral, which means it is thrown away after one job.
7. **Tools on your computer.** [Node 22](https://nodejs.org) or later, git, and the [GitHub CLI](https://cli.github.com) signed in with `gh auth login`, then `gh auth refresh -s workflow`.
8. **A second code owner,** if your branch rule requires code owner review from admins too. You cannot approve your own install or update pull request.

## Install the `zforge` command

```bash
gh release download v2.4.1 --repo iAveshh/zenith-forge --pattern zenith-forge-2.4.1.tgz --dir zforge-2.4.1
npm install -g ./zforge-2.4.1/zenith-forge-2.4.1.tgz
```

Run the second only when the first worked. A file that is already there stops the first: delete the folder `zforge-2.4.1` and run it again.

To check first that this repository's release workflow built the file, run these in place of the two above:

```bash
gh release download v2.4.1 --repo iAveshh/zenith-forge --pattern "zenith-forge-2.4.1.tgz*" --dir zforge-2.4.1
gh attestation verify ./zforge-2.4.1/zenith-forge-2.4.1.tgz --bundle ./zforge-2.4.1/zenith-forge-2.4.1.tgz.sigstore.json --repo iAveshh/zenith-forge --signer-workflow iAveshh/zenith-forge/.github/workflows/release.yml --source-ref refs/tags/v2.4.1 --deny-self-hosted-runners
npm install -g ./zforge-2.4.1/zenith-forge-2.4.1.tgz
```

Run each command only when the one before it worked.

A release from 2.4.1 on also holds the signed proof, `zenith-forge-<version>.tgz.sigstore.json`, which the first command downloads too and `--bundle ./zforge-<version>/zenith-forge-<version>.tgz.sigstore.json` names. Releases 2.4.0 and older have no such file: leave `--bundle` out, and `gh` asks GitHub for the proof.

If you cannot install globally, clone the zenith-forge repository and run `npm ci` and `npm run bundle` in it. Then write `node <zforge folder>/dist/zforge-member.mjs` wherever this page says `zforge`.

## Put zforge into your project

1. In a clean checkout of your project, create a branch: `git switch -c zforge-onboarding`.
2. Run the install from that folder:

   ```bash
   zforge install --harness claude-code --target . --client "<project name>" --owner @<org>/<team>
   ```

   The harness is the agent program. For Copilot, read [Use GitHub Copilot](copilot.md) first. `--owner` can be `@user` or `@org/team`. You should see a list of files marked `written`, some warnings, and `next:` lines that name the secret to set.
3. Open `zforge.yaml` and resolve each `# TODO`:
   - `stack.testCommand`, and `buildCommand` and `installCommand` if you need them. Each must be one plain command, without `; | & $ < > ( ) * ,` or backticks. Together, test and build must cover all your required CI checks, including lint and format. Anything the install command writes must be committed or in `.gitignore`.
   - `deploy.command`: the command that deploys. A new file holds a placeholder that fails, and medium and high risk include a deploy. To have no deploy, add this block at the top level of `zforge.yaml`. The placeholder command can then stay.

     ```yaml
     gates:
       medium: [spec, plan]
       high: [spec, plan]
     ```

   - `reviewers`: the GitHub logins that approve high-risk changes.
   - `tiers.rules`: replace the example path with your risky folders.
4. Run `zforge install --target .` again. The commands, the deploy environment and `deploy.secrets` are written into the workflow. You should see `written .github/workflows/zforge.yml` if you changed one of them. `validate-config` does not notice when you skip this step.
5. Check the file: `node .zforge/zforge.mjs validate-config`. You should see `ok`. `ok` does not cover the deploy command.
6. Run `node .zforge/zforge.mjs settings`. Under `Needs your attention`, fix every `invalid:` line, such as `invalid: deploy.command`.
7. Commit, push, open a pull request and merge it. zforge reads its settings only from the default branch.

All settings are listed in [Settings](../settings.md).

## Set up GitHub

If you are an admin, you can now run `zforge setup`: it adds what is missing and asks first. Or do it yourself:

1. Set the secret that the install named. The command asks for the value:

   ```bash
   gh secret set ANTHROPIC_API_KEY --repo <owner>/<repo>
   ```

2. Create the labels. A label is a tag on an issue or pull request; zforge uses them as start and approval signals.

   ```bash
   gh label create zforge --repo <owner>/<repo>
   gh label create zforge:spec-approved --repo <owner>/<repo>
   gh label create zforge:plan-approved --repo <owner>/<repo>
   gh label create zforge:deploy-approved --repo <owner>/<repo>    # only with deploy.approval: label
   gh label create zforge:local --repo <owner>/<repo>              # only with localHarnesses
   gh label create zforge:ai-review-override --repo <owner>/<repo> # AI review: to overrule it
   gh label create zforge:small --repo <owner>/<repo>              # small tickets, with the AI review on
   ```

3. Open `https://github.com/<owner>/<repo>/settings/actions`. Under "Workflow permissions", turn on "Allow GitHub Actions to create and approve pull requests". Save. An organisation may need to allow this first.
4. Protect the default branch, as below.
5. If zforge deploys, open `https://github.com/<owner>/<repo>/settings/environments`. Create the environment named in `deploy.environment` (default `staging`). Add required reviewers, and add each secret of `deploy.secrets` there.

## Protect the default branch

1. Open `https://github.com/<owner>/<repo>/settings/rules` and create a branch ruleset for the default branch. Classic rules are under `.../settings/branches`.
2. Require a pull request before merging, with at least one approval. If only one person can write to the repository, require 0 approvals: nobody can approve their own pull request.
3. Require review from code owners, if there is a second code owner.
4. Turn on "Dismiss stale pull request approvals when new commits are pushed". An early approval then does not cover later code.
5. Block force pushes and branch deletion. Let nobody bypass the rule, admins included.
6. Require status checks if your CI should block merges. Read point 5 of [What you need](#what-you-need) first.

With step 4, a deploy adds a commit to the pull request, so approve once more before you merge. On high-risk changes, this setting with a deploy has had little real testing: see [Status](../status.md).

## Check the project

```bash
zforge check
```

It changes nothing. It reads your default branch and settings, and prints each fact as `ok`, `missing`, `warning` or `unknown`, with a fix. To check only stale approvals: `node .zforge/zforge.mjs validate-config --remote --repo <owner>/<repo>`.

Now [open your first ticket](../daily-use.md). A person with write, maintain or admin access must add the `zforge` label. Custom roles and logins with `_` are refused.

## What the install writes

- `zforge.yaml`, only if absent. It is never overwritten.
- `.github/workflows/zforge.yml`, `.zforge/` (the tool, shared shell code and a record of the install) and the ticket form `.github/ISSUE_TEMPLATE/zforge-change.yml`.
- Agent files under `.claude/`, or `.github/skills` and `.github/agents` for Copilot. Your `.claude/settings.json` is merged, and your own values win, except `advisorModel` when `advisor.model` is set.
- A marked block in `AGENTS.md`, and one line in `CLAUDE.md` or `.github/copilot-instructions.md`.
- A marked block in `.prettierignore` if you use Prettier. With ESLint, add `.zforge/**` to its ignores yourself. With Spring's `nohttp` check, which reads every file, leave `.zforge`, `.claude`, `zforge-evidence` and `zforge-work` out of it yourself.

zforge uses `zforge-work/` for temporary files. Your repository must not track anything there.

### CODEOWNERS

CODEOWNERS is GitHub's file that says who must review which paths. With `--owner`, the install writes a marked block into the CODEOWNERS file GitHub already reads, and moves it to the end. These paths get your owner:

- zforge: `/.zforge/`, `/zforge-packs/`, `/zforge.yaml`
- Agents: `/.claude/`, `/.agents/`, `/AGENTS.md`, `/CLAUDE.md`, `/.mcp.json`
- Copilot: `/.github/skills/`, `/.github/agents/`, `/.github/hooks/`, `/.github/copilot/`, `/.github/copilot-instructions.md`, `/.github/instructions/`, `/.github/mcp.json`
- OpenCode (kept protected): `/.opencode/`, `/opencode.json`, `/opencode.jsonc`
- Workflows and owners: `/.github/workflows/`, `/.github/actions/`, `/.github/scripts/`, `/.github/CODEOWNERS`, `/CODEOWNERS`, `/docs/CODEOWNERS`
- Git and packages: `/.gitattributes`, `/.gitmodules`, `/.npmrc`, `/.yarnrc*`, `/bunfig.toml`
- Update and lint tools: `/.github/dependabot.yml`, `/.github/dependabot.yaml`, `/.github/renovate.json`, `/.github/renovate.json5`, `/renovate.json`, `/renovate.json5`, `/.renovaterc`, `/.renovaterc.json`, `/.github/zizmor.yml`, `/.github/zizmor.yaml`, `/zizmor.yml`, `/zizmor.yaml`, `/.github/actionlint.yml`, `/.github/actionlint.yaml`

A linked CODEOWNERS outside `.github/` gets no rules; the warning says how to add them. Without `--owner` there is no block, and only zforge's own check guards these paths. Do not skip it on a real project.

## Run the install again

`zforge install --target .` is enough: it remembers the rest. A managed file you edited is skipped with a warning; `--force` overwrites it. Change sign-in in `zforge.yaml`, not with a flag: the install refuses a flag that differs.

Other flags: `--auth`, `--model`, `--default-branch`, `--pins`. Exit code 1 means the install refused and wrote nothing. It refuses when its list of reviewed dependencies is more than 180 days old.

## Links in your agent files

`CLAUDE.md`, `AGENTS.md` and `.github/copilot-instructions.md` may link to one another. `.claude/skills` and `.claude/agents` may link to a folder under `.agents/`, `.claude/`, `.github/skills/` or `.github/agents/`. The install keeps the link and writes its target. Any other link stops the install, and `.claude/settings.json` must be a real file.

## Suggestions from your `.github` folder

The install reads your workflows, issue forms and Dependabot file. It prints `suggest:` lines, for example for `ci.requiredChecks`, Conventional Commits titles, service stand-ins or high-risk paths. It never writes them for you. Check each one before you add it.

## Action pins

The workflow uses GitHub actions pinned to a commit SHA, so their code cannot change under you. Each release ships the SHAs, so you need to do nothing. Self-hosted runners must be version 2.327.1 or later.

To use other SHAs:

1. Look up each one, for example `gh api repos/actions/checkout/commits/v7 --jq .sha`.
2. Write them to a file outside your project:

   ```json
   {
     "actions/checkout@v7": "<40-hex sha>",
     "actions/setup-node@v7": "<40-hex sha>",
     "actions/upload-artifact@v7": "<40-hex sha>"
   }
   ```

   With `stack.tools`, you can also pin `actions/setup-python@v7`, `actions/setup-java@v6`, `actions/setup-go@v7` and `actions/setup-dotnet@v6`.
3. Run `zforge install --target . --pins <file>`. The install remembers these pins.

To return to the shipped SHAs: `zforge install --target . --pins shipped`. Do not edit other lines of the workflow by hand.

## See also

- [Choose how the agent signs in](sign-in.md)
- [Deploy a change](deploy.md)
- [Security](../security.md)
- [Troubleshooting](../troubleshooting.md)

<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <b>Get started</b> · <a href="daily-use.md">Daily use</a> · <a href="best-practices.md">Best practices</a> · <a href="how-it-works.md">How it works</a> · <a href="technical-overview.md">Technical overview</a> · <a href="security.md">Security</a> · <a href="README.md">All pages</a></p>

# Get started: from nothing to your first merged ticket

At the end of this page, zforge is set up in your project and an AI agent's first change is merged.

A few words first. A **ticket** is a GitHub issue that asks for one change. The **spec** says what will be built, and the **plan** says how. A **gate** is a point where zforge waits for a person. You approve a gate with a **pull request label**, a label you add to the pull request.

zenith-forge is early. Version 2 has run whole tickets on real GitHub in trial repositories, not yet for a client. Copilot has been tested offline only. See [status](status.md).

## Before you start

- A GitHub repository with GitHub Actions and at least one commit on its default branch. A project that is only on your computer: commit it, then put it there with `gh repo create --source . --private --push`.
- Write access to it. Admin access too, or an admin who runs one command for you.
- [Node 22](https://nodejs.org) or later, git and the [GitHub CLI](https://cli.github.com).
- An Anthropic API key or a Claude subscription. Agent runs cost money or use: see [what it costs](../README.md#what-it-costs).
- Claude Code on your computer, only for a subscription token (answer `2` below) or for runs on your own computer (answer `3`).

A private repository on a free, Pro or Team plan may not offer two protections. One is a rule that protects the main branch. The other is required reviewers for a deploy. Read [security](security.md) before you accept that.

## Set up

1. Sign in to GitHub. `gh` prints that you are logged in.

```bash
gh auth login
gh auth refresh -s workflow
```

2. Install zforge. `gh` must be signed in with a login that can read `iAveshh/zenith-forge`. `zforge --version` then prints a version. You can delete the downloaded folder afterwards.

```bash
gh release download v2.4.1 --repo iAveshh/zenith-forge --pattern zenith-forge-2.4.1.tgz --dir zforge-2.4.1
npm install -g ./zforge-2.4.1/zenith-forge-2.4.1.tgz
```

Run the second only when the first worked. The download goes into a new folder in the one you are in.

3. In a clone of your project, start the setup. Your checkout is not changed.

```bash
zforge setup
```

4. Answer the questions. Enter takes the answer in brackets. Some questions appear only for some projects. The table below shows them.

| zforge asks | A good answer |
|---|---|
| `Use these commands? [Y/n]` (it guessed your commands) | read them, then Enter if they are right. `n` to type your own |
| If it found no install command: `Command that installs its dependencies first (press Enter for none):` | the command, or Enter for none |
| After `n`: `Command that runs all the tests [npm test]:`, `Command that installs dependencies first [npm ci] (- for none):`, `Command that builds the project` | Enter keeps the command in brackets. `-` means none (not for tests) |
| If no test command was found (also when `package.json` has no test script that works): `Command that runs all its tests:`, `Command that installs its dependencies first` | your commands, such as `npm test` and `npm ci`. Enter takes the install command in brackets, if there is one |
| `Command that checks lint [npm run lint] (- for none):`, `Command that checks types [...] (- for none):` (when zforge found one) | Enter if the command is right. It must only report, not change files. `-` leaves the check out |
| `Type 1, 2 or 3 [1]:` (who runs the agents) | `1` for an API key, `2` for one person's subscription, `3` for each member's own computer |
| `Type the command that deploys, or press Enter for no:` | Enter, for a first try |
| `Use the label? [y/N]` (a deploy, on a plan without required reviewers) | read [deploy](guides/deploy.md) first. Enter stops the setup |
| `Have a person approve every change in them? [Y/n]` (risky folders) | Enter. After `n`, type the folders, or Enter for none |
| `Give each such file a free number? [Y/n]` (numbered files, such as migrations) | Enter. Answer `n` if a tool links these files to each other or lists their names ([numbered files](guides/numbered-files.md)) |
| `Who approves changes in those folders and deploys?` then `Their logins [you]:` | your GitHub login or a teammate's. These people also approve deploys |
| `Their GitHub login (press Enter for nobody):` (answer `3` with risky folders) | someone else's login: you cannot approve your own pull request |

For answer `2`, run `claude setup-token` in another terminal first, signed in with an account kept for this, not your own: its subscription pays for every run. You paste that token later.

A test command must be one plain command, without `;`, `|`, `&`, `$` or redirects. If your project has no tests yet, type `true`. Every change then counts as tested, so zforge has no proof that the change works. Add a real test command soon: `zforge settings set stack.testCommand '<command>'`.

**Lint and types.** With one of these commands set, zforge runs it on every change. Only problems the change brings in stop it: the agent gets two rounds to repair them, then a person decides. Problems your project already had are only counted. A line that starts with `!` says why zforge found no command, or what to watch out for in one it found. To add one later: `zforge settings set stack.lintCommand '<command>'` (or `stack.typeCommand`). More: [lint and type checks](daily-use.md#lint-and-type-checks).

5. Read the list under `I will change these GitHub settings with your login`. It holds labels, secrets and similar settings. zforge only adds.
6. At `Make these changes and open the pull request with zforge's files? [y/N]`, type `y`.
7. When `gh` asks for the secret, paste your API key or token. It goes straight to GitHub. You then see `Opened pull request` with its address.

**Not an admin?** zforge lists the settings for an admin and asks `Open the pull request? [Y/n]`. After the merge, the admin runs `zforge setup`.

## Merge the setup

1. Open the pull request. Read `zforge.yaml`. The other new files belong to zforge.
2. Merge it, and press **Delete branch** there. If your branch already requires an approval, ask someone else: you cannot approve your own pull request.
3. Run `git pull` in your clone.
4. Run `zforge setup` again. It lists what is still missing, such as the branch rule. If it asks `Go ahead? [y/N]`, type `y`.
5. You see `zforge is set up` and the address for your first ticket.
6. Run `zforge check`. Each line should say `ok`. Fix every `missing` line that is not marked optional. Read each `warning` and run its fix if it applies to you. `unknown` means your login or plan could not read it.

zforge also runs by itself for a moment every day: it starts a change that still waits to be merged, if there is one, and checks its own settings once a week. Without such a change no AI agent runs. With `mergeLine.enabled: false` it runs once a week only, without an AI agent: it checks its own settings.

zforge's pull requests and comments show `github-actions[bot]` as their author. To give them zforge's name and logo, see [zforge's name and logo](guides/identity.md).

## Your first ticket

1. Open the address from the setup. It opens the zforge ticket form.
2. Write something small. For example:

```text
Title: Add a version endpoint

Problem: We cannot tell which version is running.
Desired outcome: GET /version returns the version from package.json.
Acceptance criteria:
1. GET /version answers with status 200.
2. The body holds the version from package.json.
```

3. Add the label `zforge` and submit. A workflow run starts in the Actions tab.

   For a very small change, you can also add `zforge:small` before you approve the spec ([small tickets](guides/small-tickets.md)).

   **Answer `3` only:** no agent runs on GitHub. Run `zforge run --issue <number>` again after each approval. Run it too whenever a zforge comment says `Your turn: run the next step on your computer.` See [local runs](guides/local-runs.md).
4. Wait for a pull request from zforge. An agent step takes minutes, and one agent run stops after 20 minutes at most. What a stopped build had done is saved on the branch, and the next run goes on from it.
5. Read `spec.md` in `zforge-evidence/issue-<number>/` on that pull request. Read its open questions too: approving answers those that say "If you approve". A question under "Needs an answer" must be answered first, with `/zforge revise <answer>` ([open questions](daily-use.md#open-questions-of-a-spec)).
6. Add the label `zforge:spec-approved` to the **pull request**, not the issue. A review approval does not count.
7. Wait for the comment `Plan ready`. Read `plan.md`, then add `zforge:plan-approved`. A low-risk change skips this gate.
8. Wait. The agent builds and verifies, and zforge runs your tests itself.
9. With Claude Code, an AI reviewer then comments on the pull request. It loops with the builder until it posts `AI review: approved, nothing open.` If it asks for a decision, see [decisions](daily-use.md#when-the-ai-reviewer-asks-for-a-decision).
10. Wait for the comment `The change is built and its checks passed`, or `Ready for review: high-risk change`. A high-risk change or a deploy asks you for one more step, and the comment says which.
11. Read the diff. If GitHub asks for a review, approve the pull request. If the change was deployed, approve after the deploy: the deploy adds a commit that can dismiss an earlier approval. Then merge. The merge closes the issue.

Your first change is merged. Before you give zforge work that matters, read [best practices](best-practices.md).

## If your own checks do not start

GitHub does not start your workflows for commits that zforge pushes. If your main branch requires checks, close the pull request and reopen it. The checks then start. [Your CI](guides/your-ci.md) shows how to make zforge read them.

## On Windows

The setup commands are the same. For runs on your own computer, read [local runs on Windows](guides/local-runs.md#on-windows).

## See also

- [Daily use](daily-use.md)
- [Best practices](best-practices.md)
- [How it works](how-it-works.md)
- [Troubleshooting](troubleshooting.md)
- [Set up by hand](guides/set-up-by-hand.md)

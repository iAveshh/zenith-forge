<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <a href="daily-use.md">Daily use</a> · <a href="best-practices.md">Best practices</a> · <a href="how-it-works.md">How it works</a> · <a href="technical-overview.md">Technical overview</a> · <a href="security.md">Security</a> · <a href="README.md">All pages</a></p>

# Fix a problem

Find what you see, then follow the fix.

Start here: run `zforge check` in your clone. It changes nothing and prints the fix under each line that is not `ok`. Each workflow run also logs what the agent said and what it was denied.

## `zforge setup` stops

| You see | Fix |
|---|---|
| `sign in first: gh auth login` | run `gh auth login` |
| `this folder is not in a git repository` | go to your project, clone it with `gh repo clone <owner>/<name>`, or pass `--repo` |
| `this project is not on GitHub yet` | commit it, run `gh repo create --source . --private --push`, then setup again; if it is on GitHub, pass `--repo` |
| `origin is not a GitHub repository` | zforge works only with github.com; pass `--repo` |
| `unknown option`, `takes only options` or `needs a value` | `zforge setup --help` lists the options |
| `I could not tell how this project's tests are run` | add `--test <command>`; a `package.json` without a test script that works counts too |
| `Not finished: the secret ... is not set` | run the `gh secret set` command it names, or `zforge setup` again after the merge |
| `Not finished: whether the secret ... is set could not be read` | run `zforge setup` again after the merge |
| `your GitHub login may not change workflow files` | run `gh auth refresh -s workflow`, then setup again |
| `has no commit on main yet` | push a first commit |
| `your login cannot write to <repo>` | ask for write access |
| `<repo> is a fork` | run it in a clone of the original, or pass `--repo` |
| `is not one plain command` | put the steps into one script and give that |
| `there is no terminal to ask on` | add the flag it names |
| `has a zforge.yaml on main that zforge setup did not write` | move that file away on your default branch |
| `Your login is not an admin` | an admin runs `zforge setup` after the merge |
| `your organisation does not allow it` | an organisation owner turns on "Allow GitHub Actions to create and approve pull requests" |
| `GitHub does not take required reviewers for environment` | your plan has none, or a reviewer cannot read the repository; see [deploy](guides/deploy.md) |
| `GitHub plan does not offer one for private repositories` | there is no branch rule on this plan; see [security](security.md) |

## Nothing happens after you label a ticket

- The comment says the `zforge` label was added by someone without write access. A person with write access must remove the label and add it again. Custom organisation roles and logins with `_` (Enterprise Managed Users) are refused even with write access.
- No pull request appears. Turn on **Settings, Actions, General, Allow GitHub Actions to create and approve pull requests**, then add the label again.
- The log says `secret ... is empty`. Set it with `gh secret set <name> --repo <owner>/<repo>`.
- No run starts at all. Check that the setup pull request is merged.

## An approval label does nothing

- Add it to the pull request, not the issue.
- The person needs write access, and bots do not count.
- The spec, plan or ticket changed after the label. Remove it and add it again.
- A question of the spec needs an answer. Comment `/zforge revise <answer>`. When that is refused, answer in `spec.md` on the branch and comment `/zforge` ([open questions](daily-use.md#open-questions-of-a-spec)). Then remove the label and add it again if zforge says so.
- For `zforge:deploy-approved`, the label must come after the latest verification. Remove it and add it again.
- A high-risk change also needs the reviewer's approval, then a `/zforge` comment.

## The run stops with a comment

A comment about a stop starts `zforge stopped: ...` and says in a box what to do. The table below is for more help.

| The comment or log says | Fix |
|---|---|
| `re-run the zforge install and commit the workflow` | you changed commands, agent or sign-in by hand; run `zforge install --target .` and merge the result. `zforge settings set` does this for you |
| `zforge stopped: this run still had the workflow from before zforge was installed again on ...` | comment `/zforge`. If it comes back, run `gh pr update-branch <number>` once |
| `zforge stopped: protected files ... differ from ...` | comment `/zforge update`; if workflow files changed, run `gh pr update-branch <number>` |
| `zforge stopped: the last step made no progress ...` | when the build or verification asked something, answer in a comment on the pull request, then comment `/zforge`. For a spec or plan step, correct the ticket. Else read the run log and comment `/zforge` |
| `zforge stopped: this run used all its rounds ...` | comment `/zforge` |
| `zforge stopped: ... points of /zforge fix have no answer` | the fix run did not answer every point of your `/zforge fix`: read the list, then comment `/zforge` to try again (at most twice), or write a new `/zforge fix` that says it more clearly |
| `This change was taken out of the merge line:` a `/zforge fix` still has points without an answer | as in the row above, then comment `/zforge merge` again |
| `zforge stopped: the run failed ...`, with a link to the run | open the linked run, then comment `/zforge` (before the pull request exists: remove the label `zforge` from the issue and add it again; a failed `/zforge revise` or `/zforge fix`: comment that command again; a failed CI fix round: comment `/zforge fix <what to do>`) |
| `... the agent reached its limit of steps before it finished` | comment `/zforge`. For a build or fix, the comment says whether the unfinished work is on the branch; the next run goes on from it. When it says the work was not saved, it names the reason. A stopped `/zforge fix` with work on the branch is given back: `/zforge` runs it again with all its points |
| `... the agent was stopped after 20 minutes, before it finished` | try the stage again, as in the failed-run row |
| `zforge stopped: the Claude licence reached its ... limit` (or `account`) | see [a usage limit](#a-usage-limit) |
| `zforge stopped: the deploy environment is not ready, so nothing was deployed` | add required reviewers to the environment. If your GitHub plan has none, `deploy.approval: label` is the [weaker way](guides/deploy.md#with-a-label-weaker) |
| `zforge stopped: a reviewer said STOP` (or `the advisor said STOP`) | change what it is about with `/zforge fix` (`/zforge revise` for the spec or plan), or overrule with `/dismiss stop <reason>`, then `/zforge` |
| `zforge stopped: the deploy failed` | check whether the version from before still runs. See [after the deploy](guides/deploy.md#after-the-deploy) |
| `Not marked as verified yet.` | follow the reason and the next step that the comment names; for failing tests it names them |
| `zforge stopped: the AI review is paused after round ...` | the comment lists the ways on; see [AI review](guides/ai-review.md) |
| any other `nothing was deployed` | do what the box says; open the run log |

## The security scan holds a change

**Why.** The change has a leaked key or a serious package problem, or a scan gave no result. zforge merges and deploys nothing until that is settled. Do not merge it by hand: GitHub's own button is not blocked.

| You see | Why | What to do |
|---|---|---|
| `zforge stopped: this change contains a leaked key` | a key or password is in a commit | replace it at its provider, then comment `/zforge allow <id> <reason>` |
| `zforge stopped: this change brings in a package with a known problem` | the change adds or moves to such a version | take another version or package and push, or `/zforge allow <id> <reason>` |
| `zforge stopped: this change names a package that its lock file does not hold` | the lock file is behind | update the lock file and push |
| `zforge stopped: this change has a package file that can no longer be read` | the file is broken | repair it, or make the lock file again, and push |
| `zforge stopped: ... could not run` | the scan gave no result. It is never shown as clean | comment `/zforge`. The comment gives the reason |
| `zforge stopped: new commits were not scanned yet` | the scan has not seen them | comment `/zforge` |

More: [the security scan](guides/security-scan.md).

## The change no longer fits the short road

**Why.** A change with `zforge:small` grew past the limits, touches a file it may not, or lost the label. The comment names any other reason. zforge stops after the build and merges and deploys nothing.

| You see | What to do |
|---|---|
| `This change no longer fits the short road` | add `zforge:plan-approved` to accept it as built. Add it after that comment. When a smaller change would help, the comment also offers `/zforge fix` |
| You added the label and nothing happens | remove it and add it again, after the comment. Only a person who may approve counts |
| In a local run: `needs Git 2.41 or later` | update Git and run again |

More: [small tickets](guides/small-tickets.md#when-the-change-turns-out-larger).

## A usage limit

**Why.** The Claude account or licence ran out of use for a while. Your change is not at fault, and the stop uses up no fix round or redraft when the comment says so.

| You see | What to do |
|---|---|
| `zforge stopped: the Claude licence reached its ... limit` (or `account`) | wait for the reset time in the comment, then comment `/zforge`. A run started earlier stops again |
| The same, before a pull request exists | after the reset, remove the label `zforge` from the issue and add it again |
| The same, in `zforge run` | run the same command again after the reset ([local runs](guides/local-runs.md#when-zforge-refuses-to-push)) |

## A numbered file

With [`numberedFiles`](guides/numbered-files.md) set.

| zforge says | Fix |
|---|---|
| `a numbered file that was deployed to ... needs a person` (the run log says `await-numbers`) | the file needs a new number, and your deploy environment may have run it under the old one. Rename the entry in its migration table to the name in the comment (or reset that database), then comment `/zforge update renumber`. Or take the change out of the line with `/zforge merge off` and sort it out by hand |
| `numbered files of this change need a new number` | nothing was deployed. Comment `/zforge update` |
| `zforge cannot give a numbered file of this change a free number` | rename the file by hand on the change's branch to a number higher than the default branch has, push, then comment `/zforge` |
| the change was not merged because of its new number | zforge could not accept the renaming, for example because another deployed change was closed meanwhile. Look at the file names, then comment `/zforge merge` again |

The run says `await-numbers` while it waits for you; no agent runs.

## The guard failed

The comment says `zforge stopped: the agent changed protected files or git's own state.` The agent changed `.zforge`, `.claude`, workflows, `zforge.yaml`, CODEOWNERS or similar, or git's own state (`.git`). zforge put the branch back, commented and failed the run.

1. Read the comment and the run log.
2. Decide whether the change was right.
3. If it was, make it on your default branch through a reviewed pull request. Then comment `/zforge`, or add the label `zforge` again.
4. If it was not, fix the ticket that led the agent there. Delete any stray branch and start again.

If the comment says `putting the branch back FAILED`, treat the branch as untrusted and check it by hand. Earlier approvals no longer count, so approve again. If it says other refs changed protected paths, the agent may have pushed them, or zforge could not tell who did (a tag, a merge, or a sign-in that hands the agent a person's token, `openai-compatible` included). zforge did not touch them; check them yourself. A branch that only person accounts pushed during the run is a notice in the job log and does not stop it.

## `/zforge merge` did not merge

The merge line lands a finished change only when zforge can tell that it is safe. How it works: [the merge line](guides/merge-line.md).

| zforge says | Fix |
|---|---|
| `not finished yet` | do the next step that the comment names (for example `/zforge`, which verifies a change after your push), then comment `/zforge merge` again when zforge says the change is ready |
| `was taken out of the merge line` | somebody pushed, or a `/zforge fix` or `revise` came after your comment; look at the code, then comment again |
| `The builder did not solve them` | merge the default branch in yourself, solve the conflicts and push; then `/zforge` |
| `a test is gone from ...` | the builder lost a test while it solved the conflict, and the branch was put back; solve the conflict yourself, keep the tests of both changes and push; then `/zforge` |
| `Changed tests could not be put back` | look at the tests on the branch: the builder changed them while it solved the conflicts. Then comment `/zforge` |
| `was not merged:` files changed after your `/zforge merge` comment, and not because of a conflict | look at the listed files, then comment `/zforge merge` again |
| `gave up its turn in the merge line` | the comment says why: do that. Often the change goes back to its place when it is finished again |
| `was not merged:` somebody requests changes, or an approval is missing | resolve it, then comment `/zforge merge` again |
| `you wrote it before this change was finished` | comment `/zforge merge` again |
| GitHub refused the merge | do what GitHub's reason says (often an approval or a required check), then comment again |

Nothing happens at all? Check that `mergeLine.enabled` is not `false` and that the workflow was updated (`zforge update`).

## Your CI shows no checks

GitHub does not start workflows for zforge's own pushes. Close and reopen the pull request. See [your CI](guides/your-ci.md).

## zforge still posts as `github-actions[bot]`

Without your own GitHub App that is expected. With one, some things still show it, and the run log says why a post did. See [zforge's name and logo](guides/identity.md#fix-a-problem).

## Other surprises

- **A failed run with no jobs** appears after zforge pushed. GitHub records it for the push; nothing ran.
- **The agent is denied a command it needs.** It may run your project's install, test and build commands. Add the work to one of them.
- **A `thirdParty` entry is older than 180 days.** Run `zforge update`.
- **`zforge run` says to run `claude update`.** Your Claude Code is too old for the model.
- **`zforge` alone does not start.** The assistant needs Claude Code 2.1.248 or later. See [the assistant](guides/assistant.md).

## See also

- [Daily use](daily-use.md)
- [Security](security.md)
- [Settings](settings.md)
- [Commands](cli.md)

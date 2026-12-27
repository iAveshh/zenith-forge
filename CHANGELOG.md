# Changes

Each release has a section here. Read "Needs your attention" before you update a project.

## Unreleased

- Fixed: an approval label could count for a text the person had not seen: an earlier text pushed back under an old date, or a text committed before the label and pushed after it (W113, read in the code and not seen in a run). The time an approval must be later than is now also the time GitHub got the text. Putting the branch back after a failed run keeps the approval of a document it leaves as it was. A job stops when GitHub's activity log cannot be read. **Needs your attention:** run `zforge update`, and update zforge on every laptop that runs `zforge run`.
- **zforge says who it is.** Every pull request description, comment, review and reply starts with a small logo and **zforge**. It is built and tested against stand-ins only. The logo loads from one fixed commit, so it shows also before a release.
- **Clearer text on GitHub.** What zforge writes follows one layout, chosen by the owner on 2026-12-25: what you must do first, in a box, then whether the change is safe, then what changed. Details are folded, not dropped. A stop says `zforge stopped: ...`, why, and what to do. The agents are told to write short, plain text. It is built and tested against stand-ins only, and has not been seen on real GitHub. The rows to check are in `acceptance/github-text.md`.
- Fixed: a change that a reviewer's STOP holds no longer has a description that asks you to deploy or merge it, or says that zforge is working on it. It says that a reviewer said STOP and how to get past it. A run of a pull request closed meanwhile leaves its description as it is.
- Fixed: a `/dismiss` answer no longer says that zforge goes on by itself while a low finding is still open.
- The description of a pull request agrees with the newer comments: when a deploy is not asked for, its request to approve the deploy is taken out, and a finished change says when the required checks have not run.
- Fixed: on a local change, the baseline that CI records before the first build could hide a build that `zforge run` had just pushed: the build was not tested and zforge asked for it again, at a new cost. The record of a STOP or of a decision answer could hide a local run the same way; a local AI review that did not see a new answer is still asked for again. A build pushed while a job runs is now checked by that job. **Needs your attention:** `zforge update`.
- Fixed: on a local change, CI could write older records over what `zforge run` had pushed while its job was working, so runs vanished from the spend on the pull request and a newer review could be replaced by an older one. The comment that says a stage is ready for a local run could also name the head of the default branch instead of the branch tip. **Needs your attention:** `zforge update`.
- Fixed: a run could stop with "could not list the files this change touches" when the default branch moved while it was working and nothing was merged.
- The notice that a ticket changed now links what changed and says what to do when something is new (`/zforge revise` before there is a plan, `/zforge fix` once the change is verified, else edit spec.md and plan.md).
- A plan approved while the default branch moved is not built on old facts without a word: the build and verify prompts name the files of the plan that changed since it was drafted, and one comment on the pull request tells people. Nothing stops. **Needs your attention:** `zforge update`.
- Fixed: zforge asked a person to approve a deploy that could only stop, because the default branch had changed protected files since the check, or the pull request was closed. It asks no more; where protected files differ, a comment says what to do. **Needs your attention:** run `zforge update` to get the new workflow; the job `deploy-check` now also has `pull-requests: write`, for that comment.
- Fixed: the automatic merge of the default branch before plan, build or verify took it as it was when the run was triggered. It now takes it as it is at that moment, as `/zforge update` does. **Needs your attention:** `zforge update`.
- Comments that stop or finish a change now name the reason and the next step: a failed deploy quotes the end of its output, a verification stopped by failing tests names them in one comment, a STOP says that `/zforge update` brings a fix from the default branch in, and on a branch with required checks the ready and deployed comments say how to start them. The spec and plan agents are told that protected files are changed on the default branch, by a person.
- Fixed: with `network.mode` on, a finished `zforge run` was not pushed when CI recorded the baseline during it, and the paid work was lost. When a push is refused because the branch moved, zforge now says who moved it and prints the commands that save the commits under another branch name, also at the next start. **Needs your attention:** run `zforge update`, and pull it on every laptop that runs `zforge run`.
- Fixed: an approval label given while the run of an earlier push still waited was taken off without a word. It now stays when it was given after that push and nothing says the document changed since. When zforge does take a label off, it says so in a comment. On a local change, a label added before CI had stamped the pushed spec or plan (about five minutes) stayed on but did not count. CI now dates its stamp by when the text reached GitHub, and `zforge run` and the spec or plan ready comment say when a label is on but does not count. **Needs your attention:** run `zforge update` to get the new workflow.
- Fixed: in a local run, the app and the e2e command of the AI review did not get the variables of your local services, so an app that needs a database did not start and the review reported a finding the code did not cause. **Needs your attention:** `zforge run` now stops before the agent, in the stages that use the services, when one of their variables is not set. See [Services](docs/guides/services.md#local-runs).
- Fixed: the AI review could not find a test under the name the test run prints (a case of a table, or a title with its group), counted the criterion as unverified and paused a good change. Such names are found now, and the reason names the test that was looked for.
- Fixed: a run of a pull request that was closed or merged still did paid work. It now ends before the install, a `/zforge` command there gets one short answer, a run that is working stops before its next agent, and `zforge run` refuses a key whose pull request is closed. Of several `/decide` (or several `/dismiss`) comments written close together, only the newest run now works, and it records them all. **Needs your attention:** a pull request merged before its deploy ran is no longer deployed (the deploy job fails and a comment says so), and run `zforge update` to get the new workflow.
- With the network limit on, "Set up the network limit" runs its three checks of the runner's disk at the same time (how much time that saves on a runner is not measured yet) and logs the seconds of each part. A `/zforge merge` run skips it and the install.
- Fixed: zforge waited without a word in some places. When it hands over to the deploy it now says where to approve it and that newer pushes wait behind that request. A plain `/zforge` on a high-risk change that still waits for a review is answered once, naming who is awaited. The merge line's comments now say to comment `/zforge` after a push, and what a merge by hand costs the change that has its turn.
- Fixed: the AI review could take as proof a JavaScript test that never runs: one without a body, one under `describe(..., { skip: true })`, or a `describe` with no running test. `test<Type>(...)` and `Deno.test(...)` are now read.
- Fixed: a reviewer's STOP given in a build or fix run that then hit the time or step limit was dropped when zforge saved the unfinished work. It now holds the saved code.
- Fixed: on a low or medium change the deploy ignored a "Request changes" review of a person with write access. The deploy now waits, one comment says why, and `/zforge` goes on after the review is dismissed or replaced by an approval.
- Fixed: after the note that a `/zforge update` waits for the next run, a later failure of the same run got no comment.
- The AI reviewer can now check an address with several query parameters: `review http --query name=value`, repeatable.
- Fixed: of two `/zforge fix` (or `revise`) comments written before a run started, only the newest was used and the first was lost. The earlier ones are now passed on too, oldest first, and zforge says how many. An edited one is not used, and zforge says so.
- The AI review, the verification and the build now read what people with write access wrote on the pull request (`/zforge revise` and `/zforge fix` texts, `/decide` answers; the build also their comments on the plan before its approval), so a settled point is not asked again.
- Fixed: a finding about the pull request description could be repaired by no stage. The fix run now rewrites the description, and the reviewer looks at it again on the same code.
- Fixed in the comment of a paused review: answered questions are no longer listed as open, `/dismiss` is offered only for findings it can close, and a second pause on the same code says one sentence.
- A finding of the AI reviewer can name the question it depends on. zforge then waits for the answer first and does not start a fix run that could change nothing.
- Fixed: `/decide` and `/dismiss` could be recorded and nothing went on. A run that finds answers nobody reviewed goes on, also when another run recorded them, and so does a `/dismiss` that closes the last blocking finding. Where a run does not go on, zforge says to comment `/zforge`.
- Fixed: an "Open questions" section that says only "None" (also as "- None.") no longer becomes a question that blocks the review. Anything written after it ("None, but the owner must choose the time") is still a question.
- Fixed: an agent could record a checkpoint although the advisor or the reviewer never answered, and a reviewer's STOP could be lost when a later reviewer approved. zforge now counts a record only when it saw the answer in the run, and keeps a STOP until the code (or the spec or plan) changes or a person with write access comments `/dismiss stop <reason>`. A reviewer's answer counts only with a verdict (APPROVE, CONCERNS or STOP). The advisor's answer is a STOP only when its first line starts with STOP. It reads the run's full output for this, so a builder's run of Claude Code now writes one line per message. Copilot shows no tool calls, so its records are not checked. Run `zforge update` to get it. Not seen on real GitHub or a real Claude Code run yet. A verify run is told that the test results on disk are from before it and that zforge replaces them afterwards, so their age is no reason for a reviewer to say STOP.
- Fixed: `/zforge fix` could count as handled when the agent did not look at your points. The run now has to answer each point as fixed or not fixed (every item of a list is a point), and zforge lists the answers on the pull request. With a point missing the run stops, nothing is verified, reviewed, deployed or merged, and `/zforge` tries the open points again, at most twice. The text of `/zforge fix` and `revise` is now passed on up to 16,000 characters (before: 2,000), and zforge says when something was cut.
- Fixed: a `/zforge fix` that was tried again did not count "fixed" for a point that the code of an earlier try already covered. Such a try is now compared with the code from before the first try, for the points of the comments the earlier try was given, and the comment names the earlier commit. A point of a newer comment needs new code. When more than 10 older commands wait, the "started" comment now says how many were left out.
- A `build` or fix run stopped at the time limit or the step limit no longer loses its work: zforge puts its unpushed commits and uncommitted files on `zforge/<id>` (not counted as built or verified), and the next build goes on from them. Commits that touched `zforge-evidence/` are saved as one, without that folder. Untracked files that can hold a credential are left out and named in the comment. A `/zforge fix` stopped that way is not used up: `/zforge` (or the same `zforge run`) runs it again with all its points, at most twice. The builder also pushes after each task, and its prompt names the time limit. It is tested against stand-ins only.
- Fixed: a finished run could be rewound with `fatal: shallow file has changed since we read it`, because git's background maintenance ran in the trusted copy of the repository. It is off there now, and a read that meets this error is tried again.
- A branch of your own that changes a protected path no longer stops a running change, when GitHub's activity log shows that only person accounts pushed it during the run (an automation that pushes with a person's token looks like a person). The job log gets a notice. Tags, merges, pushes by the agent or an app, an unreadable log, `auth: copilot-licence` and `auth: openai-compatible` still stop the run.
- A run stopped by the check after the agent now gets one comment instead of two, and it says how to try again.
- **The AI review wants proof and looks at load.** Each criterion it calls met now says how: a request it sent, a passing test, or (for what nothing can run) a line with the reason. zforge checks that, and counts a met without proof as unverified. A passing test counts also where the app cannot be tried; a skipped or todo one does not, and neither does a request that only got a 5xx, 401, 403 or 404 nobody expected. The posted review shows the statuses and the reviewer's reasons. A new command, `review burst`, sends many requests at once, and the reviewer must say whether the change needs that check; without an answer the review is not green. Not seen on real GitHub yet.
- Fixed: after a person merged another open zforge change into a branch, zforge read that change's records as this one's. It could say the ticket had changed when it had not, drop a spec or plan approval, and count the other change's `/zforge revise` and CI fix rounds against this one.
- Fixed: the AI review marked a serious finding as fixed when the reviewer did not repeat it and its file had left the list of changed files, which a rename of a new file does. An open high or medium now stays open until the reviewer says it is fixed.
- Fixed: a deploy or test command that ended well but left a process running in the background (holding its output) counted as timed out, so a deploy that worked was reported as failed and could run again. zforge now waits 5 s for the output, ends the leftover processes and keeps the real exit code. The deploy output says when that happened.
- Fixed: the risk tier missed a file moved out of a high-risk folder and a file with non-ASCII letters in its name, and a change of more than 300 files could not go on at all. From 3000 files on the tier is high. The deploy step's last check now also sees a file moved into the evidence folder.
- **zforge's own name and logo on GitHub** (optional, `github.app`). `zforge identity` makes a GitHub App of your own, and zforge then opens pull requests, comments, reviews and commits as it. It needs `network.mode` `report` or `enforce`. Not seen on real GitHub yet. See [the guide](docs/guides/identity.md).
- The agent no longer comments with `gh`. `gh pr comment`, `gh pr edit` and `gh pr create` left its allowed commands. It writes `zforge-work/say.md`, and zforge posts it under **Agent summary.**, with mentions and hidden markers made harmless. `zforge run` prints it on your terminal instead.
- **The merge line.** Comment `/zforge merge` on a finished change and zforge lands such changes one after another, each tested together with what landed before it. The builder solves text conflicts. `/zforge merge off` takes a change out. A turn that stops at the Claude usage limit keeps its place, and the line waits. It is on by default (`mergeLine.enabled`). It is tested against stand-ins only and has not run on real GitHub yet.
- Fixed: a high-risk change could not join the merge line after its deploy where the branch rule dismisses old approvals, because zforge's own push took the approval away. An approval dismissed by a push counts again for the same code; one that a person dismisses does not. When an approval no longer counts, the pull request says why and what to do. Not seen on real GitHub yet.
- The merge line says what to do next: an early or late `/zforge merge` is answered with the step for the stage the change is at, and a turn that was given up says that after a push you comment `/zforge merge` again. Fixed: after a push and such an answer, nothing was said when the change was finished.
- When the merge line refuses a change because of files that did not conflict, the comment now says that a new `/zforge merge` lands exactly that code, at once if the default branch has not moved.
- When the builder solves a conflict, a sentence in a merged change's spec such as "existing tests pass unchanged" no longer counts as a contradiction.
- The merge line holds a change while a person with write access requests changes, or a high-risk change has lost its approval. It tries a failed read or push again, says so when it cannot finish merging or loses a turn, runs daily for lost turns, and closes the change's GitHub issue after its merge.
- Fixed: `/zforge update` could answer that the branch had everything from the default branch when a change had just been merged there.
- With the line on, the "ready" comment names `/zforge merge`, and `zforge check` warns about workflows that start on a push to the default branch: zforge's merge does not start them.
- Fixed: with the AI reviewer off, a dispatched run of a closed pull request could open a new one (only reachable with `jira.tickets`, or with the merge line).
- A run that stops at the Claude usage limit now says so on the pull request: which limit, when it resets (when Claude Code says), that the limit is what stopped it, not the change, and to comment `/zforge` after the reset. The stop uses up no CI fix round and no `/zforge revise` or `/zforge fix`. Local runs and Jira say the same. The status app shows such a change as `paused · usage limit` in amber, with the reset time when known: it counts with "waiting on people", not as failed, and not as a failed run in the figures.
- Fixed: a `verify` run that stopped or failed still recorded the code as verified when the tests passed. It records nothing now, and the next run verifies again.
- When the AI review waits for a decision, zforge now says so in one comment with the open questions and how to answer them, and mentions the people who asked.
- With `deploy.approval: environment`, an extra run no longer asks for a second deploy approval of the same code: a new job, `deploy-check`, finds the request that already waits, and the deploy job is skipped. Both were seen working on real GitHub.
- The status app's board keeps its look and adds spend: dollars on every change, the total in flight, the spend of each agent, and a Spend view for open and merged changes. A figure opens the merged changes behind it, a stage of a change opens its runs, waits and agents, a decision opens its details, and a View menu picks the sections, compact rows and light or dark. It only shows and filters; it changes nothing on GitHub. The app is not in the release package: build it again from a clone (`npm run bundle`).
- The status app follows a renamed repository. Before, started with the old name, it showed no changes and no error. It is in the app only: build it again from a clone.
- A builder's run of Claude Code now stops after 120 steps instead of 60: the `verify` stage could need more than 60 with Haiku and failed for that. The AI reviewer and the second look keep 60. The other limits of a run stay: 20 minutes and a cost cap of 10 US dollars.
- Fixed: where the agent's account could not write the runner's state folder, the stop check told the agent about that (`EACCES`) instead of the missing checkpoint, and the agent gave up. It now says what is missing.
- The `verify` skill no longer sends the agent to `/security-review`, which zforge's runs refuse: the agent reads the diff itself, and a refused command does not stop it. The pull request text carries no test counts or commit ids, and the AI reviewer raises no finding for one that is out of date.
- The comment of a failed run says how to try again: comment `/zforge`, or before the pull request exists remove the label `zforge` from the issue and add it again. When the agent reached its limit of steps (120 for a builder's run) or was stopped after 20 minutes, it says so. After a failed CI fix round it names `/zforge fix <what to do>`.

### Needs your attention

- This changes the workflow file: run `zforge update`, and after you merge it `zforge update --open-changes`. A change of `deploy.approval` now changes the workflow file too: `zforge settings set` writes it again.
- zforge can now merge a pull request, after a person comments `/zforge merge`. Every closed zforge pull request and a daily schedule start one short `line` job, also if nobody ever comments the command. `mergeLine.enabled: false` in `zforge.yaml` plus `zforge update` removes it.
- A workflow that runs on a push to your default branch is not started by zforge's merge.
- If you use the status app, build it again from a clone (`npm run bundle`). An older build does not know the new stop and usage-limit texts.
- A resource under `environments` is refused when one of its variables would be called `ZFORGE_GITHUB_APP_KEY`, `ZFORGE_GITHUB_APP_BOT_ID`, `ZFORGE_GITHUB_VOICE_TOKEN`, `ZFORGE_VOICE_AT` or `ZFORGE_VOICE_SLUG`.

## 2.1.0 (2026-12-24)

- Each pull request shows the tokens and dollars of each agent and in total; the deploy comment repeats the line and the table. The dollars are Claude Code's estimate at API prices, and licence use is not called a charge.
- The status app shows the same for one change, and for each agent over the last 14 days. The app is not part of the package: build it again from a clone.
- CI fix rounds and fixes a person asked for have their own rows, apart from AI review fixes.
- A run of an agent that fails or times out is now listed, and a total with a missing figure says "at least". A CI run that is cancelled part-way is not listed. A local run that pushes nothing keeps its figures on your machine for the next pushed run of that change.
- New setting `approvals.reviewersOnly` (default `false`): when `true`, only a login listed in `reviewers` approves a spec or a plan, and another person's approval label gets a comment. The deploy label is not limited. Turning it on, or taking somebody off `reviewers`, also applies to open changes: a reviewer removes and adds both labels again. It is tested offline only.

### Needs your attention

- This release changes the workflow file. After you merge the update, run `zforge update --open-changes`: until then, a run of an open change stops and says so. Verified changes are verified again, and the review and deploy approvals must be given again. Spec and plan approvals stay.
- Set `approvals.reviewersOnly` only after the update is merged, and install 2.1.0 on each member's computer: 2.0.x refuses a `zforge.yaml` with this setting. `true` needs at least one login in `reviewers`.
- `cost.json` may now hold `tokens`, `billing` and `failed` for a run. Older files stay valid. In a change that was open before the update, the earlier runs show no tokens.

## 2.0.1 (2026-12-24)

- Fixed: with the network limit on (`network.mode` `report` or `enforce`) and an install command, every deploy was refused with "the work tree differs from the verified commit".

### Needs your attention

- New TypeScript and JavaScript projects have the limit on (`report`) by default, so they cannot deploy with 2.0.0. Run `zforge update` and merge its pull request. Then run `zforge update --open-changes` for the changes that are open; they are verified again before they deploy.

## 2.0.0 (2026-12-24)

The product is now called zenith-forge, and its command is `zforge`.

- With `ci.enabled`, the wait for your checks reads the branch again at every poll, so an empty commit that you push while the run waits counts.
- With `aiReview.e2e.use: browser`, each download of the reviewer's browser install has a time limit and the install is tried twice.
- An empty commit pushed while a fix run works no longer loses the fix: zforge puts it on top, without a force push. After any other push the fix is still not kept, and the comments now say so instead of saying that the run changed no code.

### Needs your attention

- Every name is new. The repository and the package are `zenith-forge`, and the release file is `zenith-forge-<version>.tgz`. The command is `zforge`, and so are the settings file `zforge.yaml`, the folders `.zforge/`, `zforge-evidence/` and `zforge-packs/`, the workflow `zforge.yml`, the labels (`zforge`, `zforge:spec-approved` and the others), the comment command `/zforge`, the branches `zforge/*`, the `ZFORGE_*` variables and the bot `zforge-bot`. The old names are not read any more.
- The old `factory update` does not lead here: it cannot move a project to 2.0.0. It says `could not download release ...: check your network and run this again`.
- Remove the old package, `npm uninstall -g adaptive-software-factory`, then install zenith-forge (see `README.md`).
- A project set up with 1.x is not moved: before `zforge setup` or `zforge install`, remove its old files (to keep the settings, rename `factory.yaml` to `zforge.yaml`), or both workflows would run; `README.md` lists the files.
- 2.0.0 is the oldest version that `zforge update` moves a project to.

## 1.4.0 (2026-12-23)

- `factory` without a command starts the assistant: in a clone of your project you ask in plain words what is missing, why a change is stuck, or for another setting. It uses your Claude Code (2.1.248 or later).
- The assistant can prepare a settings or update pull request. It asks you with a line that names the change before it opens one, and a person merges it. It cannot approve, merge, comment, set labels, enter secrets or change GitHub settings.
- `factory settings set`, `unset` and `update` take `--preview` and `--expect <digest>`, so that what is opened is what was previewed.
- With `ci.enabled`, a required check that is `skipped` no longer passes when another job of the same workflow run failed, was cancelled or timed out. Before, a failed job made the jobs that `need` it read as green.
- `validate-config` warns, with `ci.enabled`, when a workflow of yours that names `pull_request` uses secrets, `secrets: inherit`, `id-token: write` or a self-hosted runner.
- With Jira on, a ticket that names no Jira id stops before the agent runs, with a comment that says what to add and how to start again. Before, the agent ran first and the stop did not say why.
- `factory settings set` and `update` no longer refuse a GitHub login that can push workflow files but whose permissions GitHub does not list.

### Needs your attention

- A project on an older version keeps working. `factory update` moves it to 1.4.0 with a pull request. The assistant previews a settings change only when the project has your version.
- If you have an older package: it has no assistant. Install 1.4.0 once, `npm install -g https://github.com/iAveshh/adaptive-software-factory/releases/download/v1.4.0/factory-1.4.0.tgz`.
- The assistant can read the files of your project, except common secret files. A key in an ordinary source file can be read.
- Go on with a conversation by running `factory` again: `claude --resume` opens it without the assistant's limits. "Yes" to Claude Code's trust question also holds for plain `claude` in that folder.
- The assistant was tried with a real model on real GitHub (Sonnet 5.6, licence sign-in, Linux) in two runs: the first showed faults, and the second, after their repair, passed. It was not run with an API key or on Windows.
- Run commands in a separate terminal, not with `!` in the assistant: a `!` command runs without the assistant's limits, and what it prints goes to the model.
- The `clientCi` setting and `factory client-ci read` were removed. They never changed a run. If `factory.yaml` has `clientCi`, delete it before you update, and use `ci.enabled` and `ci.requiredChecks`: the new version refuses the file.

## 1.3.0 (2026-12-22)

- `factory setup` sets the factory up in a project: a few questions, one pull request, and the GitHub labels, secret, environment and settings it needs. It asks before it changes GitHub, only adds, and you run it again after the merge to finish.
- `factory check` names `factory setup` for what it repairs: a project without the factory, and for an admin the missing labels, secrets, environment, Actions switch and branch rule.
- For a label that is there in another case, `check` and `settings` say to rename it, not to create it.
- `docker run -u 1000:1000` in a command is no longer hidden as if it held a password.
- One answer of the AI reviewer is limited to 32,000 tokens, so an endless answer no longer holds a change for 20 minutes.
- `factory settings set` takes one word for a setting with a list, explains how to give several values, and says on the terminal when a change can lower a protection. `factory settings` shows the third-party entries as one line (`--all` shows them).

### Needs your attention

- A project on an older version keeps working. `factory update` moves it to 1.3.0 with a pull request.
- If you have an older package: it has no `setup`. Install 1.3.0 once, `npm install -g https://github.com/iAveshh/adaptive-software-factory/releases/download/v1.3.0/factory-1.3.0.tgz`.
- `factory setup` was tested offline only, with a stand-in for GitHub. Read its list of changes before you accept it.

## 1.2.0 (2026-12-22)

- `factory update` moves a project to a newer factory version with one pull request. It shows what is new and what needs your attention, asks before it downloads a release, and checks the release's sha256 and GitHub attestation. A factory file that was edited by hand is left alone and named; `--replace <file>` overwrites it. It also gives the dependency entries of `factory.yaml` that are still as the last install recorded them, with no comment at the date, the release's version and review date.
- `factory settings set <name> <value>` and `factory settings unset <name>` change settings of `factory.yaml` with one pull request.
- `factory update --open-changes` brings the open factory changes up to date after an update, with your GitHub login. It says first what it costs and asks once.
- `factory check` names the `factory` command that repairs a line, and also counts a change as behind when only the factory's files changed.
- The workflow refuses to go on when its copy of the factory's tool or of `factory.yaml` was changed during a run.
- Network limits (`network.mode`, Claude Code only, not in `factory run`): the factory workflow now uses this setting. With `enforce`, the install, tests, build and format reach only the hosts you list (`network.deps`, `network.tests`; the npm registry is added for TypeScript and JavaScript), the agent only its model provider and GitHub, and the app under AI review only its own machine. The AI reviewer and the deploy are not limited. With `report`, no host is refused and what would be refused is recorded, but tests that need Docker or `sudo` can already fail. A new Claude Code install for TypeScript or JavaScript starts with `report`; an update never adds or changes the setting.
- `factory run` on Windows stops the app and removes the run folder.

### Needs your attention

- If you have the 1.1.0 package: it has no `update`. Install 1.2.0 once, `npm install -g https://github.com/iAveshh/adaptive-software-factory/releases/download/v1.2.0/factory-1.2.0.tgz`, then run `factory update` in your project.
- Before you merge an update, let factory runs that are going finish, and approve or cancel deploys that wait for an approval. After the merge, each open factory change that is not deployed yet needs the default branch merged into its branch (`factory update --open-changes`, or `gh pr update-branch <n>`), and is then verified again.
- If `factory.yaml` already has `network.mode: report` or `enforce`, it starts to work with this update: an older version ignored it. Tests that need Docker or `sudo` can fail, and a repository with git submodules stops every run. If you do not want that, set it to `off` on your default branch just before you run `factory update` (until the update is merged, runs stop, because the workflow no longer matches `factory.yaml`).
- Where notes of an older version say to re-run the install, `factory update` does that for you.
- Your GitHub login needs the `workflow` permission: `gh auth refresh -s workflow`.

## 1.1.0 (2026-12-22)

The first numbered release: one package file, built and attested by this repository's release workflow.

- With Claude Code, the CI model is read from `factory.yaml` when a run starts, so a model change is one line and needs no re-install. `cost.json` lists each run's stage and model.
- A new top-level `model` sets the model every agent uses. `factory settings` lists every setting. A changed `advisor.model` reaches `.claude/settings.json`.
- The factory runs on any project by configuration: `stack.tools`, `stack.formatCommand`, local services (`environments`) and your own CI (`ci`).
- An install fits a project's own `.github` files: it suggests settings, follows linked agent files, follows your pull-request title and template, and keeps a SHA that you or Dependabot changed.
- A re-install needs only the target: the owner and your action pins are remembered, and the action pins ship with the factory.
- Claude Code 2.1.354, for Sonnet 5.6.
- The `factory` command on your computer: `factory run` starts the default branch's factory, not the checkout's. It still runs your project's own commands (install, tests, formatter), by design. `factory setup` and `update` are not available yet; until then use `factory install` in a clone.
- `factory check` lists what is missing or wrong in a project, and the fix. It changes nothing.
- A local run asks GitHub for the default branch, and stops when `codeHost.defaultBranch` in your checkout names another one.
- Install and `factory run`'s checks accept Windows paths and git's CRLF line endings.

### Needs your attention

If the factory is already installed in your project:

- `codeHost.defaultBranch` in `factory.yaml` on your default branch must name GitHub's default branch. If it names another, `factory run` refuses: correct it on the default branch.
- Before you update, let factory runs that are going finish, and approve or cancel deploys that wait for an approval. A change that is still open afterwards needs a person to merge the default branch into its branch (`gh pr update-branch <n>`), and is then verified again. A change verified but not deployed may need its approvals again.
- To update, re-run the install once and commit all its files together. Until then the project keeps working with its own factory and workflow. With only some of the files committed (the new `.factory/factory.mjs` without the new workflow), runs stop before the agent. If the install reports `.github/workflows/factory.yml` as `skipped` (edited by hand), merge the new workflow by hand or use `--force`.
- With Claude Code, the AI reviewer is now on unless `factory.yaml` sets `aiReview.enabled: false`. It adds agent runs (cost) per change. Set that line before the re-install to keep it off.
- `deploy.secrets` may not name the agent's secret (for example `ANTHROPIC_API_KEY`): give the deploy command its own secret under another name.
- A deploy in the default `environment` mode is refused unless the environment has required reviewers. A repository whose plan refuses them must set `deploy.approval: label`.

Details: `docs/onboarding.md`, "Updating".

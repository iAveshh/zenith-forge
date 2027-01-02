# Changes

Each release has a section here. Read "Needs your attention" before you update a project.

## Next release (not published yet)

### New

- **Your linter and type checker run on every change.** With `stack.lintCommand` or `stack.typeCommand` set, only problems the change brings in stop it. The agent repairs them in at most two rounds, then a person decides or uses `/zforge allow`. Setup proposes the commands; `zforge update` names them to a project that has none and changes nothing. Off unless set. Not tried on real GitHub yet. See [lint and type checks](docs/daily-use.md#lint-and-type-checks).
- **A serious error in production can become a ticket.** With `alerts` set, a second workflow reads Sentry, GlitchTip or a script of your own (`alerts.source: command`) on a schedule and opens a GitHub issue with the file, line, function and how often it happened. The error's message and user data stay out. Nothing starts until a person adds the label `zforge`. Off unless you set it. Tried on real GitHub with a script of made-up errors, in a public repository; not with Sentry itself, and GlitchTip not on real GitHub. See [production errors that become tickets](docs/guides/alerts.md).

## 2.4.1 (2027-01-02)

This release makes zforge ready for a private zenith-forge repository: a release carries its own proof of origin, the install commands send your GitHub login, and the logo loads without one. Read "Needs your attention" before the repository goes private.

### Changed

- **A release carries its proof of origin.** It holds `zenith-forge-<v>.tgz.sigstore.json`, signed with the public Sigstore service, and `zforge update` checks the download against it. A release without that file (2.4.0 and older) is checked through GitHub, as before. Nothing is run without a valid proof.
- **Installing needs your GitHub login.** `check`, `update` and the documents name two commands: `gh release download`, then `npm install -g` of the file.
- **The logo in zforge's comments has a new address**, which GitHub serves to everyone. Comments with the old address are still known as zforge's own.

### Needs your attention

- **Before the repository goes private, run `zforge update` in each project and merge its pull request.** Releases up to 2.4.0 have their proof of origin only at GitHub, which a private repository may not serve. Until a project is updated, its workflow also writes the old logo address.
- **Install 2.4.1 on every computer with 2.4.0 or older:**

  ```bash
  gh release download v2.4.1 --repo iAveshh/zenith-forge --pattern zenith-forge-2.4.1.tgz --dir zforge-2.4.1
  npm install -g ./zforge-2.4.1/zenith-forge-2.4.1.tgz
  ```

  Run the second only when the first worked.
- A computer that still has 2.4.0 after the switch can use these two commands too, with a login that can read the repository. Only its `zforge update`, and the install address that it prints, do not work.
- A status app built from 2.4.0 or older must be built again to know the new logo line.
- Comments written before keep the old address. Their logo is gone when the repository is private.
- Your `gh` login must then be able to read `iAveshh/zenith-forge`.
- Signing and updating from a private repository were not tried on real GitHub yet.

## 2.4.0 (2027-01-02)

This release looks for leaked keys and for packages with known problems in every change, and your answer on a pull request now reaches the agent that asked. It also keeps your approved tests as they are when zforge solves a merge conflict. Read "Needs your attention" before you update.

### New

- **zforge looks for keys and passwords.** Every commit of a change is scanned, with [Betterleaks](docs/third-party.md). A found key holds the change: the builder takes it out of the file, and a person replaces it and comments `/zforge allow <id> <reason>`. The numbers are on the pull request. With Claude Code the agent's `git commit` is refused when it holds a key, and `zforge run` asks before it pushes one. The setting `securityScan.secrets` is `stop` (default), `warn` or `off`. See [security](docs/security.md#keys-and-passwords).
- **zforge looks for packages with known problems.** When a change alters a package or lock file, [OSV-Scanner](docs/third-party.md) compares it with your default branch. A new problem of severity 7.0 or more, or with no severity, holds the change: the builder takes a repaired version, or a person comments `/zforge allow <id> <reason>`. What your project already had does not stop a change. The setting `securityScan.packages` is `stop` (default), `warn` or `off`. Local runs do not look for packages. See [security](docs/security.md#packages-with-known-problems).

### Needs your attention

- Update each project with `zforge update` and merge its pull request. **A job of an older rendered workflow does not scan until then.**
- A change that is in flight is scanned at its next run, from where it left your default branch.
- The workflow downloads Betterleaks from GitHub's release page (github.com), and the download does not use `HTTPS_PROXY`. A self-hosted runner that cannot reach that page holds every built change. The way out is `securityScan.secrets: off` in `zforge.yaml` on your default branch. A member's computer downloads the program once.
- The package scan downloads OSV-Scanner from github.com and its list from `osv-vulnerabilities.storage.googleapis.com` (226 MB for npm), when a package file changed. A runner that cannot reach them holds such a change. The way out is `securityScan.packages: off`.
- The agent can change a lock file only when one of your commands can. With `npm ci` a person decides. See [security](docs/security.md#packages-with-known-problems).
- **The scans hold what zforge does, not GitHub's own merge button.** Merge with `/zforge merge`, or read the row "Security scan" before you press the button.
- A plain password, or another text that may not be a key, only gives a warning. Tokens of known kinds hold the change.
- On real GitHub the package scan was tried with npm packages only. Other kinds of packages are shown by tests. The protection of approved tests in a conflict is shown by tests too: no real conflict has met it yet.
- Plain comments of people with write access written after the plan now reach the agents (with `approvals.reviewersOnly`, only the reviewers' unedited comments).

### Repaired

- **Your answer reaches the build.** A build that stopped and asked could not read a later comment, so it asked again. The build, verify, AI review and AI fix now read comments written after the plan, and the words below a bare `/zforge`. Answer on the pull request, then comment `/zforge`. See [daily use](docs/daily-use.md#if-you-approve).
- **Approved tests stay as they are when zforge solves a merge conflict.** The agent that solved a conflict could also change a test that had none, for example from "exactly four fields" to five, though you had approved four. zforge now puts such lines back and names the files in its comment. If the test then fails, the verify step repairs the code, or the test when the merged change really asks for it. When a test of either change is gone after the conflict, zforge takes the solution back and asks you. See [daily use](docs/daily-use.md#the-merge-line).
- **After a merge at its turn, the verify step runs the tests first** and repairs what the merge broke. Its instructions told it to stop at a failing test.
- **No "Your turn" for a change that zforge merges by itself.** When your `/zforge merge` already counts, zforge no longer asks for it again.
- **The advisor is asked once for each checkpoint.** When its reply has no conclusion, the agent asks the reviewer instead of asking again. This is an instruction to the agent; no real run has shown it yet.

## 2.3.0 (2026-12-31)

This release has agents check a spec and a plan before you read them, and approving a spec now answers its open questions. Small tickets can take a shorter road. At a turn of the merge line zforge lands small repairs by itself, and it can look after numbered files such as migrations. It also takes back what a killed run left unchecked. Read "Needs your attention" before you update.

### New

- **Agents check a spec and a plan before you read them.** They look at what really exists, at the answers that already stand in your project, at the tests that break and at what a rollback takes. "Spec ready" lists what the agent answered itself, so that you can say when one is wrong. See [the trial](acceptance/repeated-mistakes.md).
- **Project notes.** Write facts about your project under `## Project notes` in `AGENTS.md`, and every later change uses them. zforge never writes a note; your first `/zforge revise` of a change points to the page, and `zforge check` warns about notes that are too long or in the wrong place. See [project notes](docs/guides/project-notes.md).
- **Approving a spec answers its questions.** An open question of a spec now says `If you approve:` and the answer. When you approve, that is the answer, and the AI review does not ask it again. A question without a sensible answer says `Needs an answer`: it holds the change, no approval counts, and you answer with `/zforge revise <answer>`. What people with write access write between the spec and the build goes to every later step. Changes that are already running keep the old rules. See [daily use](docs/daily-use.md).
- **A cheaper round after an answer.** When you answer a question of the AI reviewer and the code is the same, the reviewer checks only your answers. Your app is not started, and the verdicts of the earlier round are kept. See [AI review](docs/guides/ai-review.md#what-runs-after-your-answer).
- **A short road for small tickets.** Add the label `zforge:small` before you approve the spec: no separate plan and no separate check by the builder. zforge runs your tests, the AI review stays, and a change that grows past 25 lines or 3 files stops for you. In a first trial of six tickets, small ones cost about 40 percent less than one similar ticket on the normal road, and the AI review found both hidden mistakes. See [daily use](docs/daily-use.md#small-tickets).
- **Small repairs at a turn.** When main brings something in at a turn of the merge line and zforge has to adapt a few lines next to it, it now lands them itself: at most 40 lines (`mergeLine.repairLines`, `0` asks always), only in files that one of the two changes had already changed, tested and passed by the AI review in that same run. The comment before the merge lists them. When a repair only lacked the tests or the AI review of the run that finishes the change (after a question you answered, for example), that run now makes them and lands it, so you comment `/zforge merge` a second time less often. That costs one more verification, AI review or both. A criterion you accepted no longer stops a repair that touches only test files, and the comment with a question lists the repaired files. See [daily use](docs/daily-use.md#the-merge-line).
- **What you accepted stays accepted.** The label `zforge:ai-review-override` still counts after a turn of the merge line when the only open point is a criterion the reviewer could not check before either. For that, comment `/zforge merge` after you add the label.
- The step that solves conflicts may follow code that moved to another file.
- **Numbered files.** The new setting `numberedFiles` names files whose names begin with a number, such as migrations. zforge gives a change a free number before its deploy, and lands changes in the order of their numbers. A file that was already deployed is renamed only after a person comments `/zforge update renumber`, unless you set `afterDeploy: renumber`. `zforge setup` asks about it, and `zforge check` warns about names it cannot use. Without the setting nothing changes. See [daily use](docs/daily-use.md#numbered-files).
- **A word after a merge by hand.** When you merge a finished change by hand and the default branch had moved since its tests, zforge says on the pull request which commits it was not tested with, and that the tests of the default branch should run now. Only with the merge line on. See [daily use](docs/daily-use.md#the-merge-line).
- **The agents can delete a file.** With a plain `git rm <file>` on the change's own branch, so `/zforge fix` "leave out this file" works. Every stage has this right, except the AI reviewer, which still has no git. Flags such as `-r` and `-f` are denied: for Claude Code wherever they stand, for Copilot only as the first argument. A deleted file always counts towards the limit of a small ticket.
- **Thinking effort.** Two new settings, `effort` for every agent but the reviewer and `aiReview.effort` for the reviewer. Not set, zforge passes nothing, as before.
- The pull request of `zforge update` now lists the settings your project suggests, as the one of `zforge setup` does. Names of your files and folders in them show as code.
- `zforge setup` says who runs and pays the AI agents before you accept the changes, and the secret prompt says how an API key and a subscription token start.
- **Faster start with network limits.** The step that sets them up reads far less of the runner's disk: measured on real runners, 10 to 21 seconds (37 to 59 with Rust or .NET files in the repository), about 200 before.
- **A sign that zforge saw your comment.** A comment that starts a run gets 👀 within seconds.
- **Help for each command.** `zforge <command> --help`, `-h` and `zforge help <command>` work anywhere. A wrong option of `setup` or `check` is named in one line.
- `zforge setup` says more to a newcomer: the guessed commands are to be checked, a subscription wants an account kept for this, the branch of setup can be deleted, and zforge runs by itself each day. The warning about shared issue forms shows only when the owner has some. `--dry-run` without a terminal takes the suggested answers.

### Fixed

- After a run that was killed, what its agent had pushed could count as verified and reviewed in the next run. A new job now takes that back after every run or deploy job that did not end with success, and says so on the pull request. See [workflow](docs/workflow.md#after-a-job-that-did-not-end-with-success).
- `/zforge revise` no longer says "with 0 comments posted since it was written".
- The last line of the plan comment now fits whether a person approves the plan.
- In a private repository of a personal account, `zforge setup` asks about the deploy approval label before it lists the changes, not after GitHub refused the reviewers.
- `zforge setup` suggested `npm test` for a `package.json` without a test script that works, so every change would have failed its tests. It now asks for the command. `zforge install` now writes a placeholder there, which `validate-config` refuses until you set `stack.testCommand`. When another project type has a test command and nothing to warn about, such as a Python project with a `package.json` only for tooling, that one is chosen.
- A project that is not on GitHub, or has another `origin`, is told what to do.
- A table that zforge writes on GitHub now shows a backslash before a `|` once in code, not twice.
- When a run merged the default branch in, its agent could take other changes' code for part of its own. Its `origin/<default branch>` now names the merged commit.

### Needs your attention

- Update each project: `zforge update`, merge its pull request, then `zforge update --open-changes`. Verified changes are verified again, and review and deploy approvals must be given again. Spec and plan approvals stay.
- Install 2.3.0 on every member's computer, above all each laptop that runs `zforge run`, and pull the merged update there. An older zforge refuses a `zforge.yaml` with `effort`, `aiReview.effort`, `smallTickets`, `mergeLine.repairLines` or `numberedFiles`.
- To use small tickets, create the label: `gh label create zforge:small --repo <owner>/<repo>`. `zforge update` does not create it.
- Before you approve a spec, read each `If you approve:` answer: your approval makes it the answer. A change that was already running keeps the old rules.
- `/zforge merge` now also covers zforge's small repairs, and no person has read them. To be asked every time, set `mergeLine.repairLines: 0`. This also switches off the extra tests and AI review for such repairs.
- The agents have one more right: they can delete files on the change's own branch with `git rm`. Look at deleted files when you review.
- If you set `numberedFiles`, zforge renames files on the change's branch, and each deploy of such a change first adds one commit that records that it begins.
- With an agent in CI, the workflow has two new jobs, `settle` and `settle-deploy`, with `contents: write`, `actions: read` and `pull-requests: write`. A required check of your own with one of these names is refused: rename it before you update. After a run or deploy job that did not end with success, you may have to approve the spec or plan again.
- The `gate` job of the workflow gets `issues: write` and `pull-requests: write`, for the 👀 sign.
- With network limits on, `/usr` and `/opt` are read-only from the network set-up until the deploy command, so a step of yours that installs there before the deploy command now fails. The deploy command can install as before.
- With network limits on and no .NET file name in the repository, the accounts have no global tools from `~/.dotnet` (`dotnet` itself is in `/usr/share`). Commit a `global.json` to get them.
- If `zforge install` wrote a placeholder test command, set `stack.testCommand`; `validate-config` refuses it until you do.
- A first `zforge setup` that leaves a secret unset now ends with 1. A script that runs setup sees it.
- With `zforge setup --yes`, or without a terminal, in a private repository of a personal account: give `--deploy-approval label`, or `environment` if your account can require reviewers.
- If you use the status app, build it again from a clone (`npm run bundle`) and restart the host. It is not in the release package, and an older build does not know the new stages and texts.

### Known open points

- The two points of 2.2.0 stay open: a fast approval can count for the wrong text (W123), and a deploy approval can be used by an older version (W124).
- When an agent solves a merge conflict, it can change a test of an approved criterion. Later checks caught it in the trial. Look at changed tests before you answer or merge.
- The new `settle` jobs do not cover a workflow that is force-cancelled, or an agent that makes its job end with success with `network.mode: off`. See [status](docs/status.md).
- Shortly before a held change lands by itself, zforge can still write "Your turn" on it. Nothing is needed then.
- With a small model as both agent and advisor, the advisor often gives no verdict. The reviewer subagent then answers. This can make a verify run longer and dearer.

Seen on real GitHub in trials, at least once: approving a spec answers its questions, the checks before you read, project notes, a round that checks only an answer, small tickets, small repairs that land at a turn and those that still ask, numbered files, the word after a merge by hand (squash), the new jobs after a cancelled or stopped run, and the faster network set-up.

Tested against stand-ins only, not yet seen on real GitHub: an agent that deletes a file, the settings for thinking effort, "Answered" lines, the warnings of `zforge check` about project notes, and any other change here that no file in `acceptance/` records as seen.

## 2.2.0 (2026-12-27)

This release lets zforge merge finished changes itself, one after another, when a person asks. The AI review must now show proof, and zforge can post under its own name. Most other items repair what trials on real GitHub and on a real laptop showed: lost work, lost approvals and stops without a word. Read "Needs your attention" before you update.

### New

- **The merge line.** Comment `/zforge merge` on a finished change. zforge lands such changes one after another, each tested together with what landed before it, and the builder solves text conflicts. `/zforge merge off` takes a change out. On by default (`mergeLine.enabled`).
- **The AI review wants proof and looks at load.** Each criterion called met says how: a request sent, a passing test or, where nothing can run, the reason. zforge checks it; a met without proof is unverified. The new `review burst` sends many requests at once; without the reviewer's answer on load, the review is not green.
- **Clearer text on GitHub.** Everything zforge writes starts with a small logo and **zforge** and follows one layout: what you must do, whether the change is safe, what changed. Details are folded. A stop says `zforge stopped: ...`, why, and what to do. Agents are told to write short, plain text.
- **zforge's own name and logo** (optional, `github.app`). `zforge identity` makes a GitHub App of your own, and zforge opens pull requests, comments, reviews and commits as it. It needs `network.mode` `report` or `enforce`. See [the guide](docs/guides/identity.md).
- **A usage-limit stop is named.** The pull request, local runs and Jira say which Claude limit, when it resets (if known), and to comment `/zforge` then. It uses up no CI fix round, `/zforge revise` or `/zforge fix`. A merge-line turn keeps its place. The status app shows `paused · usage limit`, not failed.
- **Work is saved at the limits.** A build or fix run stopped by the time or step limit keeps commits and uncommitted files on `zforge/<id>` (without `zforge-evidence/`), not as built or verified; the next build goes on. Files that can hold a credential are left out and named. A stopped `/zforge fix` runs again with `/zforge`, at most twice.
- **More steps for the builder.** A builder's run of Claude Code stops after 120 steps instead of 60. The AI reviewer and the second look keep 60. The limits of 20 minutes and 10 US dollars a run stay. The builder pushes after each task and is told the time limit.
- **Agent summaries.** The agent writes `zforge-work/say.md`, and zforge posts it under **Agent summary.**, with mentions and hidden markers made harmless. `zforge run` prints it on your terminal instead.
- **Status app.** The board adds spend in dollars for each change, agent and the total in flight, a Spend view, details behind figures, stages and decisions, and a View menu (sections, compact rows, light or dark). It changes nothing on GitHub. It now follows a renamed repository.

### Fixed

**Approvals and answers**

- An approval label could count for a text the person had not seen. The approval must now also be later than the time GitHub got the text. A job stops when GitHub's activity log cannot be read.
- Putting the branch back after a failed run keeps the approval of a document it leaves as it was.
- An approval label given while an earlier push's run waited was taken off. It now stays if given after that push and the document is unchanged. When zforge takes a label off, a comment says so.
- Local changes: a label added before CI stamped the pushed spec or plan did not count. The stamp now carries the time GitHub got the text; `zforge run` and the ready comment say when a label does not count.
- With `deploy.approval: environment`, no second approval is asked for the same code, and none when the deploy could only stop (closed pull request, or protected files changed on the default branch, with a comment).
- `/decide` and `/dismiss` could be recorded and nothing went on. A run now goes on with answers nobody reviewed, or after the last blocking finding is dismissed. Where it does not, zforge says to comment `/zforge`.
- When the AI review waits for decisions, one comment lists the open questions, says how to answer and mentions those who asked. A finding can name the question it depends on; zforge then waits instead of starting a useless fix run.
- The paused review's comment no longer lists answered questions, offers `/dismiss` only where it can close, and says one sentence on a second pause. A `/dismiss` reply no longer promises to go on while a low finding is open.
- An "Open questions" section that says only "None" (or "- None.") no longer blocks the review. Text after it is still a question.
- Verification, AI review and build now read what people with write access wrote on the pull request (`revise` and `fix` texts, `/decide` answers; the build also plan comments made before approval).
- `/zforge fix` could count as handled when your points were ignored. Each point, and each list item, must now be answered fixed or not fixed, and is listed. A missing answer stops the run before anything is verified, deployed or merged; `/zforge` retries, at most twice.
- A retried `/zforge fix` now counts "fixed" against the code before the first try, naming the earlier commit; a newer comment's point needs new code. Earlier unstarted `fix` or `revise` comments are passed on too, oldest first and counted; edited ones are not, and zforge says so.
- The text of `/zforge fix` and `revise` is passed on up to 16,000 characters (before: 2,000). zforge says when something was cut, and when more than 10 older commands were left out.

**Laptop runs (`zforge run`)**

- With `network.mode` on, a finished run was not pushed when CI recorded the baseline during it. A refused push now says who moved the branch and prints commands that save your commits, also at the next start.
- CI records (baseline, STOP, answer) could hide a pushed build or run, so you paid again. A running job now checks a build pushed meanwhile. A local AI review that missed a new answer is still asked again.
- CI could write older records over a newer run, losing spend and a newer review. The "ready for a local run" comment could name the default branch's commit instead of the branch tip.
- The AI review's app and e2e command now get the variables of your local services. See [Services](docs/guides/services.md#local-runs).

**AI review and checks by agents**

- A test is now found under the name the test run prints (a table case, or a title with its group); the reason names the test looked for. `test<Type>(...)` and `Deno.test(...)` are read.
- No proof: a skipped or todo test, a JavaScript test that never runs (no body, a skipped or empty `describe`), or a request that got only a 5xx or an unexpected 401, 403 or 404.
- A passing test counts as proof also where the app cannot be tried. The posted review shows request statuses and the reviewer's reasons. `review http --query name=value` (repeatable) checks addresses with several query parameters.
- A serious finding was marked fixed when the reviewer did not repeat it and its file left the changed list (a rename of a new file). An open high or medium now stays open until the reviewer says it is fixed.
- A finding about the pull request description could be repaired by no stage. The fix run now rewrites the description, and the reviewer looks at it again.
- A checkpoint counts only when zforge saw the advisor's or reviewer's answer. A reviewer's needs APPROVE, CONCERNS or STOP; the advisor's is a STOP only if its first line starts with STOP. Claude Code builder logs now have one line per message. Copilot's records are not checked.
- A reviewer's STOP is kept until the code (or spec or plan) changes or a person with write access comments `/dismiss stop <reason>`, also when the run then hits the time or step limit.
- A held change's description no longer asks you to deploy or merge it; it names the STOP and the way past it. A run of a closed pull request leaves its description alone.
- A `verify` run that stopped or failed no longer records the code as verified when the tests passed. A verify run is told that old test results on disk are replaced afterwards, so their age is no reason for a STOP.
- Checkpoint hook: where the agent could not write the runner's state folder, it now says what is missing instead of `EACCES`. The `verify` skill no longer calls `/security-review`. The pull request text has no test counts or commit ids.

**Deploy and merge line**

- A deploy or test command that left a background process counted as timed out. zforge now waits 5 s for output, ends the leftovers, keeps the real exit code and says so in the deploy output.
- The risk tier missed files moved out of a high-risk folder or with non-ASCII names, and changes over 300 files could not go on. From 3000 files the tier is high. The last deploy check sees files moved into the evidence folder.
- A low or medium change no longer deploys past a "Request changes" review by someone with write access. One comment says why; dismiss it or replace it with an approval, then comment `/zforge`.
- A run of a closed or merged pull request still did paid work. It now ends early or before its next agent, a `/zforge` command gets one short answer, and `zforge run` refuses its key. Nothing opens a new pull request for it.
- Of several `/decide` (or `/dismiss`) comments close together, only the newest run works, and records them all.
- A branch of your own that changes a protected path no longer stops a run when GitHub shows only person accounts pushed it (a person's token in automation looks the same); the job log notes it. Tags, merges, agent or app pushes, an unreadable log, `auth: copilot-licence` and `auth: openai-compatible` still stop.
- The automatic merge of the default branch before plan, build or verify now takes it as it is then, not when triggered. `/zforge update` no longer says the branch has everything when a change was just merged.
- A plan approved while the default branch moved is no longer built on old facts silently: build and verify prompts name the plan's files that changed, and one comment says so. Nothing stops.
- A high-risk change can enter the line after its deploy: an approval dismissed by a push counts again for the same code, one dismissed by a person does not. A comment says why an approval no longer counts.
- The line holds a change while a person with write access requests changes or a high-risk change lost its approval. It retries failed reads and pushes, reports failures and lost turns, runs daily, and closes the change's GitHub issue after merging.
- A `/zforge merge` too early or late gets the next step for the change's stage. After a push, comment `/zforge merge` again; zforge now reports the finished change.
- A refusal for files that did not conflict says a new `/zforge merge` lands exactly that code, at once if the default branch has not moved. "Existing tests pass unchanged" in a merged spec no longer counts as a contradiction while solving conflicts.

**Records, spend and set-up**

- Another open zforge change merged into your branch was read as your own: a false "ticket changed", a dropped approval, or its `revise` and CI fix rounds counted against yours.
- A finished run could be rewound with `fatal: shallow file has changed since we read it`. Git's background maintenance is now off in the trusted copy, and the read is tried again.
- "Set up the network limit" now runs its three disk checks at once and logs each part's seconds; trials showed no real time saved. A `/zforge merge` run skips it and the install.
- A run no longer stops with "could not list the files this change touches" when the default branch moved and nothing was merged.

**Messages**

- A failed deploy quotes its output, failing tests are named in one comment, and a STOP names `/zforge update`. Ready and deployed comments say how to start required checks. Agents are told a person changes protected files on the default branch.
- A failed run says how to try again (`/zforge`, or remove and add the `zforge` label before a pull request exists), when it hit 120 steps or 20 minutes, and names `/zforge fix` after a failed CI fix round.
- A check after the agent that stops a run now gives one comment, not two. A failure after the "`/zforge update` waits" note is no longer silent.
- The deploy hand-over says where to approve and that newer pushes wait. A plain `/zforge` on a high-risk change awaiting review is answered once. Merge line comments say to use `/zforge` after a push and what a hand merge costs.
- The "ticket changed" notice links what changed and says what to do (`/zforge revise`, `/zforge fix`, or edit spec.md and plan.md). The description drops a deploy request that no longer applies and says when required checks have not run.
- With the merge line on, the "ready" comment names `/zforge merge`, and `zforge check` warns about workflows that start on a push to the default branch.

### Needs your attention

- Update each project: `zforge update`, merge its pull request, then `zforge update --open-changes`. Verified changes are verified again, and review and deploy approvals must be given again. Spec and plan approvals stay.
- Install 2.2.0 on every member's computer, above all each laptop that runs `zforge run`, and pull the merged update there. An older zforge refuses a `zforge.yaml` with `mergeLine` or `github.app`.
- The merge line is on by default, so zforge can merge after a person with write access comments `/zforge merge`. Its job `line` has write rights to contents, pull requests, issues and actions. Every closed zforge pull request and a daily schedule start it. To remove it: `mergeLine.enabled: false` in `zforge.yaml`, then `zforge update`.
- zforge's merge does not start workflows that run on a push to your default branch, such as a deploy or release.
- With `deploy.approval: environment` (the default) there is a new job, `deploy-check`, with `contents: read`, `actions: read` and `pull-requests: write` (for one comment). A change of `deploy.approval` now changes the workflow file: `zforge settings set` writes it again.
- A pull request merged before its deploy ran is no longer deployed: the deploy job fails and a comment says so.
- A deploy now waits on "Request changes" from a person with write access, on low and medium risk too.
- `zforge run` now stops before the agent, in stages that use your local services, when one of their variables is not set.
- The agent can no longer run `gh pr comment`, `gh pr edit` or `gh pr create`. Change any instructions of your own that ask for them.
- The AI review is stricter, so a change that passed before can now stop as unverified or with a finding still open.
- A builder's run may now take 120 steps, so a long run can cost more, up to the same cost cap.
- If you use the status app, build it again from a clone (`npm run bundle`). It is not in the release package, and an older build does not know the new texts.
- A resource or need under `environments` can no longer be called `merge` or start with `merge-`. Rename it, and the `ZFORGE_MERGE_...` variables you use, before you update.
- A resource under `environments` is refused when one of its variables would be called `ZFORGE_GITHUB_APP_KEY`, `ZFORGE_GITHUB_APP_BOT_ID`, `ZFORGE_GITHUB_VOICE_TOKEN`, `ZFORGE_VOICE_AT` or `ZFORGE_VOICE_SLUG`.

### Known open points

- A fast approval of a spec or plan can still count for the wrong text (W123). It takes an approval in the short time while GitHub's activity log lags behind, and either two force pushes hidden in that lag or a laptop whose clock runs behind. How long the log lags is not measured.
- A deploy approval can be used by the wrong version (W124). It takes an older verified version force-pushed back after a newer one was verified and approved for deploy. Found by reading the code, not seen.

Seen on real GitHub in trials, at least once: the merge line lands changes, solves conflicts, goes on after a failed turn, closes the issue and counts an approval that zforge's own push dismissed; the AI review's proof and load checks; a checkpoint from the advisor, and a STOP from the verify run; answered `/zforge fix` points; no paid work after a merge; one comment for waiting answers and no second deploy request; on a real laptop, the baseline commit, approval labels, service variables and the cost list.

Tested against stand-ins only, not yet seen on real GitHub:

- The zforge logo line, the new text layout, agent summaries, `zforge identity` and `github.app`.
- The usage-limit stop, and saving the work of a run that hit the time or step limit.
- The status app's new board, renamed-repository repair and usage-limit state: not run in a host.
- Merge line: a `/zforge merge` before the change is ready, a person's push during a turn, markers or other files left by the builder, a binary conflict, "Request changes", an approval dismissed by a person, client checks that never start, a failure of the job `line` itself, a lost turn, the daily run, a refusal for files that did not conflict.
- A plain `/zforge` answered on a high-risk change, going on after unreviewed answers, `review http --query`, long `fix` or `revise` texts, plan comments read by the build, and reading only the change's own records.
- The protected-files warning in specs, the checks note on zforge's own commit, no deploy approval that could only stop, the fresh default branch before a step, and the clearer failed-test, failed-deploy and STOP comments.
- Finding table test names (no trial run has proven it), and the commands that rescue work after a lost laptop run.
- Only tests show the repairs for an approval of an unseen text, and for CI records that hid a pushed laptop build or run.
- Any other change here that no file in `acceptance/` records as seen.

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

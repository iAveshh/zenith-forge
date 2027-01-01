# Work with zforge every day

This page shows how to ask for a change, approve it, correct it and see what waits for you.

## Write a good ticket

A ticket is a GitHub issue. Use the **Zforge change** form, or write free text.

1. Say what is wrong or missing, and for whom.
2. Say what should be true when it is done.
3. List acceptance criteria as a numbered list, one testable statement per line. They are checked one by one later.
4. Say what the change must not do.
5. Add the label `zforge`. You need write access.

Several people can work on different changes at once; each has its own branch, evidence and run queue.

Keep one ticket to one change. If you edit the title or description after the spec, you must approve the spec again. The comment on the pull request links what changed and says which command takes the new point in. For tickets from Jira, see [Jira](guides/jira.md).

## Approve, or ask for changes

zforge opens a pull request and comments when it waits for you.

| It waits for | You do |
|---|---|
| Spec approval | add `zforge:spec-approved` to the pull request |
| An answer to a question of the spec | comment `/zforge revise <answer>` (see [open questions](#open-questions-of-a-spec)) |
| Plan approval (medium and high risk) | add `zforge:plan-approved` |
| High risk | a reviewer named in `zforge.yaml` approves the pull request, then someone comments `/zforge` |
| Deploy, if you set one up | approve the run in Actions, or add `zforge:deploy-approved`, as your setup says |
| Merge | Read the diff. If GitHub asks for a review, approve the pull request. If the change was deployed, approve after the deploy: the deploy adds a commit that can dismiss an earlier approval. Then merge, or comment `/zforge merge` and zforge merges it in its turn (see [the merge line](#the-merge-line)). A merge by hand makes a change that has its turn at that moment be tested again. |

Any person with write access can approve a spec or plan. With `approvals.reviewersOnly: true` in `zforge.yaml`, only the people in `reviewers` can. Another person's label then gets a comment and does not count: a reviewer who agrees removes it and adds it again. Turning it on, or taking somebody off `reviewers`, also applies to open changes: a reviewer removes and adds both labels again.

A reviewer's approval counts only for the code it was given on. After new code, the reviewer approves again.

Approval labels on the issue do nothing. Labels from a bot, or from a person without write access, do not count.

To change a spec or plan, comment `/zforge revise` with what you want. You can also edit the file on the branch. An approval from before your push then no longer counts: zforge removes the label and says so, and you add it again. A label added after the push can stay. zforge compares the time of the label with the time the file last changed. It uses the trusted persisted commit date: a date zforge sets itself when it saves the file.

The comment "Spec ready" also lists what the agent answered itself, from the ticket or your project (the code, the documents). Say so if one is wrong.

Does your correction hold for every later change? Write it down once, as a [project note](guides/project-notes.md).

The plan comment quotes the plan's "Open questions". To answer them, comment `/zforge revise` with your answer. Or approve, if they can stay open.

## Open questions of a spec

Each open question of a spec takes one of two forms:

```
- Should sick leave count? **If you approve:** no, only holiday counts.
- **Needs an answer:** which system gets the orders, and how does it receive them?
```

### If you approve

The text after "If you approve" says what the spec does now. **Approving the spec gives that answer**, and the AI review does not ask the question again. For another answer, comment `/zforge revise` and say it.

- Approve after the comment that asks for the spec approval. Only the questions that it shows whole are answered. It names the ones it left out. The AI review asks those.
- A question about personal data or security counts as answered only when its text says what is stored or opened, where, for how long and who can read it.
- The answer closes only that question. A bug, an unmet acceptance criterion or a security fault is still a finding.

**Your own words win.** A comment that you write before the build starts (up to the plan approval; on a small ticket without a plan, until the current code is verified), on the pull request or the ticket, goes to the later steps: plan, build, verify and AI review. A plain comment counts too. You need write access. Where your words differ from the spec's answer, your words win.

If your project has no spec approval (`gates`), nothing is answered this way, and the AI review asks each question.

**Answer a run that asked something.** Write a comment on the pull request, then comment `/zforge` (for a change built on your computer: then run `zforge run <id>`). A plain comment starts no run. You can also put the words on the lines below `/zforge`. `/zforge some words` on one line is an unknown command.

- The build, verification, AI review and AI fix read what you wrote in the pull request's conversation after the plan was written (a small ticket has no plan: after its spec was approved or written). Review threads, reviews and ticket comments are not read for this.
- The AI review and AI fix read only what was written before the first round of the AI reviewer. After that use `/decide` or `/zforge fix`, also when a later verification does not pass.
- An edited comment counts and is marked. With `approvals.reviewersOnly: true` only unedited comments of the `reviewers` count.
- Your answer can correct the plan. More work than the ticket asks for needs a new ticket.

### Needs an answer

This means that nobody can sensibly go on. **The change waits until a person answers**, also in a project without a spec approval. No approval counts, and the label `zforge:spec-approved` does nothing. zforge comments with the heading `Spec: 1 question needs your answer`.

1. Comment `/zforge revise <answer>`. zforge writes the spec again with your answer.
2. Approve the new spec as usual.

`/zforge revise` works three times for a spec, and not when a plan or code exists. Then edit `zforge-evidence/<id>/spec.md` on the branch: delete the question under "Open questions" and write your answer under "Assumptions". When no question is left, write `None.` under "Open questions". Then comment `/zforge`.

A change that was already running when your project got these two forms keeps the old rules. Approving does not answer its questions.

## Small tickets

A small ticket can take a shorter road. You choose it with the label `zforge:small`. zforge never chooses it for you.

**We recommend it for small, low-risk tickets.** In a first trial with six tickets (2026-12-28) the four that stayed small cost 1.79 to 2.53 USD at API prices up to the deploy, against 3.39 for one similar ticket on the normal road, and needed one approval less. A ticket that grew too large saved nothing: it cost 4.15 and needed two approvals. The AI review found both mistakes that we had hidden for it. Six tickets are few, so look at your own numbers too.

### Choose it

1. Add `zforge:small` to the issue or to the pull request, **before you approve the spec**. You need write access. With `approvals.reviewersOnly: true` only a reviewer's label counts.
2. Read the comment that asks for the spec approval. When the label was on before that comment, it says `Short road: no separate plan and no separate check by the builder, chosen by <login>.` or why the label does not count.
3. Approve the spec as usual.

The agent may suggest the label in that same comment. Then add it to the **pull request** before you approve: zforge answers with a comment of its own that names the short road. A label added to the issue at that time still counts, but it starts no run, so zforge says nothing before you approve.

A label added after the approval does not count until the spec is approved again.

### What is skipped and what stays

| Skipped | Stays |
|---|---|
| The separate plan and its approval | The spec and your approval of it |
| The builder's own check: its review, its security review and its checkpoints | zforge runs your tests itself |
| | The independent AI review, which also does the security review |
| | The deploy approval, your own CI and the merge, as your settings say |

When a test fails, or the description has no line for an acceptance criterion, the verify agent runs as usual and repairs it.

There is no short road for a high-risk change, when the AI review is switched off (Copilot has none), or when `smallTickets.enabled` is `false`. The label `zforge:ai-review-override` does not count on the short road: first take the change back to the normal road, as below.

### What counts as small

At most 25 added and removed lines in at most 3 files. zforge measures this itself after each push of code. Test folders, test files, `docs/` and `*.md` files are not counted, but a deleted file always counts. A change to a database migration, a package or lock file, a Dockerfile, `.github/` or an agent setting is never small, and neither is a binary file or a symbolic link. You can change the numbers and both lists: see [settings](settings.md).

### When the change turns out larger

zforge stops after the build. It merges nothing, deploys nothing and starts no further agent. One comment, headed "This change no longer fits the short road", says why and asks you to choose:

1. **Add `zforge:plan-approved`** to accept the change as built. The full check then runs, and the change stays on the normal road. The label counts only when you add it after that comment. If it is already there, remove it and add it again. When the code changes while zforge waits, add it again too.
2. **Comment `/zforge fix`** and say what to leave out. The comment offers this only when a smaller change would help. When a whole file must go, the agent can delete it with a plain `git rm`; you can also delete it yourself on the pull request's branch.

The same stop can come later, when a repair or a merge of the default branch makes the change too large. It also comes when you remove `zforge:small` after the build. Removing a label starts no run by itself, so comment `/zforge`.

After the build, `/zforge revise` is refused. If the ticket changed, approve the spec again and use `/zforge fix`, or open a new ticket.

## Commands on the pull request

Write the command on the first line of a new comment. You need write, maintain or admin access.

| Comment | What happens |
|---|---|
| `/zforge` | runs the current stage again, and resumes a paused AI review. The run [reads your answer](#if-you-approve) |
| `/zforge revise <what to change>` | redrafts the spec or plan that waits for approval, at most 3 times each. It also answers a [question of the spec that needs an answer](#open-questions-of-a-spec) |
| `/zforge fix <what to fix>` | one fix run after verification (for a small ticket also when it [turns out larger](#when-the-change-turns-out-larger)), for your text, unresolved review threads and requests for changes. zforge then lists each point as fixed or not fixed |
| `/zforge update` | merges the default branch into the change now; the code is then verified again |
| `/zforge update renumber` | an update that may also rename this change's [numbered files](#numbered-files) that were already deployed. An earlier `/zforge merge` no longer counts |
| `/zforge merge` | puts a finished change in [the merge line](#the-merge-line) |
| `/zforge merge off` | takes it out again |
| `/decide <id> <answer>` | answers a question of the AI reviewer |
| `/dismiss <id> <reason>` | closes one finding of the AI reviewer that is a false alarm |
| `/zforge allow <id> <reason>` | settles one finding of the security scan, a [key or password](#keys-and-passwords) or a [package](#packages-with-known-problems), and runs zforge again |
| `/dismiss stop <reason>`, then `/zforge` | overrules a reviewer's STOP (write access). [How it works](how-it-works.md) |

Details that matter:

- `/zforge revise` works on the spec only before a plan exists, and on the plan only before the build.
- `/zforge fix` needs verified code; the exception is a small ticket that stopped as too large. The text after it is optional if you left review comments.
- Do not edit a `/zforge revise`, `/zforge fix` or `/decide` comment. Write a new one.
- Each `revise`, `fix` or `update` runs once. If its run fails, comment it again.
- A `fix` is handled only when every point has an answer. In a numbered or bulleted list after the command, every item is a point (at most 20). A later try asks only for the points still open. If some have none, the run stops and nothing is verified or deployed. Comment `/zforge` to try again, or write a new `/zforge fix`. After the third try the command is used up: `/zforge` then goes on without those points.
- A `fix` stopped at the time or step limit with half the work on the branch is not used up: comment `/zforge` and it runs again with all your points (the same cap of two retries). With `zforge run`, run the same command again.
- Your command text is passed on up to 16,000 characters (fewer for some scripts). zforge says so when it cut something.
- For a change built on a member's computer (label `zforge:local`), that member runs `zforge run <id>` after your comment.

## Keys and passwords

zforge looks for keys and passwords in every commit of a change ([what it finds and what it misses](security.md#keys-and-passwords)).

**On the pull request.** The table "Is it safe?" has a row `Security scan`. Below the table stands the count of leaked keys: found, repaired, allowed by a person, open and warnings, with at most 10 findings by file and line. "Repaired" stays 0: taking a key out of a file does not undo the leak. "gave no result" or "not run yet" means just that, never "clean".

**When it holds a change.** While a key is still in a file, the builder takes it out, in at most two rounds. Then zforge comments `zforge stopped: this change contains a leaked key` and waits. zforge merges and deploys nothing meanwhile. GitHub's own merge button is not blocked by the scan, so do not merge by hand.

1. Replace each key at its provider.
2. Comment `/zforge allow <id> <reason>`, one comment for each finding. The reason is shown on the pull request with your name.

**A false alarm.** Use the same command and give that as the reason, for example `/zforge allow leak-3f9a2c test data`. An allow counts for that one finding in that one commit. The same key written again in a later commit is a new finding. When a file must hold a whole made-up key, a person has to push that file and then allow it with `/zforge allow`.

**A scan that could not run.** The comment gives the reason. Comment `/zforge` to try again. "the temporary folder does not allow programs to run" means that the computer needs `TMPDIR` set to a folder where programs can run.

**In a local run.** The first time, zforge downloads the program into its own folder. When it finds a key before the push, it asks `Is this a real key? [Y/n]`. Yes, no answer or no terminal: nothing is pushed. No: the commits are pushed, and GitHub holds the change until someone allows the finding.

## Packages with known problems

zforge also looks for packages with known problems that a change brings in ([what stops and what it misses](security.md#packages-with-known-problems)).

**On the pull request.** The count below the table has a second line, `Vulnerable packages`, with the same numbers. "Repaired" counts the findings that are gone, whoever repaired them. In place of numbers it can say "not changed" (no package file changed), "not checked, no readable lock file", "not run yet", "gave no result" or "off". The row `Security scan` then says, for example, `nothing open, packages not checked`. A line says how many packages your project already had with known problems. They do not stop the change.

**When it holds a change.** When there is a repaired version, the builder takes it, in at most two rounds. Then zforge comments `zforge stopped: this change brings in a package with a known problem` and waits. Without a repaired version it asks you at once. A package file that can no longer be read holds the change too. Do one of these:

1. Take another version or another package and push. After your push comment `/zforge` if no run starts.
2. Comment `/zforge allow <id> <reason>`, with the `pkg-` id from the comment, when the problem does not touch your project.

When the builder says that no command of the project can change the lock file, see how to [allow one](security.md#packages-with-known-problems).

**A scan that could not run.** Comment `/zforge` to try again.

**In a local run.** Packages are not looked for on your computer. GitHub finds them after the push.

## The merge line

When several changes are finished, they can each pass alone and still break together. The merge line lands them one after another.

1. A change is finished. zforge says it is ready.
2. You comment `/zforge merge` on the pull request. zforge answers with its place in the line, or merges it at once when nothing else waits and it has the latest default branch.
3. At its turn zforge merges the default branch in. The builder solves text conflicts. Existing tests outside a conflict stay as they are: zforge puts back what the builder changed there, and says so. Tests, verify and AI review run again.
4. All green, and the default branch has not moved: zforge merges the pull request. The next change gets its turn.
5. It does not merge while a person with write access requests changes, or when a high-risk change no longer has its reviewer's approval. It says who, or that the approval is missing. Resolve it, then comment `/zforge merge` again.
6. If zforge needs you, one comment says what for. The change gives up its turn, so the others go on. When it is finished again it goes back to its old place.

The line is not strictly first come, first served: a finished change that already has the latest default branch can merge before one that asked earlier. After zforge merges, it closes the GitHub issue of the change. A Jira ticket stays as it is.

If merging cannot be finished, zforge says so on the pull request: comment `/zforge merge` again. A turn that never reports back is freed within a day, and you are told.

A turn that stops at the Claude usage limit is different: the change keeps its place and the line waits. After the limit resets, comment `/zforge` on it. Any later step of the line also gives turns again.

The command counts only from a person with write access, on an unedited comment. If the change is not finished, the answer names the next step. A push may start no run by itself: if zforge has not said since your push that the change is ready, comment `/zforge`, and then `/zforge merge` again. It does not cover code that a person pushes later, and a later `/zforge fix`, `/zforge revise` or `/zforge update renumber` takes the change out. zforge may also adapt a few lines outside the conflicting files, for example a test that needs a new column. It lands such a small repair by itself and lists it in the comment before the merge. **No person has read those lines**; they passed the tests and the AI review in the same run.

That run does not always have both: the AI reviewer may have asked a question in between, and the run after your answer checks only the answer. Then the run that finishes the change tests and reviews it once more, which costs one verification, one AI review, or both. It does this only while a `/zforge merge` counts, the branch has the newest default branch and the change is not high-risk. When zforge stops with such a question, its comment lists the repaired files: if you have read them, comment `/zforge merge` right after your answer to skip the second test and review. A run that has no time left to test again asks you instead. A criterion that you accepted by label does not stop a repair that touches only source files of tests. `mergeLine.repairLines: 0` switches all of this off.

The limits:

- at most 40 added and removed lines (`mergeLine.repairLines`; `0` asks you every time)
- only files that this change or the default branch had already changed; no protected, package, lock or Docker file, nothing under `.github/`, and no file in any folder that steers the agents or zforge (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `.mcp.json`, `.gitattributes`, `zforge.yaml`)
- no file is removed, no test that zforge can recognise is removed and no skip marker is added, and no line of a test that the default branch has is changed. Only the AI review looks for other ways to switch a test off
- no migration or high-risk file, once the change was deployed. With [`numberedFiles`](#numbered-files) set, a numbered file is never repaired, also before a deploy, and a high-risk file may be repaired after one

For anything else zforge does not merge: it lists the files, says which limit was passed and asks you to look. A new `/zforge merge` accepts exactly that code, and lands at once if the default branch has not moved. Conflict markers that are left in, or protected files that differ, are changed and verified (`/zforge`) first.

If you accepted the AI review with the label `zforge:ai-review-override` because of a criterion it could not check, and commented `/zforge merge` after you added the label, that stays accepted at the turn ([details](guides/ai-review.md#when-the-review-pauses)).

If you merge a finished change by hand instead, zforge does not stop you. When the default branch had moved since the change was tested, zforge writes one comment on the pull request: the commits the change was not tested with, and that you should run the tests of the default branch now. It says nothing about a change whose code zforge had not verified, or when it cannot read what it needs. The comment does not prevent a break; `/zforge merge` does. With GitHub's own merge queue, the queue tests the change with the newest default branch, and the comment can still appear; you can then ignore it.

A change built on a member's computer that is behind at its turn is not merged: comment `/zforge update`, run `zforge run <id>`, then comment `/zforge merge` again.

With [numbered files](#numbered-files), a change also waits for one that has a lower number in the same folder and is in the line. That one goes first. A change that zforge holds, that is paused at a usage limit or that is not in the line holds nobody up.

What it does not do:

- **It is slow.** One turn is a verify and a review, about 10 to 25 minutes (an estimate).
- **It starts no workflow on your default branch.** A deploy or release that runs "on push to main" does not start by itself. `zforge check` warns about such workflows.
- **It does not start your own CI.** With `ci.enabled` or required checks the turn stops until a person starts them, for example with an empty commit.
- **Branch rules still apply.** "Dismiss stale approvals" makes you approve again after the update. When only zforge's own deploy record was pushed, zforge still counts the dismissed approval, but a rule that requires an approval makes GitHub refuse the merge: approve again, then comment `/zforge merge`.
- **High risk.** The turn does not wait for the reviewer. If other changes land before the approval, it goes round again.
- **Changed workflow files on the default branch.** zforge's token cannot push them. Press "Update branch", then comment `/zforge merge` again.
- **The last second.** A merge by a person in the same second as zforge's is noticed only afterwards, and zforge says so on the pull request.
- **Not deployed again.** A change that was deployed before its turn is not deployed with the changes that landed before it.

The line adds runs. When it is on (the default), every closed zforge pull request and a daily schedule start one short `line` job, also in a project that never comments the command. To remove it, set `mergeLine.enabled: false` in `zforge.yaml` and run `zforge update`.

Landing changes in turn and solving a conflict have been seen on real GitHub in a trial; several of the special cases are tested against stand-ins only ([status](status.md)).

## Numbered files

Many projects have files whose names begin with a number, such as database migrations: `017_add_tax.sql`. Two changes that are built at the same time can both take `017`. Or `018` lands first, and a tool that refuses a lower number then refuses `017`. The setting `numberedFiles` lets zforge look after these numbers. Without it, nothing is different.

```yaml
numberedFiles:
  - files: ['migrations/*.sql']
    afterDeploy: ask       # or renumber
```

`zforge setup` asks about it when it finds such a folder. In a project that has zforge already, the pull request of `zforge update` suggests it.

The number is the first run of digits, at the start of the name or after one `V`: `017_add_tax.sql`, `V17__add_tax.sql`. `017_x.up.sql` and `017_x.down.sql` share one number. Each folder counts on its own.

**Leave the setting out when:**

- **A tool links the files to each other.** Django and Alembic name the earlier migration inside the file, and other tools keep a journal, snapshot or checksum file beside them. A new file name does not repair such a link.
- **Your numbers are dates,** such as `20261227101500_x.sql`. Two of them are practically never the same. Add the setting only when your tool refuses a date that is older than one it has already run.

A version or date written in parts (`V1.2__x.sql`, `2024_01_15_add.sql`) is not supported. zforge leaves such a file as it is, and `zforge check` warns about it.

Two different files of one change with one number that are no up and down pair stay as they are. zforge does not judge that; the AI review still reports them as a finding.

### A number that is taken

A number is **taken** when the default branch has it, or another open change has it in a file whose deploy has begun. It is **too low** when the default branch has a higher one.

1. zforge tells the agents the next free number for a new file before they plan and build; before they verify and review, it tells them that zforge itself looks after the numbers of the change's files.
2. When a number is still taken or too low, zforge itself, not an agent, renames the change's files in that folder to the next free numbers, in their old order. In the files that the change itself changed, it replaces the old file name by the new one. It changes nothing else.
3. One comment names the old and the new names. The change is tested, verified and reviewed again. Spec and plan approvals stay.

When a change has put another text in place of a numbered file of the default branch that it had added itself under the same name (main was merged in by hand, and the change's text was kept), zforge renames nothing and asks a person: take the default branch's text again, and add yours under a new number. A change that only edits a numbered file of the default branch is not concerned.

This happens when zforge brings the change up to date with the default branch: before it plans, builds or verifies, on `/zforge update`, and at a turn of the merge line. (With `branchUpdate.auto: false`, only on the last two.) Right before a deploy zforge looks once more. If the number is taken by then, nothing is deployed, and the comment asks you to comment `/zforge update`.

### When a deployed file needs a new number

A database that ran a file under its old name would run it again under a new one. So zforge does not rename a deployed file by itself. A file counts as deployed once a deploy of it has begun, whether it worked or not. One comment names every deployed file that would get a new name, and asks you to choose:

1. Rename the entry in the migration table of the deploy environment to the new name, or reset that database. Then comment `/zforge update renumber`. zforge renames the file, and the change is verified and reviewed again. Comment `/zforge merge` again when it is ready.
2. Leave the change out of the line with `/zforge merge off` and sort it out by hand.

Your yes counts for the names in that comment. When the names have changed meanwhile, or zforge has not asked yet, `/zforge update renumber` renames nothing: a comment shows the names as they are now, and you comment `/zforge update renumber` again. After the renaming, one comment lists the entries to correct before the next deploy, unless you already did.

With the merge line, a change is deployed before it lands. So with `afterDeploy: ask`, a number that is taken while the change waits in the line always ends in a question.

In the meantime the other changes in the line go on. A project whose test database is built anew at each deploy should set `afterDeploy: renumber`: zforge then renames without asking.

One small limit stays. A change has two numbered files, the second is deployed and the first is not, and the first needs a new number: the first then gets a higher number than the second. Check that the second does not need the first to run before it.

## When the AI reviewer asks for a decision

With Claude Code, an AI reviewer checks each verified change. When it cannot judge something, it posts a question headed `Your decision is needed`. Each question has an id. The review cannot pass until a person answers.

- Reply in that thread with `/decide <answer>`.
- Or write a new comment: `/decide <id> <answer>`.

A plain reply is not recorded. To stop one finding, write `/dismiss <id> <reason>` as a new comment, not as a thread reply. A dismissal cannot be undone. More: [AI review](guides/ai-review.md).

## Big features in several pull requests

1. Create one parent issue for the feature.
2. Add one GitHub sub-issue per part, in the order they should land.
3. Where a part needs another one first, mark it "blocked by" that issue.
4. Label one part `zforge` at a time. Never label the parent.

Each part is one change and one pull request. The agent reads the parent and the merged parts. A blocked part stops with a comment; when the blocker is closed, remove the label and add it again. Sub-issues in other repositories are not read.

## What the pull request description holds

It reads from the top down, and you can stop as soon as you know enough.

1. The zforge logo and name. Every text zforge writes on GitHub starts with them.
2. What you must do now, in a coloured box. A coloured box means zforge needs you or has stopped. Without a box nothing blocks the change.
3. A table headed "Is it safe? | Measured by zforge": risk level, tests and build, what the ticket asked, AI review, existing tests, the security scan and size. A `⚠️` marks a measured problem. A change over 400 changed lines gets a warning to split it.
4. The ticket it closes, then **What changed** and why, and **Risk and rollback**.
5. Folded sections: how each point was checked, what is not part of this change, and the cost and technical facts.

zforge measures the table itself, and the agent cannot write it. The text below it is the agent's. "How each point was checked" lists the acceptance criteria with the agent's own claims, so check them.

zforge's other comments follow the same order. When zforge stops, the comment says `zforge stopped: ...`, why, and what to do.

## What a change used

The "Cost and technical facts" fold of the pull request description has an "AI use" row and a table with one row for each agent: tokens (new input, cached input, output) and dollars. The deploy comment repeats the line and the table with the deploy agent in them. The status app and the assistant show the same. Nothing has to be set up.

The dollars are Claude Code's estimate at API prices. With an API key that is about what you pay. With a Claude licence nothing is charged per run: the line says "worth about" and "an estimate, not a bill". "At least" means a run gave no figure (it failed or was stopped). Copilot reports no figures.

The total can be low without saying "at least" in two cases:

- A local run failed or was not pushed. Its figures stay on that member's machine until their next pushed run of the change.
- A CI run was cancelled part-way, or its branch was rewound. Its entry was never written, or went with the rest of its evidence.

A local run is listed as licence use unless the environment shows an API (an API key, a cloud provider such as `CLAUDE_CODE_USE_BEDROCK`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_BASE_URL`). zforge does not see a provider that is set only in a settings file, so such a run is listed as licence use too. When zforge cannot tell, the line says "billing not recorded".

## Change a setting

1. Run `zforge settings` to see your settings.
2. Run `zforge settings set <name> <value>`. It opens a pull request with `zforge.yaml`.
3. Read the old and new values, then merge the pull request.

The pull request can start with `This can lower a protection`. zforge leaves that line out only for settings it knows cannot weaken anything. So you may see it for a harmless change too.

To move to a newer zforge version, run `zforge update`. After you merge it, run `zforge update --open-changes` for open changes. See [update zforge](guides/updating.md).

## Stop or retry a change

- **Retry a stage:** comment `/zforge`. Before there is a pull request, remove the label `zforge` and add it again.
- **Stop a change:** close its pull request. If a run is going, cancel it in the Actions tab.
- **Take it up again:** reopen the pull request and comment `/zforge`.
- **After a merge:** open a new ticket. Labelling the old one again does not run it.

## See what is waiting

- zforge assigns the pull request to the people who asked, and mentions them when it waits.
- Run `zforge` and ask, for example `why is change 31 stuck?`. See [the assistant](guides/assistant.md).
- Run `zforge check` to count open changes and find outdated ones.
- Use the [status app](status-app.md) to see changes as cards in a chat app.

## See also

- [How it works](how-it-works.md)
- [Troubleshooting](troubleshooting.md)
- [AI review](guides/ai-review.md)
- [Deploy](guides/deploy.md)

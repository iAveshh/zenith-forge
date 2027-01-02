<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <b>Daily use</b> · <a href="best-practices.md">Best practices</a> · <a href="how-it-works.md">How it works</a> · <a href="technical-overview.md">Technical overview</a> · <a href="security.md">Security</a> · <a href="README.md">All pages</a></p>

# Work with zforge every day

This page shows how to ask for a change, approve it, correct it and finish it. If zforge stopped, go to [when zforge stops and asks](#when-zforge-stops-and-asks).

## Write a good ticket

A ticket is a GitHub issue. Use the **Zforge change** form, or write free text.

1. Say what is wrong or missing, and for whom.
2. Say what should be true when it is done.
3. List acceptance criteria as a numbered list, one testable statement per line. They are checked one by one later.
4. Say what the change must not do.
5. Add the label `zforge`. You need write access.

Keep one ticket to one change. Several people can work on different changes at once: each has its own branch, evidence and run queue. Evidence is the folder of records that zforge keeps for each change.

If you edit the title or description after the spec, you must approve the spec again. The comment on the pull request links what changed and says which command takes the new point in. For tickets from Jira, see [Jira](guides/jira.md).

## Approve, or ask for changes

zforge opens a pull request and comments when it waits for you. The spec says what will be built. The plan says how.

| It waits for | You do |
|---|---|
| Spec approval | add `zforge:spec-approved` to the pull request |
| An answer to a question of the spec | comment `/zforge revise <answer>` (see [open questions](#open-questions-of-a-spec)) |
| Plan approval (medium and high risk) | add `zforge:plan-approved` |
| High risk | a reviewer named in `zforge.yaml` approves the pull request, then someone comments `/zforge` |
| Deploy, if you set one up | approve the run in Actions, or add `zforge:deploy-approved`, as your setup says ([deploy](guides/deploy.md)) |
| Merge | see [finish and merge](#finish-and-merge) |

Who can approve:

- Any person with write access can approve a spec or plan.
- With `approvals.reviewersOnly: true` in `zforge.yaml`, only the people in `reviewers` can. Another person's label gets a comment and does not count. A reviewer who agrees removes it and adds it again.
- Turning that setting on, or taking somebody off `reviewers`, also applies to open changes. A reviewer removes and adds both labels again.
- A reviewer's approval counts only for the code it was given on. After new code, the reviewer approves again.
- Approval labels on the issue do nothing. Labels from a bot, or from a person without write access, do not count.

To change a spec or plan, comment `/zforge revise` with what you want. You can also edit the file on the branch. An approval from before your push then no longer counts: zforge removes the label and says so, and you add it again. A label added after the push can stay. zforge compares the time of the label with the time the file last changed. It uses the trusted persisted commit date: a date zforge sets itself when it saves the file.

Before you approve, read:

- The comment "Spec ready". It lists what the agent answered itself, from the ticket or your project (the code, the documents). Say so if one is wrong.
- The plan comment. It quotes the plan's "Open questions". Answer them with `/zforge revise`, or approve if they can stay open.

Does your correction hold for every later change? Write it down once, as a [project note](guides/project-notes.md).

## Open questions of a spec

Each open question of a spec takes one of two forms:

```
- Should sick leave count? **If you approve:** no, only holiday counts.
- **Needs an answer:** which system gets the orders, and how does it receive them?
```

### If you approve

The text after "If you approve" says what the spec does now. **Approving the spec gives that answer**, and the AI review does not ask the question again. For another answer, comment `/zforge revise` and say it.

- Approve after the comment that asks for the spec approval. Only the questions that it shows whole are answered. It names the ones it left out, and the AI review asks those.
- A question about personal data or security counts as answered only when its text says what is stored or opened, where, for how long and who can read it.
- The answer closes only that question. A bug, an unmet acceptance criterion or a security fault is still a finding.

**Your own words win.** What you write goes to the later steps: plan, build, verify and AI review. Where it differs from the spec's answer, your words win. This counts for a comment, also a plain one, that:

- a person with write access writes on the pull request or the ticket;
- is written before the build starts (up to the plan approval). On a small ticket without a plan, until the current code is verified.

If your project has no spec approval (`gates`), nothing is answered this way, and the AI review asks each question.

**Answer a run that asked something.** Write a comment on the pull request, then comment `/zforge` (for a change built on your computer: then run `zforge run <id>`). A plain comment starts no run. You can also put the words on the lines below `/zforge`. `/zforge some words` on one line is an unknown command.

- The build, verification, AI review and AI fix read what you wrote in the pull request's conversation after the plan was written (a small ticket has no plan: after its spec was approved or written). Review threads, reviews and ticket comments are not read for this.
- The AI review and AI fix read only what was written before the first round of the AI reviewer. After that use `/decide` or `/zforge fix`, also when a later verification does not pass.
- An edited comment counts and is marked. With `approvals.reviewersOnly: true` only unedited comments of the `reviewers` count.
- Your answer can correct the plan. More work than the ticket asks for needs a new ticket.

### Needs an answer

Nobody can sensibly go on. **The change waits until a person answers**, also in a project without a spec approval. No approval counts, and the label `zforge:spec-approved` does nothing. zforge comments with the heading `Spec: 1 question needs your answer`.

1. Comment `/zforge revise <answer>`. zforge writes the spec again with your answer.
2. Approve the new spec as usual.

`/zforge revise` works three times for a spec, and not when a plan or code exists. Then:

1. Edit `zforge-evidence/<id>/spec.md` on the branch.
2. Delete the question under "Open questions" and write your answer under "Assumptions". When no question is left, write `None.` under "Open questions".
3. Comment `/zforge`.

A change that was already running when your project got these two forms keeps the old rules. Approving does not answer its questions.

## Commands on the pull request

Write the command on the first line of a new comment. You need write, maintain or admin access.

| Comment | What happens |
|---|---|
| `/zforge` | runs the current stage again, and resumes a paused AI review. The run [reads your answer](#if-you-approve) |
| `/zforge revise <what to change>` | redrafts the spec or plan that waits for approval, at most 3 times each. It also answers a [question of the spec that needs an answer](#open-questions-of-a-spec) |
| `/zforge fix <what to fix>` | one fix run after verification, for your text, unresolved review threads and requests for changes. Also for a small ticket that [turned out larger](guides/small-tickets.md#when-the-change-turns-out-larger) |
| `/zforge update` | merges the default branch into the change now; the code is then verified again |
| `/zforge update renumber` | an update that may also rename this change's [numbered files](guides/numbered-files.md) that were already deployed. An earlier `/zforge merge` no longer counts |
| `/zforge merge` | puts a finished change in [the merge line](guides/merge-line.md) |
| `/zforge merge off` | takes it out again |
| `/decide <id> <answer>` | answers a [question of the AI reviewer](#when-the-ai-reviewer-asks-for-a-decision) |
| `/dismiss <id> <reason>` | closes one finding of the AI reviewer that is a false alarm |
| `/zforge allow <id> <reason>` | settles one finding of the [security scan](guides/security-scan.md) (a key, password or package), or accepts one [lint or type](#lint-and-type-checks) list, and runs zforge again |
| `/dismiss stop <reason>`, then `/zforge` | overrules a reviewer's STOP (write access). [How it works](how-it-works.md) |

Rules that matter:

- `/zforge revise` works on the spec only before a plan exists, and on the plan only before the build.
- Do not edit a `/zforge revise`, `/zforge fix` or `/decide` comment. Write a new one.
- Each `revise`, `fix` or `update` runs once. If its run fails, comment it again.
- Your command text is passed on up to 16,000 characters (fewer for some scripts). zforge says so when it cut something.
- For a change built on a member's computer (label `zforge:local`), that member runs `zforge run <id>` after your comment.

### How a fix run works

- `/zforge fix` needs verified code. The exception is a small ticket that stopped as too large.
- The text after it is optional if you left review comments.
- In a numbered or bulleted list after the command, every item is a point (at most 20).
- zforge lists each point as fixed or not fixed. A fix is handled only when every point has an answer.
- If some points have none, the run stops and nothing is verified or deployed. Comment `/zforge` to try again, or write a new `/zforge fix`. A later try asks only for the points still open.
- After the third try the command is used up: `/zforge` then goes on without those points.
- A fix stopped at the time or step limit, with half the work on the branch, is not used up. Comment `/zforge` and it runs again with all your points (the same cap of two retries). With `zforge run`, run the same command again.

## Finish and merge

1. Read the diff.
2. If GitHub asks for a review, approve the pull request. If the change was deployed, approve after the deploy: the deploy adds a commit that can dismiss an earlier approval.
3. Merge, or comment `/zforge merge` and zforge merges it in its turn.

With `/zforge merge`, zforge merges the default branch in, tests and reviews the result again, and then merges. This is [the merge line](guides/merge-line.md). A merge by hand makes a change that has its turn at that moment be tested again.

## Lint and type checks

With `stack.lintCommand` or `stack.typeCommand` set, zforge runs them on every change, before the verification. Only problems the change brings in stop it. Problems the project already had are only counted.

The table in the pull request description shows the result:

| Row says | Meaning |
|---|---|
| `Nothing new. The project already had 412` | the change brings in nothing |
| `1 new, repaired` | the agent, or a push, repaired it |
| `2 new, open` | the change is held |
| `3 new, allowed by <login>: "<reason>"` | a person accepted them |
| `Nothing new, but the change edits the rules: <file>` | read that change: it can hide a problem |
| `could not be compared with the default branch: <why>` | a warning, not a clean result, and it does not stop the change. Read the output yourself |
| `fails on this change, open` or `the build fails on this change, open` | it passes on the default branch. The agent repairs it first |
| `no result: <why>` | the check did not run or its output could not be used. The change is held |

A row `Rules switched off` lists new ignore comments, new `any` types and changed rule files. They do not stop the change. Check that each has a good reason.

**The agent repairs first, for at most two rounds:** new problems, a build that fails only with the change, and a command that fails only with the change in output zforge cannot read. Then zforge comments `zforge stopped: ...`. A failed install, a missing command, a time limit and other missing results go to you at once.

**What the commands printed** is at the end of the log of the run that ran the checks. The comment links a run.

**`could not be compared`** often means that a tool stopped early: cargo, a script with `&&`, or `pnpm -r` without `--no-bail`. Repair the old problems that stop it, or change the command so that every part runs ([best practices](best-practices.md#before-the-first-ticket)). Yarn 2 and later and `npm run -s` print no script header, so a chained script there can read `Nothing new`; separate lint and type settings avoid that. A `cd <folder> &&` in front of a command is fine.

**Output zforge reads:** ESLint, tsc, ruff, mypy, flake8, pyright, pylint, go vet, golangci-lint, clippy, dotnet and prettier. Other tools work when they print `path:line:col: message`. Otherwise zforge cannot compare two runs: you get `no result` or `could not be compared`, or the agent gets the output when the default branch passes.

**A check has 10 minutes.** When it takes longer, make the command faster, take the setting out, or accept the missing result.

Then do one of these:

1. Repair the cause, push, and comment `/zforge`.
2. Accept the list as it is: `/zforge allow lint-<id> <reason>` or `/zforge allow types-<id> <reason>`. Copy the line from the comment. Write one comment for each check. The reason is shown with your name.
3. Comment `/zforge` to run the checks again, for example after a time limit.

An allow covers the list you saw. One more problem stops the change again. An allow of a missing or failing result ends with the next version of the code. If a push changed the list before your comment was read, use the new id.

A run that has no time left for the checks starts a new run. After 4 such runs zforge stops and asks for `/zforge`.

`zforge run` does not run the checks on your computer. GitHub runs them after the push. When it asks for a repair, run `zforge run <id>` again.

## When zforge stops and asks

A comment that stops starts with `zforge stopped: ...` or a heading. It says why and what to do. A coloured box in the description means zforge needs you or has stopped.

| The comment says | You do | More |
|---|---|---|
| `Spec: 1 question needs your answer` | comment `/zforge revise <answer>` | [open questions](#needs-an-answer) |
| `Your decision is needed` | answer with `/decide` | [decisions](#when-the-ai-reviewer-asks-for-a-decision) |
| `zforge stopped: the AI review is paused after round ...` | pick one of the ways the comment lists | [AI review](guides/ai-review.md#when-the-review-pauses) |
| `This change no longer fits the short road` | accept it as built, or have it made smaller | [small tickets](guides/small-tickets.md#when-the-change-turns-out-larger) |
| `zforge stopped: this change contains a leaked key` | replace the key at its provider, then `/zforge allow` | [security scan](guides/security-scan.md#a-leaked-key) |
| `zforge stopped: this change brings in a package with a known problem` | take another version or package, or `/zforge allow` | [security scan](guides/security-scan.md#a-package-with-a-known-problem) |
| `zforge stopped: the lint check finds new problems in this change`, also `type check`, `gave no result`, `fails on this change` or `the build fails on this change` | repair and push, or `/zforge allow` | [lint and type checks](#lint-and-type-checks) |
| `zforge stopped: a numbered file that was deployed to ... needs a person` | correct the database entry, then `/zforge update renumber` | [numbered files](guides/numbered-files.md#when-a-deployed-file-needs-a-new-number) |
| `... was not merged` or `... gave up its turn in the merge line` | do what the comment says, often `/zforge merge` again | [merge line](guides/merge-line.md#when-zforge-needs-you) |
| `zforge stopped: merging ... into this change conflicts in ...` | merge the default branch in (never a rebase), solve the conflicts and push | [troubleshooting](troubleshooting.md#zforge-merge-did-not-merge) |
| `zforge stopped: a reviewer said STOP` (or `the advisor said STOP`) | change what it is about, or `/dismiss stop <reason>` and then `/zforge` | [how it works](how-it-works.md) |
| `zforge stopped: the deploy failed` | check whether the version from before still runs | [after the deploy](guides/deploy.md#after-the-deploy) |
| `zforge stopped: ... reached its ... limit` | wait for the reset, then comment `/zforge` | [troubleshooting](troubleshooting.md#a-usage-limit) |
| anything else | do what the box says | [troubleshooting](troubleshooting.md#the-run-stops-with-a-comment) |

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

Each part is one change and one pull request. The agent reads the parent and the merged parts. A blocked part stops with a comment. When the blocker is closed, remove the label and add it again. Sub-issues in other repositories are not read.

## What the pull request description holds

Read it from the top down, and stop as soon as you know enough.

1. The zforge logo and name. Every text zforge writes on GitHub starts with them.
2. What you must do now, in a coloured box. Without a box nothing blocks the change.
3. A table headed "Is it safe? | Measured by zforge": risk level, tests and build, what the ticket asked, AI review, existing tests, the security scan, the lint and type checks (when set) and size. A `⚠️` marks a measured problem. A change over 400 changed lines gets a warning to split it.
4. The ticket it closes, then **What changed** and why, and **Risk and rollback**.
5. Folded sections: how each point was checked, what is not part of this change, and the cost and technical facts.

zforge measures the table itself, and the agent cannot write it. The text below it is the agent's. "How each point was checked" lists the acceptance criteria with the agent's own claims, so check them.

zforge's other comments follow the same order.

## What a change used

The "Cost and technical facts" fold of the description has an "AI use" row and a table with one row for each agent. It shows tokens (new input, cached input, output) and dollars. The deploy comment repeats the line and the table with the deploy agent in them. The status app and the assistant show the same. Nothing has to be set up.

How to read the dollars:

- They are Claude Code's estimate at API prices. With an API key that is about what you pay.
- With a Claude licence nothing is charged per run: the line says "worth about" and "an estimate, not a bill".
- "At least" means a run gave no figure (it failed or was stopped).
- Copilot reports no figures.

The total can be low without saying "at least" in two cases:

- A local run failed or was not pushed. Its figures stay on that member's machine until their next pushed run of the change.
- A CI run was cancelled part-way, or its branch was rewound. Its entry was never written, or went with the rest of its evidence.

A local run is listed as licence use unless the environment shows an API: an API key, a cloud provider such as `CLAUDE_CODE_USE_BEDROCK`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_BASE_URL`. zforge does not see a provider that is set only in a settings file, so such a run is listed as licence use too. When zforge cannot tell, the line says "billing not recorded".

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

## Small tickets

A small ticket that is not high risk can take a shorter road, without a separate plan. For medium risk that is one approval less. Add the label `zforge:small` before you approve the spec. See [small tickets](guides/small-tickets.md).

## The merge line

Finished changes land one after another, each tested with those before it: comment `/zforge merge`. See [the merge line](guides/merge-line.md).

## Numbered files

With the setting `numberedFiles`, zforge gives files such as migrations a free number. See [numbered files](guides/numbered-files.md).

## Keys and passwords

zforge looks for keys and passwords in every commit of a change, and a serious find holds the change. Do not merge such a change by hand. See [the security scan](guides/security-scan.md#a-leaked-key).

## Packages with known problems

zforge also looks for packages with known problems that a change brings in, and a serious one holds the change. See [the security scan](guides/security-scan.md#a-package-with-a-known-problem).

## See also

- [How it works](how-it-works.md)
- [Troubleshooting](troubleshooting.md)
- [AI review](guides/ai-review.md)
- [Deploy](guides/deploy.md)

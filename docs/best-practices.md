<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <a href="daily-use.md">Daily use</a> · <b>Best practices</b> · <a href="how-it-works.md">How it works</a> · <a href="technical-overview.md">Technical overview</a> · <a href="security.md">Security</a> · <a href="README.md">All pages</a></p>

# Get good results with zforge

Give zforge a clear, small ticket and a test command you trust, and read what it asks you to approve. This page is for team leads and developers.

"In a trial" means a run on a trial repository, mostly with Claude playing the people. Trials are small, so treat their numbers as a direction ([what is proven](status.md)).

## In short: ten rules

1. Give zforge a real test command that is fast and reliable.
2. Protect the default branch, and require a person's review.
3. Use a narrow, low-limit credential, and deploy to staging only.
4. Write one change per ticket, with numbered, testable criteria.
5. Read the spec before you approve it. Approving also answers some of its questions.
6. Read the diff, most of all tests, build files and new packages.
7. Set risk rules for the code that can hurt you.
8. Write project notes for mistakes that come back.
9. Merge through `/zforge merge` when several changes are open.
10. Look at the cost and the review findings every week.

## Before the first ticket

**Set a real test command.** zforge runs `stack.testCommand` itself, so it is your main proof that a change works. With `true` as the command, every change counts as tested ([get started](get-started.md)).

**Set your linter and type checker.** Put them in `stack.lintCommand` and `stack.typeCommand`, not into the test or build command. zforge then stops a change only for problems it brings in, so old problems need no clean-up first ([lint and type checks](daily-use.md#lint-and-type-checks)). In an [early trial](../acceptance/workflow-gaps.md), a lint error passed and was deployed because no command ran the linter.

- Use a command that only reports. A script with `--fix` or `--write` changes the code it should judge.
- With golangci-lint, add `--max-same-issues 0 --max-issues-per-linter 0`. Without them it hides repeated problems, and zforge cannot compare the result.
- Let every part of the command run. A tool that stops early hides what comes after: a script with `&&`, `pnpm -r` without `--no-bail`, or cargo at its first crate with an error. With old problems there, zforge can only say `could not be compared`. Give lint and types one setting each, add `--no-bail`, or repair the old problems that stop the run.
- Every other check you rely on, such as a format check, belongs in the test or build command.

**Fix flaky and failing tests first.** zforge retries a failing test command once by default (`stack.testRetries`). While your default branch fails, new changes do not count as finished.

**Protect the default branch.** The agent can push to its own branch, so only a branch rule stops a push to your main branch. Require code-owner review and your checks, and dismiss stale approvals ([security](security.md#what-you-must-set-on-github)). Some plans lack such rules for private repositories.

**Use a narrow, low-limit credential.** Code the agent writes can reach the tokens of its job, and deploy secrets during a deploy. Use a dedicated key with a spending limit. For a team, prefer an API key to one person's subscription ([sign-in](guides/sign-in.md)).

**Deploy to staging or a sandbox, never production.** The deploy happens before the merge ([deploy](guides/deploy.md)).

**Start small, in one repository.** Take a few low-risk tickets before work that matters. Run `zforge check` and fix what it lists. Check required checks and rule bypass yourself; it does not report them.

## Write tickets that work

**One change per ticket.** A person has to read the whole diff. zforge warns on a pull request with more than 400 changed lines.

**Number the acceptance criteria, one testable statement each.** The AI review gives each numbered criterion a verdict: met, not met or unverified ([AI review](guides/ai-review.md)).

**Say what must not change.** The agent cannot know which behaviour your users depend on unless the ticket or the project says so.

| Weak ticket | Good ticket |
|---|---|
| **Improve the order export** | **Add a date filter to the order export** |
| The export is slow and confusing. Make it better. | Problem: staff export all orders and delete rows by hand. |
| It should work well for big customers. | 1. `GET /export?from=2026-01-01` returns only orders from that day on. |
| | 2. A date that is not valid gets status 400. |
| | 3. Without `from`, the file is the same as today. |
| | Must not change: the column names and their order. |

**Name what only a person can check.** Layout, wording or a printed page may come back as "unverified". You then check it yourself and [accept it by label](guides/ai-review.md#when-the-review-pauses). An app behind a sign-in is also harder to check, because the reviewer has no account.

**Split large work.** Make a parent issue with one sub-issue per part ([daily use](daily-use.md#big-features-in-several-pull-requests)). Do not run a refactor and features in the same files at once. In a [trial](../acceptance/stress-test.md) of 20 tickets made to collide, zforge gave up on three after one refactor moved their function.

**Finish the ticket early.** Editing it after the spec cancels the approval.

### When not to use zforge

| Situation | Why |
|---|---|
| You have no tests | zforge cannot show that a change works. Add tests first. |
| You are still exploring what to build | Each change starts from a spec. It is redrafted at most three times. |
| Production release, promotion or rollback | zforge has none. It deploys a branch to staging only. |
| Not on GitHub, or a language it does not set up | GitHub only. TypeScript or JavaScript, Python, Go, Rust, Java (Maven) and .NET. Whole tickets have run on TypeScript and Python only. |
| Speed under load matters | In an early trial, the AI review missed faults that showed only under load. It now checks for them, with a burst of up to 100 requests where it can. That is not a load test: run your own. |

## Review at the gates

A gate is a point where zforge waits for a person. Approve only what you read.

**In the spec, read the open questions first.** "If you approve" says what your approval answers. "Needs an answer" holds the change until you reply with `/zforge revise <answer>` ([open questions](daily-use.md#open-questions-of-a-spec)). Check the answers the agent gave itself, and the edges: empty input, errors, who may do it.

**Do not assume that a clean spec is a right one.** In a [trial](../acceptance/stress-test.md), five tickets were wrong on purpose, and the spec named the problem in four. Read a redraft whole again.

**In the plan, read the files, the data and the way back.** Look for existing tests that will break, database migrations and how to undo the change. In a [spec and plan trial](../acceptance/repeated-mistakes.md), wrong rollbacks were a common fault of a small model. Approve soon, because the default branch moves.

**In the diff, look where zforge guards less.**

- Tests that changed or disappeared.
- Build and test files such as `package.json`, which are not protected.
- Agent instruction files in subfolders and `CLAUDE.local.md`, which are not protected either.
- New packages. The package scan compares names and versions with a public list; it does not read their code.

The table "Is it safe?" is measured by zforge. The text below it, including how each criterion was checked, is the agent's own claim.

**Correct with a command.** Use `/zforge revise` for a spec or plan and `/zforge fix` for built code ([commands](daily-use.md#commands-on-the-pull-request)).

**Answer a stuck build in a comment.** When a build asks something, write the answer on the pull request, then comment `/zforge`. The comment alone starts no run ([details](daily-use.md#if-you-approve)).

## Choose risk tiers, the short road and models

**Add path rules for risky code.** A tier (low, medium, high) decides which approvals a change needs. A high-risk change waits for a person named in `reviewers`. In `zforge.yaml`:

```yaml
reviewers: ['your-login']
tiers:
  rules:
    - tier: high
      paths: ['src/auth/**', 'src/payments/**', 'migrations/**']
```

zforge checks the changed paths as the change grows, and a tier only goes up.

**Use the short road for small, low-risk tickets.** Add `zforge:small` before you approve the spec ([small tickets](guides/small-tickets.md)). In a [trial with six tickets](../acceptance/small-tickets.md), the four that stayed small cost 1.79 to 2.53 USD up to the deploy. One similar ticket on the normal road cost 3.39. A ticket that grew too large saved nothing.

**Choose models by what a miss costs you.** Set `model` for all agents. For a harder review of risky code, set a model per review level and `aiReview.levelByTier.high` ([AI review](guides/ai-review.md#settings-worth-changing)).

- In a [trial](../acceptance/stress-test.md), Haiku 5.5 cost under 1 USD per change on average. Sonnet 5.6 as builder with Opus 5.6 as reviewer cost 6 to 11 USD for an ordinary change. The better models found much that Haiku missed. The tickets differed too, so this is not a clean comparison.
- There, the Haiku reviewer sometimes judged the same code differently between rounds.
- On [planted bugs](../acceptance/review-bench-results.md) in a toy app, Sonnet 5.6 found all in 100 runs. It also rated something high or medium in 7 of 30 clean runs. Real work is harder.

`effort` and `aiReview.effort` set how hard a model thinks. No trial has compared effort levels.

## Teach zforge your project

**Write project notes in `AGENTS.md`, one fact each.** Add them under `## Project notes`, outside zforge's block, through a normal pull request ([project notes](guides/project-notes.md)). Write what the code does not say and what has gone wrong.

**Say what goes wrong, not only what is right.** In a [trial](../acceptance/repeated-mistakes.md), a note said "A rollback reverts the code and keeps the file". A small model often read it as "a plain revert is enough", which deletes the file. The reworded note named that wrong way and why.

- Weak: "A rollback reverts the code and keeps the file."
- Good: "A migration file must stay once it ran. A plain revert deletes it, so that is a wrong rollback."

**Keep the notes short.** Every agent run pays for them, and `zforge check` warns above 3,000 characters. A change to `AGENTS.md` makes finished open changes be verified again, so add notes when few are open.

## Work as a team

**Decide who approves.** Any person with write access can approve a spec or plan, also their own ticket. Set `approvals.reviewersOnly: true` to limit this to `reviewers`. Give each open question one owner, because zforge keeps only the last of two `/decide` answers.

**Merge finished changes with `/zforge merge`.** Changes can each pass alone and break together. The [merge line](guides/merge-line.md) tests each one with what landed before it. In a [trial](../acceptance/stress-test.md) of colliding tickets, nothing broken reached main, but people still had to step in often.

**Avoid merging by hand while the line works.** It does not test your merge with other changes, and the change that has its turn is tested again. Read what zforge asks you to accept: it can land a small repair that no person has read (`mergeLine.repairLines`; `0` always asks).

**Let zforge look after numbered files.** Set `numberedFiles` for migrations that collide ([numbered files](guides/numbered-files.md)). Leave it out when a tool links the files to each other.

**With local runs, agree who runs each change.** Two computers can pay for the same step ([local runs](guides/local-runs.md)).

## Keep it safe

**Do not use GitHub's merge button on a held change.** The [security scan](guides/security-scan.md) holds zforge, not the button. Check your version: the scans come with release 2.4.0.

**Replace a leaked key at its provider.** Removing it from the file does not undo the leak. Then use `/zforge allow <id> <reason>`. The reason is shown with your name, so write one that a colleague can check.

**Do not rely on the scans alone.** They miss keys hidden on purpose and unknown package problems ([what they miss](security.md#keys-and-passwords)).

**Use GitHub-hosted runners**, or ones that are new for every job.

**Limit the network in two steps.** Run `network.mode: report`, read the `Network:` line on your pull requests, then move to `enforce` with your hosts ([network limits](guides/network.md)). It does not limit the deploy, the AI reviewer or local runs.

## Keep cost under control

Each stage and each repair is a paid run, plus GitHub Actions minutes. In two [trial waves](../acceptance/stress-test.md), verify and AI review took 59 and 70 percent of the spend.

| In a trial | Models | Cost, at API prices |
|---|---|---|
| [52 changes](../acceptance/team-trial.md) | Sonnet 5.6 | about 162 USD, middle value about 2.85 per change |
| [10 small tickets](../acceptance/stress-test.md) | Haiku 5.5 | 9.09 USD, of it 3.22 for failed runs |
| [11 tickets](../acceptance/stress-test.md), several people | Sonnet 5.6, review by Opus 5.6 | 72.92 USD or a few more |

To spend less:

- Write the ticket well. Every sent-back spec, plan or build adds runs.
- Keep tests fast. One agent run stops after 20 minutes.
- Use the short road for small tickets.
- Set a spending limit on the key.

## Run and measure

**Keep zforge current.** Run `zforge update` when a release is out, read its pull request, then run `zforge update --open-changes` ([updating](guides/updating.md)).

**Spend 20 minutes a week.**

1. Run `zforge check`.
2. Count the specs and plans you sent back, and note why.
3. Read the AI review findings and what people found after merge.
4. Read the "AI use" row of merged changes ([what a change used](daily-use.md#what-a-change-used)).
5. Turn a mistake that came back into a project note or a test.

## Your first month

- [ ] The test command runs your real tests and passes on the default branch.
- [ ] The default branch is protected, and the key has a spending limit.
- [ ] `zforge check` shows nothing you have not accepted.
- [ ] Three small, low-risk tickets are merged, with every spec, plan and diff read.
- [ ] Risky code has path rules and reviewers.
- [ ] Mistakes you saw are project notes.
- [ ] Two changes landed with `/zforge merge`.
- [ ] You compared cost and findings, and decided what to change.

## See also

- [Get started](get-started.md)
- [Daily use](daily-use.md)
- [Security](security.md)
- [Settings](settings.md)
- [Troubleshooting](troubleshooting.md)

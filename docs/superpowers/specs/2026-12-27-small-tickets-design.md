# A short road for small tickets, and settings for the thinking effort

Status: built and merged (PR 111, 2026-12-28) and tried on real GitHub with six tickets the same day (`acceptance/small-tickets.md`); see "Built differently" at the end. It was to be built after release 2.2.0, which has been out since 2026-12-27. The owner chose the direction on 2026-12-27: a small ticket skips the separate plan and the builder's own check; tests and the independent AI review stay. The owner approved this design on 2026-12-27.

## Why

A change of three lines cost 6.56 USD at API prices in the stress test (W74). We measured 23 tickets of waves 4 and 5:

- 12 of them changed at most 25 lines in at most 3 files of real code. Tests, documentation and zforge's own files are not counted, and none of the 12 touched a database migration or the package files.
- Those 12 cost 86.80 USD together. The plan and the builder's own check ("verify") were 28.60 USD of that, a third.
- The short road moves a little of that work into the build, so we expect at most about 28 percent less for such a ticket, and less when tests fail on the way. That is an estimate. The last step of this design measures it.

A small ticket also waits less: one approval and two agent runs are gone.

## Goals

- A person can send a small ticket down a shorter road, with one label.
- Every change still has a spec that a person approved, a green test run by zforge and a green independent AI review.
- A change that turns out larger than small does not get through with fewer checks.
- The thinking effort of the builder and of the reviewer can be set.

## Not in this design

- The agent never chooses the short road by itself.
- No weaker or cheaper review of the code.
- No cheaper review after the code changed. Those rounds were 17 percent of the cost of the 21 normal-risk tickets, but looking at only a part of the code can miss a fault. It needs its own design.

## The road

| Step | Normal road | Short road |
|---|---|---|
| Spec, and its approval | yes | yes |
| Plan, and its approval | yes | no. The spec's "Design" section names the files and the approach, and the builder works from it |
| Build, tests first | yes | yes. The builder also writes the final description of the pull request |
| zforge runs all tests | yes | yes |
| Builder's own check (review, security review, checkpoints) | yes | no, when the tests pass and the change is small. The step stays, but no agent runs in it |
| Independent AI review with the running app | yes | yes |
| Deploy approval, client's own CI, merge | as set | as set |

## Who chooses it

A person adds the label `zforge:small`, on the ticket or on the pull request, before the spec is approved.

- The label must be older than the approval of the spec that counts, so that the approver knows which steps are dropped. Added later, or removed and added again, it has no effect until the spec is approved again. The comment that asks for the approval names the road and who chose it.
- It counts when it stands on the ticket or on the pull request. Removing it from the one that carried it ends the short road.
- The label counts only when a person with write access added it, as for an approval. With `approvals.reviewersOnly: true` it must be a reviewer. A bot's label and a label that an issue form sets for an outsider do not count. The check reads the label event, as the approval check does.
- When the spec looks small, the agent says so in its comment: "This looks small. Add `zforge:small` before you approve to skip the plan and the builder's own check." It is only a sentence. zforge decides nothing from it.
- The risk tier stays what it is. The short road is a second property of a change, called its road. A high-risk change never takes the short road: the label has no effect, and one comment says so.
- When the label comes too late, one comment says so and the normal road goes on.
- The author of a ticket may choose the short road and approve the spec, as they may approve their own spec today. With `approvals.reviewersOnly` only a reviewer can do both.
- When the AI review is switched off, the short road is not available. Otherwise nobody but the builder would look at the code. When it is switched off later, the change stops as one that is too large does.
- For the same reason the label `zforge:ai-review-override` does not count on the short road. A person who wants to override a review first takes the change to the normal road, as described below, and then overrides it there.

## What small means

zforge measures the change itself after every push of code, from the default branch's settings and never from what the agent says:

```yaml
smallTickets:
  enabled: true        # false: the label has no effect
  maxLines: 25         # added and removed lines
  maxFiles: 3
  notCounted: [...]    # default: test folders and test files, docs/, *.md
  never: [...]         # default: migrations, package and lock files, Dockerfiles, .github/
```

- Only the evidence files that the code signature leaves out are never counted. This is fixed and not a setting. Any other file in `zforge-evidence/` makes the change too large.
- A renamed file counts as removed and added, so moving code cannot hide it. A binary file counts as too large.
- A file that matches `never` ends the short road, however small the change is. `never` wins over `notCounted`.
- A path rule that makes the change high risk ends it too.
- The run job, the deploy job and the merge line each work out road, size and risk again, from GitHub and from the default branch's settings. They never read them from a file on the branch. When one of them cannot be read, the change is not small.

## When a change is not small after all

The normal road has an approval that this change never got: the plan. It must not be lost. So zforge stops after the build, before it merges main or starts an agent, and writes one comment, for example:

> This change is larger than a small one: 61 lines in 5 files (limit 25 lines in 3 files). Nothing is lost. Look at the change, then choose:
> 1. Add `zforge:plan-approved` to accept it as built. The full check then runs.
> 2. Comment `/zforge fix` and say what to leave out.

- zforge records when it got the present code. `zforge:plan-approved` counts only with a later, readable time. An old label from before never counts, and code that is pushed while the change waits at this stop makes the label stale.
- `/zforge fix` works at this stop, although the change was never verified.
- Once the label counts, zforge records that in a commit of its own that no agent can write. From then on the change is on the normal road for good, with the full check. Later repairs, a smaller size or a new approval of the spec do not change that. It needs no plan document; its record says why.
- A change that `/zforge fix` made small enough, before anybody accepted the large one, goes on along the short road.
- After the build `/zforge revise` is refused, as it is on the normal road once a plan exists. Otherwise old code would go on under a new spec. The refusal names the way for a ticket that changed: approve the spec again and use `/zforge fix`, or open a new ticket.
- The same stop comes when a person takes the label `zforge:small` away after the build. Its comment then offers only the first choice, because a smaller change would not help. Taking a label away starts no run by itself, so a deploy that waits checks the road again before it does anything.
- If a later repair or a merge of main makes the change too large, the same stop comes then.

## When the tests fail

The step "verify" then runs its agent as today, which finds and repairs the fault. The agent is left out only when there is nothing to repair. It follows in the same step, so zforge does not take it for a repeat without progress.

## What the builder's own check does today, and who does it on the short road

| Today in "verify" | On the short road |
|---|---|
| Tests on the final code, and the record that this code is verified | zforge, without an agent, on the pushed code. The record is the same and also counts in the merge line |
| Review of the change against the spec | the independent reviewer, as always |
| Security review with its list (injection, sign-in and rights, secrets, packages, unsafe execution) | the independent reviewer gets the same list as an extra task |
| Clashes with changes that were merged meanwhile | the reviewer always gets the list of changes merged since the last check, not only in the merge line |
| Final description of the pull request, with a line for each criterion | the build, and each repair run writes it again |
| Checkpoints before "done" and before the deploy (a second agent says APPROVE, CONCERNS or STOP) | the one before "done" is not asked for. The one before the deploy is replaced by a record of zforge that names the green tests and the green AI review of this code. No agent runs in the deploy job. A STOP that an agent gave still holds the change |

The check of the evidence knows the short road. It does not ask for `plan.md`, `review.md`, `security.md` and the checkpoints `post-plan` and `pre-done`. The record that replaces `pre-deploy` is made after the AI review, and only the deploy asks for it. The evidence that a change needs before its AI review does not include it. A STOP about the code still holds, although `pre-done` is not asked for. The plan approval stays in the record of the change as "waived by the short road". After a stop, the full check asks for everything but the plan document and its checkpoint. The reviewer's instructions and the status page say "short road" where a file is missing.

## On a laptop

A change with the label `zforge:local` can take the short road too. After every local run that pushed code, a build or a repair, CI measures the change, runs the tests and records the result. Until CI has recorded it for exactly this code, `zforge run` waits. The laptop's own result is never the record. When the tests are green, the next local step is the review. When they fail, it is "verify" with its agent.

## Two settings for the thinking effort

```yaml
effort: medium         # every agent but the reviewer
aiReview:
  effort: medium       # the reviewer and its second look
```

- Values: `low`, `medium`, `high`, `xhigh`, `max`, passed to Claude Code as `--effort`. Without the setting zforge passes nothing, as today, and the model uses its own default.
- They count in CI and on a laptop.
- `zforge check` warns when a value has no effect with the chosen model or with Copilot. The builder must confirm on the pinned Claude Code version which models accept the option.
- We promise no saving from a lower effort. It was never measured here.

## Second step: a cheaper round after an answer

When a person answers a question of the reviewer, the same code is reviewed from the start (W112). In the 21 normal-risk tickets among the measured ones a second review of the same code was 6 percent of the cost.

When the code is the same and only answers are new, the reviewer gets a short task: read the earlier review and the answers, and say for each answer whether it settles the question or asks for a change. zforge keeps the verdicts and findings of the earlier round and adds the result. A round that was incomplete, or whose criteria could not be checked, is still repeated in full. This is a pull request of its own, after the first part was measured.

## Approaches

1. **A label and a measured limit (chosen).** A person decides, and zforge checks the size. The fewest new parts: the steps stay the same, two of them get shorter.
2. **Use the low risk tier for small tickets.** It exists and already skips the plan approval. But risk and size are two things: a one-line change to payments is small and risky. It also still pays for the plan and for the builder's check, and it does not deploy by default.
3. **zforge decides by itself from the ticket's text.** No work for a person, but the ticket is untrusted text, and it could talk its way into fewer checks.

## Risks

- **One check less.** The builder's own check found real faults in the stress test. On the short road only the tests and the independent review can find them. That is why the limit is low and a person chooses.
- **Splitting.** Someone can cut a large change into small ones. Each still has an approved spec and an independent review.
- **Files that are not counted.** Real code in a test folder would not be counted. The reviewer reads every changed file outside `zforge-evidence/`, also the ones that are not counted, and is told the limit and what was left out of it.

## How we know that it works

1. Unit tests for the road, the size and every way out of it. The long pipeline tests get a short road: green, tests fail, too large after the build, too large after a merge of main, label by an outsider, label too late, label removed and added again, an old plan approval, high risk, AI review off or overridden, a repair after a large change was accepted, `/zforge revise` after the build, a laptop build, a turn in the merge line.
2. An independent review of the code.
3. A trial in the test repository, on the licence: six small tickets on the short road, two of them with a planted trap that the normal road caught before. We compare cost, waiting time and what was found with the tickets of waves 4 and 5. It is expected to cost about 25 USD, and it needs its own yes.

The short road is recommended in the documentation only when the trial found both traps.

## Left to the builder

The names of functions and records, the exact texts, and where the status page shows the road. Every new text follows the layout that zforge uses on GitHub at that time.

## Built differently

- **The acceptance is also a comment.** Before zforge commits that a change was accepted as built, it posts a comment that names the code. When the comment cannot be posted, nothing is recorded.
- **`full` counts only with its proofs.** A commit line alone is not believed. zforge also asks for a `short` line, a stop before it, a plan approval that a person added after that stop, and its own comment.
- **A written plan is read from history.** `facts --road-planned` says whether any commit of the branch ever wrote `plan.md`, so removing the file does not open the short road.
- **"Waived by the short road" is a sentence, not a field.** The pull request's description and the ready-to-merge comment say what was skipped and who chose it, or that a person accepted the change as built.
- **A deleted file always counts.** Also when it matches `notCounted`, so that deleted tests or documents are not left out of the size. An emptied test file is still left out; the AI review gets its name. A moved test counts with its old path.
- **The second step asks for more than "the code is the same".** A full round also follows when the spec, the plan, the review settings, the reviewer's agent entry or the description changed, a finding is open, a builder replied, a criterion is not met, the review level is `max` or an answer round already failed on this code.
- **An answer given while a review runs gets a full round.** The record names the answers that were there when the round was made (`answersSeen`). Without this, a later answer would have let an unread one pass.
- **In an answer round only new findings count.** What the reviewer repeats from before is ignored, except a closed finding that it opens again.

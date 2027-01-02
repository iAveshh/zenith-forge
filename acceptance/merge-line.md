# Acceptance: the merge line

Design: `docs/superpowers/specs/2026-12-24-merge-line-design.md`. Rows to run on a trial repository, on the owner's licence, after the release that holds the merge line. A result is recorded only if observed; an empty cell stays empty. Rows without a result are tested against stand-ins only (`test/workflow-exec-pipeline-line-*.test.ts`, `test/line-step.test.ts`).

## Rows

| Row | What | Result on real GitHub |
|---|---|---|
| ML-1 | Two finished changes, `/zforge merge` on both: both land, the second is tested with the first | pass (2026-12-25, PRs 84, 85 and 86 of `zforge-trial-orders`) |
| ML-2 | `/zforge merge` at `await-plan-approval` runs no agent and answers once | |
| ML-3 | A change that fails only together with an earlier one does not land; the next one does | pass (2026-12-25, PRs 114 and 117: one removed a function that the other uses; the second did not land, the next change did) |
| ML-4 | A person pushes during the turn: not merged, told once | |
| ML-5 | A person pushes just before the run ends and comments again: the pushed code does not reach the default branch unverified | |
| ML-6 | The turn's run fails: the next change gets its turn | pass (2026-12-25, seen many times) |
| ML-7 | A high-risk change waits for a new review approval after its turn; nothing is deployed twice | partly (2026-12-25, PR 127): it waits for a new approval and nothing was deployed twice. The approval was dismissed twice, by the deploy record and by the merge of main at its turn, and a person merged it by hand. Landing after the new approval was not seen then (W57). **Pass on 2026-12-26 (PR 152):** a conflict with main was solved at its turn, the old approval did not count any more, the change gave up its turn and said what to do, went back into the line by itself after the new approval and `/zforge`, and landed. Nothing was deployed twice |
| ML-8 | A locally run change that is behind asks for `zforge run` | |
| ML-9 | Two changes on the same line: the builder solves it and both land | pass (2026-12-25, PRs 84 and 86) |
| ML-10 | The builder leaves markers or changes another file: the branch is put back, a person is asked | |
| ML-11 | The builder fails without a push: branch untouched, spend recorded | pass (2026-12-25, PRs 112 and 116: branch untouched, the `resolve` run stands in `cost.json`) |
| ML-12 | A binary conflict runs no builder | |
| ML-13 | A person pushes while the builder resolves: their commit stays | |
| ML-14 | A merge with markers left by a dead run: the branch is not moved, a person is asked, no agent runs | |
| ML-15 | An AI review that hands over to a new run keeps its turn | |
| ML-16 | Client checks that never start: the turn is held, the next starts | |
| ML-17 | A closed pull request's dispatched turn opens no new pull request | |
| ML-18 | The default branch got a direct commit to the conflicting file and the builder keeps its own side: verify runs before the merge | |
| ML-19 | A person requests changes on a finished change, then comments `/zforge merge`: not merged, told who; after they approve, a new comment merges it | |
| ML-20 | A person dismisses the named reviewer's approval of a high-risk change before the merge: not merged, and the pull request says why and what to do | |
| ML-21 | The job `line` fails: one comment on the pull request asks for `/zforge merge` again | |
| ML-22 | The daily run frees a lost turn and says so once; the weekly health job runs on Mondays only | |
| ML-23 | After the line merges, the GitHub issue is closed as completed | pass (2026-12-26, issues 130 and 132 of `zforge-trial-orders`) |
| ML-24 | With "dismiss stale approvals" on, the deploy record dismisses the approval of a high-risk change: zforge still counts it, and `/zforge merge` takes the change (what GitHub's own merge rule then answers is recorded here) | pass (2026-12-26, PR 152): zforge took the change into the line and merged it; GitHub allowed the merge, as the branch rule there requires a pull request but no number of approvals |
| ML-25 | The verify step repairs a few lines in a file outside the conflicts: the change lands without a second `/zforge merge`, and the comment before the merge lists the file and links the lines | not seen (2026-12-30, `zforge-trial-orders`): three changes got a small repair of their own tests at their turn (PRs 228, 232, 233). The repairs were right, but each time a person had to comment `/zforge merge` once more, because the review was not one of the same run or was accepted by label. See CM5. **Pass on 2026-12-31 (PR 241):** a repair of the change's own test (12 lines) and a question of the AI review came at its turn. After `/decide` the same run tested and reviewed the repair once more and merged, without a second `/zforge merge`. The comment before the merge lists the file and links the lines |
| ML-26 | A change accepted with `zforge:ai-review-override` for a criterion nobody can check keeps going after its turn, and the comment before the merge names the criterion | pass (2026-12-30, `zforge-trial-orders`, PR 233): the comment names criterion 7 and says that a person had accepted it by label |
| ML-27 | A person merges a finished change by hand after the default branch moved (by merge commit, squash and rebase, with the branch deleted; one rebase merge of a branch with two parallel lines): one comment names the commits it was not tested with. None after a merge by hand with an unmoved branch, and no such comment appears after `/zforge merge` lands a change | squash: pass (2026-12-30, `zforge-trial-orders`, PR 232, branch not deleted): one comment names the one commit it was not tested with. No such comment after the four merges by the line. Not run: merge commit, rebase, deleted branch, parallel lines |
| ML-28 | With `numberedFiles`: two finished changes add a migration with the same number, neither deployed; `/zforge merge` on both: the second gets the next number, one comment names both names, and both land | pass (2026-12-30, `zforge-trial-orders`): PRs 228 and 229 both came with 024; 228 landed with 025, 229 with 026, one comment each with both names |
| ML-29 | The change with the higher number is finished first while the lower one waits in the line: the lower one lands first | half (2026-12-30, `zforge-trial-orders`): PR 228 (025) was finished and gave way to PR 231 (024) that came into the line later. PR 231 was then taken out by hand for ML-30, so the lower one was not seen to land first |
| ML-30 | A deployed file whose number is taken: the change is held with the question, and the next change gets its turn | pass (2026-12-30, `zforge-trial-orders`, PR 231): 024 was deployed, main already had 030. The turn ended with the question and the new name 031. No other change was queued at that moment, so the next turn was not seen |
| ML-31 | After that question, the entry renamed by hand and `/zforge update renumber`, then `/zforge merge`: the change lands with the new number | pass (2026-12-30, `zforge-trial-orders`, PR 231): landed with 031. The sandbox database is new at each deploy, so there was no entry to rename |
| ML-32 | The builder changes an existing test outside the conflict: zforge puts it back, its comment names the file, and verify repairs the code or the test | half (2027-01-02, `zforge-trial-java`, PR 4): the builder joined the conflict, named the test that still expected the old page size and left it alone, so there was nothing to put back. Verify changed the test rightly, and a person was asked before the merge |
| ML-33 | The builder loses a test of either change in a conflict: the branch is put back and a person is asked | |
| ML-34 | A change that is held for an answer and then lands by itself gets no "Your turn: review and merge this change" | |

## To confirm on real GitHub

| Row | Question | Answer |
|---|---|---|
| MC-1 | Does the job token see the repository's merge settings (`allow_merge_commit` and the others)? zforge tries the methods if it does not | not known: the merge worked (2026-12-25), but it would also work if the token did not see the settings |
| MC-2 | Does the job token write `refs/zforge/line`? | yes (2026-12-25) |
| MC-3 | Does the job token read the repository activity list, and does the list name who pushed? | |
| MC-4 | Does a merge made with the job token close the ticket (`Closes #n`)? | no (2026-12-25): the ticket stays open (W53). Since PR 78 the line closes it itself, see ML-23 |
| MC-5 | Does the `review_dismissed` issue event carry `dismissed_review.dismissal_commit_id` after a push dismissed the review, and not after a person did? | after a push: yes (2026-12-26, PR 152, twice, each time the commit of zforge's own evidence push). After a person: not seen yet |

## The trial of changes that meet (2026-12-30)

Six small tickets on `iAveshh/zforge-trial-orders`, all agents on Haiku 5.5 and a Claude licence. Four add a migration, three of them with the same number, and several change the same answers of the API. Claude played the approver in the owner's name. Four changes landed through the line and one by hand; PR 230 is not merged. Main stayed green: the test run of main after the fifth merge passed.

The recorded cost is 11.39 USD at API prices, above the 10 USD that the owner had agreed to. It was noticed only after the fifth merge. The owner then agreed to 2 USD more for the sixth change, which used 0.01 (CM8).

| Row | What the trial showed | State |
|---|---|---|
| CM1 | zforge told the agents that only check a change the next free number. In four of four changes with a migration they then took a good number for wrong: a STOP, a question, and two files that got a wrong number. | Repaired: only the agents that plan and build get the number |
| CM2 | The pull request of `zforge update` did not list the suggested settings, so nobody learned about `numberedFiles`. | Repaired |
| CM3 | The comment about a plan asked for an approval that the change's tier does not need. | Repaired |
| CM4 | The agent may delete a file but not rename one with `git mv`. | Open, small |
| CM5 | A small repair lands without a person only when one run did all of it: tests, review, turn. In three of three cases something came between: a change with a lower number went first, a person had accepted a criterion by label, the review asked a question. This follows the design (part 2), but it leaves most of these stops in place. The schedule of the line cannot remember a tested commit safely, because an agent's job token can write it. | Built (design `docs/superpowers/specs/2026-12-30-repairs-without-asking-design.md`): the run that finishes makes the missing proof. Seen on real GitHub on 2026-12-31: PR 241 landed by itself after one answered question; PR 242, with a criterion accepted by label and a repair of product code, still asked a person, and its comment says why (`acceptance/release-2.3.0-trial.md`) |
| CM6 | A change that gave its place to a lower number tests the same code again at its next turn, about 15 minutes. | Open, cost only |
| CM7 | A change whose deployed number is taken for sure is told "nothing is needed from you" while it waits; the question comes only at its turn. | Open, small |
| CM8 | Two tickets asked for the opposite: PR 229 (merged) orders the product list by storage place, PR 230 by name. At its turn PR 230 conflicted; the agent changed nothing, named the contradiction and both tickets, and a person was asked to solve it. PR 230 stays open. | Works as wanted |

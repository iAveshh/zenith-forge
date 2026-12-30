# Small repairs at the merge without asking a person

Date: 2026-12-30. Follows part 2 of `2026-12-27-changes-that-meet-design.md`. The owner asked for this design on 2026-12-30. Reviewed by an agent other than the author; its findings are worked in. Nothing is built before the owner approves it.

## The problem

At a turn in the merge line, zforge merges main into the change, and its agent sometimes has to repair a few lines, for example a test that expects an older answer. Since PR 114 such a small repair lands by itself, but only when the run that merges also verified and reviewed exactly this code. In the trial of 2026-12-30 (`acceptance/merge-line.md`, CM5) three changes got a small repair. All three repairs were right, and all three still waited for a second `/zforge merge`:

| Pull request | What came between | What was missing |
|---|---|---|
| 232 | The reviewer asked a question. A person answered, and the run after the answer checked only the answer. | the verification and the full review by this run |
| 233 | A person had accepted a criterion that nobody can check, by label. | a review without open points |
| 228 | A change with a lower number was let go first, and main had not moved when the turn came back. The next turn verified the same code again, but did not review it again. This one is rare: once main has moved, the code is new and is reviewed anyway. | the review by this run |

## Goal

- A small repair within today's limits lands without a second `/zforge merge` in these three cases.
- No new place is trusted. What allows a merge still comes only from GitHub, Git and the outputs of zforge's own jobs, never from the branch or from the schedule of the line, because an agent's job token can write both.

Not a goal: larger repairs, high-risk changes, protected files, or changing any limit of part 2. There zforge asks as today.

## Rule 1: the run that finishes makes the missing proof

When only the proof is missing, zforge makes it instead of asking a person. Nothing is remembered between runs, so nothing can be forged. The checks before the merge stay exactly as they are.

A run verifies the code and has the whole change reviewed, once, right before it would finish, when all of this holds:

- the run may start agents (a run started by `/zforge merge` may not) and a merge request counts;
- the code holds a repair, and the repair is within all limits of part 2. Trusted code works that out first, with the same checks as before a merge, so nothing is spent on a repair that a person must see anyway;
- this job has not itself verified, or not itself fully reviewed, exactly this code. Only the missing half is made;
- the branch holds the newest main. If main has moved, a turn follows anyway, with new code that is verified and reviewed;
- the change is not high-risk. There part 2 promises one more `/zforge merge`, and that stays;
- the job still has time and a round for a missing verification, else a person is asked; a missing review alone is left to a restarted run;
- the present review is green, or accepted by the rules of part 3 and the repair is test code (rule 2). When a person adds the label after the review, zforge asks as today: a new review would be newer than the label and would lose it.

What counts is that this job reviewed the code, not that the review is green, so the step cannot repeat itself. If the new review finds something or asks something, the change waits for a person, as today.

The run after an answer is not a turn, so the other changes in the line do not wait for it.

## Rule 2: an accepted criterion does not block a repair of tests

Part 3 keeps an accepted criterion accepted at a turn. New: such a review also counts for a repair when all of this holds.

- This job verified the code, and its own full review found nothing open but criteria that it could not check. The job hands that on as a new value of the output that says "green" today. A record on the branch does not count.
- The acceptance holds by every rule of part 3. The job that merges checks all of these rules itself, right before the merge. Today it reads only the label there, and the run checks the rest.
- The repair touches only test files, told by their path, in a known programming language. Product code or a document could change the very thing that the person had looked at, so there zforge asks as today.

## Rule 3: a person who is there anyway can save the time

When zforge stops with a question and the code holds a small repair, the comment also lists the repaired files with a link and says: "After your answer zforge tests and reviews them once more before it merges. If you have read them, comment `/zforge merge` right after your answer to skip that." Such a comment already lands the change at once when main has not moved: the code it asks for is the present one, so no proof is made. Only the sentence is new.

## What it costs

| Case | Extra work | In the trial (Haiku 5.5) |
|---|---|---|
| 232 | one verification and one AI review, 15 to 25 minutes | about 0.50 USD |
| 233 | none | 0 |
| 228 | one AI review | about 0.03 USD |

With Sonnet 5.6 as builder and Opus 5.6 as reviewer, an ordinary change of the stress test cost 6 to 11 USD, 60 to 70 percent of it for verification and review, repeats included. So the case of PR 232 may cost about 2 to 4 USD there. That is an estimate, not a measurement.

It happens only after a small repair. Each further question and answer on such a change can cost it again; a person's `/zforge merge` ends it. `mergeLine.repairLines: 0` switches all of this off.

## Risks

- **Nobody but the reviewer reads the repair.** That is the owner's decision of 2026-12-27 (up to 40 lines); it now happens more often. The comment before the merge lists each repaired file and links the lines.
- **A repeated review can ask something new.** Then the change waits for a person, as today.
- **A repaired test and an accepted criterion land together** without a person looking at the test. The rules of part 2 stay: no test is removed or skipped, and no line of a test that main has is changed.
- **An agent that wants to waste money** can bring about one more verification and review, as it can today. It cannot bring about a merge.

## Other ways, not chosen

- **Give the finished change one more turn.** The same proof, but the other changes would wait 15 to 25 minutes for it.
- **Remember in the schedule of the line** which commit was tested and reviewed. It was built and thrown away on 2026-12-30: an agent's job token can write that place.
- **Remember in a commit status** that only the job `line` may write. It saves the repeated work, but needs a new right, and any workflow of the client with `statuses: write` that runs the change's code could forge it.
- **Trust the records on the branch**, now that runs which died are cleaned up (PR 118). A job of another change can still write there.
- **Take the answer to a question as a yes to the repair.** The person answered something else and may not have seen the repair.

## Tests

- Stand-ins: each of the three cases lands without a second comment, also an accepted criterion together with an answered question. These still ask: each limit of part 2, a high-risk change, a label added after the review, an accepted criterion with a repair outside test files, the label taken off before the merge.
- Safety: a forged green or accepted record on the branch does not count; the job that merges refuses when a rule of part 3 no longer holds.
- Cost: no proof for a clean merge or a solved conflict without a repair, none when main has moved, none a second time in one run.
- The long pipeline tests for a run after an answer, and for a turn that reviews again.
- Real GitHub: ML-25 of `acceptance/merge-line.md`, with the next change that needs such a repair. No trial of its own.

## Size

One pull request: the job `run` (rule 1, the new value for rule 2), the check before the merge (rule 2), one text, the docs.

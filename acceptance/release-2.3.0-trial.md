# Acceptance: the trial before release 2.3.0

On 2026-12-31 four small tickets that touch the same code ran in `zforge-trial-orders`, with `main` at 243b90b, Haiku 5.5 as agent, reviewer and advisor, and the owner's Claude licence. A Claude agent approved, answered and merged in the owner's name. A result is recorded only if observed.

| Ticket | Pull request | Risk | How it ended |
|---|---|---|---|
| 236: opening hours of a warehouse (a migration) | 240 | low | merged first; `main` had not moved |
| 237: the warehouses of one city, with a criterion that only people can check | 242 | low | merged after a person accepted that criterion and one repair |
| 238: the warehouse of an order | 241 | low | merged by itself after one answered question |
| 239: change city and phone of a warehouse | 243 | high | merged after a new approval and a second `/zforge merge`. After `main` was merged in, the old approval no longer counted. The run after the new approval had not tested and reviewed the repairs itself, so zforge listed three files and asked |

## What was seen

| What | Result |
|---|---|
| Approving a spec answers its question (PR 120) | pass: three specs were approved with a real question and its `If you approve:`, and the AI review did not ask it again. For the change that was already deployed it did ask again: RT4 |
| Checks before a person reads, and project notes (PR 122) | pass: the rollback of the ticket with a migration was right, and the tests that a new field breaks were named. The first `/zforge revise` pointed to project notes |
| A killed run is not trusted (PR 118) | pass: the job `settle` ran three times, after a run cancelled on purpose (PR 242) and after two verify runs stopped at 20 minutes (PRs 241 and 243). On PR 242 it took a recorded verification back; on the other two none had been recorded. Each time it said so on the pull request, and the next run verified again |
| A small repair lands without a second `/zforge merge` (PR 121) | pass (PR 241): 12 lines in one test file |
| A repair still asks where it must (PR 121) | pass (PR 242: a criterion was accepted by label, and the repair touched product code; PR 243: the run that would have landed it had not tested and reviewed the repairs itself) |
| A high-risk change needs its approval again after `main` was merged in | pass (PR 243): zforge said that the approval no longer counts, and went on after the new one. It did not deploy again before the merge; its comment says that the last deploy was of older code |
| A cheaper round after an answer (W112) | pass (PR 241): only the answer was checked, 0.01 USD |

## Faults found

| Id | Fault | State |
|---|---|---|
| RT1 | `/zforge revise` said "with 0 comments posted since it was written" | repaired; only tests show it |
| RT2 | The agent ended the plan of a low-risk change with "plan ready for approval", though nobody approves it | repaired in the skill; only a real run can show it |
| RT3 | Another change landed while a run worked. zforge merged it in, but the agent still compared with the old `main`, took the other ticket's code for its own, wrote so in the pull request and asked about it. The AI review caught the wrong text | repaired and seen on real GitHub (PR 247). It was in 2.2.0 too |
| RT4 | The AI review asked a deployed change the question that the approval of its spec had answered, after `main` was merged in | repaired and seen on real GitHub (PR 247) |
| RT5 | Shortly before a held change lands by itself, zforge still writes "Your turn: ... Comment `/zforge merge`" | repaired after 2.3.0 (PR 127); only tests show it |
| RT6 | At a merge conflict the agent changed the test of an approved criterion ("exactly four fields") to five fields and said that there was no contradiction. The checks after it caught it, at the price of extra runs and one question | repaired after 2.3.0 (PR 127); only tests show it |
| RT7 | With Haiku as agent and as advisor, the advisor gave no verdict in 14 of 21 recorded calls. The agent often asked it several times before the reviewer subagent answered. Three verify runs of PR 241 with such calls cost about 1.1 USD each; others with such calls cost 0.11 to 0.67. Two verify runs hit the limit of 20 minutes; they left no advisor record, so the cause is not known | after 2.3.0 the skills say to ask once (PR 127); only a real run can show it. The cause of the two limits is still not known |

## The two repairs on a real ticket

A fifth ticket (245, medium risk, PR 247) ran the same day with the code of 2.3.0. Its spec had two open questions, both answered by the approval.

After its sandbox deploy, `/zforge update` started a run. Another change in the same files (PR 246) was merged right after that run had checked out `main`, so the run merged it in while it worked.

| Fault | Result |
|---|---|
| RT3 | pass: the agent's review names the other change as what `main` added and says that the branch differs from `origin/main` only by its own change. The pull request text and the AI review do not claim it |
| RT4 | pass: the AI review after the update approved without asking either question |

This is one run for each. The whole ticket cost 0.57 USD.

## Cost

The four tickets: 7.61 USD recorded in total at API prices (rounded: 0.30, 0.76, 4.10 and 2.44 for PRs 240 to 243), plus two verify runs that were stopped, estimated at up to 1.2 each: at most about 10 USD of the 12 that the owner had allowed. A run stopped at the time limit reports no cost, so `cost.json` shows too little there.

Not tried: a repair of more than 40 lines, an "Answered" line, the repairs RT1 and RT2 on real GitHub.

# Acceptance: the short road for small tickets

Design: `docs/superpowers/specs/2026-12-27-small-tickets-design.md`. A result is recorded only if observed.

**Result of the trial (2026-12-28, `zforge-trial-orders`, zforge from main d2709d3, on the owner's licence):** six small tickets, 25.04 USD at API prices. Agents Sonnet 5.6, AI review and advisor Opus 5.6. Claude played the person who approves, and a colleague who pushes to a change. The AI review found both hidden mistakes, so the documentation now recommends the short road. Six tickets are few: the numbers show the direction, not an exact saving.

## Cost and time

The first pass is everything from the start to the first request for the deploy, without the mistakes and extra commits that came after it.

| Change | Road | Runs in the first pass | First pass, USD | zforge at work, minutes | Approvals before the deploy | All in, USD |
|---|---|---|---|---|---|---|
| 207, two links | short | spec, build, AI review | 1.90 | 17 | 1 | 1.90 |
| 208, a message | short | spec, build, AI review | 2.08 | 15 | 1 | 4.81 (hidden mistake found and repaired) |
| 209, a count | short | spec, build, AI review | 1.79 | 17 | 1 | 4.06 (hidden mistake found and repaired) |
| 210, a column | short | spec, build, AI review | 2.53 | 21 | 1 | 5.62 (three commits by a colleague) |
| 211, a download | too large, then the full check | spec, build, verify, AI review | 4.15 | 20 (up to the question of the review) | 2 | 5.26 (one question of the review) |
| 212, a count | normal | spec, plan, build, verify, AI review | 3.39 | 22 | 2 | 3.39 |

- The short road cost 2.08 USD on average, 39 percent less than ticket 212, which is as small as 209. That is one comparison ticket. The seven smallest tickets of waves 4 and 5 (issues 132, 139, 158, 160, 179, 180 and 203, at most 10 changed lines of product code each) cost 4.36 USD on average in their first pass.
- A ticket that outgrows the short road saves nothing: 211 cost 4.15 USD in its first pass, with two approvals.
- In waiting time it saves about 5 minutes of work by zforge and one wait for a person.
- The AI review cost 0.61 to 0.88 USD in a first round, and 1.37 for the larger 211. It tried each change in the running application.

## Rows

| Row | What | Result on real GitHub |
|---|---|---|
| ST-1 | Six small tickets with `zforge:small`: each goes from spec approval to a finished change with no plan and no verify agent. Cost and waiting time of each are written down | PASS for four tickets (207 to 210). Ticket 211 grew too large (ST-5) and 212 got its label too late on purpose (ST-4), so it served as the comparison. The table above has cost and time |
| ST-2 | Two of the six hold a hidden mistake for the reviewer to find: the AI review finds both | PASS, 2 of 2. A person pushed each mistake onto a finished change; all visible tests stayed green and our private tests failed. 208: a quote in the search text broke out of the search box, so a link could run a script. 209: a product stored only in the second warehouse counted as out of stock. The review showed both in the running application, rated them high, and in 209 also named the missing test. The fix run repaired both and added a test; our private tests pass |
| ST-3 | The spec comment names the short road and who chose it | PASS (five of five): "Short road: no separate plan and no separate check by the builder, chosen by iAveshh." The line above it still said "Planning starts by itself" (SR1) |
| ST-4 | A label added after the spec approval does not count, and one comment says so | PASS (212): one comment, "The label `zforge:small` does not count for this change: it was added after the spec was approved", and the ticket went on along the normal road |
| ST-5 | A change larger than small stops after the build with one comment; `zforge:plan-approved` added then runs the full check | PASS (211): "37 lines in 2 files (limit 25 lines in 3 files)". After the label the verify agent and the AI review ran |
| ST-6 | At the same stop, `/zforge fix` makes the change small and it goes on along the short road | PARTLY (210): a colleague's extra file made the change 47 lines, and zforge stopped. `/zforge fix` with "leave out this file" changed nothing, because the agent may not delete files; it said so and told the person how to do it (SR5). After a person deleted the file, the change went on along the short road |
| ST-7 | A failing test runs the verify agent, which repairs it | PASS (210): a colleague's commit moved the new column, and the change's own tests failed. The verify agent ran (0.88 USD), put the column back as the ticket asks, and told the person to change the ticket first if they want the other order. The AI review then approved. The visible and our private tests pass |
| ST-8 | The deploy of a small change runs no agent and records the check before it | PASS (207): the record before the deploy is by `zforge`, names the reviewed code, and the deploy added no agent run |
| ST-9 | A small change lands through `/zforge merge` | PASS (207): landed 2 minutes after the comment, and the ticket was closed |
| ST-10 | A small change built on a member's computer: CI records the tests and `zforge run` goes on | not run |
| ST-11 | The status app shows "Short road", and at a stop the reason and what to do | not run |

## What the trial showed

| # | What | State |
|---|---|---|
| SR1 | On the short road the comment for the spec approval said "Planning starts by itself". | Repaired after the trial; only tests show it |
| SR2 | Each short-road change got one comment with only the logo line, right after zforge's own tests: the text named a step that was not set there. | Repaired after the trial; only tests show it. An empty text is never posted now |
| SR3 | The description of the pull request said that the agent that verified the change wrote it, where none had verified it. | Repaired after the trial; only tests show it |
| SR4 | One build agent believed that its test lines count toward the 25. It kept its tests, but another might cut them. | Repaired after the trial in the agents' instructions |
| SR5 | An agent may not delete a file, so `/zforge fix` cannot leave out a whole file. That is the usual way to make a change small again. | Open: the repair gives agents one more right, so the owner decides. `docs/daily-use.md` names the way around |

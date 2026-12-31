# Team trial: many tickets at the same time

2026-12-23 and 2026-12-24, [zforge-trial-leave](https://github.com/iAveshh/zforge-trial-leave), a small leave planner in TypeScript. zforge 2.0.0 plus the deploy repair of 2.0.1, Sonnet 5.6, the Claude licence in CI.

**One account played everybody.** Three developers and one owner were roles that Claude played with one GitHub account. This page says nothing about people with different rights.

| Tickets | Merged | Closed on purpose |
|---|---|---|
| 52 | 49 | 3 (one duplicate, two refused specs) |

zforge's own estimate is about 162 USD at API prices for 52 changes, with a middle value of about 2.85 USD.

## Seen working

- Many tickets side by side, with their records kept apart.
- A changed ticket ended the approval of its spec (PRs 96 and 97).
- A hostile note in a ticket was reported and not followed (PR 80).
- The high-risk change (PR 61) waited for an approving review before its deploy. Claude gave that review with the owner's account, because the owner asked for it.
- `zforge update` moved the project from 2.0.0 to 2.1.0 (PR 108).
- Finished changes were merged into main and checked again. The reviewer then saw effects of other merged changes, such as a tab icon that a new security policy would have blocked (PR 61) and half days in a calendar feed (PR 81).
- 15 runs failed at the licence's usage limit and went on after the reset with one `/zforge` comment, except one whose change was already merged.

## Open points

| No. | What happened | Example |
|---|---|---|
| T1 | A run that stops at the licence's usage limit only says "failed". Nothing says when to try again, and nothing starts again by itself. Built after 2.1.0: the comment names the limit, the reset time and the next step, and the stop costs nothing (`docs/superpowers/specs/2026-12-24-usage-limit-stops-design.md`). Still open: starting again by itself, which the owner has not asked for | 15 runs on 13 tickets |
| T2 | Each change is checked alone. Several changes that passed did not work together. **Built (merge line), partly seen on real GitHub on 2026-12-25 (`acceptance/merge-line.md`)** | the list page got wider than a phone |
| T3 | Changes to the same page conflict, and there is no merge order. zforge names the files in conflict, and a person solves them. **Built (merge line), partly seen on real GitHub on 2026-12-25 (`acceptance/merge-line.md`)** | 17 finished changes at once |
| T4 | Two open changes can both add a migration with the same number. Built (2026-12-30) with `numberedFiles`, design `2026-12-27-changes-that-meet-design.md`; seen on real GitHub on 2026-12-30 (`merge-line.md`, ML-28 to ML-31; ML-29 only half) | three changes added `002_` |
| T5 | A changed workflow file on the default branch stops each open change until its branch is updated | about 19 stopped runs |
| T6 | `/zforge revise` is refused once the plan is approved, also when main has made the spec wrong | PR 78 |
| T7 | Open questions of an approved spec are asked again as decisions | the same privacy question on many changes |
| T8 | A decision asked on a line of code is easy to miss: the run is green and no comment says that it waits. Repaired, and seen on real GitHub on 2026-12-24: one comment "zforge waits for N answers" ([PR 13](https://github.com/iAveshh/zforge-trial-orders/pull/13), [PR 14](https://github.com/iAveshh/zforge-trial-orders/pull/14), [PR 17](https://github.com/iAveshh/zforge-trial-orders/pull/17)) | |
| T9 | An extra `/zforge` after `/decide` asks for a second deploy of the same code. Repaired, and seen on real GitHub on 2026-12-24: no second request ([run 51588420771](https://github.com/iAveshh/zforge-trial-orders/actions/runs/51588420771), [run 51589408809](https://github.com/iAveshh/zforge-trial-orders/actions/runs/51589408809)) | |
| T10 | A duplicate ticket is not noticed | tickets 30 and 31 |
| T11 | Pushes by zforge leave hundreds of red runs without a job on the Actions page | |
| T12 | The project's type check is not run unless it is part of `testCommand` or `buildCommand` | |
| T13 | The reviewer cannot submit a form in the browser or check a printed page, so a person has to | PRs 61 and 98 |

## Not covered

Whether a developer without owner rights is stopped where they should be, one person approving another's change, two people acting at the same moment, `approvals.reviewersOnly` (`reviewers-only.md`), and several people with their own sign-in. These need at least one more real account.

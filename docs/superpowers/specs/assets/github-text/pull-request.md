@@LOGO@@ **zforge**

> [!IMPORTANT]
> **Your turn: merge this change.** It is built, tested, reviewed and deployed. Comment `/zforge merge`, or use GitHub's merge button.

| Is it safe? | Measured by zforge |
|---|---|
| **Risk level** | Medium |
| **Tests and build** | Passed |
| **What the ticket asked** | 13 of 13 points met, checked by the AI reviewer |
| **AI review** | Approved, nothing open |
| **Existing tests** | None removed, renamed or skipped |
| **Size** | 200 lines added, 4 removed, in 6 files |

Closes #26

## What changed

The person page now shows how many days of holiday a person has left this year.

- It shows three figures: the allowance, the holiday asked for and the days left.
- Only holiday counts. Sick and other leave do not, and the page says so.
- Below zero, the page says "over the allowance" in words, not only in colour.

**Why:** until now a person could not see how many days they had left.

## Risk and rollback

- The person page and the report page use the same count, so a later change to it affects both.
- **Not checked:** nobody looked at the page in a browser. Automated page tests cover it.
- **To undo:** revert this pull request. No data needs restoring.

<details>
<summary><b>How each point was checked</b> (13 of 13 passed)</summary>

| # | What was asked | Result | Checked by |
|---:|---|---|---|
| 1 | The page shows the allowance, the holiday asked for and the days left, and names the year | Passed | Test "shows the whole allowance as left without requests" |
| 2 | The page says that only holiday counts | Passed | Test "says what counts" |
| 3 | Pending and approved holiday counts | Passed | Test "counts pending and approved holiday" |
| 4 | Sick and other leave change nothing | Passed | Test "counts neither sick nor other leave" |
| 5 | Declined and cancelled requests do not count | Passed | Test "counts neither declined nor cancelled requests" |
| 6 | A request across a year end counts only its days in this year | Passed | 2 tests, one for each end of the year |
| 7 | A request with no day in this year does not count | Passed | Test "leaves out a request with no day in this year" |
| 8 | A half day counts 0.5 | Passed | Test "counts half a day as 0.5" |
| 9 | Without requests: 0 asked for, the whole allowance left | Passed | Test "shows the whole allowance as left without requests" |
| 10 | Below zero is marked in words | Passed | 3 tests: below zero, half a day over, exactly zero |
| 11 | The year follows the app's clock in UTC | Passed | Test "takes the year of the app's clock in UTC" |
| 12 | The count comes from the report page's code, which is unchanged | Passed | Read in the diff, and the report page's tests |
| 13 | The README describes the three figures | Passed | Test "describes the figures of the person page in the README" |

</details>

<details>
<summary><b>Not part of this change</b></summary>

Moving days to the next year, warning about requests over the allowance, editing the allowance, and showing the figures anywhere else.

</details>

<details>
<summary><b>Cost and technical facts</b></summary>

| Fact | Value |
|---|---|
| **AI use** | 6 runs, worth about $3.60 at API prices, on a Claude licence (an estimate, not a bill) |
| **Test command** | `npm test && npm run build`, exit code 0 |
| **Branch** | Up to date with `main` |
| **Network** | 30 calls to hosts outside the allowed list (`http-intake.logs.us5.datadoghq.com`). Only reported, not blocked |
| **Records** | [Spec](#), [plan](#), [review](#) and test output, in `zforge-evidence/issue-26/` |

</details>

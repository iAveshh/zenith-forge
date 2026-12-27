# Acceptance: clearer text from zforge on GitHub

Design: `docs/superpowers/specs/2026-12-25-github-text-design.md`; approved samples in `docs/superpowers/specs/assets/github-text/`. Rows to run on a trial repository after the release that holds this. **None of these runs is ever made in `zforge-trial-orders`.** A result is recorded only if observed. First real run: 2026-12-27, pastebin trial, 2.2.0 before its release, issue 167 and [PR 168](https://github.com/iAveshh/zforge-trial-pastebin/pull/168). Second real run: 2026-12-27, the same trial, the table repair after 2.2.0 (zenith-forge PR 103), issue 170 and [PR 171](https://github.com/iAveshh/zforge-trial-pastebin/pull/171).

## Rows

| Row | Method | Expected | Result |
|---|---|---|---|
| GT1 | Look at a pull request description, a comment, an inline review comment and the email GitHub sends for one | the box and the folds draw right in each | in part (2026-12-27, PR 168): the owner looked at the pull request on GitHub, "looks good". There was no inline review comment, and the email was not looked at |
| GT2 | The same texts, and a stop, a reply and a review | the logo and **zforge** come first in each | in part (2026-12-27, PR 168): description, comments and the AI review; the logo loads. A stop on the ticket and a question of the AI review: right too (issue 170, PR 171). A reply did not come up |
| GT3 | A spec with a criterion that holds a `\|` and a backtick, up to the built change | the "How each point was checked" table keeps its columns and shows both characters | pass (2026-12-27, PR 171, with the repair after 2.2.0): all 7 rows keep their 4 columns, and one and two backslashes before a `\|`, a `\|` alone and a backtick show as in the ticket. In 2.2.0 itself a backslash before a `\|` in code still shows doubled (PR 168) |
| GT4 | Read the description and a review with GitHub in dark mode | logo, box, table and folds are readable | pass (2026-12-27, PR 171): asked if anything is hard to read there, the owner said "yes, looks good" |
| GT5 | Read the same on a phone (browser and app) | nothing is cut off or unreadable; the tables can be scrolled; folds open | in part (2026-12-27, PR 171): the owner looked on their phone, "yes, looks good". Not said: browser or app, and whether they scrolled a table and opened a fold |
| GT6 | A pull request opened by 2.1, continued by the new version | no second copy of a comment that is posted once; `/decide` still works; the description is redrawn | open |
| GT7 | A long description (many criteria, a long `pr.md`) | GitHub accepts it; the box and the measured table are whole; every fold is closed | open |
| GT8 | Stop a ticket before the pull request exists (label `zforge` added without write access, or a blocked ticket) | the comment on the ticket says `zforge stopped: ...` with a box that says what to do | in part (2026-12-27, issue 170): a ticket without its Jira id. zforge said so in the box and did not run the agent; after the id was added and the label set again, the ticket ran. The two other cases did not come up |
| GT9 | Merge a pull request whose description has `Closes #n` | the ticket closes | pass (2026-12-27, PR 168 closed issue 167, merged by hand) |
| GT10 | A Jira ticket through the same stages | the Jira comments are unchanged, and none is posted twice | open |

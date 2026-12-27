# Acceptance: clearer text from zforge on GitHub

Design: `docs/superpowers/specs/2026-12-25-github-text-design.md`; approved samples in `docs/superpowers/specs/assets/github-text/`. Rows to run on a trial repository after the release that holds this. **None of these runs is ever made in `zforge-trial-orders`.** A result is recorded only if observed. First real run: 2026-12-27, pastebin trial, 2.2.0 before its release, issue 167 and [PR 168](https://github.com/iAveshh/zforge-trial-pastebin/pull/168).

## Rows

| Row | Method | Expected | Result |
|---|---|---|---|
| GT1 | Look at a pull request description, a comment, an inline review comment and the email GitHub sends for one | the box and the folds draw right in each | in part (2026-12-27, PR 168): the owner looked at the pull request on GitHub, "looks good". There was no inline review comment, and the email was not looked at |
| GT2 | The same texts, and a stop, a reply and a review | the logo and **zforge** come first in each | in part (2026-12-27, PR 168): description, comments and the AI review; the logo loads. A stop and a reply did not come up |
| GT3 | A spec with a criterion that holds a `\|` and a backtick, up to the built change | the "How each point was checked" table keeps its columns and shows both characters | in part (2026-12-27, PR 168): all 8 rows keep their 4 columns, and a `\|` alone shows right. A backtick as a character did not come up. **Fault, small:** in code, a backslash before a `\|` shows doubled, because GitHub does not take `\\` as one backslash inside code (`cell` in `src/github/layout.ts`). Repaired after 2.2.0, tests only so far |
| GT4 | Read the description and a review with GitHub in dark mode | logo, box, table and folds are readable | open |
| GT5 | Read the same on a phone (browser and app) | nothing is cut off or unreadable; the tables can be scrolled; folds open | open |
| GT6 | A pull request opened by 2.1, continued by the new version | no second copy of a comment that is posted once; `/decide` still works; the description is redrawn | open |
| GT7 | A long description (many criteria, a long `pr.md`) | GitHub accepts it; the box and the measured table are whole; every fold is closed | open |
| GT8 | Stop a ticket before the pull request exists (label `zforge` added without write access, or a blocked ticket) | the comment on the ticket says `zforge stopped: ...` with a box that says what to do | open |
| GT9 | Merge a pull request whose description has `Closes #n` | the ticket closes | pass (2026-12-27, PR 168 closed issue 167, merged by hand) |
| GT10 | A Jira ticket through the same stages | the Jira comments are unchanged, and none is posted twice | open |

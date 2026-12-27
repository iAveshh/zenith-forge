# Clearer text from zforge on GitHub

Status: the layout was chosen by the owner on 2026-12-25 ("A. box is good"). The four approved samples are in
`assets/github-text/` (`@@LOGO@@ **zforge**` stands for the signature line).

## Why

The owner approves quickly and often without reading everything. The first lines must say what is needed, whether the
change is safe and what it does. Today the reader meets a block of raw facts, command output and ids first.

## Goals

- Every text zforge writes for a person on GitHub answers, in this order: what must I do, is it safe, what changed.
- Evidence, long lists and technical facts are folded away, never dropped.
- Short, plain sentences. An id, path or stage name stands only beside words that say what it is.

Not goals: the status page, CLI output (except where it shares a string), new commands, new approvals, a change of what
zforge does. Never: a text that claims more than zforge measured.

## Approaches

Five layouts were drawn with real texts: A box, B short, C steps, D and E banner. C shows the stages as a row, B folds the
risks away, E needs a picture that can fail to load. The owner chose A: one coloured box for what the reader must do, the
rest black and white.

## The layout

- `> [!IMPORTANT]`: a person must act. It starts `**Your turn: <act>.**` or `**To answer:** …`.
- `> [!WARNING]`: zforge stopped. It starts `**What to do:** …`. Above it, one bold line: `**zforge stopped: <why>.**`
- Nothing needed (working, done, noted): plain text, no box.
- One box in a text, at the top. No other colours. `⚠️` only in front of a measured problem.
- Folds: `<details><summary>…</summary>`, blank line, content, blank line, `</details>`.
- The signature line (logo and name) is the first thing a reader sees in every text: description, comment, review, reply.
  The owner asked for this on 2026-12-25 ("have the zforge branding at the top like in the snap"). Hidden markers may stand
  before it. Texts of older versions have it at the end; readers accept both places.
- The name is written `zforge` in new text. Command words, labels and file names stand in backticks.

### Pull request description

Order: signature, state box, table "Is it safe? | Measured by zforge", ticket and relation lines, What changed with Why,
Risk and rollback, other sections of pr.md (a project template), folds (How each point was checked, Not part of this
change, Cost and technical facts).

- **State.** The box follows the stage the run ended with and names the commit it speaks of. A stage zforge does not get
  (an older workflow) gives no box. While an agent works the description says so and asks for nothing.
- **Merge box.** Shown only for `done`. `/zforge merge` is offered only with `mergeLine.enabled`. It claims only what is
  known: "deployed" only with a deploy record, "reviewed" only with a green AI review of this code.
- **Table.** Risk level, Tests and build, What the ticket asked, AI review, Existing tests, Size. Each from the source used
  today, or from `ai-review.json` when its CODE SIG is the tip's. A row whose source is missing says so or is left out;
  it never reads as passed.
- **How each point was checked.** The criteria of spec.md joined with the `AC<n>:` lines of pr.md. When any line cannot be
  read in the fixed form, the section is shown as the agent wrote it.
- Every fact of today's block stays somewhere in the description.

## What must keep working

- Hidden markers, trailers, labels, command words and headings that code reads do not change. Texts of older versions on
  open pull requests are still recognised: a reader that matches visible text accepts the old and the new form, and a
  comment that is posted once is not posted again because its words changed.
- Text of agents, tickets and people is escaped as today (`<`, mentions, issue links, fences). New: it cannot draw a box
  (`[!` is broken), cannot leave a fold (every fence is closed inside its own fold) and cannot leave a table cell.
- Measured facts stand before agent text and are never the part that is cut at GitHub's limit of 65,536 characters.
- First lines of Jira comments are their identity and stay.
- The rendered workflow stays under the test's 460,000 bytes.

## Known limits

- The status app on a PC is built by hand. One built before this change does not recognise the new stop and usage-limit
  texts until it is built again.
- The look was checked with GitHub's style sheet, not on GitHub. `acceptance/github-text.md` lists what to look at there.

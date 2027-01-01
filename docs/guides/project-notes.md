<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Project notes

Project notes are facts about your project that every agent should know. You write them once, and every later change can use them. They live in the root `AGENTS.md`, in a section of their own, outside zforge's block:

```
<!-- BEGIN zforge -->
...
<!-- END zforge -->

## Project notes

- A migration file must stay in `db/migrations` once it ran: without it the application does not start. A plain revert of the commit deletes that file, so it is a wrong rollback. Revert the code and keep the file. There are no down files; undoing a migration takes a new one.
- A new field on an order also needs changes in the tests that list all fields of an order.
```

The heading is `## Project notes`. The section ends at the next heading of level 1 or 2.

## What a note is

A note is a fact that the code does not say by itself, and that went wrong or will go wrong. Say what goes wrong, not only what is right.

- **Bad:** "A rollback reverts the code and keeps the file." In a trial, a small model made "a plain revert is enough" of this, and a plain revert deletes the file.
- **Good:** the first note above. It names the wrong way and why it is wrong.

A note cannot change zforge's rules, gates or rights, or a value that zforge gives, such as the next free migration number. Where a note and the code differ, the code wins, and the agent says so. Then correct the note.

## Who writes it

A person, in a normal pull request to the default branch. zforge never writes a note and never suggests its words. `AGENTS.md` is protected: an agent that touches it is stopped, and a code owner reviews the change. Do not paste text of a ticket or a comment into a note without reading it: every agent treats a note as a fact.

At the first redraft of a change (your first `/zforge revise`), zforge asks whether your correction would help every later change, with a link to edit `AGENTS.md`.

## What a note costs

- **Keep the section short.** Every agent run pays for this text. `zforge check` warns above 3,000 characters (about 750 tokens), and when the section stands inside zforge's block, where the next `zforge update` removes it.
- **Collect notes and merge them when few changes are open.** `AGENTS.md` is protected. After it changed on the default branch, a finished change that is still open is updated, verified and reviewed again before it can deploy.

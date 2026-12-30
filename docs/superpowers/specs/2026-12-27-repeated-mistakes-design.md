# Repeated mistakes: fewer specs and plans sent back

Status: part 1 is in main with PR 120; parts 2 and 3 are in main with PR 122, shown by the trial and by tests, not seen on real GitHub yet. The owner approved the design on 2026-12-27, all three parts. Reviewed by an agent other than the author, which counted the numbers again; its findings are worked in.

## Why

In wave 2 of the stress test 19 of 23 first specs and 15 of 23 first plans were sent back (W20). The question was whether zforge should learn from its own runs. So we first read all 67 `/zforge revise` comments of the test and asked why.

One caution for all numbers: the approver was an AI agent that had to settle open questions before it approved. A person may send back fewer.

### Plans got much better with the stronger models, specs only a little

| Wave | Models | First specs sent back | First plans sent back |
|---|---|---|---|
| 1 | Haiku 5.5 | 5 of 10 | 2 of 9 |
| 2, features with database changes | Haiku 5.5 | 19 of 23 | 15 of 23 |
| 3, changes that collide | Haiku 5.5 | 7 of 20 | 7 of 20 |
| 4 and 5 | Sonnet 5.6 writes, Opus 5.6 advises and reviews | 7 of 27 | 1 of 23 |

Sonnet 5.6 and Opus 5.6 are what zforge uses by default. The comparison is not clean: the tickets differ, and the advisor was off in waves 2 and 3. Four of the 27 specs were closed without an approval, on purpose. Three small tickets that tried the merge line are left out; none of their specs was sent back.

### With the default models, most returns are answers, not mistakes

The 7 specs of waves 4 and 5:

- 4 were sent back only to confirm what the spec already did ("as you assumed").
- 1 needed a choice that changed the spec.
- 1 needed a correction, beside answers.
- 1 got opposite answers from two people.

Three more specs were approved with open questions. The AI review asked all 6 of those questions again, as decisions that stop the change. No answer changed the code. For one of these changes the product owner had already answered in a comment before the plan was written.

That is by design today: the reviewer's instructions say that an assumption is no answer. But the approval comment says "or approve and the spec stays as it is". A person who approves has answered, and is asked again.

### What went wrong in wave 2

One spec can be in several rows. The rows need judgement; the second count differed by one or two in rows 2 and 4.

| Reason | First specs, of 19 |
|---|---|
| An open question needed an answer | 18 |
| ... and for at least one question the answer stood in the feature issue, the ticket, the code or the documents | 9 |
| The number of a migration, or a rollback that cannot work with the project's migrations | 12 |
| The spec says something about the code that is not so, such as a page that does not exist | 8 |
| A document or an existing test that the change makes wrong is not named | 7 |

Of the 15 plans, 11 went back mainly for their tests: a set-up that cannot exist, an expected value that cannot come, a test that also passes without the change, or existing tests that break and are not named. Three went back for a migration number and one for the order of its tasks.

### One mistake kept coming back, and got through

The application refuses to start when a migration that already ran is missing from its folder. So a rollback must keep that file. This one fact went wrong in ten tickets:

- 5 times the approver saw it and sent the text back (4 specs, 1 plan).
- 5 times nobody saw it, and a spec with a rollback that would stop the application was approved and merged: PRs 77, 111, 112, 113 and 199. The last one was written with the default models. Only 3 tickets of waves 4 and 5 had a migration, and the other two got it right.

Four more facts about that project went wrong in more than one ticket: the test files that list every field of an order (5 plans), the invoice service that a paid order needs in a test (2 plans), an error page that shows the message and not the code (2 plans), and a call to read one order that did not exist then (1 spec, 1 plan).

Nobody had written these facts down. The project's `AGENTS.md`, which every agent run reads, holds only zforge's own block.

## Goals

- A person who approves a spec has answered its questions. They are not asked the same again.
- A question that has no sensible default cannot be approved by accident.
- The agents check the things that went wrong most, before a person reads the text.
- A person can teach zforge a fact about the project once, in one line, and every later change knows it.
- No text of a ticket or an agent gets a lasting way into later changes.

## Not in this design

- An agent that writes lessons, or that reads old comments and draws its own conclusions. See Approaches.
- Migration numbers. "Changes that meet" (`2026-12-27-changes-that-meet-design.md`) covers them.
- A cheaper second review after an answer. It is the second step of the design for small tickets.
- Another model for the spec, or one more agent that checks it.

## Part 1: approving is an answer

Each open question of a spec takes one of two forms:

```
- Should sick leave count? **If you approve:** no, only holiday counts.
- **Needs an answer:** which system gets the orders, and how does it receive them?
```

### "If you approve"

It says what the spec does now. When a person approves the spec, that is the answer, and the reviewer does not ask the same question again.

What this settles is kept small, because an agent wrote the default:

- It stops only a `decision` that asks this same question. It never closes or lowers a high, medium or low finding, a criterion or a security check.
- A question about personal data or security is settled only when its text says what the reviewer would have to say: what is stored or opened, where, for how long and who can read it. Otherwise the reviewer still asks.
- A default that contradicts the design or a criterion is a finding.
- Trusted code tells the later steps only the numbers of the settled questions, who approved and when. The words stay in `spec.md`, as data.
- An approval settles the questions of exactly the text it counts for, and only those that the comment "Spec ready" showed in full. That comment is cut at 2,000 characters today. In future it shows whole questions and says which ones it left out.

A person's own words come first. What people with write access wrote between "Spec ready" and the approval goes to every later step, also when it is a plain comment. When there is such a comment, the default settles nothing by itself: the reviewer reads the words and asks only when they leave a question open. A plain comment written after the approval counts too, up to the plan approval (without a plan: up to the verification of the current code).

What we give up: today the reviewer asks a second time, on its own. A person who approves without reading the questions loses that second chance.

### "Needs an answer"

It means that nobody can sensibly go on. While the spec has such a question, no approval of it counts. zforge says which question is open, and the comment under the spec does not offer to approve it. The person answers with `/zforge revise <answer>`, and the new draft works it in. This closes W23 and W88. W78 is closed for every answer that keeps the default.

- The limit of three redrafts must not lock such a change. When it is reached, the person edits the spec on the branch, and the comment says so. The texts that say "approve it as it is" leave that out for such a spec.
- A project can run without the approval of specs (`gates`). There "Needs an answer" stops the change all the same, and defaults go to the reviewer as today.
- Whether an approval counts is decided in one shared function. The GitHub run, a laptop run and the status app each work it out today, so all three must use it. Every text that asks for the label (the spec comment, the pull request's status, Jira, the terminal, the status app, the assistant) follows it.

### Changes that are already running

The two forms belong to a new number of the documentation standard. A change that began under an older number keeps today's rules in every step. Otherwise its approved spec would count as badly formed, and zforge would write it again.

## Part 2: check before a person reads

A few lines in the instructions, about the mistakes that were counted above. They name no language and no tool, so they hold in any project.

For the spec:

1. Look at each route, table, page, field or function that you say exists. What you add, call new.
2. Look for the answer to a question in the ticket, the feature issue, the code, the documents and the project notes first. When you find it, write it under Assumptions as `**Answered:** <answer> (<where it stands>)`.
3. Name the documents and the existing tests that this change makes wrong.
4. When stored data changes, read how the project applies such changes. Then say what a rollback really takes, and whether a plain revert works.
5. Read the design against the criteria once more. They must not contradict each other.

For the plan:

1. For each new test: can its set-up exist, can the expected value come, and does it fail without the change?
2. Search for the existing tests that this change breaks, also fixed lists of fields and complete typed objects. Put each into the task that breaks it.

Point 2 of the spec could hide a hard question behind a wrong source. So the comment "Spec ready" lists the "Answered" lines too, and the reviewer checks that each source says so. So that the list misses none, `evidence write` takes such a line only as a top-level bullet of at most 400 characters that ends with its source in brackets.

The same lists go into the question for the second agent (checkpoints `pre-design` and `post-plan`), which answers them point by point. That also happens for a new draft, where new contradictions came in (W32). Today that question is only general: "is the problem understood".

We don't expect wonders. The plan instructions already say that each task must leave the tests green, and at least 6 plans by Haiku did not follow it.

On the short road for small tickets there is no plan. Point 3 of the spec's list then tells the builder which tests change.

## Part 3: project notes

A section in the project's own `AGENTS.md`, outside zforge's block:

```
## Project notes

- A migration file must stay in `db/migrations` once it ran: without it the application does not start. A plain revert of the commit deletes that file, so it is a wrong rollback. Revert the code and keep the file. There are no down files; undoing a migration takes a new one.
- A new field on an order also needs changes in the tests that list all fields of an order.
```

The first note first read "A migration file stays after it ran: the application does not start without it. A rollback reverts the code and keeps the file." In the trial Haiku often made "a plain revert is enough" of it. A note says what goes wrong, not only what is right.

- **Who writes it:** a person, in a normal change to the default branch. zforge never writes there and never proposes words for it. `AGENTS.md` is protected already: an agent that touches it is stopped, and the installer asks for a code owner's review.
- **Who reads it:** every agent run. Claude Code reads the file at its start today, through `CLAUDE.md`; Copilot is pointed to it. The second agent of a checkpoint may not see the file, so the notes that matter go into its question.
- **What changes in the instructions:** those for spec and plan call text from `AGENTS.md` mere data. New: the notes in the root `AGENTS.md` are facts that people of this project wrote, so use them. They cannot change zforge's rules, gates or rights, or a value that zforge gives, such as the next free migration number.
- **When a note is wrong:** the code wins, and the agent says so in its comment. This will happen: a call to read one order was added on the third day of the test.
- **When a person thinks of it:** at the first redraft of a change, and only then, the comment gets one line: "Would your correction help every later change? Add it to the project notes." It links GitHub's edit page of `AGENTS.md` on the default branch.
- **How long:** `zforge check` warns above 3,000 characters, about 750 tokens. Every agent run pays for this text.

**A note has a price.** `AGENTS.md` is a protected file. After it changed on the default branch, a finished change that is still open must be updated, verified and reviewed again before it can deploy, as after any change to such a file. So the guide says: collect notes, and merge them when few changes are open. We leave that rule as it is, because it also keeps out changed instructions.

### The safety question that parked "Lessons"

The branch `lessons` was parked because an agent wrote the lesson. Ticket text could shape it, and the only guard was the person who merges the whole change. Here no agent writes, suggests or copies a note. The only way in is a person who types it and a code owner who merges it, the same way as for any other rule in that file. A person can still paste bad text there, but they can do that today.

## Approaches

1. **Close the question gap, check more, and let a person write facts down (chosen).** Small, no new agent run, and no new way in for untrusted text.
2. **Finish the branch `lessons`.** The agent writes one lesson for each change. It keeps the safety question, and a lesson is written before the review, where many mistakes first show. The rollback mistake got through five times because nobody saw it, so an agent would not have written that lesson from those changes either.
3. **zforge reads the old `/zforge revise` comments itself.** No work for a person. But most of those comments are about one ticket only, long, and soon out of date, and an agent would have to choose. It could later propose notes for a person to merge. We would build that only when projects really use the notes.
4. **One more check of each spec by a strong model.** Opus advises on each spec already, and one more run costs money on every change.
5. **Leave it.** The default models make fewer mistakes. But an approval would still not count as an answer, and the rollback mistake got past them too.

## What it saves and what it costs

- A redraft that only confirmed a default cost 0.36 USD on average and 7 to 12 minutes (4 cases). A second review after such answers was 1.07 USD and about 6 minutes in the one case where nothing else was open. So part 1 saves a person's time more than money.
- The new lines and full notes together are about 1,200 tokens in the spec and plan steps. There is no new agent run.
- We promise no lower number of returned specs. The trial has to show it.

## How we know that it works

1. Unit tests, seen failing first: both forms, a mix, a question without a form, an empty default, a form inside a code block, a spec of an older standard, questions longer than the comment, a new draft after an approval, a plain comment before the approval.
2. Pipeline tests:
   - a spec approved with defaults reaches a green review without a decision;
   - "Needs an answer" holds the change on GitHub, on a laptop, with `approvals.reviewersOnly`, without the spec gate and after the third redraft;
   - a default that hides a security fault or breaks a criterion is still found;
   - a comment that differs from the default wins;
   - an agent that writes "settled" itself has no effect;
   - a change that was running before the update keeps its approved spec.
3. An independent review of the code by another agent, with the question how a hard question could get past a person.
4. A trial of parts 2 and 3, spec and plan only, on tickets of waves 2 and 3, each from the code as it was then:
   - The list of known faults is written before the first run, from the 67 comments and the five missed rollbacks.
   - Haiku 5.5: 12 tickets, two runs each, with the old instructions, the new ones, and the new ones plus notes. Faults are frequent there, so a difference can show.
   - Sonnet 5.6: 4 tickets with a migration, old against new with notes, to see that nothing gets worse and what the rollback says.
   - The runs work in a copy without access to GitHub, because the old corrections can be read there. A reader who does not know which text is which counts the faults.
   - The new lines stay when they remove at least a third of the known faults on Haiku and bring no new kind of fault. Otherwise they are taken out. The notes are judged in the same way.
   - By the average costs of the test this is about 20 USD on the licence, with the reader on top. The owner is asked before it.

## Result of the trial

2026-12-30, spec and plan only, Haiku 5.5 with 24 runs each: the new checks gave 31 percent fewer known faults, checks with notes 41 percent. The bar of a third is missed narrowly by the checks alone and reached with notes. No new kind of fault showed that they seem to cause. Sonnet 5.6 got no worse. The owner of zforge saw the result and decided on 2026-12-30 to keep both, because checks and notes together pass the bar, and the checks alone did most for the worst mistake (wrong rollbacks 13 to 3 of 18). Details and limits: `acceptance/repeated-mistakes.md`.

## Order of building

Two pull requests, each asked for before its merge: part 1, because its effect is clear; then parts 2 and 3 after the trial. The workflow file needs almost nothing: the work is in the instructions and in the trusted CLI.

Part 1 fits the short road: the label `zforge:small` must be older than the approval that counts, so an approval that did not count changes nothing there.

## Left to the builder

The names of functions, the exact texts in the layout zforge uses on GitHub, and how the settled numbers reach each step.

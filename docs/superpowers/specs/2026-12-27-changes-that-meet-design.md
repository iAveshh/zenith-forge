# Changes that meet

Status: parts 2 and 3 are built (2026-12-28, plan `../plans/2026-12-28-changes-that-meet-repairs.md`), and part 4 (2026-12-30, plan `../plans/2026-12-30-changes-that-meet-by-hand.md`). Part 1 is built too (2026-12-30, plan `../plans/2026-12-30-changes-that-meet-numbers.md`), and has not run on real GitHub. The owner approved it on 2026-12-27, all four parts; building starts after the short road for small tickets and less waiting are merged. It builds on the merge line (`2026-12-24-merge-line-design.md`) and changes one of its rules, with the owner's yes (part 2). Reviewed by an agent other than the author; its findings are worked in.

## Why

The merge line tests each finished change again together with everything that landed before it. In wave 3 of the stress test, 20 tickets that collide on purpose, nothing broken reached main. The price was people's time: at least 26 stops needed a person. By our count of the test's log (not public), 13 of them belong to three gaps:

| Gap | Learnings | Stops |
|---|---|---|
| Two changes take the same migration number, or a higher number lands first and databases that ran it refuse the lower one later. No step of zforge may renumber, and the line knows no order | W59, W35, T4 | 3 |
| The change must be adapted in a file without a conflict (a function moved, a test needs a new column). At the conflict step the builder may not, so its solution is thrown away. After the review, zforge refuses the merge and asks for a second `/zforge merge` | W43, W61 | 6 |
| A person accepted a criterion that the reviewer cannot check. That counts for one state of the code, and each turn makes new code, so the change never lands | W58 | 4 |

One more gap is about merges by hand. Two green changes can break main together after a clean git merge (W5). The line prevents that, but nothing at GitHub's merge button says that main has moved since the change was tested.

## Goals

- Two changes that each bring a numbered file, such as a migration, get different numbers before either is deployed, and land in the right order.
- When that did not work and the file was already deployed, the person gets one clear question, not a red test.
- A small repair that the combined code needs does not cost a second turn.
- What a person has settled stays settled while other changes land.

A migration still needs a person where one is needed today: `zforge setup` proposes the high-risk tier for migration folders, and a named reviewer approves high-risk code again after each change to it.

## Not in this design

- Forecasts of conflicts between open changes. The line solves most text conflicts, and a forecast is wrong as soon as one of them changes.
- Testing several changes in one go, or any stacking of open changes.
- Starting the project's own CI, or a second deploy after a turn. The limits of the merge line stay.
- Fewer approvals for high-risk changes.
- Learning from earlier runs. "Repeated mistakes" is its own design.

## Part 1: numbered files

A project names the files that carry a number. zforge knows no migration tool. It knows only that the number at the start of the name must be free, and higher than what main has.

```yaml
numberedFiles:
  - files: ['migrations/*.sql']
    afterDeploy: ask       # or renumber
```

- The number is the first run of digits, at the start of the file name or after a single `V`: `017_add_tax.sql`, `V17__add_tax.sql`. A pair such as `017_x.up.sql` and `017_x.down.sql` is one number. `V1.2__x.sql` is not supported, and `zforge check` says so.
- Numbers are compared per folder, so a repository can have many such folders.
- Without the setting nothing changes. `zforge setup` proposes it for a migration folder whose files begin with short numbers. It does not propose it
  - for date numbers (`20261227…`). Two of them are practically never the same. A project whose tool refuses a late one can add the setting itself;
  - for a folder with `.py` files, or with a journal, snapshot or checksum file beside the migrations. There the files name each other, see "Tools that link their files".

### 1. Tell the free number early

The prompts of plan, build and verify get one sentence from zforge: the next free number, counted from main and from the file names on the branches of other open changes. The sentence says that it goes before a number in the spec or the plan. Today an agent can take a number that main already has, and only the approver sees it.

Note (2026-12-30): this sentence now goes to plan and build only. Verify and the AI review get no number: they are told that zforge itself looks after the numbers of the change's files, that another, missing or different number is no finding, and that two different files of the change with one number are still a finding. They also hear which files zforge renamed.

This is a hint and decides nothing else. A strange number on another branch can at worst give a strange hint.

### 2. Renumber before the deploy

Trusted code does this, no agent. It looks each time zforge decides whether to merge main in, also when main has nothing new, and before the tests of the verify step.

- It looks at the numbered files that this change added. A number is **taken** when main has it, or when another open change has it in a file whose deploy has begun. It is **late** when it is lower than main's highest.
- When one is taken or late, the files of this change in that folder get new numbers in their old order: from the highest number of main and of those deployed files, plus one.
- It renames the files. In the text files that this change itself changed it replaces the exact old file name, with and without its ending, by the new one. It touches nothing else, never a protected file and never zforge's evidence.
- One comment names the old and the new names. The prompts of verify and review say it too, so that an approved spec with the old number is not reported as a deviation.
- Where only the number itself was written somewhere, the tests go red and the verify step repairs it.

The renaming is a commit of zforge's own with `Zforge-Verified-Code: none`. With a merge of main it comes before the merge, and both are pushed together, never the renaming alone. The merge, its conflicts and the builder's solution are then measured from the renaming commit. When the step that solves conflicts fails, the branch goes back to the tip before the renaming, with its names and its verification. When a turn fails later, the renaming and the merge stay on the branch, as the merge does today.

Right before a deploy zforge looks once more, in the job that checks the deploy before a person is asked and again in the deploy step. When a number is taken or late, nothing is deployed, and the comment asks for `/zforge update`. That renumbers, verifies and reviews again.

### 3. A record that a deploy began

Today the record of a deploy is written after its command has ended. A job that is killed in between leaves nothing. So for a change with numbered files, trusted code first pushes a commit that says "a deploy of this commit begins". Without that push nothing is deployed. No agent can write this record: zforge refuses it from an agent, as it does for its other trailers. Only this record tells whether a file was deployed, and it counts whether the deploy worked or not. A change that was deployed by an older zforge counts as deployed.

When zforge renames a deployed file (section 4), its commit records the old and the new name in the same protected way. The new name then counts as deployed too: it is taken for other changes, and it is not renamed again without a new yes.

### 4. A deployed file is never renamed without a yes

A database that ran the file under its old name would run it a second time under a new one. This case is left when a change was deployed, waited, and a higher number landed meanwhile. zforge then does not rename. A change in its turn gives the turn up, and the others go on. One comment asks, for example:

> `migrations/017_add_tax.sql` was deployed to `staging`, and main now has a higher number. zforge can rename it to 019, but `staging` would then run it again with the next deploy. Choose:
> 1. Rename the entry in the migration table of `staging` to 019 (or reset that database, which is then empty until the next deploy). Then comment `/zforge update renumber`.
> 2. Leave it out of the line with `/zforge merge off` and sort it out by hand.

- `/zforge update renumber` is an update that may also rename this change's deployed files. It works at every step, also after a failed deploy. It counts once and only from a person with write access, as the other commands do. It ends an earlier `/zforge merge`, as `/zforge fix` does. The new code is verified and reviewed, and then a new `/zforge merge` is needed.
- A project whose test database is built anew at each deploy sets `afterDeploy: renumber`. zforge then renames without asking.
- The question names every deployed file that the yes renames, and its marker holds a hash of that list. `/zforge update renumber` renames nothing when the newest question that zforge wrote before it shows another list, or when there is none: it asks again. After the renaming, the comment lists the entries to correct.

### 5. The order in the line

The line chooses the next change as today. When another waiting change has a lower number in one of the same folders, that one goes first; this is repeated, each change at most once, so it always ends. The same is asked before a merge: a finished change does not land while a queued change has a lower number in one of its folders. It stays in the line, and the other one goes first. That can cost it one more turn. A change that is held, paused at a usage limit or not in the line holds nobody up.

`line step` refuses every merge in which an added numbered file is not free or not higher than main's highest, renamed or not. That also covers a change that main was merged into by hand. What happens then:

- The file was never deployed: the change stays in the line and gets a turn, which renumbers it. This also holds when the deploy of another change took the number during this turn.
- The file was deployed: the change is held with the question of section 4.
- Only the upper limit of "How zforge checks its own renaming" fails, for example because the other deployed change was closed meanwhile: the change is held like a repair that is too large, and a new `/zforge merge` accepts the number.

### Tools that link their files

Django and Alembic name the earlier migration in the file itself; other tools keep a journal or snapshots beside it. A new file name does not repair a wrong link. Such a project leaves the setting out. Its tests go red at the turn, provided that they apply the migrations. The verify step then repairs the change's own file, which part 2 allows only when the change was never deployed. Otherwise a person is asked, as today.

## Part 2: small repairs at a turn

**Today:** the code that lands may differ from what the person saw only in the files with a conflict. Anything else needs a second `/zforge merge`.

**New:** zforge also lands a repair by itself when all of this holds. "The repair" is the difference between the code that lands and what merging main into the requested code gives, outside the files with a conflict. It is measured once, right before the merge.

- It is only in files that this change had already changed, or that main changed since their common start.
- It is at most 40 added and removed lines and 4,000 characters (`mergeLine.repairLines: 40`; `0` asks always, as today).
- No file is protected, under `.github/`, binary, a package, lock or Docker file, or a numbered file. No file is deleted, and none changes its type or mode.
- No test is deleted, skipped or focused. In a test file, no line that main has is changed or removed, so the tests of the change that landed before stay as they are.
- This run verified exactly this code.
- This run's own AI review of exactly this code is green. The run hands its signature to the job that merges, as it does today for the verification; a record on the branch does not count. A review that a person accepted by label, or that part 3 keeps accepted, is not green here. When the review was done by an earlier run, or the AI review is off, zforge asks as today.
- The change was never deployed, or the repair touches no migration. For projects without `numberedFiles`, a path that a `tiers` rule makes high risk counts as a migration here.

The comment before the merge lists each repaired file with its number of lines and links the comparison. Beyond these limits zforge asks as today, and the code stays on the branch.

**The step that solves conflicts** gets the same list of files. Today the builder may touch only the files with a conflict, and zforge takes its solution off the branch when it touched another one. Now it may touch the files of the first rule too, so it can follow a function that moved. The other limits are not checked there: a larger solution is verified and reviewed, and then a person is asked about it. Its instructions also say that the same number in two migrations is no contradiction between two specs.

**What this gives up:** `/zforge merge` then also covers up to 40 lines that nobody but the reviewer has read. That is why the owner was asked, and said yes. High-risk code is not concerned: it always needs a new approval of a named reviewer, and a repair there also needs one more `/zforge merge` after it, as today.

## Part 3: what a person has accepted stays accepted

The label `zforge:ai-review-override` counts for one state of the code. It keeps that meaning, with one exception, for code that zforge made after the first `/zforge merge` that followed the label. A newer `/zforge merge` does not end the exception. A person's `/zforge merge off`, `/zforge fix`, `/zforge revise` or `/zforge update renumber` does. There a new review stays accepted when

- its only findings that hold the change are criteria that the reviewer explicitly could not check, each with its reason. A missing answer or a proof that failed is not enough;
- each of these criteria was already one that it could not check in the review that the person accepted. That is the newest review record that zforge had committed before the label was added;
- the spec is the same, and the label is still on, added by a person with write access;
- nobody but zforge has pushed since that first `/zforge merge`.

It holds in each later run too, not only in the turn, so a change that waits for an approval does not lose it. A real finding, a criterion that is "not met", or another criterion that cannot be checked asks a person as today. The comment before the merge names the criteria that nobody checked again. On the short road for small tickets the label does not count at all, and that stays so.

## Part 4: a word after a merge by hand

When a person merges a finished change by hand and main had moved since its tests, zforge writes one comment on it: which changes it was not tested with, and that the tests of main should run now. It needs no new right. It changes nothing for projects with the merge line off.

- The job for closed pull requests gets four more values: the number, the head commit, the merge commit and whether it was merged.
- It writes only when the code of the head commit was verified. Main before the merge is the first parent of the merge commit, or after a rebase merge the parent of the first rebased commit. The comment is written when that commit holds changes outside `zforge-evidence/` that the head commit does not contain.
- When any of this cannot be read, nothing is written.

This does not prevent the break; `/zforge merge` does. GitHub's rule "require branches to be up to date" would, but it needs a required check, and pushes with the job token start none. So we do not recommend it in general.

## Clashes that no test shows

Two changes can store a wrong value together although each is right alone (W67). No rule finds that. The sentence that verify and the review get at a turn asks for one more thing: does data that this change writes or converts still fit the rules that came in? It makes the fault more likely to be seen. It is no guarantee.

## Approaches

1. **A hint early, then trusted code renumbers before the deploy (chosen).** Works for each tool with a number in the name, and an abandoned ticket leaves nothing behind.
2. **A reserved number for each ticket.** Same numbers would be rare, but the order would still be wrong when a later ticket is finished first, and no test shows that.
3. **Only advise date numbers.** Solves the same number, but not the order for tools that refuse a late one. It asks existing projects to change their habits.
4. **An agent renumbers.** It could also follow links in the files, but it costs a run each time, and trusted code could not check the result by doing the same again.
5. **A command of the project that says whether two changes fit.** The project's tests at the turn already are that command.

For part 2 we also looked at "any repair that the review passed". It gives a person's yes to any amount of unseen code. For part 4 we looked at a status at the merge button. It needs a new right and a write to each open change at each merge, blocks nothing, and can be out of date.

## How zforge checks its own renaming

The last check before a merge (`turnScope`) computes again what merging main into the requested code gives, and compares. It does the renaming the same way first. It accepts one only when part 1 allows it for this change, read again at that moment. The first new number must be above main's highest, and at most one above the highest number of main and of the files whose deploy has begun. So an agent cannot push the numbers up or hide another change behind a renaming.

An agent could also rename a deployed file before the merge is asked for. So `line step` and the check before a deploy look at every numbered file that this change added in a commit whose deploy began. Each must still be there under its name, or under the name that a recorded renaming of zforge gave it. Otherwise nothing is merged or deployed, and the question of part 1, section 4 is asked. `/zforge update renumber` is the way out: it records the present name. With `afterDeploy: renumber` this check is left out.

## Where it meets the work that is running

- **Small tickets.** Migrations are never small there by default. A repair is also measured by the short road's own limit; the lower limit counts.
- **Less waiting.** The check and the record before the deploy go in after its `--check-only` step. Both designs change the deploy step, so this work starts after both are merged.
- **Workflow size.** The logic goes into the trusted CLI. The workflow file needs some prompt words, one more output, four values for the closed pull request and two calls in the deploy step. When that does not fit, other text gets shorter; the limit in `test/workflow.test.ts` stays.
- **Laptop runs** use the same functions for the merge of main, so they renumber as well.

## What it costs

No new agent run. A turn that today ends with a question and then runs again saves one whole turn: about 10 to 25 minutes, with its verify and review. A change stopped before its deploy pays one more verify and review.

We do not promise that all 13 stops go away. A change can stop for a second reason, and the trial has to show how often the early number is enough.

## How we know that it works

1. Unit tests, seen failing first: how names are read, pairs, folders, the jump from 999 to 1000, the replacement of names, each limit of part 2 and each condition of part 3.
2. Pipeline tests with real git:
   - two changes with one number, neither deployed, one deployed, both waiting for a deploy;
   - the higher number is finished first; the very same file name twice; a renaming together with a text conflict; a turn that fails after a renaming;
   - main merged in by hand with two equal numbers;
   - a deployed file asks, and `/zforge update renumber` lands it, also after a failed and after a killed deploy;
   - an agent that renames a deployed file, writes 9999, or forges the record of a deploy;
   - repairs on both sides of each limit, a changed line in a test from main, a forged green review;
   - the accepted criterion in a turn, in a run after an approval, with another criterion, and after the label was taken off;
   - a merge by hand with and without a moved main, by merge commit, squash and rebase;
   - another change's deploy that begins, or whose pull request is closed, during a turn.
3. An independent review of the code by another agent, with the question how unseen code could get through parts 1 to 3.
4. On real GitHub, in `zforge-trial-orders`: six small tickets that meet, two of them with a clash that a person must still be asked about. Most of this is zforge's own code, so the cheap model is enough. All of wave 3, 20 tickets, cost 15.46 USD with it, so we expect less than 10 USD on the licence. The owner is asked before it.

## Order of building

Three pull requests, each asked for before its merge: repairs and accepted criteria (parts 2 and 3), because they remove the most stops; numbered files (part 1); the comment (part 4). Each is useful alone.

## Left to the builder

The names of functions and records, the exact texts in the layout zforge uses on GitHub, and how the file names of open changes are read within GitHub's limits.

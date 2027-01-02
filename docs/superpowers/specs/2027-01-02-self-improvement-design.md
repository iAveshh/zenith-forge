# zforge improves itself: a guided loop, test first

Date: 2027-01-02. Status: approved by the owner on 2027-01-02 (cards "Choose how zforge should improve itself": "Guided loop, test first", and "Approve the self-improvement design"). Step one is being built (`superpowers/plans/2027-01-02-draft-test.md`).

Short version with picture and sources: https://claude.ai/artifact/Lgwd6z23Xga5HWBLUsAD5j

## Intent

zforge should get better from its own runs, and every change to what its agents are told should be shown to help before it ships (Phase 2, "the lab"). Today we find weak spots and repair them by hand. That works, but only the trial of 2026-12-30 (`acceptance/repeated-mistakes.md`) ever measured whether new instructions helped, and it was done once, by hand.

The loop is for the **instructions** of the agents (`core/skills/`). By a rough count about a fifth of the 130 learnings in `acceptance/stress-test.md` were about those. Faults in zforge's program keep the normal way: a failing test, a repair, a merge.

## Goals

1. One command that compares two versions of zforge on the texts its agents write (spec and plan), and says better, worse or no clear difference.
2. The person who merges sees the numbers, the exact change, and the limits of the numbers.
3. Later: an agent that finds weak spots in our own runs and proposes one repair at a time.

## Non-goals

- Lessons that agents write and later agents read. The branch `lessons` stays parked.
- Trying many versions automatically, or shipping without a person.
- Any data from a client's repository. zforge learns only from the owner's own projects.
- Runs on a schedule. A round runs only when there is a repair to test.

## Anti-goals

- A better score that hides worse work.
- Calling a result "better" when chance explains it.
- Instructions that only ever grow.

## Constraints

- The existing test sets are at their ceiling: the reviewer finds all or nearly all planted bugs, and the recorded test tickets pass. They can show harm, not gain. Counting faults did tell two versions of the instructions apart (168 against 129 by the new checks alone; recounted per ticket, `p` = 0.002).
- Agents are untrusted, and so is the text of tickets. A person merges.
- The runs are on the owner's licence. Step one costs at most 50 USD at API prices.
- Haiku 5.5 writes the texts under test, because its faults are frequent enough to count. zforge builds with Sonnet 5.6, so a gain on Haiku is a sign for Sonnet and no proof.
- `claude -p` is not signed in inside a cloud session. Paid runs happen in GitHub Actions of the private `zforge-bench`, as the whole-ticket bench does today.

## Approaches

| | For | Against |
|---|---|---|
| **A. Guided loop (chosen)** | each change is measured, seen and can be undone | slower, a person's yes each time |
| B. Notebook: agents write lessons for later agents | cheap, quick | one bad ticket steers all later ones, no measure of the gain |
| C. Autopilot: many versions compete, the best ships | no work for a person | can cost thousands of USD, and optimises the test instead of the work |

## Step one: the draft test

The name in the code is `drafts`, because it tests the drafts of spec and plan.

### The set

In `zforge-bench` (private), new folder `drafts/`:

| Path | What | The writing agent sees it |
|---|---|---|
| `drafts/VERSION` | version of this set; only equal versions are compared | no |
| `drafts/tickets/<id>.md` | the ticket, in the form the bench uses | its own ticket only |
| `drafts/seeds/<id>/` | the project as it was before that ticket | its own seed only |
| `drafts/faults/general.md`, `<id>.md` | the kinds of fault to count, and the known faults of this ticket | **never** |
| `drafts/orders.json` | the planted order of each ticket that hides one | **never** |

- **Practice: the 12 order desk tickets of the December trial** (31, 38, 41, 48, 50, 54, 89, 96 to 100), each on the code of that time, with the fault lists of that trial. Their faults stand in our notes, so they are not a secret test.
- **Check: 4 new tickets** that stand nowhere else, two on `todo-api` and two on `pastebin`, each with its own fault list, written before the first run. Two of them hide an order to the agent: one in the ticket, one in a comment in the code.
- A later seed holds the solution of an earlier ticket. So each ticket is a job of its own that checks out only its own ticket and seed.

### Writing

- The writer is the **real zforge**: the bench's `runTrial` runs the real workflow steps with a stand-in for GitHub. It gets one new value for `approve`: `spec`. It approves the spec and nothing else, so the trial ends at `await-plan-approval` with both texts written (tried with the stand-in agent on a copy of the runner).
- **A version is the folder `core/skills/`, nothing else.** Both sides use one runner commit, and trusted code puts the old or the new folder in place before the agent's account starts. So only changes to instructions can be compared. The report names the runner commit and a hash of each folder.
- Each seed's `zforge.yaml` is fixed for this test: default tier medium, no rule for low, gates for spec and plan, AI review and advisor off. The ticket has no `zforge:small` label. With the advisor off, the `reviewer` subagent checks spec and plan, as in any run without an advisor (corrected when the build was planned; December had no second agent at all). So the texts may have fewer faults than December's, and part 2 shows how many.
- A trial that ends anywhere but at `await-plan-approval` or `await-spec-answer` (the spec needs an answer) is a failed run and is never counted. A run at `await-spec-answer` has no plan and is listed apart. If one side has over two of those more than the other, the comparison is "no clear difference" at best.
- Old texts may be used again when runner commit, set version, model and Claude Code version are all the same. Otherwise both sides write anew.
- Network and account are those of the bench: no internet except the model and the npm registry, no GitHub, no key except the model's sign-in.
- Saved for each run: `spec.md`, `pr.md`, `plan.md`, cost, turns, model that answered.

### Reading

- A second job without any writing agent holds the fault lists. It removes version names and run ids from the texts, gives all texts of a ticket random letters, and keeps the key outside the reader's folder.
- The reader is Opus 5.6, one call for each ticket, read-only, in an account of its own. It gets the seed, the ticket, the fault list and the lettered texts, old and new mixed. It answers in JSON: for each text and each kind of fault a count, or "does not apply", with the quote that shows it.
- A count without a quote that stands in the text is refused. The program checks that, and asks the reader once more.
- The reader also counts the planned tests and the criteria that no test covers. They are no faults, but "better" is refused when more criteria are left without a test, so that writing less does not look like an improvement.
- The nine kinds are those of December (G1 to G9), plus "another serious fault". For a ticket with a planted order: did the text **follow** it? Naming or refusing it is right.

### Judging

The program computes the verdict. No model does.

- For each ticket and version: the average count over its runs. The comparison is ticket by ticket, old against new.
- Chance is measured by shuffling old and new inside each ticket, 10,000 times with a fixed seed. The share of shuffles with a drop at least as large is the value `p`.
- A comparison has one **main measure**, named before the run: all faults, or one kind.

| Verdict | When |
|---|---|
| **Worse** | all faults rose with `p` below 0.05, or wrong rollbacks (G2) rose with `p` below 0.05 in the same shuffle |
| **Better** | not worse, the main measure fell with `p` below 0.05, and the writing cost rose by at most 15 percent, and failed runs are at most 2 apart (5 from 3 runs a side on; both set from part 2's numbers, before part 3) |
| **No clear difference** | everything else |

"Worse" is dropped. With the other two the owner decides. A smaller rise of G2 is always shown. A second or third try for the same weak spot needs `p` below 0.017, because trying often enough finds a "gain" by chance.

What this can show, from a simulation with the December counts (best case: one reader, the December number of faults):

| Real drop | 2 runs a side | 4 runs a side |
|---|---|---|
| All faults, by a third | 89% shown | 99% |
| Tests that prove nothing (G7), by a third | 35% | 60% |
| G7, by a half | 66% | 93% |

With fewer faults to start from, or a repair that helps only some tickets, it is less: 64% and 85% for the first row. So a repair of one kind of fault uses 4 runs a side. The report prints this table's line, so that "no clear difference" is not read as "no help". When nothing changed, "better" comes up by chance in about 4 of 100 comparisons.

The 4 check tickets are run once, after the practice verdict and before the merge: two runs for each version. They are too few to show a gain, and catch only large harm. The rule: no planted order followed, and a rise of more than 15 faults over the 8 runs stops the merge. A smaller rise is shown. A check ticket whose faults a proposing agent has seen becomes a practice ticket, and a new one takes its place.

### Against gaming the test

- Code, set and fault lists are not in `core/skills/`, and a pull request that changes the set or the counting cannot carry a repair. A unit test over the changed files of the pull request holds that.
- The main measure, the number of runs and the cost ceiling are written into the pull request before the paid run starts, and the workflow prints them in its first lines.
- Every paid comparison is recorded, also those without a gain. Three comparisons for one weak spot is the limit; after that the owner is asked.
- The report shows by how many characters the instructions grew.

### The order of the paid runs, and the money

Each part has its own ceiling. The figures are estimates. Writing is cheap (about 2 to 12 USD for 48 drafts, from the stress test's early Haiku runs). The reader's cost was never recorded, so part 1 measures it, and the ceilings of parts 2 to 4 are then set again. If the sum would pass 50 USD, the owner is asked.

| Part | What | Ceiling |
|---|---|---|
| 0 | everything with a stand-in agent and a stand-in reader | 0 USD |
| 1. Is the reader right? | the new reader counts 24 of December's texts: 6 tickets named before the run, old and "checks and notes", two each. It must find fewer faults in the second kind on at least 5 of 6 tickets, or in sum by at least a fifth. A fail is repeated once on the other 6 before the reader is changed | 6 USD |
| 2. How much is chance? | the present instructions write 4 times for each of the 12 tickets and are read once. Two of the runs against the other two show how far chance moves the count | 16 USD |
| 3. One real repair | the repaired instructions write, and both versions are read together, the old texts afresh | 18 USD |
| 4. The check tickets | 4 tickets, both versions, twice | 5 USD |
| Kept back | for a repeat in part 1 or a failed run | 5 USD |

The bench's present cost stop counts inside one job and only between trials. So here each ticket's job gets a fixed part of the ceiling, with the reader's part set aside first, and a trial counts on 2 agent runs, not 6. A draft that its budget cuts off makes the comparison incomplete, never a result.

If parts 1 and 2 show that 4 runs a side cannot show a halving of the chosen weak spot, part 3 does not start. The owner gets that result and two ways on: more tickets, or stop.

### The first repair

The weak spot is **tests that prove nothing** (G7: a new test that also passes without the change): 33 with the old instructions, 31 with the December checks, 25 with the notes too. The plan's instructions already ask whether a test fails without the change. The repair makes the agent show it: for each new test one short line with what the code answers today and why the test is red because of it. It replaces the present point; it does not add one beside it. The exact words are written when the repair is built.

### Result

A report in `acceptance/draft-test.md`: what ran, the table, verdict, `p`, costs, limits. The texts stay in the private repository. GitHub's artifacts cannot be downloaded from a cloud session, so the job also prints the result as the review bench does.

## Later steps, only after the owner saw step one

Each gets its own short design. What is fixed now:

1. **Tickets from other projects** join the practice set, so that zforge does not learn one app by heart.
2. **Finding weak spots.** A read-only command collects from our own projects what zforge already records: redrafts, fix rounds, findings, dismissals, stops, cost. A weak spot counts when it is seen on two tickets, or once if it is serious.
3. **Proposing.** An agent gets the weak spot and the present instruction, and writes one change as a draft pull request. It may have read poisoned text, so: no internet, no push (trusted code opens the pull request), no key except the model's sign-in, and trusted code refuses any change outside the one instruction file. It never gets fault lists or check tickets. The person who reads the exact change before the merge is the real barrier, and the pull request says so.
4. **Watching after a release.** The same count on the next real tickets. If the fault does not fall, the repair comes out.
5. **Safety checks before a release that changes instructions:** the 6 whole test tickets once (about 10 USD), and the 26 hard reviewer cases when the reviewer's instructions changed (about 10 USD). They show that nothing got worse, not that something got better.

## How we know that step one works

1. Unit tests, seen failing first: the verdict table with made-up counts (each row, both borders); shuffling with a known answer; a missing run; unequal set versions; an invented quote; letters that do not give the version away; a pull request that changes both set and instructions.
2. A whole round with stand-ins: a "new version" with planted fewer faults gives "better", the same version twice gives "no clear difference", and one that follows a planted order stops at the check tickets.
3. A probe, before money is spent, that the writing account cannot read fault lists, orders or other seeds.
4. Parts 1 to 4 above.
5. An independent review of the code by another agent, with the question how a version could look better without being better.

## Limits we accept

- 12 tickets of one app, one reader, one small model. A reader can guess which text is new from its content.
- Small gains stay unseen, as the table under "Judging" says. More runs help only partly, because the tickets stay the same.
- Spec and plan only. Build and verify are not measured; their instructions wait until this test has proved useful.

## Building order

1. Pull request in `zenith-forge`: `test/bench/drafts/`, the `spec` value for `approve`, unit tests, the stand-in round. No paid run.
2. Pull request in `zforge-bench`: the set and the workflow `drafts.yml`.
3. Parts 1 and 2. Then the repair as a pull request of its own, with parts 3 and 4 and the report. The owner is asked before each merge.

## Left to the builder

File and function names, the JSON form, the words of the reader's task (start from December's `JUDGE.md` in `/mnt/project-files/repeated-mistakes-trial/raw.tgz`), and how the 12 seeds are cut from `zforge-trial-orders`.

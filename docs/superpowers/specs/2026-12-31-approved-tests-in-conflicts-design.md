# Approved tests stay as they are when zforge solves a merge conflict

Date: 2026-12-31. The owner asked for it on 2026-12-31 (card "Repair the weak spot in merge conflicts next?", answer "Yes, repair it"), together with two smaller points. It follows RT5, RT6 and RT7 of `acceptance/release-2.3.0-trial.md`.

## The problem (RT6)

At its turn a change gets `main` merged in. When git cannot join a file, an agent solves the conflict (the step `resolve`). In the trial (`zforge-trial-orders`, PR 241) the only conflict was in `docs/api.md`. The agent also opened a test without a conflict, changed "exactly four fields" to five, and reported no contradiction. An approved criterion said four. The checks after it repaired that, at the price of extra runs and a question.

It could do that because since 2.3.0 the step may adapt files without a conflict that one of the two changes had touched. A changed test is also the one thing the next step cannot notice: the tests are green.

## What real conflicts look like

All 23 solved conflicts of `zforge-trial-orders` were compared line by line with the merge that the agent was given.

| What the agent did to tests | Solutions |
|---|---|
| Nothing outside the conflict | 20 |
| Changed existing test lines outside the conflict | 3: one wrong (PR 241), two right (issues 104 and 237: `main` had changed what the test expects) |
| Lost a test that one of the two changes had added | 0 |

So a ban that throws the solution away would have stopped honest merges twice for one wrong one.

## The rule

**The step that solves conflicts may not change existing tests outside a conflict. When it did, zforge puts those lines back and goes on.** Nobody is asked, and the solution is kept.

A test that no longer fits then fails, in the open. The next step, verify, has the approved spec, the checks and the reviewer. It repairs the code, or the test when what was merged in really changed what is expected.

1. **A test file without a conflict** stays exactly as the merge gave it. An added line can change what a test checks too.
2. **A test file with a conflict:** changed or removed lines outside the conflict blocks go back. Added lines and the solved blocks stay. A line changed directly beside a block counts as part of the block.
3. **A lost test:** a test that one of the two changes added, or that both have, must still be there after the conflict is solved. If it is gone, the solution is taken off the branch and a person solves the conflict, as with left markers. A test is known by its title or its function name, not by its whole line, so a new parameter or `async` is no loss. A test that both changes renamed may have a third name. Where zforge cannot name a test (a table without a title), it does not refuse.
4. The commit that puts the lines back is zforge's own. The comment about the merge names the files.
5. The agent is told the rule, and that a failing test is then no reason to hold back its push. Verify is told at every turn to run the tests first, because the recorded result is from before the merge, and that a failure is its own to repair. Verify and the AI review are told: when a test from before the merge fails, repair the code so that the approved criterion holds. Change the test only where the merged change's spec asks for it and no criterion of this change says otherwise. When two criteria contradict each other, ask.

A test file is told by its path (`isTestPath`), so helpers and fixtures in a test folder count too.

## Together with small repairs without a person

`smallRepair` stays as it is. It judges, right before the merge, what lands without a person. It allowed the change's own tests to be repaired, and still does, when the run has verified and reviewed the code.

- Before, the test that the conflict step had changed could land as such a repair. Now it is gone before anything is tested, so there is less to repair.
- When verify changes a test for a good reason, that is a small repair as today, within the same limits.

## Two smaller points

- **RT5.** "Your turn: comment `/zforge merge`" is not written when the change is finished and a `/zforge merge` already counts. The comment and the description then say that zforge goes on by itself. When the request cannot be read, the text stays as today.
- **RT7.** The skills say: ask the advisor once for each checkpoint. A reply without a conclusion is no answer. Record it as an advisor error and ask the reviewer. Only a real run can show that agents follow it.

## Limits

- Inside a conflict block the agent decides how both sides fit. zforge sees only whether a test is gone, not whether an expected value is right. Verify, the AI review and the list of solved files in the merge comment stand behind it.
- In a test file with a conflict, lines added outside the blocks stay, for example an import. Such a line can also change what a test checks.
- A lost test is not noticed when one side renamed the test file, when two tests of a file have the same name, or when zforge cannot name the test.
- Tests inside a source file (Rust) and tests in a path that zforge does not know are not protected by code, only by the instruction.
- A test file that is not UTF-8 and has a conflict is left as the agent wrote it.
- A run killed between the agent's push and this check leaves the agent's lines on the branch. Verify and the review still follow.

## Other ways, not chosen

- **Refuse the solution.** A person would solve by hand what verify can repair; two of three cases were honest.
- **Only tell the agent.** Cheap, and part of this. Haiku broke a clearer rule in the trial, so it is not enough.
- **Protect only lines with expected values.** Every test tool writes them differently, over several lines.
- **Ask a person at the end.** That undoes what the owner approved on 2026-12-30.

## Tests

Unit tests for each rule, the trial's case as a pipeline test (the agent changes a test outside the conflict; the test fails; verify repairs the code; the change lands), a race with a person's push, and all 23 real solutions compared once by hand. No paid trial; the next real conflict shows it (`acceptance/merge-line.md`, new rows).

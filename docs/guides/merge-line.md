<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Land finished changes in turn

When a change is finished, comment `/zforge merge` on its pull request. zforge tests it with everything merged before it, and merges it.

You need this because several finished changes can each pass alone and still break together. The merge line lands them one after another.

Landing changes in turn and solving a conflict have been seen on real GitHub in a trial. Several of the special cases are tested against stand-ins only ([status](../status.md)).

## The normal case

1. A change is finished. zforge says it is ready.
2. You comment `/zforge merge`. zforge answers with its place in the line. It merges at once when nothing else waits and the change has the latest default branch.
3. At its turn zforge merges the default branch in. The builder solves text conflicts. Tests, verify and AI review run again.
4. All green, and the default branch has not moved: zforge merges the pull request. The next change gets its turn.

Existing tests outside a conflict stay as they are: zforge puts back what the builder changed there, and says so.

After zforge merges, it closes the GitHub issue of the change. A Jira ticket stays as it is. To take a change out of the line, comment `/zforge merge off`.

## When your command counts

- Only from a person with write access, on an unedited comment.
- The change must be finished. If it is not, the answer names the next step.
- It does not cover code that a person pushes later. A later `/zforge fix`, `/zforge revise` or `/zforge update renumber` also takes the change out.
- A push may start no run by itself. If zforge has not said since your push that the change is ready, comment `/zforge`, and then `/zforge merge` again.

## What order changes land in

The line is not strictly first come, first served. A finished change that already has the latest default branch can merge before one that asked earlier.

With [numbered files](numbered-files.md), a change also waits for one that has a lower number in the same folder and is in the line. That one goes first. A change that zforge holds, that is paused at a usage limit or that is not in the line holds nobody up in this order.

## When zforge needs you

One comment says what for. Except at a usage limit, the change gives up its turn, so the others go on. When it is finished again it goes back to its old place.

| Situation | What you do |
|---|---|
| A person with write access requests changes, or a high-risk change no longer has its reviewer's approval. zforge does not merge and says who, or that the approval is missing | resolve it, then comment `/zforge merge` again |
| Merging cannot be finished | comment `/zforge merge` again |
| A turn never reports back | nothing: it is freed within a day, and you are told |
| A turn stops at the Claude usage limit. The change keeps its place and the line waits | after the limit resets, comment `/zforge` on it. Any later step of the line also gives turns again |
| A change built on a member's computer is behind at its turn. It is not merged | comment `/zforge update`, run `zforge run <id>`, then comment `/zforge merge` again |

## Small repairs that land without a person

zforge may also change a few lines outside the conflicting files, for example a test that needs a new column. It lands such a small repair by itself and lists it in the comment before the merge. **No person has read those lines.** They passed the tests and the AI review in the same run.

One run does not always have both. The AI reviewer may have asked a question in between, and the run after your answer checks only the answer. Then the run that finishes the change tests and reviews it once more. That costs one verification, one AI review, or both. It does this only while:

- a `/zforge merge` counts;
- the branch has the newest default branch;
- the change is not high-risk.

When zforge stops with such a question, its comment lists the repaired files. If you have read them, comment `/zforge merge` right after your answer to skip the second test and review. A run that has no time left to test again asks you instead.

A criterion that you accepted by label does not stop a repair that touches only source files of tests.

`mergeLine.repairLines: 0` switches all of this off.

### What a repair may touch

| Rule | Limit |
|---|---|
| Size | at most 40 added and removed lines (`mergeLine.repairLines`; `0` asks you every time), and at most 100 characters for each allowed line on average: 4,000 in all by default |
| Which files | only files that this change or the default branch had already changed |
| Never | a protected, package, lock or Docker file, anything under `.github/`, and any file in any folder that steers the agents or zforge (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `.mcp.json`, `.gitattributes`, `zforge.yaml`) |
| Tests | no file is removed, no test that zforge can recognise is removed, no skip marker is added, and no line of a test that the default branch has is changed. Only the AI review looks for other ways to switch a test off |
| After a deploy | no migration or high-risk file |
| With [`numberedFiles`](numbered-files.md) | a numbered file is never repaired, also before a deploy. A high-risk file may be repaired after one |

For anything else zforge does not merge. It lists the files, says which limit was passed and asks you to look. A new `/zforge merge` accepts exactly that code, and lands at once if the default branch has not moved. If conflict markers are left in, or protected files differ, change that first and have it verified (`/zforge`).

## An accepted AI review

You may have accepted the AI review with the label `zforge:ai-review-override`, because of a criterion it could not check. If you commented `/zforge merge` after you added the label, that stays accepted at the turn ([details](ai-review.md#when-the-review-pauses)).

## If you merge by hand

zforge does not stop you. A change that has its turn at that moment is tested again.

When the default branch had moved since the change was tested, zforge writes one comment on the pull request. It lists the commits the change was not tested with, and says to run the tests of the default branch now. It says nothing about a change whose code zforge had not verified, or when it cannot read what it needs.

The comment does not prevent a break. `/zforge merge` does. With GitHub's own merge queue, the queue tests the change with the newest default branch. The comment can still appear, and you can then ignore it.

## Limits

- **It is slow.** One turn is a verify and a review, about 10 to 25 minutes (an estimate).
- **It starts no workflow on your default branch.** A deploy or release that runs "on push to main" does not start by itself. `zforge check` warns about such workflows.
- **It does not start your own CI.** With `ci.enabled` or required checks the turn stops until a person starts them, for example with an empty commit.
- **Branch rules still apply.** "Dismiss stale approvals" makes you approve again after the update. When only zforge's own deploy record was pushed, zforge still counts the dismissed approval. A rule that requires an approval then makes GitHub refuse the merge: approve again, then comment `/zforge merge`.
- **High risk.** The turn does not wait for the reviewer. If other changes land before the approval, it goes round again.
- **Changed workflow files on the default branch.** zforge's token cannot push them. Press "Update branch", then comment `/zforge merge` again.
- **The last second.** A merge by a person in the same second as zforge's is noticed only afterwards, and zforge says so on the pull request.
- **Not deployed again.** A change that was deployed before its turn is not deployed with the changes that landed before it.

## Switch it off

The line is on by default, and it adds runs. Every closed zforge pull request and a daily schedule start one short `line` job, also in a project that never comments the command. To remove it, set `mergeLine.enabled: false` in `zforge.yaml` and run `zforge update`.

## See also

- [Daily use](../daily-use.md)
- [Security](../security.md#the-merge-line)
- [Use your own CI](your-ci.md)

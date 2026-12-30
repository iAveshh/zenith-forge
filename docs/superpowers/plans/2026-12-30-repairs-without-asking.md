# Small repairs without asking: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** a small repair lands without a second `/zforge merge` when only the proof of the present run was missing, or when only an accepted criterion was open.

**Architecture:** trusted code of the default branch judges the repair once, in one shared function. The run job asks it right before the stage `done` and makes the missing proof (verify, full AI review) in the same job. The job `line` decides as today and gets one new trusted value for accepted criteria.

**Spec:** `docs/superpowers/specs/2026-12-30-repairs-without-asking-design.md` (owner's yes on 2026-12-30). Read it first.

## Global constraints

- Nothing on the branch, in a comment of zforge or in `refs/zforge/line` allows a merge. What does: GitHub's own data (a person's unedited comment, label events, permissions, activity), Git, and job outputs that the trusted shell wrote.
- Unreadable means: ask the person as today. Never a merge, never an endless repeat.
- `mergeLine.repairLines: 0`, `mergeLine.enabled: false` and `aiReview.enabled: false` keep today's behaviour exactly.
- The rendered workflow stays under the limit in `test/workflow.test.ts`; render hashes are pinned again when all of its other tests pass.
- No sentence, comment or name with more than it needs; plain English; no em dashes.

## Task 1: judge and decide (`src/line/`, `src/cli/line.ts`, `src/review/`)

**Interfaces**

- `judgeRepair(...)` in `src/line/repair.ts` (or beside it): the scope and small-repair judgement that `merge()` in `src/line/step.ts` does today (`turnScope`, then `smallRepair`), returned as `{ kind: 'none' } | { kind: 'small', files: Repaired[], tree, ... } | { kind: 'ask', why?, ... }`. `merge()` uses it, with no change of behaviour or texts.
- CLI `zforge line proof --repo R --pr n --change id --tier t --git-dir d --tip sha --base sha --protected-file f --config C [--files]`: prints `proof` when a run should make the missing proof, else nothing. All must hold: the line is on, `repairLines` > 0, the AI review is on, a person's merge request counts (`readRequest`), `tip` contains the present default branch, the tier is not `high`, the judgement is `small`. With `--files` it prints the repaired files and the compare link for the comment, one JSON line. Any read that fails: nothing, with a warning, exit 0.
- `--verified` of `line step` and of `review restart`: `<sig>`, `<sig>+green`, or new `<sig>+accepted:<n>[,<n>...]` (1 to 20 numbers, each 1 to 3 digits). `RunEnd` gets `accepted: number[]` (empty: none).
- CLI `zforge review own --record f --code sig`: for the record that this job's review just wrote, prints `green`, `accepted:7,9` when the only open points are criteria that the reviewer explicitly could not check (the rule `acceptable` in `src/review/accepted.ts` uses, without the label), or nothing. An answer round, another code or an unreadable record: nothing. It replaces the `node -e` in `own_green`.

**Rule 2 in `merge()`:** where today `!r.green` refuses, `r.accepted` also passes when every repaired file is a test by its path (`isTestPath` only, not a source file with tests inside), and `stillAccepted`, run by the job `line` itself right before the merge, returns exactly the same criteria. Otherwise today's hold; for a file that is no test the reason is `a person had accepted a criterion, and the repair touches more than tests`.

- [ ] Failing tests first, in `test/line-step.test.ts`, `test/line-repair.test.ts` and beside `review` and `line` CLI tests: accepted with a test repair lands and the comment names criterion and file; product code, a Markdown file, a source file with tests inside, another criterion in the output than on the branch, a forged accepted record without the output, the label off, a push by a person since, unreadable activity: held. `line proof` for each condition, both ways. `review own` for green, accepted, answer round, other code, a finding open, broken JSON.
- [ ] Implement, run the affected files, commit.

## Task 2: the run makes the proof (`src/ci/script.ts`, `src/gates/facts.ts`, `src/cli/stage.ts`)

- `OWN_GREEN` becomes `OWN_REVIEW` (`green` or `accepted:...`) with its code signature; `OWN_REVIEWED` is the signature of any full round this job made, green or not. `line_out` and the restart hand on `<sig>+green` or `<sig>+accepted:...`.
- Right where the loop would act on the stage `done`, once per job (`PROOF_DONE`), not in a `/zforge merge` run and not in `LOCAL_MODE`: when this job lacks its own verification or its own full review of `TIP_CODE`, and the record lets the change go on by being green or by `aiReview.accepted` (not by a label newer than the review), ask `tcli line proof`. On `proof`: `NEEDS_VERIFY=1` when the verification is missing, `NEEDS_REVIEW=1` when the review is, a notice in the log, `LAST=""`, `continue`.
- `NEEDS_REVIEW`: `facts` gets `--review-again` while `OWN_REVIEWED` is not `TIP_CODE`; then the record counts as not made for this code, so the stage is `ai-review` with a full round. A red result goes the ordinary way (fix, question, help).
- A job that has no time or iterations left keeps today's end; the restart job goes on with it.
- [ ] Failing tests first: exec-script tests of the new branches, then the long pipeline tests: (a) a turn with a repair stops at a question, `/decide`, the next run verifies and reviews, the change lands with one comment that lists the repair; (b) a turn that verifies the same code again reviews again and lands; (c) accepted criterion with a test repair lands, also after an answered question; (d) high tier, main moved, a clean merge without a repair, label newer than the review: no second proof; (e) the new review asks again: the change waits, no loop.
- [ ] Implement, pin the hashes, commit.

## Task 3: the sentence and the docs

- `src/github/gate.ts` or `src/review/post.ts`, where "zforge waits for 1 answer" is written: with `line proof --files` output, add the files, the compare link, and: "zforge tests and reviews them once more after your answer. If you have read them and do not want to wait, comment `/zforge merge` when zforge says that the change is ready."
- `docs/daily-use.md` (small repairs), `docs/workflow.md`, `docs/security.md` (the new output value; what stays untrusted), `docs/settings.md` text of `repairLines` if it became false, `docs/cli.md`, `CHANGELOG.md`, `acceptance/merge-line.md` (CM5: built, only tests show it), master plan and handoff.

## Review focus

- An agent's forged record, comment, label or schedule gives a merge it did not give before.
- A run repeats verify or review without end, or reviews when no repair is there.
- The label given after a review is lost.
- A change on the short road, or without a deploy, or with `ci.enabled`, takes another way through `done`.
- The restart job between verify and review.

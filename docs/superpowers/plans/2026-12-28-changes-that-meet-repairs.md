# Changes that meet, step 1 (small repairs, accepted points) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** At a turn of the merge line zforge lands its own small, tested and reviewed repairs without a second `/zforge merge`, and criteria a person accepted by label stay accepted for code zforge makes afterwards.

**Architecture:** Two new trusted modules: `src/line/repair.ts` (is this difference a small repair?) and `src/review/accepted.ts` (does the label still hold?). `line step` asks the first right before a merge; `deriveFacts` asks the second. The run job tells the merge job that its own AI review of the code was green by a suffix on the value that already carries the verified code signature.

**Tech Stack:** TypeScript, zod, picomatch, git plumbing in bare repositories, bash in `src/ci/script.ts`, vitest.

**Spec:** `docs/superpowers/specs/2026-12-27-changes-that-meet-design.md`, parts 2 and 3 and "Clashes that no test shows". Parts 1 and 4 are later pull requests.

## Global Constraints

- Every read that fails means: ask a person as today. Never "allowed".
- A record on the branch never counts as green or verified for part 2 (row W128).
- The files compared are read with `ROAD_DIFF_ARGS` (`src/road/road.ts`), so no `.gitattributes` or `.gitmodules` of the branch hides anything.
- Limits: `mergeLine.repairLines` default `40`, whole number 0 to 200, `0` = always ask. Characters: 100 for each allowed line (40 lines: 4,000).
- The rendered workflow stays under the limit in `test/workflow.test.ts`; do not raise it.
- Texts for people: short, simple English, no em dashes, no arrows. Names from the branch only inside `fenced(...)`.
- zforge stays generic: no rule for one migration tool.
- Commit messages end with the two trailer lines the orchestrator gives you.

## Decisions the spec leaves open

1. Only files with status `M` in the comparison may be repaired: an added file (one that main deleted) asks a person.
2. "Migration" until `numberedFiles` exists: a path that a `tiers` rule makes high risk, or one that matches the migration patterns zforge already has.
3. "Never deployed": no commit of the branch ever held `zforge-evidence/<id>/deploy.json`.
4. "No line that main has is changed or removed" is judged by line numbers of main's file, not by text.
5. The green mark travels as `<code signature>+green` in the existing value `line_verified` / `verified` / `--verified`, not as another workflow output.
6. Green is the record as this job's round wrote it, before answers and `/dismiss` that came later are read.
7. What the person saw at the label: the branch tip at that moment, by GitHub's activity list (an agent cannot forge it).
8. The code at the first `/zforge merge` must be the code the label was given for.

## Review Focus

- A repair hidden in a `zforge-evidence/` folder of another change, or in a protected file that main changed: refused.
- A repair file that `.gitattributes` calls binary, or with a name that is not UTF-8: refused.
- GitHub's activity list lags behind the run's own push: read again for up to 20 seconds, then ask as today, with a warning in the log.
- `/zforge merge off` whose comment was deleted afterwards: still ends the acceptance (zforge's own answer to it stands).
- A label taken off and put on again: only the newest add counts, with the code of that moment.

---

### Task 1: `smallRepair` and the setting

**Files:**
- Create: `src/line/repair.ts`; Test: `test/line-repair.test.ts`
- Modify: `src/config/schema.ts` (split `SMALL_NEVER` into exported `MIGRATION_PATTERNS`, `PACKAGE_PATTERNS` (package, lock, build and Docker files) and the rest; `SMALL_NEVER` keeps the same members in the same order; `mergeLine.repairLines`), `src/settings/catalog.ts`, `docs/settings.md` (generated or hand kept: follow the test), `test/config.test.ts`

**Interfaces:**
- Consumes: `ROAD_DIFF_ARGS`, `isTestPath`, `testIntegrity`, `classifyRisk`.
- Produces:
```ts
export interface Repaired { file: string; lines: number }
/** `files`: the differing files outside conflicts and this change's evidence (turnScope's `extra`). Rejects when git cannot tell. */
export async function smallRepair(git: RunGit, o: {
  tree: string; codeAt: string; base: string; tip: string; changeId: string; files: readonly string[];
  protectedPaths: readonly string[]; config: ZforgeConfig;
}): Promise<{ ok: true; files: Repaired[] } | { ok: false; why: string }>;
/** The files either side changed since their merge base, without `zforge-evidence/`. */
export async function touchedByEither(git: RunGit, one: string, two: string): Promise<Set<string>>;
```
- `turnScope` returns `tree` (the merge result) in both outcomes.

`why` is one short phrase that finishes "zforge did not land this by itself: ...", for example `it changes 61 lines, and at most 40 are allowed (mergeLine.repairLines)`.

- [ ] **Step 1: failing tests**, real repositories as in `test/line-rules.test.ts`. One allowed case (a two-line edit in a file main changed, one in a file the change had changed) and one refusal each for: a file neither side touched; 41 lines; 40 lines with more than 4,000 characters; `repairLines: 0`; protected path (as main has it in the tip but not in the merge result); `.github/x`; `package.json`; `Dockerfile`; a NUL file; `*.ts binary` in `.gitattributes` does not hide lines; a deleted file; a file main deleted that comes back; mode 755; a symlink; `zforge-evidence/issue-9/spec.md`; `it.skip` added in a test file; a line of main removed from a test file; a line of main that the change had already removed at the request is no refusal; a migration (default pattern) and a high-risk path, each refused after a deploy record existed in any commit of the branch and allowed when none did.
- [ ] **Step 2:** `npx vitest run test/line-repair.test.ts`, expected: fails, module missing.
- [ ] **Step 3: implement.** Lines and characters come from `git diff -U0` between `tree` and `tip` with the same attribute options. Line numbers: the removed old line numbers of `base..tip` for a test file must be a subset of those of `base..tree`.
- [ ] **Step 4:** the same command passes, and `test/config.test.ts`, `test/settings.test.ts`, `test/line-rules.test.ts`.
- [ ] **Step 5:** commit `line: judge a small repair`.

### Task 2: the merge step uses it

**Files:** Modify `src/line/step.ts`, `src/line/comments.ts`, `src/cli/line.ts`; Test `test/line-step.test.ts`, `test/line-comments` cases where they are today.

**Interfaces:**
- `RunEnd.green: boolean` (this run's own AI review of the code of `tip` was green). `--verified` accepts `''`, `<64 hex>` or `<64 hex>+green`.
- `scopeComment` gets `why?: string`; `mergingComment` gets `repaired?: Repaired[]`, `compare?: string`.
- `StepInput.url: string` (`https://github.com/<owner>/<repo>`, from the job's server URL and `--repo`).

Behaviour in `merge()`: when `turnScope` is not ok and nothing is `marked` or `guarded`, call `smallRepair` only if `r.verified && r.green` and the AI review is on; `ok` goes on to the reviews and the merge, else hold with `scopeComment` and `why`. Without own verification or review the `why` is `this run did not test and review this code itself`.
Link: `<url>/compare/<from>...<tip>`; `from` = the newest merge commit in `codeAt..tip` (first parents) after which every repaired file differs, else `codeAt`.
With a repair, a rebase merge is left out as with solved conflicts.

- [ ] **Step 1: failing tests:** a small repair with verified and green lands with one merge comment that lists `src/x.ts (2 lines)` and the link; the same without green, without verified, and with `repairLines: 0` holds with the reason; a repair on a change of the short road that is then too large is held by `offShortRoad`; a high-risk change without a new approval is still held; markers left in plus a small repair is held as today.
- [ ] **Step 2 to 4:** run, implement, run `test/line-step.test.ts`.
- [ ] **Step 5:** commit `line: land a small repair`.

### Task 3: the run job says that its own review was green

**Files:** Modify `src/ci/script.ts` (`LINE_FUNCTIONS`, `LINE_HEAD`, the loop after `run_harness`), `src/cli/review.ts` (`review restart --verified`); Test `test/workflow.test.ts` hashes, restart tests, a line pipeline test.

- `OWN_GREEN`: empty at the start; after a finished `ai-review` stage it is `$TIP_CODE` when `$EV/ai-review.json` of this round has `green: true` and `codeSig` equal to `$TIP_CODE`, else empty. It is read before `ai_post`.
- `line_out`: `line_verified=<sig>+green` when `<sig>` is verified by this job and equals `OWN_GREEN`.
- `LINE_HEAD`: `ZFORGE_VERIFIED_SIG` may be `$TIP_CODE` or `$TIP_CODE+green`; the second also sets `OWN_GREEN`.
- `review restart` passes both forms on, anything else not.

- [ ] Failing tests first (restart unit test; pipeline: a turn whose verify step repairs a file next to the conflict reports `+green` and the change lands; a review accepted by label reports no `+green`), then the code, then re-pin the hashes. Commit `ci: say that this run's review was green`.

### Task 4: the step that solves conflicts may follow

**Files:** Modify `src/git/branch-update.ts` (`resolveProblem`, `mergedNote`), `src/local/prompt.ts` (`RESOLVE_NOTE`), `core/skills/zforge-build/SKILL.md` and its copies (find how they are made), Tests of `resolveProblem`, `test/skills-lint.test.ts`.

- `resolveProblem` allows files of `touchedByEither(tip, base)`; every other file is refused as now. Protected paths and `.github/` stay refused.
- Words, the same meaning in the note and the skill: solve the named files; when one of the two changes moved or renamed something, you may also adapt files that one of the two changes had already changed; keep it as small as you can, because more than a few lines need a person; change no other file. The same number in two migrations is no contradiction between the specs.
- `mergedNote` ends with one more question: does data that this change writes or converts still fit the rules that came in?

- [ ] Failing tests, code, run, commit `resolve: allow files both changes touched`.

### Task 5: what a person accepted stays accepted

**Files:** Create `src/review/accepted.ts`, `test/review-accepted.test.ts`; Modify `src/gates/facts.ts`, `src/gates/gates.ts`, `src/cli/facts.ts`, `src/cli/stage.ts`, `src/local/trusted-facts.ts`, `src/ci/script.ts` (`compute_facts`: `--git-dir "$FR" --tip "$TIP_SHA"`), `src/line/step.ts`, `src/line/comments.ts`, `src/github/gate.ts`, `src/cli/ticket.ts`, `src/status-app/change.ts`.

**Interfaces:**
```ts
/** The criteria that nobody checked again and that a person had accepted; null: the acceptance does not hold. Never rejects: what cannot be read is null, with a warning. */
export async function stillAccepted(d: {
  git: RunGit; labelEvents: LabelEvent[]; comments: IssueComment[]; pushes: () => Promise<BranchPush[]>;
  isPerson: (login: string) => Promise<boolean>; sleep: (ms: number) => Promise<void>; warn: (m: string) => void;
}, o: { rec: ReviewRecord; answered: ReadonlySet<string>; tip: string; changeId: string }): Promise<number[] | null>;
```
- `AiReviewFacts.accepted?: { criteria: number[]; at: string }` (`at` = the record's time). With it `overridden` is true.
- Approvals of a reviewer and of a deploy must then be newer than `accepted.at`, as after a green record.

It holds when all are true:
1. `rec` would be green without its finding `criteria-unverified`; `rec.criteria` is there; each `unverified` entry has a reason and no `proofFailed`; there is at least one.
2. The newest event of the label is an add, by a person with write access (`isPerson`).
3. A first unedited `/zforge merge` of such a person after the label exists. No `/zforge fix` or `/zforge revise` of such a person after the label, no `/zforge merge off` after that merge (also not one that zforge answered: marker `line-off <id>` with a higher id). Unknown commands do not matter. `update renumber` comes with part 1: leave one line in the list for it.
4. From the activity list: the newest push is `tip`; no push in the same second as the label or the merge; every push after the merge is of `WORKFLOW_BOT` or changes no file.
5. At the tip at the label's time: `ai-review.json` is a record for the code of that commit, older than the label, not green; the same code stands at the merge; each criterion of 1 was unverified with a reason and without `proofFailed` there; `spec.md` is the same blob as now.

The cheap points (1 to 3) come first, so an ordinary change costs no more calls. The short road still clears `overridden` and now `accepted`.

`line step`: for a tip whose record is not green, `mergingComment` names the criteria: "Nobody checked again: criterion 3. A person had accepted that with the label `zforge:ai-review-override`." The status text (`gate.ts`) says the same in place of "did not approve this code" when `accepted` is set. The status app has no activity list: it shows the change as accepted when points 1 to 3 hold, and never gives a merge right by it.

- [ ] Failing tests: the holding case (merge of main by zforge, new record with the same criterion unverified); one test for each condition that breaks it; a label with no `/zforge merge`; a second `/zforge merge` keeps it; `merge off` then `merge` again does not; activity list late by two reads still holds; unreadable list does not and warns; the short road; an approval older than the new record does not count; `nextStage` gives `done` with it and `await-ai-review-help` without.
- [ ] Code, run the touched test files, commit `review: what a person accepted stays accepted`.

### Task 6: docs and the long tests

**Files:** `docs/daily-use.md` ("The merge line"), `docs/guides/ai-review.md`, `docs/workflow.md`, `docs/security.md`, `docs/decisions.md`, `CHANGELOG.md`, `docs/superpowers/handoff.md` and the master plan, `acceptance/stress-test.md` rows W43, W58, W61, `acceptance/merge-line.md`; one long pipeline test for each part.

- [ ] Say plainly what was given up: up to 40 lines that only the AI reviewer has read. State that it has not been seen on real GitHub.
- [ ] Full suite, type check, lint, then the long pipeline tests. Commit.

# Approved tests in conflicts: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (tests first). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the conflict step cannot change existing tests outside a conflict; plus RT5 and RT7.

**Architecture:** a new pure-git module `src/line/keep-tests.ts` compares the builder's result with the marker merge and makes a commit that puts lines back. `zforge update resolve-check` calls it; the shell pushes that commit. RT5 reuses `zforge line wanted`. RT7 is skill text.

**Tech stack:** TypeScript, Node 22, vitest, generated bash (`src/ci/script.ts`).

**Spec:** `../specs/2026-12-31-approved-tests-in-conflicts-design.md`

## Global constraints

- Everything read from the branch is untrusted: `--literal-pathspecs`, `-z`, names shown only through `fenced`/`fileList`.
- Rendered workflow stays under the limit in `test/workflow.test.ts`; do not raise it. Render hashes there are re-pinned last.
- In `script.ts` a backtick inside a double-quoted shell text needs three backslashes.
- With `mergeLine.enabled: false` the rendered script does not change.
- Texts for people: short, simple, result first. Match the comment density of the file; comments say why.

## Review focus

- A file without a final line break, with CRLF, or whose name has a space or a non-ASCII letter: put back byte for byte.
- A test file whose mode the builder changed, or a binary one: put back whole.
- A conflict at the first or last line of a file, two blocks, a block next to a changed line.
- Test starts that repeat (`@Test` in Java): counted, not looked up by text only.
- A person pushes between the check and zforge's push: their commit is never overwritten.

### Task 1: `keepTests`

**Files:** create `src/line/keep-tests.ts`, `test/line-keep-tests.test.ts` (own temporary repositories, as `test/branch-update.test.ts` does; share its helpers if that is easy).

**Interfaces, produces:**

```ts
export interface KeptTests { commit: string | null; files: string[]; lost: { file: string; test: string }[] }
/** `files`: the conflicting files. `result` has passed resolveProblem. */
export function keepTests(git: RunGit, o: { marker: string; tip: string; base: string; result: string; files: readonly string[]; changeId: string }): Promise<KeptTests>
```

- Candidates: `git diff --name-only -z --no-renames marker result`, not under `zforge-evidence/`, `isTestPath`.
- Hunks: `git diff -U0` as `hunks` in `src/line/repair.ts` (export and extend it if that avoids a copy; behaviour there must not change).
- Not a conflicting file: unless the diff is text, keeps the mode and only adds lines, the marker's blob and mode go back.
- Conflicting file: block = from a line starting `<<<<<<< <tip>` to one starting `>>>>>>> <base>` in the marker's file. A hunk that removes lines, all of them outside every block, is undone. Everything else stays. Not UTF-8 or binary: left alone.
- `lost`, on the text after the lines went back, for each conflicting test file: count each trimmed line matching `TEST_START` in the merge base `o`, tip `t`, base `b`, result `r`. `dt=t-o`, `db=b-o`; `need = o+max(dt,db)` if both > 0, `o+min(dt,db)` if both < 0, else `max(0,o+dt+db)`. `missing = Σ max(0,need-r)`, `renamed = Σ min(-dt,-db)` over lines both removed. Lost when `missing > 2*renamed` or `Σr < Σneed - renamed`; it lists the missing lines.
- `commit`: when a file went back, a commit on `result` (one parent) with the subject `zforge: keep the tests of zforge/<id>` and one sentence why; no `Zforge-` trailer. Built with a temporary index, never a checkout. `null` when nothing went back or something is lost.

- [ ] Tests first: the trial's case (a changed title and two changed expectations in a file without a conflict; the solved `docs/api.md` stays); only added lines stay; a changed line outside a block in a conflicting test file goes back while the block and an added line stay; each line of "Review focus"; a lost new test of the tip and of the base; a base test removed by one side is not lost; a title renamed by both sides is not lost, but is when a further test goes; product code and evidence are never touched; no change gives `{ commit: null, files: [], lost: [] }`.
- [ ] Run them, see them fail, build, see them pass, commit.

### Task 2: the check, the push and the words

**Files:** `src/cli/update.ts`, `src/ci/script.ts` (`resolve_check`, `resolve_turn`), `src/local/prompt.ts` (`RESOLVE_NOTE`), `src/git/branch-update.ts` (`mergedNote`), `core/skills/zforge-build/SKILL.md` (Resolve mode), `test/helpers/workflow-exec-pipeline.ts`, tests beside the present ones (`test/numbers-update.test.ts` or `test/cli-support.test.ts` for `resolve-check`, `test/workflow-exec-pipeline-line-*.test.ts`).

- `resolve-check` prints `kept <sha>` instead of `ok` when lines went back, and writes their names as a JSON list to `--kept-out <file>`. A lost test is a problem as those of `resolveProblem`: `a test is gone from <file>: <test line, at most 100 characters>`. A rejection of `keepTests` is handled as every other failure there.
- `resolve_check` on `kept <sha>`: pushes it with `--force-with-lease=refs/heads/zforge/$ID:$result`, then brings the workspace to it as the `back` path does. A refused push: `RESOLVE_FAILED=1` and one comment (marker `zforge:resolve-kept`): the agent changed existing tests while it solved the conflicts, and zforge could not put them back; look at them on the branch, then comment `/zforge`.
- `update done --kept <file>` adds to its comment: "While it solved the conflicts, zforge's agent had also changed existing tests. zforge put them back:", the files fenced, "If one of them fails now, the next check decides by the approved spec whether the code or the test has to change." Also with `--renamed`.
- `RESOLVE_NOTE` and step 2 of Resolve mode: existing tests outside a conflict stay as they are, zforge puts back what is changed there; in a conflict inside a test keep every test of both sides. Step 4: push also when such a test fails now, and name it in `say.md`.
- `mergedNote(ids, true)` ends with rule 5 of the spec, only at a turn.
- Pipeline stand-in: `AGENT_RESOLVE=tests` changes an expected value in a test file without a conflict that this change had added.

- [ ] Tests first. Pipeline: (a) the trial's case lands with the test as approved, the comment names the file, and the merge comment lists no repair; (b) a person's push that wins the race stays, and the comment is there; (c) a lost test puts the branch back and asks a person. CLI: `kept`, `ok`, lost.
- [ ] Build, run the changed test files, commit.

### Task 3: RT5 and RT7

**Files:** `src/ci/script.ts` (`review_gate`, the `pr_edit` call), `src/github/gate.ts`, `src/cli/pr-state.ts`, `core/skills/zforge-checkpoint/SKILL.md`, and the advisor lines in `zforge-intake`, `zforge-plan`, `zforge-build`, `zforge-verify`; tests beside the present ones and `test/skills-lint.test.ts`.

- A shell function `in_line`: true when `TURN_ON` is set, or at stage `done` when `line_wanted` prints `queue ...` or `turn ...`; asked once per stage tip, not in a loop. It passes `--in-turn` at both places. A run of `/zforge merge` too.
- Text of the comment: "It is in the merge line, and zforge goes on by itself." In both texts "a newer zforge comment" becomes "a zforge comment below" where it says that the change was not merged.
- `zforge-checkpoint`: step 1 "Call it once for each checkpoint."; step 3 names "a reply without a conclusion (it asks for more, or announces another call)" as no answer. The others say "call it once" and point there.

- [ ] Tests first: a change held for an answer that then lands by itself (`test/workflow-exec-pipeline-proof.test.ts`) never gets "Your turn: review and merge"; a finished change without a request still does; an unreadable request too.
- [ ] Build, run, commit.

### Task 4: docs and the whole suite

- [ ] `CHANGELOG.md` ("Unreleased" section), `docs/daily-use.md`, `docs/workflow.md`, `docs/cli.md`, `docs/troubleshooting.md`, `docs/handoff.md`, `docs/status.md`, the master plan, `acceptance/release-2.3.0-trial.md` (State column: repaired, only tests show it) and new rows in `acceptance/merge-line.md`.
- [ ] Render hashes, typecheck, bundle, `check:third-party`, the main suite and the pipeline tests.

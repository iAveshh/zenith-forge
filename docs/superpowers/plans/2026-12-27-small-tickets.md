# Small Tickets Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person sends a small ticket down a shorter road with the label `zforge:small`: no plan and no agent in "verify" when the tests pass; and the thinking effort of builder and reviewer can be set.

**Architecture:** The rules are pure functions in the new `src/road/road.ts`. `zforge facts` (and `localStage`) read label events, approvals and the measured change, and put the result into the facts as `road`; `nextStage` decides from it. The shell hands the road to the other trusted commands in `ZFORGE_ROAD`. Two trusted commit lines keep what must last: `Zforge-Road: short` and `Zforge-Road: full`. The verify stage gets a branch without an agent.

**Tech Stack:** TypeScript (ESM, Node 22), zod, vitest, bash inside `src/ci/script.ts`.

**Spec:** `docs/superpowers/specs/2026-12-27-small-tickets-design.md`. Read it first; it wins over this plan. Its "Second step" is not part of this plan.

## Global Constraints

- The agent is untrusted. No file on the branch, evidence included, and no text of the agent decides the road.
- Every read that fails means "not small".
- With `smallTickets.enabled: false`, or without the label, nothing changes for a change: same stages, same comments, same records.
- Zforge texts are short, simple English. Comments on GitHub use `src/github/layout.ts` like the ones beside them.
- The rendered workflow stays under the limit the tests check (460,000 bytes). Do not raise it. Put logic in the CLI, not in the shell.
- Hashes in `test/workflow.test.ts` are pinned again only after reading the diff of the render.
- No new dependency. Comments in code say the reason, not the history. Change nothing else that you pass by.
- Tests: single files only, `npx vitest run <file>`. Tests first. Files that need a user who is not root run as that user.

## Review Focus

- The label is taken off and put on again after the spec approval: the short road does not count until the spec is approved again.
- A label `zforge:plan-approved` that is already on when the change turns out too large: it does not count.
- A repair or a merge of main makes a verified small change too large: it stops before a deploy and before a merge.
- The AI review is overridden or switched off on the short road: nothing is merged or deployed without a review.
- An agent pushes a commit with `Zforge-Road: full` or `Zforge-Road: short`: the run is rewound, as for the other trusted lines.
- A short-road change whose tests fail: the verify agent runs once, in the same pass, and no "repeated without progress" follows.

---

### Task 1: Settings, and the thinking effort

**Files:** Modify `src/config/schema.ts`, `src/settings/catalog.ts`, `src/harness/adapter types and claude-code.ts`, `src/ci/script.ts` (the agent's command line, beside `MODEL_ARGS`), `src/cli/harness-args.ts`, `src/cli/agent-model.ts`, `src/local/run.ts`, `src/member/github-setup.ts` (the label), `docs/settings.md`. Test: `test/config.test.ts`, `test/settings.test.ts`, `test/harness-claude.test.ts`, `test/model.test.ts`, `test/local-run.test.ts`, `test/workflow.test.ts`.

**Produces:**

```ts
// config
smallTickets: { enabled: boolean /* true */; maxLines: number /* 25, 1..500 */; maxFiles: number /* 3, 1..50 */; notCounted: string[]; never: string[] }
effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
aiReview.effort?: same
// src/road/defaults: exported from schema.ts
SMALL_NOT_COUNTED: test folders and files (**/test/**, **/tests/**, **/__tests__/**, **/*.test.*, **/*.spec.*, **/test_*.py, **/*_test.py, **/*_test.go, src/test/**), docs/**, **/*.md
SMALL_NEVER: **/migrations/**, **/migration/**, **/*.sql, package.json, lock files of npm, pnpm, yarn, bun, pip, poetry, uv, go, cargo, bundler, composer, gradle and maven files, requirements*.txt, pyproject.toml, **/Dockerfile*, **/docker-compose*, .github/**
// HeadlessOpts
effort?: Effort   // claude-code adds ['--effort', value]; copilot ignores it
```

- [x] Tests: defaults; bounds refused with a message; an empty list is allowed; `effort` absent leaves every command line byte for byte as it was; `effort: high` adds `--effort high` to build, verify, plan, spec, fix and deploy runs, `aiReview.effort` to the reviewer and the second look only; the setting is read at run time from the default branch, so a change needs no new install; local runs the same; `check` warns for Copilot with an effort set and for a model known not to take it (`claude-haiku-4-5`).
- [x] `--effort` is in the help of the pinned version: `npm pack @anthropic-ai/claude-code@2.1.354` and look into the package; write what was seen into the comment beside `CLAUDE_CODE_VERSION`'s other checked facts.
- [x] `zforge setup` creates the label `zforge:small`, text "Small ticket: no separate plan, no own check".
- [x] Commit.

### Task 2: The rules of the road

**Files:** Create `src/road/road.ts`, `test/road.test.ts`. Modify `src/gates/gates.ts`, `src/gates/facts.ts`, `src/cli/facts.ts`, `src/cli/stage.ts` (`parseFacts`), `src/evidence/verify.ts`, `src/checkpoints/checkpoints.ts`, `src/checkpoints/confirm.ts`, `src/cli/{evidence,checkpoint,checkpoints-shared,deploy,hook}.ts`. Test: `test/gates.test.ts`, `test/verify.test.ts`, `test/checkpoints.test.ts`, `test/cli-facts-cost.test.ts`, `test/cli.test.ts`.

**Produces:**

```ts
export const SMALL_LABEL = 'zforge:small';
export type Road = 'normal' | 'short' | 'over' | 'full';
export type RoadWhy = 'disabled' | 'ai-review-off' | 'high-risk' | 'no-spec-gate' | 'no-label' | 'not-allowed' | 'late' | 'plan-exists' | 'size' | 'never-path' | 'unreadable';
export interface RoadFacts {
  road: Road; why?: RoadWhy;
  /** Who added the label that counts. */ by?: string;
  /** The label is on, though it does not count. */ asked?: boolean;
  lines?: number; files?: number; maxLines: number; maxFiles: number; path?: string;
  /** road 'over': an approval of the plan later than the record of this stop. */ accepted?: boolean;
}
/** `git diff --raw --numstat -z --no-renames --no-ext-diff --no-textconv <merge base> <tip>`; null: could not be read. */
export function measureChange(diff: string | null, config: ZforgeConfig['smallTickets'], changeId: string): { lines: number; files: number; never?: string } | null;
export function decideRoad(o: { ... }): RoadFacts;   // pure
/** From the environment, for the trusted commands: anything but short or full is normal. */
export function roadFromEnv(env?: NodeJS.ProcessEnv): 'normal' | 'short' | 'full';
```

New flags of `zforge facts`, all trusted, from the workflow: `--road-line short|full` (repeatable), `--road-stop <ISO time>` (the record of the stop for the present code), `--road-diff <file>`, `--issue <n>`.

Decision, in this order:

1. The line `full` is on the branch: `full`, for good.
2. The label counts when, on the pull request or on the ticket, its last event is an add by a person with write access (with `approvals.reviewersOnly`: a reviewer; the same check as for approvals), and it is older than a spec approval that counts now. While no spec approval counts yet, it counts provisionally: the stage is then `await-spec-approval` anyway.
3. The road is open when the setting is on, the label counts, the tier is not high, the AI review is on and the tier's gates have `spec`.
4. Without the line `short`: open and no `plan.md` gives `short`, everything else `normal` with `why` (`plan-exists` when only the plan is in the way).
5. With the line `short` (the change was built on this road): open and within the size gives `short`, everything else `over`. `accepted` is true when a plan approval that counts is strictly later than `--road-stop`; without that time it is false.

Size: added plus removed lines and the number of files, without files that match `notCounted` and without zforge's evidence files with a record name directly in the change's folder (the list of `RECORD_NAMES`; share it, do not copy it). Too large by itself: a binary file, a symlink, a submodule, any other file in `zforge-evidence/`. A path of `never` wins over `notCounted`.

`nextStage`:

- `short`: neither `draft-plan` nor `await-plan-approval`; `overridden` of the AI review does not count.
- `over`: after the spec gate always `await-plan-approval`.
- `full`: no `draft-plan` and no `await-plan-approval`; the rest as today.
- `normal` or absent: as today.

Evidence and checkpoints: `verifyEvidence(..., { road })`, `requiredCheckpointsBefore(stage, tier, road)`.

| Road | Files not asked for | Checkpoints |
|---|---|---|
| short | plan.md, review.md, security.md | `pre-design` only, at every stage |
| full | plan.md | without `post-plan` |

`meta.json` keeps its gates; a waived plan is no mismatch. A STOP about the code holds back finished code on every road, also when `pre-done` is not asked for (`blockingStops`). `ckpt confirm` stops a verify run on the short road only for a STOP, not for a missing `pre-done`.

- [x] Tests for each line above, with a table for `decideRoad` (every `why`), for the times (same second, no time, label older and newer), for both places of the label, for a bot, a stranger, a person who is no reviewer; for renames, binary files, a symlink, a mode change, names with spaces and with non-ASCII letters; `null` diff gives `unreadable`.
- [x] `nextStage` with every road and every stage after the spec gate; the present tests pass unchanged.
- [x] Commit.

### Task 3: The workflow

**Files:** Modify `src/ci/script.ts`, `src/ci/workflow.ts`, `src/cli/gate` and `src/github/gate.ts`, `src/github/command.ts`, `src/cli/checkpoint.ts`, `src/cli/pr-state.ts` or `pr-body.ts` where they name the stage. Create `test/workflow-exec-pipeline-road-1.test.ts`, `-road-2.test.ts`. Test also: `test/command.test.ts`, `test/gate-waits.test.ts`, `test/workflow.test.ts`.

- [x] `evidence_times` reads the lines and the stop record from this change's own commits (`own_log`, tip without the default branch): `Zforge-Road: short`, `Zforge-Road: full`, and the newest `Zforge-Road: stopped <CODE SIG>` whose signature is the tip's, with that commit's committer date. It writes the diff to a file under `RUNNER_TEMP`. `compute_facts` passes them on and then sets `ZFORGE_ROAD` (exported) from the facts. The prelude sets `ZFORGE_ROAD=normal` first, so a value from outside never counts.
- [x] `persist_evidence build` adds `Zforge-Road: short` when the road is short and the build counts as built. `Zforge-Road` joins both lists of lines that only zforge may write (here and in `src/local/run-steps.ts`).
- [x] Stage `verify` on the short road, function `short_verify`: `sync_to_pushed`, format, `tested_code`, a new trusted copy, `trusted_tests`, `zforge evidence verify` (without deploy.json). All good: persist as `verify`, `own_verified`, next pass; no agent, nothing in `cost.json`. A format commit here does not void the result, because no review was made before it. Tests red or evidence incomplete (for example a criterion without a line in `pr.md`): the verify agent runs in the same pass as today. A failed push ends the run with a comment.
- [x] Stage `await-plan-approval` with road `over`: when `accepted`, one trusted empty commit `zforge: road for <id>` with `Zforge-Road: full`, then the loop reads the branch again. Else, when there is no stop record for this code, one with `Zforge-Road: stopped <CODE SIG>`, then the comment `zforge gate --kind road-stop --code <sig>` (once per code). This comes before the merge of main (`branch_update`) and before any agent. In a run of the merge line the change counts as not finished.
- [x] The comment names what was measured and the limit, or the path, or that the label, the AI review or the risk changed, and the choices of the design. When a smaller change cannot help, it offers only the first choice.
- [x] The comment "spec ready" gets one line when the label is on: "Short road: no separate plan and no own check, chosen by <login>." or why it does not count. A label that comes too late, or on a high-risk change, gets one comment, once.
- [x] The label `zforge:small` on a pull request starts a run, as an approval label does.
- [x] `decide`: at `await-plan-approval` with road `over`, `/zforge fix` runs also when the change was never verified. At `await-spec-approval` with a built change and no plan, `/zforge revise` is refused with the way out of the design.
- [x] The AI review on the short road gets a note in its prompt: no `plan.md`, `review.md` and `security.md` on purpose; do the security list of the review skill; the limit and which changed files were not counted; and always the list of changes merged in (`update merged-note`), not only in a turn. The build, fix and verify runs get one sentence "Road: short." or "Road: full.".
- [x] Deploy job: road, size and risk are worked out again by the same functions. On the short road `predeploy` writes the record `pre-deploy` with `source: zforge`, naming the green tests and the green AI review, for people to read; no agent runs. This source never satisfies the checkpoint on another road, and an agent cannot record it. `deployStepScript` checks again as before.
- [x] Pipeline tests with the fake agent: green (no plan and no verify agent run, spec, build and review only; deployed); tests red, then repaired by the verify agent; too large after the build with an old plan label on, then accepted, then full checks; too large, then `/zforge fix`, then short again; too large after a merge of main; label from a stranger; label after the approval; label removed and added; removed after the build; high risk; AI review off; override label; a pushed `Zforge-Road` line; a change without the label (same runs as before); a turn of the merge line.
- [x] Commit.

### Task 4: Laptop runs

**Files:** Modify `src/local/trusted-facts.ts`, `src/local/run.ts`, `src/local/run-steps.ts`, `src/local/prompt.ts`, `src/ci/script.ts` (`local_stage`). Create `test/workflow-exec-pipeline-road-local.test.ts`. Test: `test/local-run.test.ts`, `test/local-trusted-facts.test.ts`.

- [x] `localStage` gives the same road as the workflow for the same branch (one shared function for the lines, the stop and the diff; a test runs both on one fixture).
- [x] CI, stage `verify`, short road: `short_verify` in place of "ready for a local run". Red tests or incomplete evidence: "ready for a local run", and the member's verify agent runs.
- [x] `zforge run` at stage `verify` on the short road waits until CI recorded this code; when `test-result.json` on the tip is red for exactly this code, it runs the verify agent. After a local `ai-fix` it waits the same way.
- [x] At the stop, `zforge run` says what the comment says and runs nothing.
- [x] Commit.

### Task 5: Skills, status page, documentation

**Files:** Modify `core/skills/zforge-{intake,build,verify,review,plan,checkpoint}/SKILL.md`, `src/status-app/{change,trailers,text}.ts`, `docs/workflow.md`, `docs/settings.md`, `docs/cli.md`, `docs/daily-use.md`, `docs/how-it-works.md`, `docs/guides/{local-runs,ai-review,updating}.md`, `docs/handoff.md`, the master plan, `acceptance/stress-test.md` (W74). Create `acceptance/small-tickets.md`. Test: `test/skills-lint.test.ts`, `test/skill-examples.test.ts`, `test/status-app/*`, `test/acceptance-runbook.test.ts`.

- [x] Intake: when the change will likely stay within the limits, one sentence in `say.md`: "This looks small. Add `zforge:small` before you approve to skip the plan and the builder's own check." Never when the label is on.
- [x] Build with "Road: short.": work from the spec's Design section, tests first; no `post-plan`; before the end write the final `pr.md` with a line for every criterion; each fix run writes it again when it changed what it says.
- [x] Verify with "Road: short.": the tests or the description failed; repair that; the rest of the skill as it is.
- [x] Review: what the note in the prompt means; the security list, taken over from the verify skill.
- [x] The status page shows "Short road" and the stop with its reason, and does not call a missing plan or review an error.
- [x] `docs/daily-use.md` gets a short part "Small tickets". It says that the trial on real tickets is still to come, and gives no saving as a fact.
- [x] `acceptance/small-tickets.md`: the rows for the trial on real GitHub (six tickets, two with a trap; the traps stay out of the repository), all "not run".
- [x] Commit.

### Task 6: Whole branch

- [ ] Independent review of the whole branch by a fresh agent, with the design and "Review Focus"; repairs; a second look at the repairs.
- [ ] `npm run typecheck`, the main suite, all `workflow-exec-pipeline-*` files, `npm run bundle`.
- [ ] Pull request; the owner is asked before the merge.

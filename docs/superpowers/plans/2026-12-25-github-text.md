# Clearer Text on GitHub Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Everything zforge writes for a person on GitHub follows the approved layout A.

**Architecture:** A small pure module `src/github/layout.ts` draws boxes, folds and stop texts; the TypeScript texts use it.
The workflow shell gets one function `stopped` that draws the same stop text. `pr-body` learns the stage and the code
signature, so the description can say what is needed and what was reviewed.

**Tech Stack:** TypeScript (ESM), vitest, bash rendered from `src/ci/script.ts`.

**Spec:** `docs/superpowers/specs/2026-12-25-github-text-design.md` and the samples in `docs/superpowers/specs/assets/github-text/`.

## Global Constraints

- Box, fold and wording rules: the spec's "The layout". Short sentences, no em dash, no arrow, no jargon without words beside it.
- Never change a `<!-- zforge:… -->` marker, a `Zforge-*` trailer, a label, a command word, or a first line that is a marker.
- A reader of visible text accepts the old and the new form. Each changed reader has a test with an old text copied verbatim.
- Escaping of untrusted text never gets weaker. Untrusted text in a table cell: one line, `|` escaped. In a fold: fences closed.
- Shell texts hold no unescaped backtick or `$`; run `bash -n` through the existing render tests.
- Rendered workflow under 460,000 bytes; do not raise the limit.
- An assertion on a changed text is updated to the new text; an assertion on behaviour is never removed or loosened.

## Review Focus

1. Agent text that contains `</details>`, an open code fence, `> [!IMPORTANT]` or a `|`: the layout holds and no box appears (Tasks 1, 2).
2. A push after `done`: the description must not say that the new code is tested (Task 2: the box names the commit).
3. An open pull request with comments of 2.x: no second copy of a posted-once comment, answers and dismissals still found (Tasks 3, 4).
4. A description longer than 65,536 characters: measured facts and all closing tags survive (Task 2).
5. A run that stops before a pull request exists: the text on the ticket is as clear as on the pull request (Task 5).

---

### Task 1: Layout helpers

**Files:** Create `src/github/layout.ts`, `test/layout.test.ts`; modify `src/cli/pr-body.ts` (`defang`), `test/pr-body.test.ts`.

**Interfaces (produces):**
- `box(kind: 'IMPORTANT' | 'WARNING', text: string): string`: `> [!KIND]` and every line of `text` behind `> ` (an empty line is `>`).
- `fold(summary: string, body: string): string`: `<details>\n<summary>…</summary>\n\n…\n\n</details>`; `body` trimmed, an open fence closed.
- `cell(s: string): string`: one line, `|` as `\|`, a backslash before it doubled so it cannot undo the escape.
- `stopText(o: { why: string; todo: string; more?: string }): string`: `**zforge stopped: <why>.**`, blank, WARNING box `**What to do:** <todo>`, blank, `more`.
- `closer` moves here from pr-body.ts and is exported.

- [ ] Tests first: the exact strings above, a fence left open in a fold, `a\|b` in a cell; `defang('> [!IMPORTANT]')` holds no `[!`.
- [ ] Implement, run `npx vitest run test/layout.test.ts test/pr-body.test.ts`, commit.

### Task 2: Pull request description

**Files:** Modify `src/cli/pr-body.ts`, `src/evidence/document.ts` (exports to read the criteria texts and the `AC<n>` lines), `src/evidence/spend.ts` and `src/net/report.ts` only if a wording needs it, `src/ci/script.ts` (`pr_text`, `open_pr`, the update at the end, one update before the first agent run, the deploy job after a good deploy), `src/local/run.ts` (`prText`); tests `test/pr-body.test.ts` and the exec tests that read a body.

**Interfaces:**
- Consumes Task 1.
- `buildPrText` gets `state?: { stage: string; failed: boolean; tip?: string }` and `code?: string`. `prBodyCmd` gets `--stage <s>`, `--failed`, `--code <sig>`; all optional, an unknown stage gives no box.
- `PR_SOURCES` gets `ai-review.json` and `deploy.json`.
- `stateBox(state, config, facts): string` in a new `src/cli/pr-state.ts`, with one text for each: `working`, `await-spec-approval`, `await-plan-approval`, `await-decision`, `await-ai-review-help`, `await-ci`, `await-review`, `await-deploy-approval`, `deploy`, `await-conflict-help`, `done`, and `failed`.

- [ ] Tests first: the whole body for a fixture like sample `pull-request.md`; each state; no `--stage`; AI rows absent without `--code` and "not reviewed yet" for another code; failed tests, deleted tests and a large change marked `⚠️`; old-form pr.md; a `Project template` section stays visible; Review Focus 1, 2 and 4.
- [ ] Implement; the not-ready body uses the same head and facts, and one sentence that the description follows when the change is built.
- [ ] Workflow: a failure to update stays a warning and never fails the run or the deploy.
- [ ] Run the pr-body, local-run and workflow render tests and the exec tests that read a body, commit.

### Task 3: Comments for approvals, commands, tickets and branches

**Files:** Modify `src/github/gate.ts`, `command.ts`, `relations.ts`, `ticket.ts`, `src/line/comments.ts`, `src/git/branch-update.ts`, `src/cli/update.ts`, `src/harness/usage-limit.ts`, `src/jira/report.ts` (wording below the first line only), `src/status-app/change.ts` (reader of the usage limit) and their tests.

- [ ] Tests first: spec ready equals sample `spec-ready.md` in form; the other gates in the same form; a comment written by the present version is still found by `deploy-approval`, `refuseOnce` and `limitIn` (old text verbatim in the test).
- [ ] Implement. Where a comment is recognised by visible text, new comments get a hidden marker and the old text is still accepted.
- [ ] Run the tests of these files, commit.

### Task 4: AI review texts

**Files:** Modify `src/review/post.ts`, `src/review/dismiss.ts` and their tests; the bench readers only if they read a changed text.

- [ ] Tests first: a decision equals sample `decision.md` in form; the summary starts with the box when a person must act; a thread and an issue comment with the old tags (`**HIGH**`, `**◆ DECISION NEEDED**`) are still matched to their finding.
- [ ] Implement, run `npx vitest run test/review*.test.ts`, commit.

### Task 4b: The zforge line at the top of every text

**Files:** `src/github/signature.ts`, every place that writes or reads a comment (`src/github/client.ts`, `src/review/post.ts`, `src/ci/script.ts`, `src/ci/voice-shell.ts`, `src/cli/*`, `src/status-app/*`, `src/line/step.ts`) and their tests.

- [ ] Tests first: `signed` puts the line after leading marker lines and before the visible text, once, and leaves a text alone that has it at the end; `unsigned` removes it from either place; each reader finds its text with the line at the top, at the end and absent.
- [ ] Implement, run the tests of the files touched, commit.

### Task 5: Stop messages of the workflow

**Files:** Modify `src/ci/script.ts`, `src/ci/net-shell.ts`, `src/ci/voice-shell.ts` (fragments must still match), `src/local/run.ts` (old marker), `src/status-app/change.ts` (`RUN_FAILED`), tests and the snapshot.

**Interfaces:** shell `stopped "<why>" "<what to do>" ["<more>"]` posts through `comment` the same text as `stopText`.

- [ ] Tests first: `stopped` in an exec test gives `stopText`'s bytes, on a pull request and on a ticket; the status reader knows old and new first lines.
- [ ] Move every `comment "Zforge stopped: …"`, "run failed", "deploy failed" and "iteration cap" to `stopped`; notes that ask for nothing become plain sentences. Each says what to do next. No fact of the old text is lost.
- [ ] Run the exec-scripts tests touched, commit.

### Task 6: Agent instructions, docs, acceptance

**Files:** Modify `core/skills/zforge-{intake,plan,build,verify,review,second-look}/SKILL.md` and `src/cli/agent-summary.ts`; docs that quote a changed text (`docs/workflow.md`, `cli.md`, `daily-use.md`, `get-started.md`, `status-app.md`); `CHANGELOG.md`, `docs/handoff.md`, `docs/status.md`, the master plan; create `acceptance/github-text.md`.

- [ ] Skills: a reader knows neither the code nor zforge; lead with the result; one idea a sentence; `**Not checked:**` and `**To undo:**` bullets in "Risk and rollback"; `AC<n>:` lines in the form the table reads. No required heading changes.
- [ ] Test that the skills' example lines are read by Task 2's parser; run the skill and docs tests, commit.

### Task 7: Review and full tests

- [ ] Independent review of the whole branch by an agent on Opus 5.6; repairs by the builder; second look at the repairs.
- [ ] As a non-root user: full suite with the pipeline tests, typecheck, build. Draw the real output of each kind of text and look at it in light and dark.

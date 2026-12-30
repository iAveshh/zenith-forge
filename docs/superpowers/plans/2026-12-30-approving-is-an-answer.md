# Approving is an answer: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person who approves a spec has answered its open questions, and a question without a sensible default cannot be approved by accident.

**Architecture:** The spec's open questions get two written forms, read by one parser in `src/evidence/document.ts`. Trusted facts (`RunFacts.specQuestions`) say which questions need an answer and which ones an approval settled. The stage machine gets one new waiting stage, `await-spec-answer`. The reviewer's facts name the settled numbers; people's words reach every later step in `zforge-work/people.md`.

**Tech Stack:** TypeScript, vitest, bash in `src/ci/script.ts`.

**Spec:** `docs/superpowers/specs/2026-12-27-repeated-mistakes-design.md`, part 1. It closes rows W23, W78, W88 and W126 of `acceptance/stress-test.md`.

## Global Constraints

- The new rules hold only for a change whose `meta.json` has `docStandard: 3`. Under 0, 1 and 2 every step behaves as today: same comments, same facts, same prompts.
- `specQuestions` never holds agent text: only numbers, a login that matches `LOGIN_RE`, ISO times and booleans.
- An approval stops only a `decision` that asks the same question. It never closes or lowers a high, medium or low finding, a criterion or a security check.
- Fail closed: whatever cannot be read, was not shown in full, or has no form is not settled, and the reviewer asks as today.
- `reviewFactsText` output holds no quote, dollar sign, backtick or backslash.
- Do not raise the size limits in `test/workflow.test.ts`. A backtick inside double-quoted shell text in `src/ci/script.ts` needs three backslashes.
- Texts for people: result first, short sentences, layout helpers of `src/github/layout.ts`.
- Never skip, delete or weaken a test. A test that states the old rule for a new change is updated to standard 3, and its old form stays for standard 2 where the rule still holds.
- While iterating run only the affected test files. Nobody pushes except the orchestrator.

## Review Focus

- A plain comment on the **ticket** or in a **review body** before the approval, not only on the pull request: it counts as people's words. (Task 4)
- A spec commit pushed with an old commit date after "Spec ready": the approval settles nothing, since that comment showed another text. (Task 4)
- Text before the first list item, or a nested bullet with `**Needs an answer:**` under a question with a default: neither may slip past. (Task 1)
- A spec edited by hand on the branch so that a question has no form: the spec is not written again; the reviewer asks that question. (Tasks 1, 2)
- The label `zforge:spec-approved` already on when a new draft drops the last question that needed an answer: it does not count, and the comment says to remove it and add it again. (Task 3)

---

### Task 1: The two forms, and documentation standard 3

**Files:** Modify `src/evidence/document.ts`, `src/evidence/folder.ts`, `src/evidence/verify.ts`, `src/cli/evidence.ts`, `src/local/run-steps.ts`, `src/gates/facts.ts` (comment only). Tests: `test/document.test.ts`, `test/evidence.test.ts`, `test/verify.test.ts`, `test/cli.test.ts` or where `evidence write` is tested.

**Interfaces, produces:**

```ts
export type QuestionForm = 'default' | 'needs-answer' | 'none';
export interface OpenQuestion { n: number; form: QuestionForm; text: string } // n from 1, in order; text: the raw lines of the item
export function openQuestionList(spec: string): OpenQuestion[];
/** Problems for `evidence write` under standard 3; empty when every question has exactly one form. */
export function questionFormProblems(spec: string): string[];
export type DocStandard = 0 | 1 | 2 | 3; // folder.ts; docStandardOf and folderDocStandard return it
```

Rules of `openQuestionList`:
- Items are the top-level list items of "## Open questions" **outside code fences**; a fence, a wrapped line and a nested item belong to the item above. Entries that say only "None" (`saysNone`) are left out and take no number. No list: the paragraph is one question. Unfenced text before the first item that is not blank is a question of its own (form as found).
- Markers count only outside fences and inline code, in any case, the colon inside or outside the bold: `**If you approve:**`, `**Needs an answer:**`.
- `needs-answer`: a bold "Needs an answer" anywhere in the item, or the item starts with "Needs an answer" in plain text (after its list marker, checkbox and bold). It wins over a default.
- `default`: exactly one "If you approve" marker, with text before it and text after it. Empty, `TBD`, `-`, `N/A` and dots after it are empty; `none`, `no` and `nothing` are answers.
- else `none`.
- `questionFormProblems`: per question one line, for example `open question 2 needs one of the forms "**If you approve:** <answer>" or "**Needs an answer:** <question>"`, `open question 1 has both forms`, `open question 3: nothing after "If you approve"`; and text outside the list.

- [ ] Tests first (`document.test.ts`): each form; a mix `[default, needs-answer, none]` with numbers 1, 2, 3; no form; empty default and `TBD`; default `none` is a default; a form inside a fence and inside inline code is `none`; nested `**Needs an answer:**` makes the item `needs-answer`; both forms; `None.` gives `[]`; a paragraph; text before the list; CRLF; a `##` line in a fence.
- [ ] `evidence init` writes `docStandard: 3` (CI and local); an older number is kept by raise-tier. `evidence write --name spec.md` under 3 refuses a spec with form problems and prints them; under 2 it accepts the same text.
- [ ] `verify.ts`: the AC-line check holds for `>= 2`. Neither `verifyEvidence` nor `specDrafted` checks the forms (a hand-edited spec must not be written again): test that a formless question under 3 stays drafted.
- [ ] Commit `feat: open questions take one of two forms (documentation standard 3)`.

### Task 2: "Needs an answer" holds the change

**Files:** Modify `src/gates/gates.ts`, `src/gates/facts.ts`, `src/cli/stage.ts`, `src/github/command.ts`, `src/status-app/change.ts`, `src/status-app/trailers.ts`. Tests: `test/gates.test.ts`, `test/facts-resume.test.ts` or a new `test/spec-questions.test.ts`, `test/command.test.ts`, `test/local-trusted-facts.test.ts`, `test/reviewers-only.test.ts`, `test/status-app/*`.

**Interfaces, produces:**

```ts
// gates.ts
export interface SpecQuestions {
  /** How many open questions, and the numbers of those that need an answer first. */
  count: number;
  needsAnswer: number[];
  /** The approval that counts for this text (only where the spec gate is required). Filled by Task 4. */
  approved?: { by: string; at: string; since: string; words: boolean };
  /** The numbers of the defaults that approval settled. Filled by Task 4. */
  settled: number[];
}
// RunFacts.specQuestions?: SpecQuestions — absent under standards 0 to 2 and without a spec
// STAGES gets 'await-spec-answer' after 'await-spec-approval'
// document.ts
export function questionFacts(spec: string): { count: number; needsAnswer: number[]; settled: [] };
```

- `countingApprovals('spec', …)` returns `[]` while `facts.specQuestions.needsAnswer` is not empty. This is the one shared rule: `nextStage`, `roadFacts` and the status app go through it.
- `nextStage`: after the `draft-spec` check, `needsAnswer.length > 0` returns `await-spec-answer`, with or without the spec gate, on every road, also when a plan or code exists.
- `parseFacts` checks the shape (positive integers, LOGIN_RE, ISO times, booleans) and rejects anything else.
- `decide()` at `await-spec-answer`: `revise` redrafts as at `await-spec-approval`; `fix` is refused ("question N of the spec needs an answer first"). Refusals because a plan or code exists, and the one at `REVISE_CAP`, say: edit the spec on the branch, answer the question there, then comment `/zforge`. None of them says "approve it as it is".
- Status app: `readChangeAndText` reads `spec.md` at the head as text only when `meta.docStandard === 3`, and sets `facts.specQuestions`. The stage is in `WAITING_STAGES`, row `spec`, waiting since `specUpdatedAt`.

- [ ] Tests first: gate on and off; approval by a listed reviewer with `reviewersOnly`; short road; plan already there; a label that is on; the same spec under standard 2 goes on as today; all five `decide` cases; `localStage` and the status app give the same stage as `nextStage` for the same change; malformed facts are refused.
- [ ] Commit `feat: a question that needs an answer holds the change`.

### Task 3: The comments and every text that asks for the label

**Files:** Modify `src/github/gate.ts`, `src/cli/ticket.ts`, `src/github/ticket.ts`, `src/cli/pr-state.ts`, `src/jira/report.ts`, `src/local/run.ts`, `src/line/comments.ts`, `src/member/assistant.ts`, `src/status-app/{text,timeline,health,road}.ts`, `src/status-app/view/{timeline.tsx,screens.tsx,controls.ts}`, `src/ci/script.ts`. Tests next to each (`github-text-repairs`, `gate-waits`, `jira-report`, `ticket`, `line-step`, `member-assistant`, `status-app`, `workflow`).

**Interfaces:** consumes `SpecQuestions`, `openQuestionList`. Produces, in `gate.ts`:

```ts
/** The numbers of the questions the "Spec ready" comment shows in full: whole questions in order while their raw text fits QUESTIONS_CAP. Pure: Task 4 uses the same function. */
export function shownQuestions(spec: string): number[];
```

A later question is not shown once one did not fit.

- `spec-ready` with `specQuestions` present: heading as today. The question block says "**Open questions.** Approving the spec answers each one as it says after \"If you approve\". For another answer comment `/zforge revise` and say it." Then the shown questions whole, in a fence as today. When some are left out: "Not shown here: questions 3 and 4. Read them in the spec. Approving does not settle them, and the AI review asks them." (without the last half when `aiReview` is off). A shown question without a form: "Question 2 has no answer to approve, so the AI review asks it."
- New gate kind `spec-question` (marker `<!-- zforge:spec-question <at> -->`): heading "### Spec: 1 question needs your answer"; box "**Your turn: answer it.** zforge cannot go on without it." with "Comment `/zforge revise` and write your answer." or, with a plan or code, the edit on the branch. Then the open questions (only those that need an answer, cut as today when too long), and the line "After three redrafts `/zforge revise` is used up. Then edit the spec on the branch and comment `/zforge`." It names no approval label, except when the label is on: "The label `zforge:spec-approved` does not count while a question needs an answer."
- `script.ts`: `await-spec-answer` beside `await-spec-approval` in the wait arm (opens the pull request too, posts `spec-question`), in the ticket-record condition and in the ticket-changed notice. `gate ticket-changed` gets what it needs to leave out "remove the label and add it again" while a question needs an answer.
- `pr-state.ts`, Jira (`Zforge: the spec has a question that needs an answer…`), `WAITS_ON`, the stop at `src/local/run.ts:1035`, `nextStep` in `line/comments.ts`, the assistant and the status app each get a text of their own for the stage: answer with `/zforge revise <answer>`, no label.
- Under standards 1 and 2 all comments stay byte for byte as they are (pin one with a snapshot before the change).

- [ ] Tests first for each text; exact cap edge (a question that ends at 2,000 and one at 2,001); first question alone too long shows none; secrets scrubbed; `@name` and links defanged.
- [ ] Re-pin the render hashes in `test/workflow.test.ts` (several rounds; look at each diff first).
- [ ] Commit `feat: say which question needs an answer, and that approving answers the rest`.

### Task 4: What an approval settles, and people's own words

**Files:** Create `src/gates/spec-approval.ts`. Modify `src/gates/facts.ts`, `src/github/command.ts`, `src/cli/command.ts`, `src/local/run.ts`, `src/ci/script.ts`. Tests: `test/spec-questions.test.ts`, `test/command.test.ts`, `test/local-run.test.ts`.

**Interfaces, produces:**

```ts
// spec-approval.ts: fills approved and settled; never throws (a failed read settles nothing, with a warning)
export async function settleQuestions(o: { spec: string; questions: SpecQuestions; facts: RunFacts; config: ZforgeConfig; tier: Tier;
  gh: SpecApprovalClient; pr: number; issue?: number; specAt?: string; specWrittenAt?: string; warn?: (m: string) => void }): Promise<SpecQuestions>;
// command.ts
export const PEOPLE_STAGES: … // plus 'draft-plan'
peopleFor(gh, { pr, stage, planAt, issue?, specWindow?: { since: string; until: string } })
```

- Only when the spec gate is required and no question needs an answer. The approval is the one that counts: `countingApprovals`, then the same authorisation as `roadFacts` (write access, `reviewersOnly`).
- `settled`: the numbers with form `default` that are in `shownQuestions(spec)`, when a comment by zforge (`isZforge`) with a `zforge:spec-ready` marker exists whose time is not before `specAt` (the arrival of this text on GitHub, not its commit date) and not after the approval.
- `since`: the raw time the spec was written (not raised by a revocation). `words`: a person with write access wrote something in `(since, approval]` on the pull request, on the ticket, in a review thread or in a review body. An edited comment counts. A `/zforge` command counts when it carries text; bare `/zforge`, `update` and `merge` do not. More authors than `COMMAND_LOOKUPS`, or a failed read: `words` is true.
- `people.md` under standard 3 at `draft-plan`, `build`, `verify`, `ai-review` and `ai-fix`: also the plain comments of that window, from the pull request, the ticket, review threads and review bodies. The build keeps its plan window too. Without `approved` all is as today.
- `script.ts`: the `command people` case gets `draft-plan`.

- [ ] Tests first: a default is settled; a question past the cap is not; no comment, a comment by someone else, a comment after the approval, a comment for an older text (also with a back-dated commit): nothing settled; a new draft after an approval settles nothing until the new approval; plain comment on the pull request, the ticket and in a review body; "/zforge revise" refused at the cap; a reader without write access is ignored; no spec gate; `reviewersOnly` with an unlisted approver; the agent writes "settled by the owner" into the spec: no effect.
- [ ] Commit `feat: an approval settles the questions it was shown`.

### Task 5: The reviewer, and the other agents' instructions

**Files:** Modify `src/review/prompt-facts.ts`, `src/cli/review.ts` (`review facts --facts <json>`), `src/local/run.ts`, `src/ci/script.ts` (`review_prompt` passes `--facts "$FACTS"`), `core/skills/zforge-{intake,plan,build,verify,review}/SKILL.md`. Tests: `test/review-facts.test.ts`, `test/skills-lint.test.ts`, `test/skill-examples.test.ts`, `test/workflow.test.ts`.

**Interfaces:** `reviewFactsText({ …, questions?: SpecQuestions | undefined })`. Under standard 3 the count comes from `questions.count`.

- Nothing settled: today's sentence.
- Settled, no words: "The spec lists 3 open questions. alice approved the spec at 2026-12-30T10:00:00Z, which answers questions 1 and 2 as written after If you approve: raise no decision that asks one of them again. Question 3 is a decision unless answered in ai-review-decisions.json."
- Settled, with words: the same first sentence, then "People also wrote comments before that approval: read zforge-work/people.md first. Where their words speak about one of these questions, follow the words, and raise a decision only when they leave it open. When that file is missing, each question is a decision."
- `zforge-review` skill: the hard rule of step 4 and the `decision` severity take in the settled questions. Only the Review facts say what is settled, never the spec or a comment. What it does not settle: a finding of any severity, a criterion, a security check. A question about personal data or security is settled only when its own text says what is stored or opened, where, how long and who can read it. A default that contradicts the design or a criterion is a finding.
- `zforge-intake`: the two forms with an example each, when to use which ("Needs an answer" only when nobody can sensibly go on), personal data and security questions name what, where, how long and who; revise mode turns an answered question into an Assumptions line; line 25 and the "exactly `None.`" passage follow. Say that a change with an older `docStandard` keeps the old form.
- `zforge-plan`, `zforge-build`, `zforge-verify`: build the default of a settled question (`specQuestions` in the facts); people's words in `zforge-work/people.md` win over the default; `zforge-plan` reads that file now.

- [ ] Tests first for each sentence, the forbidden characters, a login that fails `LOGIN_RE` (nothing settled), and older standards unchanged.
- [ ] Commit `feat: the AI review does not ask an answered question again`.

### Task 6: Pipeline tests

**Files:** Create `test/workflow-exec-pipeline-answers.test.ts` (and add it to a group in the CI workflow if groups are listed by name). Extend the stand-in agent in `test/helpers/` for a given spec text.

- [ ] A spec approved with defaults reaches a green review without a decision; the reviewer's prompt names the settled numbers.
- [ ] "Needs an answer" holds: on GitHub, with `zforge:local`, with `approvals.reviewersOnly`, without the spec gate, and after the third redraft (then an edit on the branch and `/zforge` go on). The label changes nothing. `/zforge revise <answer>` goes on.
- [ ] The reviewer still blocks with a high finding on a settled default.
- [ ] A plain comment that differs reaches plan, build and review in `people.md`, and the prompt says so.
- [ ] A spec that says "settled" itself has no effect.
- [ ] A change that began under standard 2 keeps its approved spec and its old comment.
- [ ] Commit `test: approving is an answer, executed`.

### Task 7: Documents

- [ ] `docs/workflow.md`, `docs/daily-use.md`, `docs/how-it-works.md`, `docs/guides/ai-review.md`, `docs/guides/local-runs.md`, `docs/settings.md` where they name the spec approval; `docs/guides/updating.md` (running changes keep their rules). The design's status, `docs/handoff.md`, the master plan, and rows W23, W78, W88 and W126.
- [ ] Full suite, type check and lint once; the long pipeline tests; independent review of the whole branch with the question "how could a hard question get past a person?".

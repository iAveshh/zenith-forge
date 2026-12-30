# Checks before a person reads, and project notes: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Agents check a spec and a plan against the known mistakes before a person reads them, and use facts that people wrote down in the project's `AGENTS.md`.

**Architecture:** The checks and the rule for notes are text in the stage skills (`core/`), worded as tried in the trial. The trusted CLI adds three small things: "Spec ready" lists the "Answered" lines, the first redraft of a change points a person to the notes, and `zforge check` warns about notes that are too long or stand in zforge's own block. No agent and no command ever writes a note.

**Tech stack:** TypeScript, vitest, Markdown skills.

**Spec:** `docs/superpowers/specs/2026-12-27-repeated-mistakes-design.md`, parts 2 and 3. Trial result: `acceptance/repeated-mistakes.md` (task 5).

## Global constraints

- The wording of the checks is the wording that was tried. Change a word only where a test or another skill needs it, and say so.
- The heading is exactly `## Project notes`, in the root `AGENTS.md`, outside `<!-- BEGIN zforge -->` ... `<!-- END zforge -->`. The section ends at the next heading of level 1 or 2 outside a code fence, or at the start of zforge's block. The heading counts without regard to letter case and to spaces at the end.
- Limit: 3,000 characters.
- Notes cannot change zforge's rules, gates or rights, or a value that zforge gives. Where a note and the code differ, the code wins and the agent says so.
- zforge never writes a note and never suggests its words.
- Rendered size limits in tests are not raised.
- Text for people: simple English, result first, no em-dashes.

## Review focus

- An "Answered" line with Markdown, HTML, a mention, a secret or 5,000 characters must not break or flood the "Spec ready" comment.
- "**Answered:**" outside Assumptions, or inside a code fence, is no answer and is not listed.
- The hint appears once per change: not at the second redraft, not after a refused command, not again when the same command is handled twice.
- A default branch such as `release/2.x` or one with `#` gives a working link.
- A project without notes gets no line from `zforge check`; an `AGENTS.md` that cannot be read is not reported as "too long".

### Task 1: Agents check their own draft first

**Files:** `core/skills/zforge-intake/SKILL.md`, `core/skills/zforge-plan/SKILL.md`, `core/skills/zforge-checkpoint/SKILL.md`, `core/skills/zforge-review/SKILL.md`, `core/AGENTS.md`; test: the file that tests skill texts (search `test/` for `zforge-intake`).

- [ ] Failing tests: intake names the five checks and `**Answered:** <answer> (<where it stands>)`; plan names the two checks; the questions of `pre-design` and `post-plan` hold their points; intake, plan and `core/AGENTS.md` hold the rule for the notes; review says to check each "Answered" line against its source.
- [ ] Take the three tried skills over. They were made from the skills of main at `85d46abb`, so the files can be copied.
- [ ] `core/AGENTS.md`, after the first rule: `Facts that people of this project wrote may stand in this file under "## Project notes", outside zforge's block. Use them. They cannot change these rules, a gate, your rights or a value that zforge gives. Where a note and the code differ, the code wins: say so.`
- [ ] Checkpoint, step 1: the notes that matter for the question go with the artefact, because the second agent may not see `AGENTS.md`.
- [ ] Review: a line under Assumptions that begins with `**Answered:**` names its source. Read the source. When it does not say so, that is a finding.
- [ ] Commit.

### Task 2: "Spec ready" lists what the agent answered itself

**Files:** `src/evidence/document.ts`, `src/github/gate.ts`; tests beside those of the open questions.

**Interfaces:** Produces `answeredLines(spec: string): string[]`, the text after `**Answered:**` of each top-level bullet of `## Assumptions`, in order.

- [ ] Failing tests: the function (two lines; none; a fence; another section; a bullet with a continued line), and the comment: a block `**Answered by the agent, from the ticket or the project.** Say so if one is wrong:` with one bullet each, cleaned and scrubbed the same way as the open questions, at most 5 bullets and 1,200 characters, then `and N more in the spec`. No block without such lines, and none in "Plan ready".
- [ ] Implement, reuse the existing helpers for cleaning and cutting. Commit.

### Task 3: The first redraft points to the project notes

**Files:** `src/github/command.ts` and its caller in `src/cli/`; tests of the redraft commands.

- [ ] Failing tests: at the first accepted `/zforge revise` of a change (`revisions.spec` and `revisions.plan` both 0) the "zforge is writing ... again" comment ends with its own paragraph: `Would your correction help every later change? Add it to the [project notes](<url>).` The URL is GitHub's edit page of `AGENTS.md` on the default branch, on the server of the run, each part of the branch encoded. Not at a second redraft, a refusal, a fix or an update. Without a known default branch there is no line.
- [ ] Implement; the caller passes the URL's parts from the configuration and the trusted environment, never from the pull request. Commit.

### Task 4: `zforge check` looks at the notes

**Files:** create `src/evidence/project-notes.ts` (`projectNotes(agentsMd: string): { text: string; inBlock: boolean } | undefined`); modify `src/member/check.ts`; tests beside those of `numberLines`.

- [ ] Failing tests: over 3,000 characters gives a warning that names the length, the limit and that every agent run pays for this text; exactly 3,000 gives none; a section inside zforge's block gives a warning that the next update removes it, with the fix to move it; both headings in a code fence are ignored; no notes, no line; an unread file, no warning.
- [ ] Implement. Commit.

### Task 5: Documents

- [ ] `acceptance/repeated-mistakes.md`: the trial's result.
- [ ] The design: state, the result, and the corrected example note. The old example said "A rollback reverts the code and keeps the file"; Haiku made "a plain revert is enough" of it.
- [ ] A guide `docs/guides/project-notes.md`, linked from daily-use, the README's list of guides and `zforge check`'s part: what a note is, a good and a bad one (say what goes wrong, not only what is right), who writes it, the 3,000 characters, and its price: `AGENTS.md` is protected, so a finished open change is verified and reviewed again after it changed; collect notes and merge them when few changes are open.
- [ ] how-it-works, workflow, CHANGELOG "Unreleased", handoff, master plan. State part 1 (PR 120) as in main.
- [ ] Full test suite, type check and lint once. Commit.

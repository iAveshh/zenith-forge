# Changes that meet, step 3 (a word after a merge by hand) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** When a person merges a finished change by hand and main had moved since its tests, zforge writes one comment on it that names what it was not tested with and asks to run main's tests.

**Architecture:** A new module `src/line/by-hand.ts` decides from git and GitHub. `zforge line step` calls it for a closed pull request, after its usual work. The job `line` hands it four values of the event.

**Tech Stack:** TypeScript, git in a bare repository, bash, vitest.

**Spec:** `docs/superpowers/specs/2026-12-27-changes-that-meet-design.md`, part 4.

## Global Constraints

- No new right. Nothing changes with the merge line off.
- When anything cannot be read, nothing is written, the line's step does not fail, and the log says why.
- Event values reach the shell only as `env`, are checked by strict patterns, and are never put into a script.
- Short, simple English, no em dashes, no arrows. Names from the repository only in `fenced(...)` or as short commit ids.
- The size limit in `test/workflow.test.ts` is not raised.

## Review Focus

- A rebase merge of a branch that holds merges of main and empty commits: the parent of the first rebased commit is still found.
- zforge's own merge: no comment, with no rule for it. With the job token it starts no workflow; with another token main has not moved since the turn's test. A merging comment of zforge never silences a merge by a person.
- A change zforge never verified, or with a person's push after the verification: no comment.
- A pull request into another branch, a fork's branch, closed without a merge: no comment.
- A job that is run again: one comment only.

### Task 1: decide and say it

**Files:** Create `src/line/by-hand.ts`, `test/line-by-hand.test.ts`; modify `src/line/comments.ts`.

```ts
export interface Closed { pr: number; head: string; merge: string; merged: boolean; change: string }
/** The commits of main that the merged change was not tested with (oldest first); null: nothing to say. Rejects when it cannot tell. */
export async function untested(git: RunGit, o: { head: string; merge: string }): Promise<{ base: string; commits: string[] } | null>;
/** Posts the comment when there is something to say. Resolves to a line for the log. */
export async function byHand(d: { gh: ...; git: RunGit; ... }, o: { closed: Closed; defaultBranch: string }): Promise<string>;
```

- Main before the merge (`base`): with two parents of `merge` the first one. With one parent: compare `merge`, `merge~1`, ... with the non-merge commits of the head that main did not have, by author name, e-mail, author date and subject, in any order, each commit of the head once; a commit of the head without a partner (dropped as empty) is left over. Walk from `merge` while the commit has a partner; `base` is the parent of the last one that has; none has one: a squash, `merge^`.
- `commits`: first-parent commits of `merge-base(head, base)..base` whose files outside `zforge-evidence/` differ; none: null.
- Verified: the newest `Zforge-Verified-Code` of the change's own commits equals the code signature of `head` (use the function of `src/local/trusted-facts.ts`).
- Comment (marker `line-by-hand <merge>`): "**This change was merged without a test together with the newest main.**", what to do: run the tests of main now; then the commits it was not tested with (at most 20) and that `/zforge merge` would have tested them together. Use the default branch's name, not "main".

- [ ] Tests first, real repositories: moved and not moved main, each by merge commit, squash and rebase (rebase also with a merge of main in the branch, with a dropped commit and with two parallel lines); only evidence moved; not verified; a merging comment of zforge with main moved and not moved; not merged; unreadable commit.

### Task 2: the job hands it over

**Files:** `src/ci/workflow.ts` (`lineJob`: `CLOSED_PR`, `CLOSED_HEAD`, `CLOSED_MERGE`, `CLOSED_MERGED`, `CLOSED_BASE` from `github.event.pull_request`), `src/ci/script.ts` (`LINE_SCRIPT`), `src/cli/line.ts` (`--closed-pr`, `--closed-head`, `--closed-merge`, `--closed-merged`, `--closed-base`, which must be the default branch; the change id from the head branch, as `CHANGE` is given today or from the pull request), hashes, one pipeline test with a stand-in merge by a person.

### Task 3: docs

`docs/daily-use.md` ("The merge line"), `docs/workflow.md`, CHANGELOG, `docs/handoff.md`, master plan, the spec's status line, `acceptance/stress-test.md` W5, `acceptance/merge-line.md` (next free ML row).

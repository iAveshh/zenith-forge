# Changes that meet, step 2 (numbered files) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two changes that each bring a numbered file, such as a migration, get different numbers before either is deployed and land in the right order; a file that was already deployed is renamed only after a person's yes.

**Architecture:** Pure rules live in `src/numbers/names.ts` (which number, which new name, which text), git in `src/numbers/git.ts` (facts, renaming commit, deploy record), texts in `src/numbers/comments.ts`, commands in `src/cli/numbers.ts`. The same functions serve the merge of main (`update plan` and `localUpdate`), the check before a deploy, and the merge line (`turnScope`, `line step`). The shell only passes values, pushes what the CLI made, and reads one word back.

**Tech Stack:** TypeScript, zod, picomatch, git plumbing in a bare repository, bash, vitest.

**Spec:** `docs/superpowers/specs/2026-12-27-changes-that-meet-design.md`, part 1, "How zforge checks its own renaming", and what parts 2 and 3 say about numbered files and `/zforge update renumber`.

## Global Constraints

- Without `numberedFiles` nothing changes: no extra GitHub call, no extra comment, the same commits.
- zforge knows no migration tool. No rule names one.
- A read that fails never leads to a merge or a deploy. In `deploy-waiting` it leads to `ask=yes`, as today: the deploy step then decides.
- File names, tickets and commit messages are data. Names from the repository reach comments only in `fenced(...)`; an agent's prompt gets one only when it fits `^[A-Za-z0-9._-]{1,100}$`.
- Short, simple English in people's texts, no em dashes, no arrows. The default branch's name, not "main".
- The limit in `test/workflow.test.ts` (280,000 bytes) is not raised. Measured on 2026-12-30 with everything on: about 275,300 bytes with claude-code, so **about 4,700 bytes are free**. This plan may use 1,500. The prelude is a separate file and does not count: shell functions go there.
- After a change in `src/ci/script.ts`: re-pin the hashes in `test/workflow.test.ts` as earlier re-pins do, and say in the comment why.
- New CLI commands are registered in `src/cli/subcommands.ts` and `src/cli/main.ts`.
- `RunGit` has no stdin and no environment per call. A tree is written as `src/line/store.ts` does it: temp file, `hash-object -w --no-filters`, `read-tree`, `update-index`, `write-tree`, `commit-tree`. Paths are read with `-z`.
- Tests first, seen failing. Each task ends with `npx vitest run <its files>`, `npm run typecheck` and one commit whose message ends with the lines the orchestrator gives.

## Review Focus

- A change with two migrations where only the first was deployed: the second gets a new number, the first keeps its name (Task 1).
- `Users.sql` and `users.sql` on a file system that ignores case: a new name that meets another path only by case asks a person and overwrites nothing (Task 1).
- A repository with 300 open pull requests, among them forks and branches with other names: a few calls, no failure, forks ignored (Task 2).
- The builder solves a conflict on top of a renaming: zforge's own renaming commit, which now lies in the builder's push, is not taken for a forged one (Task 3).
- The deploy job is started again after it was killed between the record and the deploy: it deploys the same code, with the same verification (Task 4).

## Records and who may write them

All are trailers of zforge's commits. An agent can push to its branch, so each record says what a forged one can do.

| Trailer | On | Meaning |
|---|---|---|
| `Zforge-Deploy-Began: <parent sha>` | `zforge: deploy for <id>`, same tree as its parent | A deploy of the parent begins. No `Zforge-Verified-Code` line, so the newest verification and the CODE SIG stay as they are |
| `Zforge-Renumbered: {"from":"…","to":"…","by":123}` (one line per file) | `zforge: renumber for <id>` with `Zforge-Verified-Code: none` | zforge renamed a file. `by`: the comment `/zforge update renumber` that allowed it, only for a deployed file. `"to":null`: the deployed file is gone and the person accepted that |

- **During a run:** `persist_evidence` (CI) and `commitEvidence` (`src/local/run-steps.ts`) refuse both trailers in what an agent pushed, as they refuse `Zforge-Command-Handled`.
- **After the fact** (an agent's run was killed before that check): the same bot account pushed both, so a forged one cannot be told apart. So a deploy record is only ever used for caution: it can cause a question or push a number up, never allow anything. The commit it speaks of is read as its real parent. A renaming record of a deployed file allows something only when GitHub shows comment `by` as an unedited `/zforge update renumber` of a person with write access, and only in the oldest commit that carries this id.
- An older zforge wrote no deploy record. There each commit of the branch that changed `zforge-evidence/<id>/deploy.json` counts: its `commit` value when that is an ancestor, else the parent.

---

### Task 1: the setting and the pure rules

**Files:**
- Create: `src/numbers/names.ts`, `test/numbers-names.test.ts`
- Modify: `src/config/schema.ts` (beside `mergeLine`), `src/settings/catalog.ts`, `docs/settings.md`, their tests

**Interfaces, produces:**

```ts
// schema: numberedFiles: z.array(z.strictObject({ files: filePatterns (at least one), afterDeploy: z.enum(['ask', 'renumber']).default('ask') })).default([])
export type NumberRule = ZforgeConfig['numberedFiles'][number];
export interface Numbered { path: string; folder: string; prefix: '' | 'V'; digits: string; number: number; rest: string; afterDeploy: 'ask' | 'renumber' }
/** The first rule that matches decides. Null: no rule, no number, or a name that is not supported. */
export function readNumbered(path: string, rules: readonly NumberRule[]): Numbered | null;
/** For `zforge check`: a file of a rule that has a number zforge cannot use. */
export function unsupported(path: string, rules: readonly NumberRule[]): boolean;
export interface Rename { from: string; to: string }
/** A person allowed a renaming with this comment. Rejects when GitHub cannot say. */
export type AskedBy = (commentId: number) => Promise<boolean>;
export type NumberPlan =
  | { kind: 'free' }
  | { kind: 'rename'; renames: Rename[]; starts: Record<string /* folder */, number> }
  | { kind: 'ask'; files: { path: string; to: string }[] }      // deployed, taken or late, no yes
  | { kind: 'problem'; why: string };                             // a person has to rename
export function planNumbers(o: {
  own: readonly Numbered[];                 // added by this change, now
  main: readonly Numbered[];
  /** Files of other open changes whose deploy has begun. */
  others: readonly Numbered[];
  /** Paths in `own` whose deploy has begun. */
  deployed: ReadonlySet<string>;
  /** A person said yes: deployed files may move too (as with afterDeploy: renumber). */
  yes: boolean;
  /** All paths of the tip and of main, for the name check. */
  taken: readonly string[];
  /** Only for the check of a renaming: rename the folder from this number, whether it is due or not. */
  starts?: Record<string, number>;
}): NumberPlan;
/** The highest start that is allowed: highest of main, others and own kept deployed files, plus one. */
export function highestStart(o: Pick<Parameters<typeof planNumbers>[0], 'own' | 'main' | 'others' | 'deployed' | 'yes'>, folder: string): number;
export function replaceNames(text: string, renames: readonly Rename[]): string;
/** Who has to go before `change`; `change` itself when nobody has. `order`: the waiting changes in the line's order. */
export function goesFirst(change: string, order: readonly string[], lowest: ReadonlyMap<string, ReadonlyMap<string, number>>): string;
```

**Reading a name.** `^(V?)(\d+)(.*)$` on the file name, capital `V` only. Matching is that of `matches` in `src/line/repair.ts` (dot files, case ignored). Not supported: a dot and a digit right after the number (`V1.2__x.sql`), `V1_2__x.sql` (a version in two parts), more than 15 digits.

**The plan, per folder:**
1. `taken`: the number is in `main` or in `others`. `late`: it is lower than the highest of `main`.
2. No own file is taken or late, and no `starts` for the folder: nothing.
3. An offending file is deployed and may not move (`ask` and not `yes`): the whole result is `ask`, nothing is renamed in any folder. `to` is the name it would get.
4. Else every own file that may move gets a new number: groups of equal number stay together (this keeps `.up`/`.down` pairs), in the old order, `highestStart`, `+1`, `+2`, … A deployed file that does not offend and may not move keeps its name.
5. New name: `prefix + String(n).padStart(digits.length, '0') + rest`. So 009 becomes 010, and 999 becomes 1000.
6. A new path that equals another path or parent folder of `taken` (without the files that move away), compared in lower case and NFC, or two equal new paths: `problem`. No number is skipped for it, because the check in Task 5 must come to the same result.

**Replacing names.** One pass with one regular expression, so 017 to 018 and 018 to 019 do not chain. Variants for each rename: the full file name, and the name cut at each dot from the right (`017_x.up.sql`, `017_x.up`, `017_x`); longest first; never a variant that is only `V` and digits. A hit needs, on both sides, no letter, digit, `_` or `-` (Unicode). A cut variant followed by `.` and a word character is another file's name: no hit. A hit right after `<segment>/` counts only when the segment is the last part of the renamed file's folder, `.` or `..`.

- [ ] **Step 1: failing tests** for `readNumbered` and `unsupported`: `017_add_tax.sql` gives 17; `V17__add_tax.sql` gives prefix `V`; `V1.2__x.sql`, `V1_2__x.sql` and 16 digits give null and `unsupported`; `R__view.sql` and `v17__x.sql` give null and are not `unsupported`; two rules on one file: the first wins; a rule in two folders gives two folders.
- [ ] **Step 2: failing tests** for `planNumbers`: nothing taken is `free`; main has 017, own 017 gives 018; main has 019, own 017 and 018 give 020 and 021 in that order; the pair `017_x.up.sql`/`017_x.down.sql` stays one number; 999 gives 1000 and 009 gives 010; another folder's numbers do not matter; an other change's deployed 018 is taken, and 017 then stays free; deployed own 017 with main 018 is `ask` with `to` 019, with `yes` or `afterDeploy: renumber` a rename; first of two deployed and not offending: only the second moves; a name that meets another by case is `problem`; `starts: { migrations: 30 }` starts at 30.
- [ ] **Step 3: failing tests** for `replaceNames`: `017_add_tax.sql`, `migrations/017_add_tax.sql`, `"017_add_tax"` change; `017_add_tax2`, `x017_add_tax`, `017_add_tax-old`, `017_add_tax.md`, `other/017_add_tax.sql` and a plain `017` do not; two renames 017 to 018 and 018 to 019 in one text do not chain; a `$&` in a new name stays as text.
- [ ] **Step 4: failing tests** for `goesFirst`: A has 018, B 017 gives B; a chain gives the lowest; equal numbers and no shared folder give A; a circle over two folders gives the first of the line's order and always the same one from each start; a change that is not in `lowest` holds nobody up.
- [ ] **Step 5: implement.** `goesFirst`: X is lower than C when it has a smaller lowest number in a shared folder. X goes before C when X can be reached from C over "lower" steps and C not from X. Take the first of `order` before which nobody goes among those. When C itself lies in a circle and nothing goes before that circle, the first of its members in `order`; the same for a circle found on the way.
- [ ] **Step 6: the setting** with catalog, docs and default `[]`. Tests: an empty `files`, an unknown `afterDeploy` and an unknown key are refused; a config without it parses to `[]`. Run, commit.

### Task 2: git: facts, renaming commit, records

**Files:**
- Create: `src/numbers/git.ts`, `test/numbers-git.test.ts` (real repositories)
- Modify: `src/cli/line.ts` (move `lineGit` to `src/cli/gh-git.ts` as `ghGit(gitDir, repo, identity)`), `src/ci/script.ts` (the trailer guard in `persist_evidence`, `HANDLED_WHY`), `src/local/run-steps.ts` (the guard in `commitEvidence`), `src/status-app/trailers.ts` (`isRecord` also knows `zforge: deploy for `, not `zforge: renumber for `) and their tests

**Interfaces, produces:**

```ts
export interface DeployedFile { path: string; now: string | null; at: string }   // `now`: its name after the recorded renamings
export interface OtherChange { change: string; files: Numbered[]; deployed: { file: Numbered; at: string }[] }
export interface NumberFacts {
  tip: string; base: string; own: Numbered[]; main: Numbered[]; others: OtherChange[]; deployed: DeployedFile[];
  /** Deployed files that are no longer there under `now`. */
  lost: DeployedFile[]; taken: string[];
}
/** Reads the other open changes. Rejects when one of them cannot be read. */
export async function otherChanges(git: RunGit, gh: Pick<GhCliClient, 'openPullRequests'>, o: { self: string; base: string; rules: readonly NumberRule[] }): Promise<OtherChange[]>;
export async function numberFacts(git: RunGit, o: { tip: string; base: string; changeId: string; rules: readonly NumberRule[]; others: OtherChange[]; askedBy: AskedBy }): Promise<NumberFacts>;
/** planNumbers on facts; `lost` files give `ask` unless `yes` or their rule says renumber. */
export function planOf(f: NumberFacts, o: { yes: boolean; starts?: Record<string, number> }): NumberPlan;
export async function renumberCommit(git: RunGit, o: { tip: string; base: string; changeId: string; renames: Rename[]; records?: { from: string; to: string | null }[]; by?: number; deployed: ReadonlySet<string>; handled?: number; localRun?: boolean; protectedPaths: readonly string[] }): Promise<{ commit: string } | { problem: string }>;
/** Every renaming of the change, from the first name (for the notes to verify and review: the review runs after verify). */
export async function renamedOf(git: RunGit, o: { tip: string; base: string; changeId: string }): Promise<Rename[]>;
export async function deployCommit(git: RunGit, o: { tip: string; changeId: string }): Promise<string>;
```

- **Added by the change:** numbered files in the tip's tree that are not in the tree of `merge-base(tip, base)`. A file that completes a pair (same number and same name up to `.up.`/`.down.`) that this older tree already has belongs to main's number and is left out.
- **Deployed:** for each record, the numbered files that its commit had added (measured the same way at that commit), followed through the `Zforge-Renumbered` lines after it. A line for a deployed file counts only when `askedBy(by)` says yes. `at` is the committer date of the record.
- **Other changes:** `openPullRequests()` filtered to `here`, branch `zforge/<valid id>`, not `self`. That is one call for 100 pull requests. Their branches come by git, `fetch` with 50 refspecs into `refs/zforge-numbers/<id>`; after a refused fetch, `ls-remote` tells a branch that is gone (skipped) from a failure (rejects). Their files and records are read as above, without `askedBy`: the recorded new name counts. A fork never counts. What a strange branch can do: `files` reach only the hint; its records can push a start up, within `highestStart`.
- **The renaming commit:** parent `tip`; all old paths are removed first, then the new ones added with the same mode and blob (a symlink too). Text is replaced only in files that differ between `merge-base(tip, base)` and `tip` with status A or M, mode 100644 or 100755, not protected, not under `zforge-evidence/`, valid UTF-8 without NUL, at most 1 MB each, at most 500 files and 20 MB together; what is beyond is left as it is and the tests show it. A renamed file's own text counts. A protected old or new path gives `problem`. `by` stands only on lines of deployed files. It ends with `Zforge-Command-Handled: update <n>` for `handled` and `Zforge-Local-Run: zforge run` for `localRun`, as `mergeCommit`.
- **The guards:** add `Deploy-Began|Renumbered` to both expressions and their messages. In CI the scan range excludes what zforge itself gave the builder: while `RESOLVING` is set, add `"$RESOLVE_AT"` to the `--not` of the `git log` that feeds the guard (first `resolve_marker`; when that fails, the persist fails as an unreadable range does). Without this, the renaming under a conflict marker would look forged.

- [ ] **Step 1: failing tests, facts:** main merged in: only the change's own files are `own`; a `.down.sql` for main's `.up.sql` is not `own`; a deploy record with later commits still names its files; an old `deploy.json` counts, also when it was deleted again; a record whose trailer names another commit is read as its parent; a deployed file renamed by an agent is in `lost`; the same with a recorded renaming and `askedBy` true is not, with false it is; the second commit with the same `by` does not count.
- [ ] **Step 2: failing tests, others:** three open changes, a fork with the same branch name, a branch `feature/x`, a closed one, a branch that is gone: only the right ones, one `openPullRequests` call; 120 branches come in 3 fetches; a failing fetch rejects.
- [ ] **Step 3: failing tests, commit:** names and text changed, modes kept (100755, 120000), an untouched file with the old name stays, a protected and an evidence file stay, a binary file and Latin-1 text stay, 018 to 019 together with 017 to 018 loses no file; the CODE SIG of `deployCommit` equals its parent's and `verifiedAt` still finds the verification.
- [ ] **Step 4: failing tests, guards** in the existing test of each guard: each new trailer from an agent is refused. (The builder's push over a renaming is tested in Task 8.)
- [ ] **Step 5: implement, re-pin, run, commit.**

### Task 3: renumber when main is merged in

**Files:**
- Create: `src/numbers/comments.ts`, `src/numbers/update.ts`, `src/cli/numbers.ts`, `test/numbers-update.test.ts`
- Modify: `src/cli/update.ts`, `src/git/branch-update.ts` (`updatedComment`, `resolveProblem` callers), `src/ci/script.ts` (`branch_update`, its call in the loop, `resolve_turn`, `resolve_check`, `run_harness`), `src/local/run.ts` (`localUpdate`, the prompt), `src/line/comments.ts` (`named`, `nextStep`), `src/cli/pr-state.ts`, tests of these

**Interfaces, consumes:** Task 6 (`ParsedCommand.renumber`, `askedByComment`), so Task 6 is built first. **Produces:**

```ts
/** What to do about numbers before a merge of main. `from`: where the merge is measured from (the renaming commit, or the tip). */
export type NumbersStep = { kind: 'go'; from: string; renames: Rename[] } | { kind: 'stop'; text: string };
export async function numbersStep(d: { git: RunGit; gh: ...; askedBy: AskedBy }, o: {
  tip: string; base: string; changeId: string; stage: string; config: ZforgeConfig; protectedPaths: readonly string[];
  due: boolean;            // command, turn, or draft-plan, build, verify with branchUpdate.auto
  merging: boolean;        // main will be merged in now
  renumber?: number;       // the comment /zforge update renumber
  handled?: number; localRun?: boolean; pr: number | null; defaultBranch: string;
}): Promise<NumbersStep>;
// comments.ts, each with its marker in the first line; `fenced` for names
export function renumberedComment(o: { changeId: string; commit: string; renames: Rename[]; verified: boolean }): string;   // <!-- zforge:renumbered <commit> -->
export function askNumbersComment(o: { changeId: string; tip: string; defaultBranch: string; files: { path: string; to: string | null }[]; environment: string; inTurn: boolean }): string; // <!-- zforge:numbers-ask <tip> -->
export function updateNumbersComment(o: { changeId: string; tip: string; defaultBranch: string; files: string[] }): string; // <!-- zforge:numbers-update <tip> -->: nothing was deployed, comment /zforge update
export function hintNote(o: { next: Record<string, string>; }): string;      // "The next free number in `migrations` is 019. It goes before a number in the spec or the plan."
export function renamedNote(renames: readonly Rename[]): string;
```

**Rules:**
- `updatePlan` calls `numbersStep` only when `numberedFiles` is not empty. `due` and a taken or late number: the renaming commit is made, also when main has nothing new. Then `measure`, `updateReason`, `mergeProblem`, `markerMerge` and `mergeCommit` take `from` in place of the tip. Main behind and a renaming due: always both, never the renaming alone (reason `numbers` when `updateReason` gives none for the merge). The renaming carries `handled`; the merge after it then does not.
- `stop` is printed as `numbers`; the text is posted once. It happens for `ask` or `problem` in a turn, for a command, when main would be merged in, or at `await-deploy-approval` and `deploy`; and for a taken or late number at those two stages when no renaming is due (then with `updateNumbersComment`). At any other stage the run goes on.
- A conflict that waits for a person, or a refused merge: nothing is pushed, the renaming is dropped with it.
- Printed for the shell: as today, plus `numbers`. The names go as JSON into `--renamed-out <file>`; `update done` gets `--renamed <file>`, allows `--behind 0` with it, takes the reason `numbers` and posts `renumberedComment` (with the merge text only when there was a merge).
- Shell: `numbers` gives `UPD=wait` and `STAGE=await-numbers`. The two lines that turn `wait` into `await-conflict-help` (in the loop's `case "$UPD"`, and `PR_STAGE` after it) keep `await-numbers`. A turn that ends there gives its turn up, as each turn that does not end at `done`. The loop calls `branch_update` also when `UPDATED` is set and `STAGE` is `verify`, with `--numbers-only`: that never merges main and prints `none` at once without `numberedFiles`. A renaming marks the dependencies as stale only when there was a merge.
- `resolve`: `RESOLVE_OLD` stays the tip before the renaming, so "back" gives the old names and the old verification. `resolve-check` measures and calls `resolveProblem` with `tip` = the marker's first parent; it accepts that parent only when it is `--tip` or a commit `zforge: renumber for <id>` directly on `--tip`. `onlyBotSince` and the put-back keep `--tip`. On `ok` the names are posted.
- `localUpdate` does the same. The renaming is made in a temporary bare repository that fetches tip and base from the member's one and gives the commit back, so the member's index is never touched. `stop` is a `Stop` with the word `await-numbers`.
- `zforge numbers note --git-dir --tip --base --change --stage --repo --config` prints the prompt text: `hintNote` for draft-plan, build and verify (highest of main, all `files` and records of other changes, and own files, plus one; own width), `renamedNote` for verify and ai-review. Any failure prints nothing, warns and stops nothing. `run_harness` and the local prompt add it once.
- `named` and `nextStep` in `src/line/comments.ts` know `await-numbers` ("do what zforge's last comment asks"); `pr-state.ts` gives it "this change's number needs a person".

- [ ] **Step 1: failing tests** for `numbersStep` and `updatePlan` in `test/numbers-update.test.ts`: same number and main behind: two commits, merge on top of renaming, both `Verified-Code: none`; main not behind but the number taken by another change's deploy: the renaming alone; main merged in by hand with two equal numbers: renaming alone; stage `ai-fix`: `none`; `branchUpdate.auto: false`: only for a command or a turn; deployed file in a turn: `numbers`, one comment also after a second call; await-deploy-approval with a late number: `numbers` and the comment asks for `/zforge update`; without the setting no call of `openPullRequests`.
- [ ] **Step 2: failing tests** for `renumber`: deployed 017, main 018: renamed with `by`; an agent had renamed the deployed file: the record names the present file (same prefix and rest, exactly one in the folder), else `to: null`, and the commit may have the parent's tree; nothing to do: `upToDateComment`; an edited comment or a person without write access: a plain update.
- [ ] **Step 3: failing tests** for `resolve-check`: ok from a renaming, `back` when the solution fails, a first parent that is another commit is refused.
- [ ] **Step 4: failing tests** for the comments (snapshot of each text; the question has the two choices of the spec, and `/zforge merge off` only with the merge line on), the notes (a strange name is left out) and the local run (renaming pushed with the merge; a deployed file stops).
- [ ] **Step 5: implement CLI, then shell, then local run. Re-pin, check the size test, commit.**

### Task 4: before the deploy

**Files:**
- Modify: `src/cli/numbers.ts` (`numbers deploy`), `src/cli/deploy-waiting.ts`, `src/ci/script.ts` (`numbers_begin` in the prelude's core, one call in `deployStepScript`, `--config` in `DEPLOY_CHECK_SCRIPT`)
- Test: `test/numbers-deploy.test.ts`, the existing tests of `deploy-waiting`

**Interfaces, produces:** `zforge numbers deploy --git-dir <dir> --tip <sha> --change <id> --default-branch <b> --repo R --pr n --config <file>` prints `none` (no `numberedFiles`, or the change added none), `began <commit>` (made and pushed), or `stop` (why was posted; nothing is deployed). Any other end is a failure, and nothing is deployed.

The order in the deploy step is fixed: `tcli deploy --check-only`, then `numbers_begin`, then `net_open_for_deploy`. It needs GitHub, which is no longer there for later steps, and the project's code has not run with the deploy's network yet.

1. Fetch the default branch as it is now, and the other changes.
2. `planOf` is not `free`: post `updateNumbersComment` (or the question for a deployed file), print `stop`.
3. Push `deployCommit` with a lease on `--tip`. Refused or lost: fail.
4. Read the other changes once more. One of them now has a begun deploy with the same number: post the comment, print `stop`. Both changes may stop here; that is safe.

```bash
# In the prelude's core. DEPLOY_TIP stays the commit that is deployed; the record is only on top of it.
numbers_begin() {
  local r c
  fetch_tip && [ "$RTIP" = "$DEPLOY_TIP" ] && base_full || return 1
  r="$(tcli numbers deploy --git-dir "$FR" --tip "$DEPLOY_TIP" --change "$ID" --default-branch "$DEFAULT_BRANCH" --repo "$GITHUB_REPOSITORY" --pr "$PR" --config "$ZFORGE_CONFIG")" || return 1
  case "$r" in
    none) return 0 ;;
    "began "*) c="${r#began }" ;;
    stop) COMMENTED=1; return 1 ;;
    *) return 1 ;;
  esac
  [[ "$c" =~ ^[0-9a-f]{40}$ ]] && tgit fetch -q --no-tags "$FR" "$c" && tgit update-ref "refs/remotes/origin/zforge/$ID" "$c" && tgit reset -q --mixed "$c"
}
```

A failure without a comment uses `stopCall` ("the numbers of its files could not be checked"). `deploy-waiting` runs steps 1 and 2 in a temporary bare repository with `ghGit`: not free gives `ask=no`, one comment and `unask`; a read that fails gives `ask=yes` with a warning.

- [ ] **Step 1: failing tests:** number free: record pushed, parent is the tip, same CODE SIG; late, taken by main, taken by a begun deploy of another change: `stop`, no push, one comment; a deployed file renamed by an agent: the question; the push refused by the lease: failure; another change's record appears between step 1 and 4 (a fake git that adds it): `stop`; the job again after its own record: `began`, still the same numbers; default branch moved with a higher number since the job began: `stop`.
- [ ] **Step 2: failing tests** for `deploy-waiting`: late gives `ask=no`; an unreadable branch gives `ask=yes`; without the setting no new call.
- [ ] **Step 3: a test on the rendered script** that the three calls stand in the fixed order, with and without `network`.
- [ ] **Step 4: implement, re-pin, check the size, commit.**

### Task 5: the merge line

**Files:**
- Create: `test/numbers-line.test.ts`
- Modify: `src/line/scope.ts`, `src/line/step.ts`, `src/line/repair.ts`, `src/line/comments.ts`, `test/line-rules.test.ts`, `test/line-repair.test.ts`, `test/line-step.test.ts`

**Interfaces, produces:**

```ts
// scope.ts: one more optional input and two more results
turnScope(git, o: { …; numbers?: { atRequest: NumberFacts; atTip: NumberFacts } }): Promise<{ tree; solved; from: string } & ({ ok: true } | { ok: false; extra; marked?; guarded?; numbers?: string })>;
// step.ts, inside lineStep
type NumbersNow = { kind: 'free' } | { kind: 'turn' } | { kind: 'ask'; text: string };
```

**`turnScope` with numbers:**
1. For each folder, find the start that the tip used: take the first own group at the request; its file is the one among the tip's own files with the same prefix and `rest`. No such file, or the same number: no start for this folder.
2. No start at all: as today, `from` = `codeAt`.
3. `planOf(atRequest, { yes: false, starts })`, then `renumberCommit` on `codeAt`; `from` is that commit. `ask` or `problem`: `from` = `codeAt`, so the difference shows up as extra files.
4. Each start must be above main's highest and at most `highestStart`, and `planOf(atRequest, { yes: false })` must be `rename` for that folder. Else `numbers` says which of these fails, and `ok` is false.
5. Merge `base` into `from`, compare as today, with `from` in the place of `codeAt` (markers, `smallRepair`, the comparison link).

`extra` empty and only `numbers` set: held with `scopeComment` and that reason; a new `/zforge merge` has a new `codeAt` and so accepts the number. Any other difference is judged as today.

**`line step`, before `turnScope`:** read the facts of the tip against `base` now, and all others.
- `planOf(tip)` is `free` and nothing `lost`: go on.
- A deployed file offends or is lost: `hold` with `askNumbersComment`.
- Never deployed: log it and return; the change stays queued and gets a turn, also when this run was no turn. Exception, so that no change gets paid turns for ever: this run was a turn, and the number was already taken or late when the turn began (it meets main, which the turn has merged in, or a record older than the turn's `since`): `hold` with `gaveUpComment`.
- `problem`: `hold` with its reason.

**The order:** the lowest own number per folder of each queued, not paused change whose request counts. Before the next turn: `goesFirst(nextInLine(s), order, lowest)`. Before a merge: when `goesFirst(change, …)` is another change, log it, return, and that change gets the next turn. A change that cannot be read is left out. Without `numberedFiles` nothing is read.

**`smallRepair`:** any file with `readNumbered(...) !== null` gives `no('it changes a numbered file')`. With `numberedFiles` set, the clause about deployed changes still looks at `MIGRATION_PATTERNS` (a migration that no rule matches) but no longer at high risk; without it, it stays as it is and also counts a deploy record as deployed.

- [ ] **Step 1: failing tests, scope:** a renaming with main merged in is ok; 9999 is not, with `numbers` and no `extra`; a start one above another change's deployed number is ok, and after that change was closed only `numbers` fails; an agent that hides one changed line in the renamed file: `extra` names it; a renaming plus a solved conflict: `solved` only; two renamings in two turns (017, 018, 019) are ok; a file renamed by an agent though its number was free: not ok; no `numbers` given: results as before.
- [ ] **Step 2: failing tests, step:** never deployed and taken by main: queued, next turn is its own; taken by a record that is newer than the turn: queued; by an older one: held; deployed: held with the question, and the next change gets the turn; a renamed deployed file with a counting `by`: merged; with a forged one: held; an unreadable other change: no merge.
- [ ] **Step 3: failing tests, order:** finished 018 waits for queued 017; 017 held, paused or out of the line: 018 lands; a circle ends; the step gives one turn at a time as before.
- [ ] **Step 4: failing tests, repair:** a numbered file is refused also in a change that was never deployed; with the setting, a small repair in a high-risk file that is not numbered passes after a deploy; without it, it does not, also with only a deploy record.
- [ ] **Step 5: implement, run the three `line-*` tests too, commit.**

### Task 6: `/zforge update renumber`

**Files:** Modify `src/github/command.ts`, `src/line/request.ts`, `src/review/accepted.ts`, `src/line/comments.ts` (`outComment`, reason `fix-after`), `src/status-app/change.ts` only where it lists stages; tests of these.

**Interfaces, produces:** `ParsedCommand { kind; text; renumber?: true }`: only for `update` whose first line has exactly the word `renumber` after it. `askedByComment(comments: readonly IssueComment[], isPerson): AskedBy` in `src/github/command.ts`: the comment is there, not a bot's, unedited, parses to `renumber`, and its author has write access. Tasks 3 and 5 use both.

- The kind stays `update`, so claiming it, counting it once and the check for write access stay as they are. It works at every stage, also at `done` and after a failed or killed deploy. A newer plain `/zforge update` takes its place.
- `requestOf`: a `renumber` after the request ends it as `fix` does. The text of `outComment` names both. A plain `/zforge update` does not end it.
- `mergeAsked`: a `renumber` ends the acceptance, as `fix` does; the comment that kept its place goes.
- The table in the help text gets a row. Without `numberedFiles` it is a plain update that still ends an earlier `/zforge merge`.

- [ ] **Step 1: failing tests:** parse (`update renumber`, `update renumber ` with a space, `update renumber please` is plain, `update` with `renumber` on line 2 is plain); request ended, and alive again after a new `/zforge merge`; by a person without write access: not ended; acceptance ended by it and not by `/zforge update`; pending once, not again after its trailer; at `done` and after a failed `deploy.json` it is pending.
- [ ] **Step 2: implement, run, commit.**

### Task 7: setup, `zforge check` and the docs

**Files:** Modify `src/member/setup/questions.ts`, `src/install/install.ts` (`Answers`, `checkAnswers`, `scaffold`), `src/install/github-files.ts` (`githubSuggestions`), `src/member/check.ts`, their tests, and the docs below.

**Interfaces, produces:** `numberedSuggestion(files: readonly string[]): string[]` in `src/install/github-files.ts`: the patterns to propose (`<folder>/*.<ending>`).

- Proposed for a folder that `MIGRATION_PATTERNS` matches when it has at least one file with a number of at most 6 digits. Not when one of its numbers has 8 or more digits (a date), a file is `.py`, or a journal, snapshot or checksum file is in it or directly below (`meta/`, `*journal*`, `*snapshot*`, `*.sum`, `*.lock`, `migration_lock.toml`, in any case). Setup asks one question and writes `afterDeploy: ask`; the question says what `renumber` is for. A project that has zforge already gets the same as a suggestion, as for tiers.
- `zforge check` warns, one line with at most 5 names, about files that are `unsupported`, and about a rule that matches no file.
- Docs: `docs/daily-use.md` (commands, the merge line), `docs/workflow.md` (commands, the default branch moving, the merge line, deploy approval, limits), `docs/security.md` (the table "Records and who may write them" in short), `docs/guides/deploy.md`, `docs/guides/local-runs.md`, `docs/settings.md`, `docs/decisions.md`, `docs/troubleshooting.md` ("deployed file" question; `await-numbers`), `CHANGELOG.md`, `docs/handoff.md`, the master plan `2026-12-13-close-decisions-and-real-system-checks.md`, the spec's status line, `acceptance/stress-test.md` W35 and W59, `acceptance/team-trial.md` T4, `acceptance/merge-line.md` from ML-28: same number, lower number later, deployed file asks, `renumber` lands it. The rows say "not run yet" until the owner agreed to a run on real GitHub.

- [ ] **Step 1: failing tests:** `001_init.sql` proposed; `20261227101500_x.sql`, a folder with `0001_initial.py`, one with `meta/_journal.json`, one with `atlas.sum`: not; the scaffold parses with the schema; check warns for `V1.2__x.sql`.
- [ ] **Step 2: implement; write the docs; run the tests that read docs (`test/settings*`, links); commit.**

### Task 8: pipeline tests

**Files:** Create `test/workflow-exec-pipeline-line-8.test.ts` to `-11.test.ts` (about 4 to 5 cases each: CI shards by file); modify `test/helpers/merge-line.ts` and `test/helpers/workflow-exec-pipeline.ts` (only new settings for the stand-in agent and `pulls?state=open`, which the stand-in `gh` lacks today).

- [ ] **-8, renaming:** (1) two changes with 017, neither deployed: both land, as 017 and 018, one comment names both names, and the prompts of verify and review hold them; (2) the very same file name twice, with other content; (3) a renaming together with a text conflict that the builder solves (this also proves the guard's exception); (4) the solution fails: the branch is at the old tip with its old verification; (5) verify fails after a renaming: renaming and merge stay, the next run renames nothing again.
- [ ] **-9, order and deploy:** (1) 018 finished first, 017 queued: 017 lands first; (2) one deployed, one not: the other gets 018; (3) both wait for a deploy with 017: the first begins, the second is stopped before its deploy, `/zforge update` helps; (4) main merged in by hand with two equal numbers: renumbered; (5) another change's deploy begins during a turn: a second turn; its pull request is closed during the turn: held, and a new `/zforge merge` lands it.
- [ ] **-10, deployed files:** (1) deployed 017, main 018: held with the question, the next change goes on; `/zforge update renumber`, then `/zforge merge` lands 019; (2) the same after a failed deploy; (3) after a deploy killed between record and command (the stand-in deploy kills its step): the record is there, `deploy.json` is not, the question comes; (4) `afterDeploy: renumber`: no question.
- [ ] **-11, attacks:** (1) an agent renames a deployed file: no merge, no deploy, the question; (2) an agent writes 9999: renamed or not, no merge without a person; (3) an agent pushes `Zforge-Deploy-Began` or `Zforge-Renumbered`: the run is refused and rewound; (4) the same from a run that was killed: a question at most, never a merge; (5) without `numberedFiles` the calls of the stand-in `gh` are the same as before.
- [ ] **Last:** `npx vitest run`, typecheck, the size test. Write down the bytes left.

## What can be built at the same time

One builder: 1, 2, 6, 3, 4, 5, 7, 8. With more than one:

- After 1: **2, 6 and the code of 7** share no file.
- After 2 and 6: **3**, and beside it the parts of **5** in `scope.ts` and `repair.ts`. The rest of 5 (`step.ts`, `src/line/comments.ts`) needs `src/numbers/comments.ts` from 3.
- After 3: **4 and the rest of 5**. 4 never runs beside 3: both change `src/ci/script.ts` and `src/cli/numbers.ts`.
- Last: the docs of 7, and **8**, whose four files can be split once the helpers are in.

## Readings chosen

The spec leaves these open, or its words meet a limit of the code. Each is the careful choice.

1. **A forged deploy record** in a run that was killed cannot be told from a real one. "No agent can write this record" holds for runs that end; afterwards the record can only cause a question or a higher number.
2. **Two deploys that begin at the same moment** with one number both stop, and both files then count as deployed, so both ask a person. A rule for who wins would rest on clocks.
3. **The job that checks a deploy before a person is asked** exists only with approval by environment. With approval by label the run itself looks before it asks for the label.
4. **`branchUpdate.auto: false`:** zforge renumbers only at a turn or for a command, since that setting says that it changes the branch only when asked.
5. **A turn that ends with a number that was already wrong when it began** gives the turn up. The spec says "gets a turn"; without this a change could take paid turns for ever.
6. **A circle over two folders** (A lower in one, B in the other): the line's order decides.
7. **A new name that meets another file**, also only by upper and lower case, or a protected path: a person is asked. A number is never skipped, because the check must come to the same one.
8. **A `.down` file for an `.up` file that main already had** is part of main's number and is left alone.
9. **`V1_2__x.sql`** is a version in two parts, so it is not supported, as `V1.2__x.sql`. The same for more than 15 digits.
10. **A yes counts as long as its comment is there and unedited.** When a person deletes it before the merge, zforge asks again.
11. **A deployed file that a yes finds missing** is recorded as gone; the yes covers that.

**Known limits, for `docs/security.md`:** a member who can push `zforge/*` branches with an open pull request can push numbers up (visible in the names, bounded by the start rule). A history that was rewritten by force can lose a record, as it can lose the verification today.

## Self-review against the spec

| Spec | Task |
|---|---|
| Setting, names, pairs, folders, `V1.2`, no setting | 1, 7 |
| Setup proposes, and when not | 7 |
| 1. Hint: main, other branches, goes before spec and plan, only a hint | 3 |
| 2. When it looks, taken, late, new numbers in old order | 1, 3 |
| 2. Rename and replace, nothing else, no protected file, no evidence | 1, 2 |
| 2. One comment; prompts of verify and review | 3, 8 (-8.1) |
| 2. `Verified-Code: none`, before the merge, pushed together, measured from it | 2, 3 |
| 2. Failed solution goes back; a later failure keeps both | 3, 8 (-8.4, -8.5) |
| 2. Look again before the deploy, twice | 4 |
| 3. Record first, agents refused, counts whether it worked, older zforge, renamings recorded | 2, 4, 8 (-10, -11) |
| 4. Question with choices, others go on, `renumber` at every step, once, write access, ends `/zforge merge`, `afterDeploy: renumber` | 3, 5, 6, 8 (-10) |
| 5. Order for the turn and the merge, who holds nobody up | 1, 5, 8 (-9.1) |
| 5. `line step` refuses; its three outcomes; main merged by hand | 5, 8 (-9) |
| Checks its own renaming: redone, limits, deployed files, way out, left out with `renumber` | 2, 5, 4, 3, 8 (-11) |
| Part 2: numbered files are no small repair; they are "the migration" | 5 |
| Part 3: `renumber` ends the acceptance | 6 |
| Laptop runs, workflow size, deploy order after `--check-only` | 3, all, 4 |
| Pipeline cases of part 1 in "How we know that it works" | 8 |

Not in this plan: the independent review of the code (point 3) and the run on real GitHub (point 4, the owner is asked first).

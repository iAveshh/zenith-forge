# `zforge setup` for newcomers: repairs. Implementation plan

> **For agentic workers:** use superpowers:test-driven-development for each task. Built by Sonnet 5.6, reviewed by a different Opus 5.6 agent.

**Goal:** repair what a new user stumbles over in `zforge setup` (`acceptance/zenith-forge.md`, seen in row Z5, and a walk through setup in a terminal against the stand-in GitHub on 2026-12-27).

**Architecture:** texts, exit codes and small decisions in `src/member/` and the Node part of `src/install/detect.ts`. No new setting, no change of `src/ci/` or `src/config/`, so no conflict with the other running work.

**Spec:** `docs/superpowers/specs/2026-12-21-front-door-design.md` (sections 3 and 7), and the owner's choice of 2026-12-27 ("Changes that meet + setup").

## Global constraints

- `setup` only adds on GitHub: it deletes and changes nothing there. That promise stays, so a merged branch is named, not deleted.
- Plain words, no word of zforge's insides (`JARGON` in `test/member-setup.test.ts`). Refusals stay one line.
- The address of `origin` and any typed value that may be a secret are never printed.
- Texts below are exact copy.

## Not in this plan

The four minutes that row Z5 blamed on the dependency install were "Set up the network limit" (177 to 243 seconds in each of the three agent runs of `zforge-trial-setup`; the install took under 13). That is W21, repaired by `2026-12-27-less-waiting-design.md`.

## Review focus

1. `package.json` that is no JSON, or whose `scripts` is not an object: detection must not throw and behaves as before.
2. `--help` as the value of another option, or after `--`: `zforge settings set client -- --help` is not a request for help.
3. `zforge setup --dry-run | less` (stdin is a terminal, stdout is not): the questions would be invisible, so the suggested answers are taken.
4. GitHub answers 403 or a rate limit when the owner's `.github` repository is read: setup goes on and shows the form warning.
5. A typed word that is no option (`zforge setup sk-ant-...`) is not repeated.

### Task 1: help and wrong options

**Files:** create `src/member/help.ts`; modify `src/member/main.ts`, `src/member/setup.ts`; test `test/member-help.test.ts`.

**Produces:** `helpFor(command: string): string | undefined` (setup, check, settings, update, run, identity), `wantsHelp(args: string[]): boolean` (`--help` or `-h` before any `--`), `badOption(command: string, e: unknown): WrongUse`.

- [ ] Tests: for each of the six commands `zforge <c> --help`, `zforge <c> -h` and `zforge help <c>` print the same text on stdout, exit 0, start no program (a `run` that throws) and work outside a git repository. `zforge settings set --help` prints the settings help. `zforge help` prints what `zforge --help` prints; `zforge help nonsense` exits 2. No line of any help is longer than 100 characters. The setup help names every flag of `SETUP_USAGE`.
- [ ] Tests: `zforge setup --tests x` and `zforge check --tests x`: exit 2, stderr exactly `unknown option --tests: zforge setup --help lists the options` (`check` likewise). `zforge setup sk-secret`: `setup takes only options: zforge setup --help lists them`, without the word typed. An option without its value (`zforge setup --test`): `--test needs a value: zforge setup --help lists the options`.
- [ ] Implement. The setup help has: one sentence on what it does; `Run it in a clone of your project. It asks, and changes nothing before you say yes.`; the options, one per line, in the groups `Your project`, `Agents`, `Deploy`, `People`, `How it runs`, each with its default; two examples (`zforge setup --dry-run`, and one without questions: `zforge setup --agents key --deploy none --high-risk none --yes --yes-github`); the address of `${DOCS}/get-started.md`. The others: one sentence, the usage line broken over lines, one line per option taken from `docs/cli.md`.
- [ ] Run `npx vitest run test/member-help.test.ts test/doc-setup.test.ts`, commit.

### Task 2: a project that is not on GitHub

**Files:** `src/member/project.ts` (`originRepo`, `findProject`); tests `test/member.test.ts`.

- [ ] Tests, exact messages: no remote `origin`: ``this project is not on GitHub yet (it has no `origin`): commit it, put it there with `gh repo create --source . --private --push`, then run this again. If it is there already, pass --repo <owner>/<name>``. An `origin` elsewhere: `origin is not a GitHub repository, and zforge works only with github.com: pass --repo <owner>/<name>` (the address is not printed). No git repository: ``this folder is not in a git repository: go to your project, clone it with `gh repo clone <owner>/<name>`, or pass --repo <owner>/<name>``.
- [ ] Implement; correct the older tests that hold the old texts (`src/member/assistant.ts` has its own text and stays); run, commit.

### Task 3: no test script

**Files:** `src/install/detect.ts`, `src/member/setup/questions.ts`; tests `test/install-detect.test.ts`, `test/member-setup.test.ts`.

Seen: `npm init` writes a test script that always fails (`echo "Error: no test specified" && exit 1`). Setup suggests `npm test` for it, and also when there is no test script at all. Every change would then fail its tests.

- [ ] Tests: a `package.json` that parses to an object whose `scripts.test` is missing, empty or holds `no test specified` gives `testCommand: TEST_COMMAND_UNSET`, the install and build commands as before, and `warning: 'package.json has no test script that works: add one, or give the command that runs your tests'`. Same with pnpm and yarn. One that does not parse: as before.
- [ ] Tests, setup: the test command is asked, without a suggestion; the install question then suggests the detected install command; the build command is kept; `true` still works. `--yes` alone is refused and names `--test`; `--yes --test true` keeps the detected install and build commands.
- [ ] Implement, run both files and `test/install*.test.ts`, commit.

### Task 4: what setup says

**Files:** `src/member/setup.ts`, `src/member/setup/{questions,text,apply}.ts`, `src/install/github-files.ts` (export the form warning as `FORM_WARNING`); tests `test/member-setup.test.ts`, `test/helpers/setup-gh.ts`.

- [ ] `--dry-run` without a terminal on both sides (`x.tty` false) takes the suggested answers: first line `There is no terminal to ask on, so I take the suggested answers.`, each answer marked `(suggested)`, exit 0. A test command that could not be found still stops with the message that names `--test`. On a terminal it asks as before.
- [ ] Exit codes: a first run that opened the pull request but whose secret is not set, or could not be read, ends with 1, as the later run does, and says ``Not finished: the secret X is not set, so no change can run yet. Set it with `<command>`, or run `zforge setup` again after the merge: it asks for it.`` A login that is not an admin still gets 0.
- [ ] `Commands for this project, guessed from package.json and package-lock.json. Check them:` in place of `read from`.
- [ ] Licence: ``One person's subscription then pays for every run, so use an account kept for this, not a developer's own. Before you go on: run `claude setup-token` in another terminal, signed in with that account. At the end gh asks for the token it prints.``
- [ ] Issue forms: `ownerForms(x): Promise<boolean>` looks at `repos/<owner>/.github/contents/.github/ISSUE_TEMPLATE` and `.../ISSUE_TEMPLATE`; a list with a file is true, a 404 on both false, any other answer true. It is asked only when the install gave `FORM_WARNING`. True: before the go-ahead the terminal says `After the merge the issue forms that <owner> shares with all its projects no longer show here, because this project then has a form of its own. Copy the ones you want to keep into .github/ISSUE_TEMPLATE.` False: the warning is left out of the pull request too.
- [ ] The branch: `Next: ... merge it and press "Delete branch" there, then run ...`; the pull request's "After the merge" starts with `- Press "Delete branch" below: zforge does not need this branch any more.` A later run that finds the branch and no open pull request of it ends with ``The branch zforge-setup/install is still on GitHub. zforge does not need it any more: you can delete it at https://github.com/<repo>/branches``.
- [ ] The scheduled run, in "After the merge" and after `zforge is set up`: `zforge also runs by itself for a moment every day, without an AI agent: it looks after its merge line and, once a week, checks its own settings.` With `mergeLine.enabled: false`: `zforge also runs by itself for a moment once a week, without an AI agent: it checks its own settings.`
- [ ] Correct `FIRST_RUN` and `SECOND_RUN`; run `test/member-setup.test.ts`, commit.

After the review the daily run is described more exactly (it can start a change that waits to be merged, which can use an agent), and a Python or other project with a `package.json` only for tooling keeps its own type. The code holds the final texts.

### Task 5: documents

- [ ] `docs/cli.md` (help, `--dry-run`, exit codes), `docs/get-started.md` (delete the branch, the daily run, the questions' new words, put a project on GitHub first), `docs/troubleshooting.md` (the new messages), `CHANGELOG.md` the way the repository keeps unreleased changes, if it does.
- [ ] `acceptance/zenith-forge.md`: each stumble with its state; `docs/handoff.md` section 6; the master plan's list.
- [ ] Full suite, type check, one walk through setup in a real pseudo terminal.

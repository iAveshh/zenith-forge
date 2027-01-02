# Frontend checks

Status: the owner chose all three parts on 2027-01-02 ("Tests, page checks and AI clicking"). They approved this text the same day. Nothing is built; it comes after lint and types.
Short version for the owner: https://claude.ai/artifact/U7f8o6opwsRsmDSXQCD9Sd. Comes after `2027-01-02-lint-and-type-checks-design.md` and uses its machinery.

## Why

The AI reviewer can take a desktop-width picture of a page. In the browser it cannot click, fill in a form or sign in. In the stress test 14 of 17 criteria of an admin page could not be checked (W33). No record shows a project's own browser tests running in zforge, and nothing looks at phone width or accessibility.

The principle: **tests decide, the AI looks around.** In a 2026 benchmark no model passed 30% F1 at finding faults in web apps (arXiv 2603.25226, older models than ours). So what an agent clicks gives findings and proof for a criterion. It never replaces a test.

## Approaches

| | Trade-off |
|---|---|
| **A. Browser tests, page checks and AI clicking (chosen by the owner)** | Each finds what the others miss. Most work, so three steps |
| B. Browser tests only | Reliable, much less work. Little for projects without such tests; the reviewer stays blind behind a sign-in |
| C. AI clicking only | Needs nothing from the project. Not reliable enough to decide |

## Not in this design

- **Comparing pictures pixel by pixel.** Fonts, animations and dates cause false alarms, and a person must approve each new picture.
- **Page speed as a stop.** The score moves between runs of the same code.
- A frontend and a backend in two repositories, browsers other than Chromium, native apps.

## Step 1: the project's own browser tests stop a change

```yaml
stack:
  browserTestCommand: npx playwright test   # not set: no browser tests
```

- It is a third check beside lint and types, with the same record, base, comparison, stages and `/zforge allow browser-<id> <reason>`. It runs last. Its time limit is 15 minutes a run; the base and a repeat go on in a new run when the job's time is short.
- **A failing test stops the change, unless it already failed on the base.** A problem here is the title of a failing test with its file. Readable are the default lists of Playwright and Cypress; anything else follows the rule for output that cannot be read.
- **Flaky tests.** A failed run is run once more when `stack.testRetries` is 1. Passing then counts as passed and is marked "wavers" on the pull request.
- **The browser.** zforge gives tests an empty HOME, and Playwright then does not find its browser (seen on 2027-01-02). With this setting and Playwright among the project's packages, the install step also runs the project's own `playwright install chromium`, and `stackEnv` passes `PLAYWRIGHT_BROWSERS_PATH` and `CYPRESS_CACHE_FOLDER`. Under network limits the download hosts of Playwright join `network.deps`.
- **The app.** Starting it is the suite's job, as Playwright's `webServer` does.
- **New tests.** The plan names a browser test for each criterion about a screen, and the builder writes it in the project's suite. The reviewer rates a changed screen without one as a medium finding. Without `browserTestCommand` neither happens.
- **Changed rules.** `playwright.config.*` and `cypress.config.*` are among the files that set the rules, because `testIgnore` or `grep` there can leave a test out.
- **Setup** proposes the command when it finds `playwright.config.*` or `cypress.config.*`. In a web project without a suite it asks "Add browser tests with Playwright?" and on a yes it runs the project's package manager in its own clone, so that the lock file changes too, and its pull request adds the package, a config that starts the app, and one test that opens the start page. When that fails it prints the commands instead. On a no, or without an answer, it adds nothing.

`aiReview.e2e.command` stays as it is: its output goes to the reviewer and stops nothing. The settings page says which one to use.

## Step 2: page checks, pictures and the sign-in

```yaml
aiReview:
  e2e:
    start: npm run dev
    ready: http://localhost:3000
    use: [api, browser]
    pages: ["/", { path: /orders, as: admin }]   # not set: the path of `ready`
    signIn:                                      # only for an app with a sign-in
      path: /login
      fields: { user: E-mail, password: Password, button: Sign in }
      accounts:
        admin: { user: admin@example.test, password: only-for-tests }
```

Needs `use: browser`. Runs as a trusted step before the reviewer, when the change touches a file of a screen (`.html`, `.css`, `.scss`, `.less`, `.jsx`, `.tsx`, `.vue`, `.svelte`, `.astro`, and templates such as `.erb`, `.cshtml`, `.jinja`).

**Sign-in.** `as` signs in before the page is opened.

- These are throwaway accounts that the project's own test data creates in the test app. They open nothing else, so they stand in plain text in `zforge.yaml`. Setup and the docs say never to put a real account there. Agents can read them, as they can read the test data.
- A page that leads to another path, such as the sign-in page, is shown as "not checked", never as "nothing new".
- Apps that sign in through an outside provider need a test sign-in of their own. Without one their pages are not checked, and a passing test stays the proof.

On each page (at most 10), at 1280 and at 390 pixels wide, zforge's own browser measures:

| Measured | Problem |
|---|---|
| errors in the browser | an uncaught error, or a failed request to the app |
| width | the page is wider than the screen |
| accessibility | a rule of axe-core with impact serious or critical |

- **New only.** The base's app is started first, measured and stopped; then the change's app. This order matters: both may use one database, and migrations only go forward. A problem is the page, the width, the rule and the element. When the base's app does not start, all problems are shown as "could not be compared" and none is a finding.
- **Effect.** Each new problem is a medium finding by zforge in the AI review, at most one for each page and rule. So the existing fix rounds, pauses and override apply, and no new stage is needed. The ids begin with `page-`, which only trusted code may open and close. `/dismiss` refuses zforge's own ids today (`src/review/dismiss.ts`) and must take these, because a person may accept such a problem. Automatic rules find about 57% of accessibility problems by volume (Deque, who sell such tools), so the text never says "accessible", only "nothing new found".
- **Pictures.** Before and after, desktop and phone, for at most 3 pages whose picture changed. They are saved in the evidence folder and linked in the pull request description. They stay in the history of the project; `docs/security.md` says so. UNVERIFIED: that GitHub shows such pictures in the description of a private repository. If it does not, the description links to them.
- axe-core (MPL-2.0) is pinned and installed beside Playwright in the reviewer's tool folder, and goes into `third-party.json`.

## Step 3: the reviewer clicks

A new command in the pattern of `review burst`: `zforge review browse <file>`. The reviewer writes the steps into a file, zforge runs them in one fresh browser and prints what the page then holds.

```json
{ "width": 390, "as": "admin", "steps": [
  { "open": "/orders" },
  { "fill": "Customer", "text": "Ada" },
  { "click": "Save" },
  { "see": "Order saved" },
  { "picture": 1 } ] }
```

- Steps: `open`, `click`, `fill`, `choose`, `press`, `upload` (a small file zforge makes), `see`, `notSee`, `picture`. Elements are named by their label or visible text, never by script or selector. At most 30 steps and 2 minutes.
- The answer: each step with its result, the page as a text outline, errors in the browser, and the measurements of step 2 for the last page. All of it is untrusted data.
- One file instead of a browser that stays open between calls: no background process, every try starts clean, and the steps can be shown and repeated.
- The guard of `review screenshot` applies: only the app's own origin, the trusted Playwright, no token in the environment.
- **Proof.** A criterion may be `met` `by` `live` with `browse <file>`. zforge accepts it only when its own log has that run with every step passed and at least one `see` or `notSee`. It may not be the only proof for a criterion for which the plan names a browser test.

**Sign-in.** `as` names an account of step 2 and signs in before the first step. A failed sign-in is an answer to the reviewer and, when every account fails, one medium finding.

## What a person sees

> | Browser tests | 18 passed, 1 of them new |
> | Phone width | Nothing wider than the screen |
> | Errors in the browser | Nothing new |
> | Accessibility | Nothing new found |

Below it the pictures. The posted review lists the steps the reviewer took, in words.

## Local runs

- Step 1: as lint; GitHub runs the tests after the push.
- Steps 2 and 3 work where the member has set `ZFORGE_PLAYWRIGHT_DIR`, as the pictures do today. Without it the review says that they did not run. The page checks need axe-core in the same folder.

## For the builder

- Three pull requests, in this order. Each is useful alone.
- Logic in the CLI, not in the shell. The workflow is close to its test limit of 315,000 bytes.
- With network limits the app runs as its own account; the base's app uses a second copy of the tree in the same way (`src/ci/net-shell.ts`).
- The base's app in step 2 runs in the tree that the checks made for the base, when there is one.
- The time of a review grows. Measure it in the trial, and show it there.
- Docs: as for lint, and `guides/local-runs.md`, `guides/` for the sign-in, `third-party.md`.

## How it is tested

1. Unit tests, each seen failing first, for every rule above. The driver of step 3 runs against a small page in the tests with a real Chromium, including a link and a form that lead off the origin.
2. Pipeline tests: a failing new test; one that failed before; a wavering one; a page that gets wider than the phone; a base that does not start; a page that leads to the sign-in.
3. Real GitHub, `zforge-trial-orders` (it has a sign-in and an admin page): a small Playwright suite first, then one ticket for a screen through each step, and the admin ticket of W33 again. Before step 3 is merged: ten planted faults of the screen kind, and how many the reviewer finds with and without clicking.

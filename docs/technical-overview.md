<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <a href="daily-use.md">Daily use</a> · <a href="best-practices.md">Best practices</a> · <a href="how-it-works.md">How it works</a> · <b>Technical overview</b> · <a href="security.md">Security</a> · <a href="README.md">All pages</a></p>

# zforge: technical overview

zforge turns a ticket into a reviewed, tested pull request. It runs on GitHub Actions in your repository.

AI agents write the spec, the plan and the code, and they review. zforge, which is plain code and no AI, picks each step and checks the results. People approve the spec and the plan, approve the deploy and merge.

The design idea in one line: **agents propose, plain code decides, people approve.**

This page is for engineers, architects and security reviewers. Every feature comes with its limit.

## Architecture

<img src="images/architecture-detail.svg" alt="The zforge architecture. On the left, people and their tools: a GitHub or Jira ticket, approvals, comment commands, and a member's computer with the zforge command, the assistant, local runs and the status app. In the middle, the GitHub Actions workflow. The job gate puts each event in the queue of its change. The job run takes the tool and settings from the default branch, reads the ticket as untrusted data, sets the risk tier, scans, picks the next stage, runs one AI agent per stage, checks protected files, runs the tests itself and saves evidence. The jobs deploy-check, deploy, line, settle, restart, health and jira-report do the rest. On the right, outside systems: a deploy target, package registries, the list of known problems, the model provider, your CI and Jira Cloud. Below, your repository: the pull request, the change branch with code and evidence, and the trusted default branch." width="100%">

| Component | What it does | Source |
|---|---|---|
| Workflow renderer | writes `.github/workflows/zforge.yml` from `zforge.yaml` | `src/ci/` |
| Stage machine | computes the next stage from records and approvals | `src/gates/`, `src/cli/stage.ts` |
| Risk tiers | rates a change low, medium or high from paths and labels | `src/risk/` |
| Agent adapters | start Claude Code or Copilot with a fixed list of allowed tools | `src/harness/` |
| Agent instructions | the skills and agent files that an install writes | `core/` |
| Evidence | records, code facts, secret masking, cost | `src/evidence/` |
| AI review | findings, criteria verdicts, answers, posting | `src/review/` |
| Security scans | leaked keys and vulnerable packages | `src/scan/` |
| Small tickets | measures a change and picks its road | `src/road/` |
| Merge line | turns, conflict checks, small repairs, merging | `src/line/` |
| Numbered files | gives migrations and the like a free number | `src/numbers/` |
| Network limits | separate accounts and an allow-list proxy | `src/net/` |
| Settings | the schema of `zforge.yaml` and the settings catalogue | `src/config/`, `src/settings/` |
| `zforge` command | setup, check, settings, update, identity | `src/member/` |
| Local runs | the agent stages on a member's computer | `src/local/` |
| Assistant, status app | questions in plain words; read-only cards in a chat app | `src/assistant/`, `src/status-app/` |
| Jira | starts changes from tickets and reports back | `src/jira/` |
| Services for tests | local stand-ins such as Postgres | `src/env/` |

The workflow has one queue for each change. No server of zforge's own sits between you and GitHub. State lives in your repository and your pull requests.

## The life of a change

Navy boxes are zforge's code. Cream boxes are agent work. Boxes with an ember ring wait for a person.

```mermaid
%%{init: {"theme":"base","themeVariables":{"primaryColor":"#F4F1EA","primaryTextColor":"#16283F","primaryBorderColor":"#5B6878","lineColor":"#5B6878","edgeLabelBackground":"#F4F1EA","tertiaryTextColor":"#16283F","fontSize":"14px"}}}%%
flowchart TD
  T([Ticket]):::person --> S[Draft spec]:::agent
  S --> AS[Approve spec<br/>or answer its question]:::person
  AS --> P[Draft plan]:::agent
  AS -. small ticket .-> B
  P --> AP[Approve plan<br/>medium and high]:::person
  AP --> B[Build]:::agent
  P -. low risk .-> B
  B --> SC[Security scans]:::code
  SC -- finding --> SF[Fix the finding,<br/>2 rounds]:::agent
  SF --> SC
  SC -- still open --> AL[Allow it,<br/>or fix it yourself]:::person
  AL --> SC
  SC -- clean --> V[Verify<br/>agent reviews]:::agent
  V --> VT[zforge runs<br/>your tests]:::code
  VT --> R[AI review]:::agent
  R -- findings --> F[AI fix]:::agent
  F --> V
  R -- question --> D[Answer it]:::person
  D --> R
  R -- green --> CI[Your CI checks,<br/>if switched on]:::code
  CI --> H[Named reviewer<br/>high risk]:::person
  H --> DA[Approve deploy,<br/>if you deploy]:::person
  DA --> DP[Deploy verified code]:::code
  DP --> M[Merge, or comment<br/>/zforge merge]:::person
  M -- you comment --> L[Merge line]:::code
  classDef code fill:#16283F,stroke:#5B6878,color:#FFFFFF
  classDef agent fill:#F4F1EA,stroke:#5B6878,color:#16283F
  classDef person fill:#FFFFFF,stroke:#E8743B,stroke-width:3px,color:#16283F
```

The picture leaves out waits and loops. A change without a deploy gate goes from review to merge. Small tickets have no separate plan, and no verify agent unless a test or a record fails.

The stage names in the code are `draft-spec`, `await-spec-approval`, `await-spec-answer`, `draft-plan`, `await-plan-approval`, `build`, `scan-fix`, `await-scan`, `checks-fix`, `await-checks`, `verify`, `ai-review`, `ai-fix`, `resolve`, `await-decision`, `await-ai-review-help`, `ci`, `ci-fix`, `await-ci`, `await-review`, `await-deploy-approval`, `deploy` and `done`. A stage starts one agent run at most. The second look adds one to the AI review. The agent never picks the stage.

## Feature catalogue

"Default" is what a new project gets. Setting names are keys of `zforge.yaml`. All keys are in [settings](settings.md).

### Plan and approve

| Feature | What it does | Default | Guide |
|---|---|---|---|
| Spec and plan gates | a person approves with a label before the work starts | spec on every tier; plan on medium and high (`gates`) | [Daily use](daily-use.md) |
| Open questions | each question says what approving means, or that it needs an answer | on | [Daily use](daily-use.md#open-questions-of-a-spec) |
| Answer by comment | the build and verification read a plain comment written after the plan, the AI review one from before its first round; then comment `/zforge` | on | [Daily use](daily-use.md#if-you-approve) |
| Redraft and fix by comment | `/zforge revise` rewrites a spec or plan; `/zforge fix` changes built code | on, 3 redrafts per document | [Daily use](daily-use.md) |
| Project notes | facts in `AGENTS.md` that every agent reads | on when written | [Project notes](guides/project-notes.md) |
| Risk tiers | paths and labels set the tier; agents can only raise it | medium (`tiers`) | [Settings](settings.md) |
| Approvers | limit spec and plan approval to named reviewers | off (`approvals.reviewersOnly`) | [Settings](settings.md) |
| Feature parts | a parent issue with sub-issues; blockers stop a start | on | [Daily use](daily-use.md) |

### Build and verify

| Feature | What it does | Default | Guide |
|---|---|---|---|
| Tests run by zforge | the agent's claim about tests does not count | on (`stack.testCommand`) | [How it works](how-it-works.md) |
| Baseline and one retry | tells old failures and flaky tests apart | both on | [Workflow](workflow.md#flaky-tests-and-the-baseline) |
| Formatter | zforge runs it, not the agent | off (`stack.formatCommand`) | [Settings](settings.md) |
| Your CI in the loop | required checks count; 2 fix rounds | off (`ci.enabled`) | [Your CI](guides/your-ci.md) |
| Services for tests | Postgres and other stand-ins, no secrets | off (`environments`) | [Services](guides/services.md) |

### Independent AI review

| Feature | What it does | Default | Guide |
|---|---|---|---|
| Review and fix loop | a second agent reviews against spec and plan | on with Claude Code (`aiReview.enabled`) | [AI review](guides/ai-review.md) |
| Criteria verdicts | each numbered acceptance criterion needs a verdict with proof | on with the review | [AI review](guides/ai-review.md) |
| Tries your app | sends requests or takes screenshots | off (`aiReview.e2e`) | [AI review](guides/ai-review.md) |
| Second look | checks new high and medium findings again | off (`aiReview.secondLook`) | [AI review](guides/ai-review.md) |
| Review rules and levels | your own checks per path; a model per level or tier | none (`aiReview.rules`, `levelByTier`) | [AI review](guides/ai-review.md) |

### Security

| Feature | What it does | Default | Guide |
|---|---|---|---|
| Key scan | reads every commit of a change | `stop` (`securityScan.secrets`) | [Security scans](guides/security-scan.md) |
| Package scan | finds new packages with known problems | `stop` (`securityScan.packages`) | [Security scans](guides/security-scan.md) |
| Protected files | zforge checks the workflow, settings and its own files after each agent run, and takes a change back | always on | [Security](security.md) |
| Network limits | agent code reaches only listed hosts | `report` for new TypeScript or JavaScript projects with Claude Code, else `off` (`network.mode`) | [Network limits](guides/network.md) |

### Delivery

| Feature | What it does | Default | Guide |
|---|---|---|---|
| Deploy before merge | your command, with approval, to staging or a sandbox | off without a command (`deploy`) | [Deploy](guides/deploy.md) |
| Merge line | tests each finished change with those before it, then merges | on, runs when you comment (`mergeLine.enabled`) | [Merge line](guides/merge-line.md) |
| Numbered files | renames a migration whose number is taken | off (`numberedFiles`) | [Numbered files](guides/numbered-files.md) |
| Updates from the default branch | merges it in, never rebases | on (`branchUpdate.auto`) | [Workflow](workflow.md#the-default-branch-moving) |

### Cost and speed

| Feature | What it does | Default | Guide |
|---|---|---|---|
| Small tickets | no separate plan; a verify agent only when a test or a record fails | on with the label `zforge:small` (`smallTickets`) | [Small tickets](guides/small-tickets.md) |
| Tokens and spend | per agent and per pull request | always on | [Daily use](daily-use.md) |
| Model and effort | `model` is for all agents; `effort` is for all but the reviewer, which has `aiReview.effort` | the agent program's own (`model`, `effort`) | [Sign-in](guides/sign-in.md) |
| Advisor | a second model the agent asks at checkpoints | on (`advisor.enabled`) | [Settings](settings.md) |

### Adoption

| Feature | What it does | Default | Guide |
|---|---|---|---|
| `zforge setup`, `check` | installs, and lists what is missing | commands | [Get started](get-started.md) |
| `zforge settings`, `update` | change settings or version through a pull request | commands | [Updating](guides/updating.md) |
| Assistant | your own Claude Code with strict limits | run `zforge` | [Assistant](guides/assistant.md) |
| Status app | read-only cards in a chat app | built from a clone | [Status app](status-app.md) |
| Jira Cloud | a person starts a change from a ticket; zforge reports back | off (`jira.tickets`) | [Jira](guides/jira.md) |
| Languages | TypeScript or JavaScript, Python, Go, Rust, Java (Maven), .NET | detected | [Status](status.md) |
| Local runs | agent stages on your computer, on your sign-in | off (`localHarnesses`) | [Local runs](guides/local-runs.md) |
| Own name and logo | zforge posts as your GitHub App | off (`github.app`); needs network limits on | [Identity](guides/identity.md) |
| Sign-in choices | API key, subscription, OpenRouter, Copilot | API key (Claude Code) | [Sign-in](guides/sign-in.md) |

**From release 2.4.0:** the two security scans, and the putting back of tests when zforge solves a merge conflict.

Copilot support is early: offline tests only, no AI review, no network limits, no cost figures. Copilot cannot be denied edits by path, so only the check after each run guards the protected files. Use it only on runners that are new for every job. See [status](status.md).

## Technical depth

Each part gives the problem, the mechanism and the limit. The full rules are in [the workflow](workflow.md).

### Trusted code comes from the default branch

**Problem.** An agent can edit the files in its branch, including the tool that checks it.

**Mechanism.** Each job that runs zforge takes the program and `zforge.yaml` from your default branch, never from the change. It records their hashes from Git's objects and refuses to run a changed copy. Shared shell code runs only when its sha256 equals the one written into the workflow. Later reads of the remote use a fresh bare repository, which verifies every object it fetches.

Protected files include `.zforge/`, `.claude/`, `zforge.yaml`, the workflows, CODEOWNERS, `AGENTS.md` and `CLAUDE.md`. zforge makes them read-only during an agent run and compares them after it. On a change, it resets the branch to where it stood (a rewind), comments and fails.

**Limit.** The agent and the trusted steps share one machine in a job. Use GitHub's runners, or runners that are new for every job. Instruction files in subfolders and your build files are not protected. See [defence layers](workflow.md#defence-layers-around-the-agent-run).

### Verified means this exact code

**Problem.** "The tests passed" means nothing if the code moved afterwards.

**Mechanism.** zforge computes a code signature: a sha256 over every path, file mode and file hash of a commit. Only zforge's own record files in the change's evidence folder are left out. A verification is recorded only after zforge's own tests pass on the pushed code. The AI review is bound to the same signature. The deploy job refuses unless the code it deploys has the signature the run job verified.

**Limit.** The "verified" record is a line in a commit message. A person with push access, or code that holds a job token, can forge it. See [verified code](workflow.md#verified-code).

### Approvals go stale

**Problem.** A label stays on while the text under it changes.

**Mechanism.** An approval of a spec or plan must be later than the moment the text reached GitHub, not only later than the commit date, which the writer sets. A redraft, an edit or a changed ticket makes it stale. With `deploy.approval: label`, the label must be later than the verification of the current code and the green AI review. With a protected environment, GitHub asks after the verification, and the deploy job checks the code again. A label counts only when a person with write, maintain or admin access added it. Bots never count. A question that "needs an answer" blocks every spec approval.

**Limit.** By default the person who wrote the ticket may approve it. The label for a deploy is compared with commit dates, which a person with push access can forge. Code on a member's computer can use that member's login to add labels.

### Tests that zforge runs itself

**Problem.** An agent can misread a test run, or report one that never happened.

**Mechanism.** zforge runs your test and build commands after build and verify, with a minimal environment: no tokens, no keys. Before the first build it runs them once on the branch as it is, so old failures are told apart. A failing test command runs once more, and a pass on the retry is recorded as flaky. The deploy job runs the tests again on the exact tree it deploys. The pull request lists deleted test files and new skip markers, measured from the diff.

**Limit.** This is a quality control, not a security gate. The tests run code the agent can change, so that code can make itself pass.

### The AI review loop

**Problem.** The agent that wrote the code is a poor judge of it.

**Mechanism.**
- The reviewer is a separate run with its own allowed tools: no `git`, no `gh`, no push. Any file it changes outside its work folder is put back and reported as a high finding.
- Findings are high, medium, low or decision. The review is green when no high or medium is open, every decision has a person's answer, every criterion is met, and every low is settled.
- Each numbered acceptance criterion needs "met", "not met" or "unverified". A "met" needs proof that zforge checks: a request the app answered, a named test in the file with a green test run, or a file and line for what cannot run.
- With numbered criteria, the reviewer must say whether the change can fail under many requests at once. It can send a burst of up to 100. Without an answer the review is not green.
- The builder fixes, and the reviewer looks again. The loop pauses for a person when the same findings stand on unchanged code, a high or medium lasts 3 rounds, or any finding lasts 5.
- `/decide` answers a decision. `/dismiss` closes one finding, with a reason, by a person with write access.
- zforge posts one review per round and never approves a pull request.

**Limit.** The reviewer is an agent: it can miss bugs and raise false ones. The app it tries is the change's own code, running beside the model credential. See [AI review](workflow.md#ai-review-aireview-on).

### One run of a change at a time

**Problem.** Labels, comments and pushes can start several runs of one change.

**Mechanism.** Each change has one queue for its `run` and `deploy` jobs. One of them works at a time and none is dropped (GitHub holds up to 100 waiting). zforge's own pushes use a lease: they fail when the branch moved. The settle job and a run on a member's computer stand outside this queue. A `/zforge revise` or `fix` is claimed by a commit before the agent starts, so it runs once. When a long review runs out of time, a small separate job starts a fresh run.

**Limit.** An open deploy request holds the queue. Runs for newer pushes to that change wait until a person approves or rejects it.

### Killed jobs and usage limits

**Problem.** A job that is cancelled or times out cannot clean up. An agent could have pushed a false record just before.

**Mechanism.** A settle job runs after a run or deploy job that did not succeed, with no agent and no secret. It reads what the branch held when the job began from GitHub's activity log. It puts the verification and review records back to that. In doubt, the change counts as not verified and not reviewed. A run that stops at a Claude usage limit says when it resets and gives its fix round or command back.

**Limit.** A force-cancelled workflow runs no settle job. With network limits off, an agent can make a job end as a success without its later checks.

### Security scans

**Problem.** A key or a vulnerable package can enter with any commit.

**Mechanism.** [Betterleaks](third-party.md) reads every commit of the change with its message, so a key added and removed is still found. [OSV-Scanner](third-party.md) compares lock and requirements files with the default branch, so only new problems count. zforge checks each program's sha256 before it starts. A serious finding holds verify, review, deploy and merge. The builder gets two fix rounds, shared by both scans. Then a person comments `/zforge allow <id> <reason>`. A scan that cannot run holds the change and is never shown as clean.

**Limit.** The scans catch mistakes, not a key hidden on purpose. Lock files, some folders and large files are not read for keys. Local runs do not scan packages. No code analysis is done. GitHub's merge button is not blocked. See [security](security.md#keys-and-passwords).

### The merge line

**Problem.** Changes that pass alone can break together.

**Mechanism.** You comment `/zforge merge`. At its turn a change gets the default branch merged in. The builder solves text conflicts, and trusted code checks the result: both sides are contained, no conflict line is new, and no file outside the two sides changed. Tests outside a conflict go back as they were, and a lost test fails the check. Then tests, verify and review run again. A separate job merges, with no agent credential.

A repair outside the conflicting files lands without you only within limits: at most 40 lines, only files one side had already changed, and tests and AI review green in that run. No person has read those lines. Set `mergeLine.repairLines: 0` to be asked each time.

**Limit.** A turn takes minutes (an estimate of 10 to 25 is in the guide). It starts no "on push" workflow on your default branch. A person's merge in the same second is noticed only afterwards. Several special cases are tested only against stand-ins. See [merge line](guides/merge-line.md).

### Untrusted input

**Problem.** A ticket or comment can carry instructions, or text that breaks a script.

**Mechanism.** The agent reads the ticket from a file headed as untrusted data, never inside its prompt. Comments count only from people with write access. No workflow `run:` block contains a GitHub expression; event data arrives as quoted variables. In text that zforge posts, mentions, issue references, closing keywords and HTML are made harmless. The agent tools do not allow commenting: zforge posts the agent's words and says they are unchecked. Forked pull requests are skipped.

**Limit.** An agent can still follow a hostile text. The gates, the protected files and your review are what stand behind it.

### Network limits and separate accounts

**Problem.** Code the agent writes runs on the runner and can call anywhere.

**Mechanism.** With `report` or `enforce`, install, tests, build and format run as one account and the agent as another. Neither has `sudo` or Docker. A proxy and firewall rules hold them to your listed hosts; the agent reaches only its model provider and GitHub. `/usr` and `/opt` are read-only meanwhile. `report` refuses nothing and logs what would be refused.

**Limit.** Claude Code on GitHub only. The deploy command and the AI reviewer are not limited. Data can still leave through an allowed host. IPv6 was not tested. Tests that need Docker need `network.mode: off`. See [network limits](guides/network.md).

### Records and spend

Each change has `zforge-evidence/<id>/` on its branch. It holds the ticket, spec, plan, reviews, security review, test results, baseline, checkpoints, AI review records, scan record, deploy record and cost. After the merge it is in your default branch.

`cost.json` records every agent run: stage, model, tokens, who was billed and dollars. Trusted steps write it. The dollars are Claude Code's estimate at API prices; on a subscription they are not a charge. Copilot reports none. A run stopped at a time limit reports no cost, so the total can be too low.

**Limit.** Evidence files are records, not proof. The agent must write some of them.

## Trust model

| Who or what | Trusted for | Not trusted for | What backs it |
|---|---|---|---|
| People with write access | approvals, commands, merging | nothing beyond their GitHub rights | permission lookup; bots refused |
| Your default branch | the tool and the settings | | your branch protection |
| zforge's code | stages, checks, records, posting | security against code with `sudo` in the same job | hashes, fresh repository |
| Builder agent | proposing spec, plan and code | its claim that tests passed; protected files | tool deny list (by path with Claude Code only), rewind |
| AI reviewer | findings and verdicts | approving; changing code | no push; outputs checked |
| Tickets, comments, repository files | data | instructions | headers, quoting, neutralising |
| Tests, install and deploy commands | catching honest mistakes | security: they run agent code | clean environment, human gates |

**Security gates** are the human approvals, the deploy approval, the tier computed again from your default branch, the code signature check at deploy, and the named reviewer on high risk.

**Quality controls** are the trusted test run, the AI review, the checkpoints and the evidence files. They catch mistakes. With network limits off, code the agent writes runs as the same user as the step around it. It can read tokens, fake a test result or leave a process behind. `deploy.secrets` reach that code during the deploy. A forged record is possible for anyone who can push to the branch.

What you must set: branch protection with code owner review, an environment with required reviewers, low-limit credentials, and deploys to staging only. With `deploy.approval: label` the deploy gate is weaker. See [security](security.md#what-you-must-set-on-github).

## How it is tested

| Level | What it shows |
|---|---|
| Unit tests | rules of stages, risk, approvals, evidence, scans, commands |
| Conformance test | both agent programs get the same install output, workflow security and protected paths |
| Pipeline tests | the generated workflow runs as separate jobs from fresh clones, with stand-ins for `gh` and `claude` |
| Acceptance on GitHub | real runs on trial repositories, recorded in `acceptance/` |
| Planted-bug set | how often the AI reviewer finds seeded bugs and raises false alarms |

The repository has about 6,900 test cases in about 315 test files, against about 56,000 lines of TypeScript. About 60 of those files run the generated workflow. Offline tests show the code behaves as designed against stand-ins. They prove nothing about GitHub or the model.

### Measured results

| Run | Result | Limit |
|---|---|---|
| Team trial | 52 tickets, 49 merged, 3 closed on purpose; about 162 USD, middle value about 2.85 | one account played all people; a small app |
| Stress test, waves 1 to 3 (Haiku 5.5) | 54 tickets, 53 merged; hidden tests on the main branch had no failure | not hands-off: people solved conflicts and repaired main |
| Stress test, wave 4 (Sonnet 5.6 builds, Opus 5.6 reviews) | 16 tickets: 12 merged, 4 closed unbuilt for cause; 140.69 USD; ordinary change 6 to 11 USD | 4 planted bugs caught: 1 in a run, 3 by the builder's own tests tried locally |
| Stress test, wave 5 | 11 tickets merged and deployed; 72.92 USD, real sum higher | a second real account, but Claude clicked for both |
| Small tickets | 4 stayed small at 1.79 to 2.53 USD up to the deploy request (1.90 to 5.62 with later repairs); one similar normal ticket 3.39; 2 of 2 hidden mistakes found | six tickets, one comparison |
| Security scans | two tickets for each scan: one made-up key found, taken out and allowed; one package repaired, one allowed | npm packages only; not Windows or macOS for packages |
| Planted-bug set, Sonnet 5.6, `balanced` | 100 of 100 bug runs found; 7 of 30 clean runs had a high or medium | those 7 were true but rated high; one model judged, on a toy app |
| Planted-bug set, Haiku 5.5, `low` | 96 of 100 bug runs found; no finding on clean runs | the set cannot tell the settings apart well |

Dollar figures are estimates at API prices. Sources: `acceptance/team-trial.md`, `stress-test.md`, `small-tickets.md`, `security-scan.md` and `review-bench-results.md`.

## Numbers worth knowing

| What | Value |
|---|---|
| One agent run | 20 minutes |
| Builder run (Claude Code) | 120 steps, 10 USD |
| Reviewer run (Claude Code) | 60 steps, 10 USD |
| Second look | 10 minutes, 60 steps, 5 USD |
| Run job | 60 minutes, 90 with AI review |
| Deploy job | 30 minutes |
| Rounds in one run job | 6; a long AI review continues in a new run |
| Test or build command | 20 minutes each; format 10 minutes |
| Deploy command | 600 seconds (`deploy.timeoutSeconds`) |
| Redrafts of a spec or plan by comment | 3 each |
| CI fix rounds | 2 per change |
| Security fix rounds | 2 per change, both scans together |
| AI review pauses | same high or medium 3 rounds; any finding 5 rounds |
| AI findings kept | 50 |
| Small ticket | 25 lines in 3 files (`smallTickets`) |
| Merge line repair | 40 lines (`mergeLine.repairLines`, up to 200) |
| Wait for your CI | 10 minutes by default, 30 at most (`ci.waitMinutes`) |
| One evidence file | 5 MiB |
| Generated workflow | 500,000 bytes at most |

## Limits and what is not built

- GitHub only. No GitLab, Bitbucket or Azure DevOps.
- No production release, rollback or promotion. Deploy goes to a staging or sandbox place, before the merge.
- Deploys to real cloud accounts have not been tried.
- No code analysis (SAST) scan.
- Claude Code and Copilot only. No switch to a second agent when one fails.
- No rule that a second person must approve a spec or plan.
- Ruby is not supported. Whole tickets have run on TypeScript and Python only.
- It does not learn from past changes. Project notes are written by you.
- GitHub does not start your own CI on zforge's pushes.
- Local runs have no sandbox and no network limit.
- A file of zforge's records can be forged by someone who can push to the branch.

What was seen on real GitHub, and what only tests show, is in [status](status.md).

## Where to read more

- [How it works](how-it-works.md): who does what, on one page
- [Get started](get-started.md)
- [Best practices](best-practices.md)
- [Security](security.md): what zforge protects and what you must set
- [The workflow in detail](workflow.md): every rule
- [Settings](settings.md) and [command reference](cli.md)
- [Status](status.md): proven and not proven

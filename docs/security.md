<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <a href="daily-use.md">Daily use</a> · <a href="best-practices.md">Best practices</a> · <a href="how-it-works.md">How it works</a> · <a href="technical-overview.md">Technical overview</a> · <b>Security</b> · <a href="README.md">All pages</a></p>

# Security model and limits

This page tells you what zforge protects, what it does not, and what you must set up.

In short: the real gates are the human approvals, the deploy approval, and the check at deploy time that the deployed code is the verified code.

## What stands between an agent and your code

Each layer has a hole. Read the last column.

| Layer | What it stops | What it does not stop |
|---|---|---|
| The agent's tool rules (Claude Code) | its tools editing the main protected files and merging | code that the agent writes and runs. Copilot cannot deny edits by path. Some rules are not confirmed on real tools |
| The check after each run | changes to protected files: the branch is rewound | it looks only at the end state of the branch. Your build and test files and instruction files in subfolders are not protected |
| [Your branch rule](#what-you-must-set-on-github) | direct pushes to your default branch, and merges without the approvals and checks that the rule asks for | everything, if you set no rule. The rule that `zforge setup` adds for a single writer asks for no approval. `zforge check` does not report missing required checks or people who may bypass the rule |
| Human approvals of spec and plan | work going on without a person's label | by default no second person is needed. They do not protect an approved spec or plan from someone who can push to the branch |
| [Deploy approval](#deploy-approval-by-label) | a deploy that nobody approved | a label is weaker than a protected environment |
| The verified-code check at deploy | code other than the verified code being deployed | a forged "verified" record, by someone with push access or code that holds a job token |
| The trusted test run | honest mistakes | code that makes itself pass. It is quality control, not security |
| The [security scan](#keys-and-passwords) | keys and listed package problems that got in by mistake | a key hidden on purpose, a new or unknown package problem |
| The [lint and type checks](#lint-and-type-checks) | new problems that your tools report | a changed rule file, script or ignore comment that hides them |
| [Network limits](#network-limits), in `enforce` | calls to hosts you did not list | leaks through listed hosts, the deploy command, the AI reviewer. No project starts in `enforce` |

## What is trusted

- **People with write access.** Their labels, reviews and commands count. Bots do not. Their comments on a pull request also reach the agents, as data: they change no rule, gate or right. A comment written after the plan can correct it. With `approvals.reviewersOnly: true`, after the plan approval only a reviewer's unedited comment does that. Before it, every writer's comments on the plan count, since the approver sees them. See [daily use](daily-use.md#if-you-approve).
- **zforge's own posts.** A comment or review is zforge's when its author is `github-actions[bot]` or the bot of your own [GitHub App](#zforges-github-app-githubapp). Records that a gate reads count from `github-actions[bot]` only.
- **Your default branch.** The workflow takes the zforge tool and `zforge.yaml` from it, never from the change.
- **Not trusted:** tickets, comments, issues, repository files, and everything the agent writes.

The trusted test run is a QUALITY CONTROL, not a security gate. It runs code the agent can change, so that code can make itself pass. It catches honest mistakes.

The files in `zforge-evidence/` are records, not gates. The agent must write some of them, so none can be tamper-proof against it. The review texts, the "How verified" lines and the test-integrity warning are aids for your review, not proof.

## What the agent can reach

- **It can** edit the code, run your install, test and build commands, and push to its own branch.
- **It must not** change the workflow, `.zforge/`, `.claude/`, `zforge.yaml`, CODEOWNERS or the other protected files. With Claude Code its tools deny edits to the main ones. After each run zforge checks them all, and rewinds the branch if they changed.
- **It must not** merge or approve. Its tools deny merging, and approvals from bots do not count. Only branch protection stops a push to your default branch.
- **It holds** the model credential and the job's GitHub token in its environment, and may be able to read them.
- **Copilot** restricts the agent less than Claude Code: it cannot deny edits by path. Use it only on runners that are new for every job, with a token made only for this.
- The check after each run looks only at the end state of the branch, not at each commit.

The agent's instruction files in subfolders, and `CLAUDE.local.md`, are not protected. Your project's build and test files (such as `package.json`) are not either. Read changes to them in the diff.

### Code the agent writes

The tests, install scripts and deploy command are code the agent can change. They run as the same user as the workflow. So they can read tokens, fake a test result, and may leave a process behind.

This means `deploy.secrets` do reach agent-authored code during the deploy step.

On GitHub's runners this code also has `sudo`, so it can replace system programs within a job. Network limits take `sudo` away from the agent and from the install, test, build and format commands. They do not take it away from the deploy command or the AI reviewer.

zforge masks secrets in the saved test output, but only whole values. Part of a secret, or an encoded one, is not masked, and `test-output.txt` is committed.

### Network limits

New Claude Code projects in TypeScript or JavaScript start with `network.mode: report`. Every other project starts with no network limit until you add one.

`report` refuses no host and only reports. `enforce` refuses hosts that are not listed. Neither limits the AI reviewer or the deploy command. What the agent can read can still leave through the hosts it is allowed. With network limits on, the limited account can still read the workflow's step scripts by name. See [network limits](guides/network.md).

With network limits on, `/usr` and `/opt` are read-only, so neither limited account can change anything there, not even through a permission that zforge's search of the disk does not know. Where the mount fails, the folder is searched as before. One exception: a named pipe takes writes on a read-only mount too. In the deploy job both folders are open again for the deploy command, after every process of the two accounts has ended.

The `gate` job may write to issues and pull requests, only to react to a comment. It checks out nothing and runs no code of the change.

## Lint and type checks

These are quality checks, like the tests, not a security gate.

- **Clean copy.** The commands run in a fresh copy of the commit, with its own home and package folders. Only committed files count. A tool that an agent changed in `node_modules` of the work folder has no effect.
- **No secrets.** The commands get the environment of the test run, without the GitHub token. The evidence folder is hidden. The base copy runs the default branch's install scripts, as a normal install does.
- **What can still hide a problem.** The change can edit a rule file, the script behind the command, or add an ignore comment. zforge names these on the pull request and gives them to the AI reviewer. It does not stop the change for them.
- **With network limits,** each command runs as a limited account with the `network.tests` hosts, in namespaces of its own: the work tree is read-only, and `/tmp`, shared memory, locks, mail, message queues and the home folder are private. Its processes die with it. Other folders that anyone may write stay shared.
- **Without network limits,** the commands run as the runner's own user, as the tests do. Code written to cheat can then do what test code can, and could tamper with the check.

## What you must set on GitHub

If no rule requires a pull request yet, and your GitHub plan offers rules, `zforge setup` adds one. It requires a pull request, blocks force pushes and dismisses old approvals. It does not require your CI checks. It asks for code-owner review only when a team of two or more owns zforge's files. If only one person can write, it requires no approval.

`zforge check` does not report missing required checks or people who may bypass the rule. Check those yourself.

1. [Protect the default branch](guides/set-up-by-hand.md#protect-the-default-branch): require pull requests with code-owner review, require your checks, block direct pushes, admins included. This is required, because the agent is allowed to push its branch.
2. Turn on "dismiss stale approvals", so an early approval does not cover later code. A deploy adds a commit, which dismisses the approval, so approve once more before you merge.
3. Keep the CODEOWNERS entries that zforge adds for its protected files.
4. For deploys, use a GitHub environment with required reviewers. Check yourself whether self-review and admin bypass are prevented; zforge only checks that a reviewer rule exists.
5. Use one dedicated, low-limit model credential, and narrow deploy credentials.
6. Point deploys at staging or a sandbox, never production.
7. Use GitHub-hosted runners, or self-hosted runners that are new for every job. Reused runners are not safe.
8. Read the diff before you approve, most of all without branch protection or environment reviewers.

zforge does not require that a second person approves a spec or plan. Whoever wrote the ticket can approve it, if they have write access. With `approvals.reviewersOnly: true` in `zforge.yaml`, only a person listed in `reviewers` can; a listed reviewer can still approve their own ticket. The deploy label is not limited.

## Keys and passwords

zforge looks for keys and passwords in the commits of a change, with the program [Betterleaks](third-party.md). Plain code does it, not an agent. The setting `securityScan.secrets` is `stop` (the default), `warn` (findings are only listed) or `off`. It is read from your default branch.

**What is read.** Every commit the change has that your default branch does not, with its message. So a key that was added and removed again is found. A merge commit counts only for what none of its parents has. Nothing about your project is sent to anyone, and no finding is checked against its provider. The values are never written to a record, a comment or a log.

**When.**

- On GitHub, at each step of a run in which the branch has commits that were not scanned yet. This covers the build, fix runs, a person's push, a local run's push and a turn of the merge line.
- The deploy job, and the run that a `/zforge merge` comment starts, scan for themselves.
- In a local run, before zforge pushes: it asks you in the terminal.
- With Claude Code, before the agent runs `git commit`: zforge refuses a commit with a key. This is a help, not a protection. Code that the agent writes can commit without it.

**What stops.** A finding that the program is fairly or very sure of holds the change: zforge verifies, reviews, deploys and merges nothing. GitHub's own merge button is not blocked by the scan. A finding it is less sure of, such as a plain password, is only a warning. The builder gets two rounds to take the key out of the file. A person still has to act, because the key stays in the history of the branch. A scan that cannot run holds the change too, and is never shown as clean.

**What you do.**

1. Replace the key at its provider. A key that reached GitHub is leaked.
2. Comment `/zforge allow <id> <reason>` on the pull request, with the id from zforge's comment. You need write access. For a false alarm, use the same command and say so in the reason.

**What stays open.** The scan catches mistakes, not a key hidden on purpose. It does not see:

- a key split into two strings;
- a key over several lines, such as a private key, written under a first line that was already there (only the lines below `-----BEGIN` change) and replaced or removed again by a later commit of the change;
- files that hold a NUL byte, UTF-16 files, and files over 64 MiB;
- lock files (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `go.sum` and others), `go.mod`, pictures (SVG included) and fonts;
- `node_modules/`, many `vendor/` folders and Python library folders;
- zforge's own saved test output and scan record;
- keys that are on your default branch already;
- text that is in no commit, such as a comment on GitHub or the pull request's description. The ticket's text is committed as `ticket.md`, so it is scanned.

Commits made without the `git commit` hook are found only after the commit exists. A comment such as `gitleaks:allow` or `betterleaks:allow` beside a key does nothing, and a settings or ignore file for the program in your repository is not read.

## Packages with known problems

zforge also looks for packages with known problems that a change brings in, with [OSV-Scanner](third-party.md) 2.8.1. Plain code does it, not an agent.

The setting `securityScan.packages` is `stop` (the default), `warn` (findings are only listed) or `off`. It is read from your default branch, and it is independent of `securityScan.secrets`.

**What is read.**

- The names and versions in lock files and requirements files, and in `go.mod`, `pom.xml` and .NET project and package files.
- The program does not read every version. zforge reads `Directory.Packages.props`, `.csproj`, `.fsproj` and `pom.xml` itself too, wherever an entry stands (also in the profiles and plugins of Maven), and gives the program each literal version it finds. What the program finds with it is listed under the file that names the version.
- An entry whose version is still not known is not checked: a range, a floating version such as `13.*`, a property that the `pom.xml` itself does not set and that the program does not follow, a version that is a property in `Directory.Packages.props` or a .NET project file (also one that the same file sets, as another file can set it again), a version that a parent or BOM outside the repository sets, a requirement without a version, or a git dependency. Each text about the scan says how many packages that are, for example "2 packages not checked: no exact version in the package files". Your project's own workspace packages and Maven modules are not counted.
- zforge compares the change with the commit of your default branch that it left from, in one run with one list. Only a problem that the change alone has counts.
- A requirements file gives a version only where it pins one with `==`. A floor such as `>=` installs the newest version, so it is no finding.
- Nothing about your project leaves the machine. The list of known problems is downloaded from `osv-vulnerabilities.storage.googleapis.com`, only when a package file changed.
- The list is large (226 MB for npm). A later run may download it again.

**A lock file that is behind.** A package that is in no lock file would not be scanned and could still be installed. So zforge also reads `package.json` and `composer.json` for what the change adds or alters. It stops when the lock file nearest to it does not hold that package (or, for an exact version, that version).

| Case | What zforge does |
|---|---|
| An override puts another package in its place | follows it |
| A `catalog` entry of `pnpm-workspace.yaml` that a `package.json` uses | compares it with what `pnpm-lock.yaml` records |
| The lock file is in a folder above, and the manifest's folder is a member of the workspace declared there (`packages` of `pnpm-workspace.yaml` for pnpm, else `workspaces` of `package.json`) | stops when the lock file does not hold the package |
| The lock file is in a folder above, and the folder is no member, as for an example project or a template | only warns |
| A workspace that a member declares for itself | is not followed: below it, zforge only warns |
| A range, in a changed lock file | counts as held when the package is there in any version |

`peerDependencies`, package addresses in a package file and overrides changed alone are not compared with the lock file. For the other manifests (`Cargo.toml`, `pyproject.toml`, `Gemfile` and so on) only the lock file is looked at.

**When.** On GitHub, at each step of a run. The deploy job and a run that a `/zforge merge` comment starts scan for themselves when needed. Not in local runs and not before a `git commit`: GitHub finds these after the push.

**What stops and what warns.**

| Finding | Effect |
|---|---|
| A new problem of severity 7.0 or more, or with no severity | stops |
| A new problem below 7.0 | warns |
| A problem that the default branch has already | counted, never stops |
| A package that the change brings in without a known version (a warning that names the file and the package) | warns, never stops |
| Any problem in a first lock file (the folder had package files but no lock file, and none of that language could be read) | warns |
| A package that the change adds to or alters in `package.json` (`dependencies`, `devDependencies`, `optionalDependencies`) or `composer.json` (`require`, `require-dev`) and the lock file does not hold | stops; warns below a lock file in a folder above whose workspace the folder is no member of |
| A file that could be read before and is broken now | stops |
| A broken file that could not be read before | warns |
| A lock file that listed packages and is removed while its folder keeps other package files, and no file of that language in the folder lists packages | stops; warns when a lock file in a folder above was read |
| No lock file that can be read | shown as "not checked, no readable lock file" |

A scan that cannot run holds the change, and is never shown as clean. This includes:

- a list that cannot be downloaded;
- a changed package file over 50 MB;
- more than 5,000 package files.

A stop holds the change as a key does. GitHub's own merge button is not blocked.

**Repair.** The builder gets two rounds to do one of these:

- take a repaired version, when there is one;
- bring a lock file up to date;
- repair a broken file.

On GitHub, a round that changed no code is the last one. Without a repaired version a person decides at once.

**When the agent cannot change the lock file.** The agent may run only your configured commands (`stack.testCommand`, `stack.buildCommand` and `stack.installCommand`). When none of them can change the lock file, as with `npm ci`, the builder changes nothing. That round is the last one, and a person decides.

- **npm.** To let the agent do it, set `stack.installCommand` to `npm install` and [run the zforge install again](settings.md). The agent may then run `npm install` with more words after it, such as a package and a version. zforge runs `stack.installCommand` itself before the agent, too. What it writes must be committed or ignored, or the deploy refuses. This npm advice was read in the code and has not been tried in a real run.
- **pnpm.** On a build server it changes the lock file only with `--no-frozen-lockfile` added, as in `pnpm install --no-frozen-lockfile` (yarn 2 and later: `--no-immutable`). The agent adds it unless your configured command names `--frozen-lockfile` or `--immutable`.

**What you do.** Take another version or another package and push. Or comment `/zforge allow <id> <reason>` when the problem does not touch your project. You need write access. An allow counts for that problem in that version of the package.

**What stays open.**

- Only names and versions are compared with a public list. A new or unknown problem is not found, and no code is looked at.
- A project without a lock file or another file from the list above is not checked, only warned about. `package.json`, `Cargo.toml`, `pyproject.toml`, `composer.json` or `go.sum` alone are not enough.
- A first lock file only warns, whatever it lists.
- Of `pom.xml` and .NET project files only the packages named there are checked, not those that they bring along, unless `packages.lock.json` or a Gradle lock file lists them.
- `Directory.Build.props`, `.vbproj` and other project files than those above are not read, so packages named only there are not checked and not counted.
- The properties of a Maven parent inside your repository are not followed: a package whose version one of them sets is counted as not checked.
- The `annotationProcessorPaths` of a Maven plugin are not read.
- A vulnerable version that a change adds to `dependencyManagement` or as a `PackageVersion` stops the change, also when nothing uses it. A person can allow it.
- Versions that a parent or BOM outside the repository sets are not known, so those packages are not checked, only counted.
- A version in `Directory.Packages.props` is looked at when it is added or changed there. A change that only starts to use a package that is listed there already brings in no new finding.
- `node_modules/` is skipped.
- A `pom.xml` whose parent lies outside the repository may be followed to another file of the machine. This can only show names of packages with known problems.
- Packages are not looked for in local runs.

## Production alerts

With `alerts` set, a second workflow reads your monitoring tool, or runs your own script, and opens issues ([guide](guides/alerts.md)). No agent and no model runs in it.

- **Untrusted text.** Anyone can send an error, and the key for sending is public in every website. So the message, user, request, tags and breadcrumbs are never read into a ticket or a log. Only words that already stand in your repository or settings pass, plus numbers and dates in their right form.
- **The key.** `ALERTS_TOKEN` may only read events. It is in the environment `zforge-alerts`, open to your default branch only, and one step of one job holds it. Without environments it is a repository secret, and every workflow of the repository can read it.
- **Your own script** (`source: command`). It runs from the default branch with `PATH`, `HOME`, `LANG` and the secrets in `alerts.secrets`: no GitHub token and none of the runner's files. What it prints is checked like any alert, and neither stream is logged. It is no sandbox: the step after it runs on the same machine and holds a token that can only read. zforge ends what the script started, puts the runner's files back and stops if its own copy changed. A process that starts a session of its own is not reached, and a script can also replace programs that the next step uses, so it could hand over what it likes. That is why the job that writes, on a runner of its own, checks every record against the repository again: words that are not in it never reach a ticket. Numbers and dates are taken as given.
- **Rights.** The job that reads holds no right to write. The job that writes (`issues: write`) holds no key and runs no code of your project. The job that reads runs only `alerts.command`, when you set it.
- **Nothing starts.** An issue by a bot and the label `zforge-alert` start no change. A person adds `zforge`.
- **Public repositories** get no ticket unless `alerts.publicTickets` is `true`.
- **What stays open.** A person who pastes the error message into the ticket brings it to the agent. Fake errors can point at a real line and ask for a person's look. Whoever holds a job's token can write an issue as `github-actions[bot]`.

## The merge line

With `mergeLine.enabled` (the default) zforge can merge a pull request after a person with write access comments `/zforge merge`.

**Who merges.** A separate trusted job, `line`:

- holds no agent credential;
- checks out the default branch only, and runs nothing of the change;
- has write access to contents, pull requests, issues and actions.

The merge goes through GitHub's API, so your branch rules apply to it.

**When it does not merge.** Every merge is decided again from GitHub and Git. There is no merge when:

- a read fails (after a few tries);
- a person with write access has an open "request changes";
- a high-risk change lacks its approval.

**Code that came after your request** (the default branch merged in, solved conflicts) is merged only when the run job that reports it verified it itself, or the run it restarted from did. The job outputs carry that, never a commit message or `refs/zforge/line`: an agent can write both. This holds for locally run changes (`zforge:local`) too, since the agent's job token can set that label.

**Small repairs can land without a person reading them.** Up to 40 lines (`mergeLine.repairLines`) can land this way. Set `0` to be asked each time. They land only when all of this is true:

- They stand only next to what the change or the default branch had changed.
- The same run tested them.
- Its own AI review passed them. Or it found only criteria it could not check, which a person had accepted by label, and the repair touches test files alone.

The run job's output carries that too (`+green` or `+accepted:<n,...>`), and the job `line` checks the acceptance again.

**What is not trusted.** Records, comments, labels and `refs/zforge/line` stay untrusted: they can make a run verify and review once more, not merge. `refs/zforge/line` is a schedule only, never a permission. An agent could write it, and the most that gives is a wasted or late turn.

**Limits.**

- A new `/zforge merge` comment covers the code as it is when written, without a further verification by the run that merges it. A finished-looking change can rest on a forged record, so read what changed before you comment again.
- The runner's output file is saved and put back around every run of untrusted code. The limit is the same as for the other outputs: a process that outlives its session as the runner's user is not held off.
- zforge takes no lease on the default branch. A person's merge in the same second is noticed only afterwards.

**What was seen.** On real GitHub, in a trial repository, these were seen: finished changes landing in turn, a change that broke with an earlier one being kept out, solved conflicts, a high-risk change waiting for a new approval, and one small repair landing by itself. Most refusals are tested against stand-ins only, such as a person pushing during a turn, "request changes", or a builder that removes a test. No run on real GitHub tried a forged record or a forged `refs/zforge/line`. What zforge does with them is covered by tests and by reading the code only, and the limits above still hold. The list: `acceptance/merge-line.md` and [status](status.md). How to use it: [the merge line](guides/merge-line.md).

## Numbered files

With `numberedFiles`, zforge renames files and writes two records as lines of its own commits. An agent can push to its branch, so here is what a forged line could do.

| Line | What it says | A forged one |
|---|---|---|
| `Zforge-Deploy-Began` | a deploy of the commit before it begins | counts as deployed: zforge can then ask a person, or give a higher number. It never allows anything |
| `Zforge-Renumbered` | zforge renamed a file, with `by` the comment that allowed it for a deployed file | counts for a deployed file only when GitHub shows that comment as an unedited `/zforge update renumber` of a person with write access, and only in the oldest commit that carries this comment |

A run that ends refuses both lines from an agent and rewinds its push. A run that was killed before that check can leave them behind, and as the same bot pushed them they cannot be told from zforge's own. The check before a merge does the renaming again and compares, so an agent cannot hide another change in it or push the numbers up.

Two limits stay. A member who can push `zforge/*` branches with an open pull request can push the numbers of other changes up; it shows in the file names. A history that was rewritten by force can lose a record, as it can lose the verification today.

## zforge's GitHub App (`github.app`)

With [zforge's name and logo](guides/identity.md), zforge has one more secret: the private key of your own App, `ZFORGE_GITHUB_APP_KEY`. Without an App nothing here applies.

**Who holds what.**

| Who | Has |
|---|---|
| One step of the `run` job, which runs before any code of the repository | the key. It makes a token for this repository only, good for one hour, with three rights: write pull requests, write issues, read contents |
| The deploy job and the merge line | no key and no token |
| The agent, the AI reviewer, your tests and your format command | no token: zforge takes it out of their environment, and blanks it in output |

The App needs the network limit, so that the agent's code runs under another account than the step that holds the token.

**Who is trusted.**

- zforge knows the App by the number of its bot user (`github.app.botId`, from the default branch), which a rename keeps.
- "Approvals revoked", the stamp of spec, plan and ticket, and the merge line's records are always written with the job token and read from `github-actions[bot]` only.
- A renamed, removed or stolen App cannot make an old approval count.
- An App cannot approve in zforge: any bot is refused.

**What the key could do in the wrong hands**, in every repository where the App is installed:

- post, edit and label as zforge;
- open and close pull requests, which starts your CI without a person's yes;
- probably submit an approving review. zforge ignores it. Whether your branch rule "required reviews" counts it is not tested yet.

It cannot push code or merge. The key does not expire. As with every repository secret, a person who can push a workflow to the repository can read it.

So: use one App for each account or client, install it only where zforge runs, and [replace the key](guides/identity.md#replace-the-key) when in doubt.

The agent holds the job's GitHub token, as before, and could misuse it to post as `github-actions[bot]`. The App neither repairs nor widens that.

## Known limits

### Deploy approval by label

`deploy.approval: label` is **weaker** than a protected environment.

- It is only as safe as your default branch, which some plans cannot protect.
- Anyone who can push to the change's branch can forge the verification record. An earlier label then deploys new, unreviewed code (low and medium risk).
- Any program that holds a write user's GitHub token can add the label.
- Without environment secrets, deploy secrets are repository secrets, which other workflows can read.

### People and tokens with push access

The "verified" record is a line in a commit message. Someone with push access, or code holding a job token, can forge it. Another change's job holds such a token and runs agent code. For low and medium risk, only the environment reviewers stand against this. High risk also needs a review of that exact code.

`approvals.reviewersOnly` limits whose label counts; it does not protect an approved spec or plan from someone who can push to the branch, and it does not limit who merges.

### Credentials

- A personal subscription token stored as a secret pays for every run, whoever opened the ticket. For a team, use an API key.
- With OpenRouter or another third-party model endpoint, the job's GitHub token can reach that provider if the agent prints it.
- On a self-hosted runner, do not keep a `cargo login`; project code could read it.

### AI review

The reviewer starts your app, which is the change's own code. It runs as the same user as the reviewer and may read the model credential. Use low-limit credentials, and never point it at a real service. With network limits on, the app runs as a separate account. This was tried on a real runner, but not yet in a whole review.

The reviewer is an agent. Its verdict does not replace your review.

### Runs on a member's computer

`zforge run` has no sandbox. The agent's own tools cannot run `gh` or push. But code it writes and runs through an allowed command uses your `gh` login and git credentials. It can add approval labels as you, and a container does not stop that. Low and medium risk then rest on that member alone. Use `deploy.approval: environment`, and a second reviewer for high risk.

Still run it in a container or a virtual machine: that limits what else on your computer it can reach.

When a check fails in a local run, zforge pushes nothing and rewinds nothing.

### Things to watch

- A stray branch an agent pushes stays on GitHub until a person deletes it. Review it first.
- Some of the agent's deny rules have not been confirmed on real tools. The check after each run is the backstop.

The full trust model, layer by layer: [workflow](workflow.md).

## See also

- [How it works](how-it-works.md)
- [Deploy](guides/deploy.md)
- [Local runs](guides/local-runs.md)
- [Status](status.md)

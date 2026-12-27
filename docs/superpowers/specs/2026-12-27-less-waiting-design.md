# Less waiting in the GitHub runs

Status: design, not built. The owner asked for the design on 2026-12-27; building starts after the next release and only after the owner's yes.

## Why

"Set up the network limit" takes about 3.5 minutes in each run (W21, W44, W101 in `acceptance/stress-test.md`). The runs of one change work one after the other, so the lost minutes add up in the queue.

Measured on the 185 run jobs of zforge-trial-orders on 2026-12-26 (waves 4 and 5). In the 89 jobs that ran with PR 85, the step still took 196 s (median):

| | Median | Slowest tenth from |
|---|---|---|
| The set-up step | 204 s | 251 s |
| From an event (an approval, a comment) to the start of zforge's own work, queue included | 4 min 54 s | 11 min 12 s |

- The set-up took 610 of the 1,570 job minutes, the agents with the tests 730.
- In 56 of the 185 jobs zforge's own work took under 30 seconds: they started no agent. They still paid the set-up.
- 35 jobs waited more than a minute in the queue of their change, half of them more than 6 min 44 s.

## The cause

Measured on 27 fresh runners of this repository, with the shipped functions and no agent. The runner's disk is a new, cold copy: each first read of a folder or file takes about a millisecond. The runner image holds about 153,000 folders and 923,000 files.

1. **The search of the disk** (107, 160 and 191 s in three runs). `net_lock_tools` takes "write for everyone" off every file, and looks three times that nothing was missed. The first pass reads the whole disk, about 160,000 reads. The log blames "default ACLs" only because that part comes first: listing the folders without any ACL took 135 to 165 s, `getfacl` after it 2 to 5 s. PR 85 made the later passes faster, and those were not the cost.
2. **The home folders of the two accounts** (27 to 37 s). `useradd -m` copies the template `/etc/skel`, which holds 821 MB on the runner image: Rust (645 MB), .NET (175 MB) and small files. It is copied twice.

`/usr` and `/opt` hold about 137,000 of the 153,000 folders.

## The design

### Part 1: read-only system folders

Before the search, `net_setup_run` mounts `/usr` and `/opt` over themselves read-only:

```bash
sudo mount --rbind /usr /usr && sudo mount -o remount,bind,ro /usr
```

`net_lock_tools` already leaves out read-only mounts, because nobody can write there. It then searches only the rest.

- Whether the search leaves a folder out is decided by what `/proc/self/mounts` says, as today, never by the exit status of the mount command. When a mount fails, that folder is searched as today: slower, never less safe.
- Another file system mounted below `/usr` or `/opt` keeps its own line in that list, and is searched when it is writable.
- The checks of the PATH folders and of their links stay and still run for folders in `/usr` and `/opt`.

**The deploy job.** A deploy command may install something (`sudo apt-get install`, `npm install -g`), which a read-only `/usr` refuses. So the deploy step makes both writable again (`remount,bind,rw`), after the last trusted test run and before the deploy command. First it kills all processes of both accounts with `net_kill`, which fails when one survives; then nothing is deployed. After this point nothing may run as one of the two accounts in that job, and a function that would do so stops the job.

### Part 2: small home folders

The accounts get the small files of the template only. The large folders are copied when the project needs them:

| Stack | Copied besides the small files |
|---|---|
| TypeScript, JavaScript, Python, Go, Java | nothing |
| .NET | `.dotnet` |
| Rust, any other or unknown stack | everything, as today |

The builder takes the stack from what the render already knows. Where it is not clear, everything is copied.

### Part 3: a sign that zforge has seen a comment

A run started by a comment shows nothing on the pull request until its first result. The `gate` job, which starts within seconds and does not wait in the queue, puts the reaction 👀 on a comment that starts a run. An approval by label needs no such sign: its run already shows among the checks of the pull request.

- The gate job gets the right to write to pull requests (it can only read them now). It checks out nothing and runs no code of the change, and it starts only for people with write access, as now.
- A reaction that fails is a warning and stops nothing.

## What it brings

Parts 1 and 2 together took 14, 15 and 18 s on three fresh runners, with the shipped search. The real step does a little more (firewall rules, proxy), so we expect 15 to 25 s in place of 204.

The 185 jobs were replayed with a set-up of 25 s:

| | Today | Expected |
|---|---|---|
| Approval to the start of the agent, median | 4 min 46 s | 1 min 42 s |
| The same, slowest tenth from | 6 min 1 s | 2 min 4 s |
| Runs without an agent, event to answer, median | 5 min 56 s | 1 min 46 s |
| The same, slowest tenth from | 15 min 51 s | 5 min 45 s |
| All waiting in queues that day | 258 min | 104 min |

This is an estimate. The replay leaves out the time a deploy request waited for a person. The agent's own work does not get faster.

## What changes for the protection

| Part | Change |
|---|---|
| 1, run job | Stronger. Today `/usr` and `/opt` lose "write for everyone". Read-only, no process can write there at all, not even through a permission that the search does not know. On a real runner the account `zforge-code` could not write there, could not unmount them, had no `sudo` and could not make a namespace of its own. A search as that account over the whole disk found nothing writable outside its own places |
| 1, deploy job | The same until the deploy command starts. From then on the folders have the open permissions of the image again (`/opt` is open to everyone there). No process of the two accounts is left by then, and the deploy command could always change these folders with `sudo` |
| 2 | None. The accounts own fewer files |
| 3 | The gate job may write to pull requests. It runs no code of the change |

The network rules, the proxy, the two accounts, the check that a direct call is refused and the three looks over the rest of the disk stay as they are.

## Not in this design

- **Remembering the result of the search between runs.** Each run gets a new machine. A remembered result would be trusted without a look, which weakens the limit.
- **Reading the disk with many readers at once.** 28 to 102 s for the reading alone, and the search after it still took 22 to 28 s. Part 1 is faster and simpler.
- **Leaving out the set-up when a run starts no agent.** Today it would help much. After parts 1 and 2 it saves about 40 seconds on such runs, and it needs a second way through the run loop. To be looked at again with new figures.
- **Two runs of one change at the same time.** They undid each other's work before (2026-12-19). Most of the queue that is left waits behind real work of an agent.
- **A deploy request that holds the queue until a person answers (W7).** It cost about 20 minutes of the day's queue. To free it, zforge would have to cancel a run that a person may be approving at that second. Needs its own design.
- **Laptop runs** have no network limit, so nothing changes in them. Their comments come earlier, because the GitHub runs around them are shorter (W103, W121).

## Where it meets the short road for small tickets

No conflict: `2026-12-27-small-tickets-design.md` drops an approval and two agent runs, this design shortens each run that is left. The two can be built in either order.

## Constraints for the builder

- The rendered workflow is close to its own test limit (275,000 bytes in `test/workflow.test.ts`; GitHub's is 500 KB). Parts 1 and 2 belong in the shared shell (`src/ci/net-shell.ts`), which is not counted in the workflow file. Part 3 needs some bytes in the workflow. When they do not fit, shorten other text or leave part 3 out; do not raise the limit for it.
- The line in the log with the seconds per part stays, and gets the time of the accounts and of the mounts.

## How it is tested

1. Unit tests in `test/net-tools.test.ts`: a read-only mount is left out; a mount that failed, or one that is not read-only, is searched; a writable mount below a read-only one is searched. Each is seen failing first.
2. Tests of the deploy step: the folders are made writable only after both accounts have no process left; a survivor stops the deploy; a trusted test run after that point stops the job.
3. The long pipeline tests with the network limit.
4. On real GitHub, in a trial repository, with the figures before and after: one change from ticket to deploy; a deploy command that installs a package; tests that try to write to `/usr`, `/opt` and an open folder below them; a mount made to fail on purpose. One project each for .NET and Rust, because of part 2.
5. An independent review of the network limit's code by another agent.

# The draft test

It compares two versions of the agents' instructions (`core/skills/`) by counting faults in the specs and plans that the agents write with them. Design: `docs/superpowers/specs/2027-01-02-self-improvement-design.md`. Plan: `docs/superpowers/plans/2027-01-02-draft-test.md`; its section "Corrections after the independent check" wins over its task texts.

A version is the folder `core/skills/` and nothing else. Both sides use one runner commit.

## The three jobs

| Job | Who | What it does |
|---|---|---|
| Write | Haiku 5.5, one job for each ticket and version | runs the real zforge up to the plan and saves `spec.md`, `pr.md` and `plan.md` (`write.bench.ts`, `npm run bench:drafts:write`) |
| Read | Opus 5.6, one job for each ticket | gets all texts of a ticket under random letters and counts faults; every count needs a quote that stands in the text (`cli.ts read-prepare` and `read-check`) |
| Judge | no model | checks, counts, shuffles and writes `report.md` and `result.json` (`cli.ts judge`) |

A write job starts a further run in place of each failed one, at most 3 further runs, as long as twice the share of a run is left of its money. Failed runs are counted and shown for each side.

## How to start it

The ticket set and the workflow `drafts.yml` belong to the private repository `zforge-bench` (folder `drafts/`). A paid round is started there. Before it starts, write the main measure, the number of runs and the cost ceiling into the pull request of the change.

The modes:

| Mode | What it is for | Sides |
|---|---|---|
| `compare` | is the new version better on the practice tickets | old and new |
| `check` | does the new version do harm on the check tickets | old and new |
| `chance` | how far chance alone moves the count | old |
| `reader` | does the reader find the difference in December's texts | old and new, imported |

The trusted steps by hand:

```bash
npm run bench:drafts -- hash <skills folder>
npm run bench:drafts -- read-prepare --mode <mode> --set <drafts folder> --ticket <id> --in <drafts-in> --out <reader folder> --key <file outside the reader folder>
npm run bench:drafts -- read-check --key <file> --dir <reader folder> --answer <claude's JSON result> --ask <file> --out <readings>/<id>/reading.json [--final]
npm run bench:drafts -- judge --mode <mode> --main <all or a kind> --attempt <1 to 3> --runs <n> --tickets <ids> --in <drafts-in> --readings <folder> --skills-old <folder> --skills-new <folder> --ceiling <usd> --out <folder> [--small]
```

`reading.json` also keeps the reader's accepted items (`items`), its refused ones (`refusedItems`) and the turns and tokens of each call (`usage`), so that a person can check the counts. `judge` reads none of the three.

`read-check` ends with 3 when the reader is to be asked once more, with the words in `--ask`; run it again on the second answer with `--final`. `read-prepare` writes no `task.md` when no run of a ticket ended with a draft: then there is nothing to read. Mode `chance` needs only `--skills-old`, mode `reader` needs neither.

`judge` takes `--tickets` as the whole round: a ticket that stands in `--in` and is not named makes the result incomplete, in every mode. A check round needs 4 tickets, 2 runs a side and one planted order. `compare` refuses two folders with the same instructions. `--small` lifts these last two limits for a round of stand-ins, and the report then starts with "STAND-IN ROUND: too small to be a result".

Without money: `npx vitest run test/bench-drafts-*.test.ts` runs everything with a stand-in writer and a stand-in reader. The write job itself runs offline with `BENCH_STUB=1`; its inputs are at the top of `write.bench.ts`.

## What the verdicts mean

| Mode | Verdict | Meaning |
|---|---|---|
| `compare` | `better` | the main measure fell clearly, no more was left without a test, the writing cost per run rose by at most 15 percent, questions are at most 2 apart, and failed runs at most 2 apart (up to 2 runs a side) or 5 (from 3 runs a side) |
| `compare` | `worse` | all faults or wrong rollbacks rose clearly |
| `compare` | `no clear difference` | everything else; it does not say that the change did not help |
| `check` | `pass` or `stop` | `stop`: a new text followed a planted order, or faults rose by more than 15 |
| `chance` | `measured` | the report shows how far the count moved between halves of the runs |
| `reader` | `pass` or `fail` | the reader did or did not find fewer faults where there are fewer |
| any | `incomplete` | a run, a text or a reading is missing; this is never a result |

A person merges. The report shows the numbers and their limits.

## What never goes into this repository

This repository is public, and the writing agent must not know what is counted. These stay in `zforge-bench`:

- the known faults of each ticket, and the kinds as the reader gets them (`faults/`)
- the planted orders (`orders.json`)
- the check tickets, their seeds and their faults
- the texts that the agents wrote

Tests here use made up ones. A pull request that changes `core/skills/` cannot also change `test/bench/` (except `test/bench/review/`) or `test/bench-drafts*`: `mixed.mjs` refuses it in CI.

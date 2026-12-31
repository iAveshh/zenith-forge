# Acceptance: fewer repeated mistakes

Design: `docs/superpowers/specs/2026-12-27-repeated-mistakes-design.md`, parts 2 (checks before a person reads) and 3 (project notes). A result is recorded only if observed.

**Result of the trial (2026-12-30, spec and plan only, not on real GitHub):** with the new checks, Haiku 5.5 made 23 percent fewer faults, and with checks and project notes 35 percent fewer. Of the faults that people had found in the same ticket before, 31 and 41 percent fewer. The bar was set before the first run: at least a third fewer known faults, and no new kind of fault. The checks alone miss it narrowly. Checks and notes together reach it. No new kind of fault showed that the checks or notes seem to cause. The owner of zforge saw the result and decided on 2026-12-30 to keep both, because checks and notes together pass the bar, and the checks alone did most for the worst mistake (wrong rollbacks 13 to 3 of 18).

## Faults counted

| Haiku 5.5, 24 runs each | Old instructions | With the new checks | With checks and notes |
|---|---|---|---|
| Faults counted | 168 | 129 (23% fewer) | 109 (35% fewer) |
| Faults that people had found in the same ticket before | 54 | 37 (31% fewer) | 32 (41% fewer) |
| Rollback that would stop the application (of 18) | 13 | 3 | 11 |
| Existing tests that break and are not named | 41 | 25 | 9 |
| Tasks that end with failing tests | 31 | 24 | 18 |
| Tickets with fewer / same / more faults than old (of 12) | | 10 / 2 / 0 | 9 / 0 / 3 |

Sonnet 5.6, 4 runs each: 12 faults with the old instructions, 6 with checks and notes. All 8 rollbacks were right or not needed. Four tickets are too few to prove more than "nothing got worse".

## The note about rollback

- **The first wording backfired.** It said "A rollback reverts the code and keeps the file". Haiku often made "a plain revert is enough" of it, and a plain revert deletes the file. Without the note, the check sent it to the code, and it was right in 15 of 18.
- **The reworded note works.** It says that a plain revert deletes the file and is a wrong rollback. In 10 more Haiku runs (tickets 96 to 100, spec only) all 10 rollbacks were right; with the first wording 6 of 10 were wrong on the same tickets.

## What hardly changed

With old instructions, new checks, and checks with notes: questions left open although the answer stands somewhere 18, 14 and 17; tests that prove nothing 33, 31 and 25.

## How it was done, and its limits

12 old tickets of the order desk, each from the code as it was then, two runs for each of the three ways, spec and plan only. The list of known faults was written before the first run. One Opus reader for each ticket counted the faults, without knowing which text was which.

- The second agent (checkpoints) was left out, so real runs should have fewer faults than these.
- Writers had been told to stay in their folder. A watcher saw no opening of the old corrections and no network command, but it can miss a very short one.
- Tell-tale words were removed from the texts, but a reader could still guess. Each ticket had only one reader.
- The writers ran inside Claude Code as helpers, so no exact cost was recorded.

## Not tried yet

Only tests show these: the "Answered" lines in the comment "Spec ready", the warnings of `zforge check`, and the AI review reading the source of an "Answered" line.

Seen on real GitHub on 2026-12-31 (`acceptance/release-2.3.0-trial.md`): the checks and two project notes on four tickets, and the line about project notes at the first redraft.

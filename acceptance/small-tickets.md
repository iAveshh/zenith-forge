# Acceptance: the short road for small tickets

Design: `docs/superpowers/specs/2026-12-27-small-tickets-design.md`. Rows to run on a trial repository, on the owner's licence. The trial is expected to cost about 25 USD at API prices and needs its own yes from the owner. A result is recorded only if observed; an empty cell stays empty. Until then the short road is tested against stand-ins only (`test/workflow-exec-pipeline-road-*.test.ts`).

The trial: six small tickets on the short road, two of them with a hidden mistake for the reviewer to find. We compare cost, waiting time and what was found with the tickets of waves 4 and 5 of the stress test. The documentation recommends the short road only when the trial found both mistakes.

## Rows

| Row | What | Result on real GitHub |
|---|---|---|
| ST-1 | Six small tickets with `zforge:small`: each goes from spec approval to a finished change with no plan and no verify agent. Cost and waiting time of each are written down | not run |
| ST-2 | Two of the six hold a hidden mistake for the reviewer to find: the AI review finds both | not run |
| ST-3 | The spec comment names the short road and who chose it | not run |
| ST-4 | A label added after the spec approval does not count, and one comment says so | not run |
| ST-5 | A change larger than small stops after the build with one comment; `zforge:plan-approved` added then runs the full check | not run |
| ST-6 | At the same stop, `/zforge fix` makes the change small and it goes on along the short road | not run |
| ST-7 | A failing test runs the verify agent, which repairs it | not run |
| ST-8 | The deploy of a small change runs no agent and records the check before it | not run |
| ST-9 | A small change lands through `/zforge merge` | not run |
| ST-10 | A small change built on a member's computer: CI records the tests and `zforge run` goes on | not run |
| ST-11 | The status app shows "Short road", and at a stop the reason and what to do | not run |

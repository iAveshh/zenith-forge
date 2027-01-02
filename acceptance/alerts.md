# Acceptance: alert tickets

Design: `docs/superpowers/specs/2027-01-02-alert-tickets-design.md`, plan: `docs/superpowers/plans/2027-01-02-alert-tickets.md`. By hand, never in CI. A result is recorded only if observed.

## Run it with a real GlitchTip

You need Docker (running), Node 22, openssl and the npm registry. From a zenith-forge checkout after `npm ci`:

```bash
acceptance/alerts/run.sh . /tmp/zforge-alerts-run
```

The script starts GlitchTip (pinned by digest) and its database, sends errors with `@sentry/node` 11.30.0 from a throwaway repository, puts a TLS proxy with a throwaway certificate in front, and runs `zforge alerts fetch` and `write` with the built CLI and a stand-in `gh` (`alerts/gh.cjs`). It removes its containers, their volumes and its network at the end. Use a new folder for each run.

Sent: 12 equal errors (release `shop@1.2.3`, with an e-mail address as user data), one hostile one (the error's name and message are instructions) and one of the environment `staging`.

## Rows with GlitchTip

Run on 2027-01-02 on Linux with GlitchTip image `c25e1eb4cfda`. Real GitHub was not used.

| Row | Expected | Result |
|---|---|---|
| AL1 | read with a key that may only read events, over https | Pass |
| AL2 | one ticket for the 12 errors, none for the single ones | Pass: "TypeError in `src/total.js`", 12 times, release `v1.2.3`, a link to GlitchTip. No number of users: GlitchTip gave 0 |
| AL3 | the `staging` error is nowhere | Pass: GlitchTip left it out of the list, so the check of the event itself was not needed here |
| AL4 | a second read adds the numbers comment and no second ticket | Pass |
| AL5 | with `minEvents: 1` the hostile error gets a ticket without its text | Pass: "an error in `src/total.js`", in `fail` |
| AL6 | no hostile text and no e-mail address in any issue, comment or handover | Pass |

Run again on 2027-01-02 after the repairs from the independent review of part 1: AL1 to AL6 pass as above. The overview counted nothing as unread, unknown or left out, so those three lines were **not** seen with GlitchTip. Only tests show them.

Run again on 2027-01-02 after `alerts write` began to check every record against the repository: AL1 to AL6 pass as above, with both tickets written.

## Found

The first ticket names `src/total.js` line 2 twice, as "Where" and as "Called from": the error was thrown in an arrow function on the same line as its caller. Only the function name differs. Repaired since: the second run named the line once.

## On real GitHub

2027-01-02, `zforge-trial-pastebin` (its PR 197), with a build of zenith-forge `main` 2f85dc4. Source `command`, with a script that prints five made-up errors. The repository is public, with `publicTickets: true`. No agent ran.

| Row | Expected | Result |
|---|---|---|
| AL7 | run 53313291341, started by hand: tickets for the errors that may have one, the rest in the overview | Pass: three alerts read. #198 (ordinary error: right file, line and function), #199 (hostile words in id, kind, release and function) and the overview #200, which counts 2 left out on purpose (old, other environment) and 1 without a place. `alerts-fetch` took 8 s, `alerts-write` 11 s |
| AL8 | the hostile words are nowhere in its ticket | Pass: title "an error in `worker/common.ts`", none of the words anywhere in #199 |
| AL9 | an issue of the alerts starts no run of the main zforge workflow | Pass: none started |
| AL10 | run 53313434132, two minutes later: no second ticket and nothing to say | Partly: no second ticket, but each ticket got a comment "Seen 14 times in total" with the numbers it already held, and the write job ran for it. Repaired since, shown by tests only |
| AL11 | run 53313521504, after #199 was closed as "not planned": no new ticket | Pass: none, and the overview lists it as silenced |
| AL12 | the hourly schedule starts a read | Open: the first start, due at 15:17 UTC, had not come 26 minutes later. GitHub says that scheduled runs can be late or left out. Still being watched |

## Not seen

Sentry itself (its free plan has no API access). On real GitHub: GlitchTip, a private repository, the environment with a key, "came back", and a change built from such a ticket. A project's own script with a real tool.

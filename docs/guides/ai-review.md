<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Review changes with AI

A second agent reviews each change before you do. It reads the diff against the spec and the plan, and comments on the pull request. It can also start your app and try it.

The spec is the approved description of what to build. A gate is a point where zforge waits for a person.

The AI review is on by default when your agents are Claude Code, both in CI and on members' computers. It is not available with Copilot. Adding `copilot` to `localHarnesses` turns the review off when you did not set `aiReview.enabled`. When it is `true`, `validate-config` refuses `copilot`.

## What happens in a review

1. zforge verifies the change and runs your tests.
2. The reviewer reads the change and writes findings. You see them as a review on the pull request.
3. The builder (the agent that wrote the code) fixes the findings.
4. The reviewer looks again. This repeats until the review is green.
5. You review the pull request yourself. Then you merge it, or comment `/zforge merge` ([the merge line](merge-line.md)). The AI review never merges.

The reviewer also gives each numbered acceptance criterion of the spec a verdict: met, not met or unverified. The review is not green while one is missing a verdict. Write criteria as a numbered list to get this check.

A "met" says how it is shown, and zforge checks it. The posted table shows the kind:

- `live`: a request the reviewer really sent to the running app, or a screenshot it took. The table shows the status the app answered. A request that was only ever answered with a 5xx, 401, 403 or 404 proves nothing, unless the evidence names that status.
- `test`: a test in a test file of the reviewed commit, when zforge's own test run passed. This counts also where the app cannot be tried, for example behind a sign-in. [How zforge finds the test](#how-zforge-finds-a-named-test).
- `code`: a file and line, only for what nothing can run (documentation, configuration, wording), with the reason. The table shows the reason.

A "met" whose proof does not hold counts as unverified, and the table says why.

### How zforge finds a named test

The test is named as it stands in the file or as the run prints it. If zforge does not find the name, the table says which name it looked for.

| Language | What is needed |
|---|---|
| JavaScript and TypeScript | the groups around the test and the file may stand in front. A case of a table or loop is found when the values of one row, each under its own column or name, are written in that table or list in the same file. A list that is filtered or cut there does not count |
| Python | `test_x[case]` needs a parametrize decorator |
| Go | `TestX/sub case` needs the text in a `.Run` call or in a table of names in `TestX` |

These do not count:

- a skipped, todo or commented-out test;
- a row with `skip` or `todo`, and a case of a loop that may pass rows over;
- a JavaScript test without a body, or a `describe` with no running test inside it.

zforge reads the test file as text, so it can miss a skip set elsewhere (a config file, a build tag).

With numbered criteria the reviewer also says whether the change can fail under many requests at once (locks, counters, shared writes and the like). It tests that with a burst of up to 100 requests while it watches whether the app still answers, or explains why it only read the code. Without that answer the review is not green. The posted review shows the answer and its reason, also when no burst was sent, so you can question it.

| Finding | What it needs before the review is green |
|---|---|
| high or medium | A code fix, or your `/dismiss` |
| low | A fix, or a reply from the builder with its reason |
| decision | Your answer with `/decide` |

## Answer a decision

The reviewer posts a decision when it cannot judge something itself. You need write access to answer.

1. Reply in the decision's thread with `/decide <answer>`. You see the run start by itself.
2. Or write a new pull request comment: `/decide <id> <answer>`. Use the id shown in the review.

```
/decide keep the old name
/decide d-1 keep the old name
```

A plain reply is not recorded. The latest valid answer wins. An edited comment is not accepted, so write a new one. zforge replies with a note when it could not record your answer.

### What runs after your answer

When the code is the same and only answers are new, the reviewer checks only your answers. It does not start your app. It says for each answer whether the code already does it, or whether it asks for a change. A change goes back to the builder. The posted review says that only the answers were checked, and that the other verdicts and the end-to-end checks come from an earlier round. A new serious finding that names an acceptance criterion marks that criterion as not met.

zforge repeats the whole review instead when something else changed or the earlier review was not complete. Some examples:

- the code, the spec, the plan or the pull request description changed
- the review settings (`aiReview`) or the reviewer's agent entry in `zforge.yaml` changed
- a finding is still open, or a builder replied since the last review
- an acceptance criterion is not met, or the spec has none
- you gave an answer while a review was running
- the review level is `max`

It also repeats the whole review when the check of the answers gives no usable result: the reviewer wrote no readable file, an entry of it could not be read, or an answer is missing. This happens in the same run, without you. A review on your own computer is always a whole review.

## Questions of the spec

The spec has [open questions](../daily-use.md#open-questions-of-a-spec). Each one becomes a decision in the review, unless it is already answered:

- You approved the spec, and the question says what happens "If you approve". The comment under the spec must have shown it whole.
- You answered it in `/decide`.

If you or another person with write access wrote comments before the build started (also after the spec approval; without a plan, until the current code is verified), the reviewer reads them first. Your words win. When they leave the question open, it is still asked. When zforge cannot pass all those words on, it asks each question.

An answer from your approval closes only that question. It never closes or lowers a finding, an acceptance criterion or a security check.

A spec of a change that was already running when your project got this rule is asked as before.

## Close a false alarm

1. Write a new pull request comment, not a thread reply: `/dismiss <id> <reason>`. Put one finding in each comment. You need write access.
2. With a CI agent, zforge only records it. If this turns the review green, comment `/zforge` to continue.

A dismissal cannot be undone. You cannot dismiss a decision, or a finding that zforge itself raised. For those, use the override label below.

## When the review pauses

The review stops and posts one comment when it makes no progress:

- the same findings stay open and the code did not change
- the same high or medium finding stays open for 3 rounds
- the same finding, a low one too, stays open for 5 rounds
- a fix run changed no code and replied to nothing
- the reviewer's output was incomplete, or the app could not be started
- the reviewer could not check an acceptance criterion

Then do one of these:

1. Push a fix.
2. Comment `/zforge`, so the builder or reviewer tries once more. If the app failed to start, fix the cause first.
3. Close a finding with `/dismiss`.
4. Add the label `zforge:ai-review-override`. You need write access. It accepts the review for the current code only. A new push needs it again, with one exception, below.

For a criterion the reviewer could not check, check it yourself and add the override label. With the merge line, comment `/zforge merge` (again) after you add the label. The label then also counts for code that zforge makes at later turns, as below. Or make the criterion checkable. That means changing the spec, which cancels its approval: add `zforge:spec-approved` again.

The exception: after you add the label and then comment `/zforge merge`, zforge itself makes new code when it brings in the default branch. The label then still counts, if the only open points are criteria that the reviewer could not check and that it could not check before either. The spec must be the same and nobody but zforge may have pushed. The comment before the merge names these criteria. `/zforge merge off`, `/zforge fix` and `/zforge revise` end it.

## On the short road

A [small ticket on the short road](small-tickets.md) has no plan, and its builder did not check its own work. So the reviewer also does the security review, and it is told which changed files were not counted toward the size limit.

The label `zforge:ai-review-override` does not count there. To override a review, first take the change back to the normal road: remove `zforge:small`, comment `/zforge`, and accept the change as zforge asks. If you switch the AI review off, a change on the short road stops and waits for the same choice.

## Settings worth changing

Settings live in `zforge.yaml` on the default branch. Change one with a command, then merge the pull request it opens:

```bash
zforge settings set aiReview.level max
```

To edit by hand instead, change `zforge.yaml`:

```yaml
aiReview:
  level: balanced          # low, balanced or max (max runs two passes)
  levels:                  # the reviewer model for each level
    balanced: { model: claude-sonnet-5-6 }
    max: { model: claude-opus-5-6 }
  levelByTier:             # review high-risk changes harder
    high: max
  secondLook:
    enabled: true
  rules:
    - paths: ["src/routes/**"]
      check: "Every route checks authentication and validates its input."
```

A tier is the risk level of a change: low, medium or high. Without `levels`, the reviewer uses `aiReview.model`, else the agent's model. All settings are in [settings](../settings.md#ai-review).

A change usually gets the low tier only from `tiers.default: low` or an issue label rule. `secondLook.level` picks another level's model. With an OpenRouter key, each model id must start with `anthropic/`.

**Second look** (`secondLook.enabled`): one more short run checks each new high or medium finding. It closes the ones it cannot confirm and shows why.

After you change `enabled`, `levelByTier`, `secondLook.enabled`, `e2e.start`, `e2e.use` or `e2e.command` by hand, run `zforge install --target .` and commit the result. See [Set up by hand](set-up-by-hand.md). `zforge settings set` does this for you. `level` and `levels` apply from the next run.

### Let the reviewer try your app

Run this with your own start command and address, then merge the pull request:

```bash
zforge settings set aiReview.e2e.start 'npm run start:test' aiReview.e2e.ready http://localhost:3000/health aiReview.e2e.use '["api"]'
```

The same settings in `zforge.yaml`:

```yaml
aiReview:
  e2e:
    start: npm run start:test
    ready: http://localhost:3000/health
    use: [api]                  # api: send requests. browser: take screenshots.
    command: npm run test:e2e   # optional end-to-end tests
```

A failing `e2e.command` does not stop the review. The reviewer reads the output and reports the failures.

`start` must keep the app in the foreground. `ready` must be a `localhost` or `127.0.0.1` address. The reviewer can reach any path on that host and port, and no other. The app has 120 seconds to answer (`readyTimeoutSeconds`). For screenshots on your own computer, see [Local runs](local-runs.md).

## Cost

Each round is an extra agent run, and each fix is another. In CI, one reviewer run stops after 20 minutes, 60 turns or 10 US dollars. The second look stops after 10 minutes, 60 turns or 5 US dollars. The record in `cost.json` adds up what the change spent.

## Switch it off

```
zforge settings set aiReview.enabled false
```

This opens a pull request with the new workflow. Merge it.

## What it cannot do

- It can miss defects and raise false ones. Your review still counts.
- It does not run when an agent is Copilot.
- The app it tries is the change's own code. It runs beside the agent credential, so use low-limit credentials. Never point `ready` at a real service.

How well it finds bugs is not fully measured. See [status](../status.md).

## See also

- [Daily use](../daily-use.md)
- [Settings](../settings.md#ai-review)
- [Security](../security.md)
- [Use your own CI](your-ci.md)

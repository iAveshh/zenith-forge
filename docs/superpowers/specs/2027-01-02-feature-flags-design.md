# Features that start switched off: feature flags

Status: direction chosen by the owner on 2027-01-02 (alerts first, then flags "with any flag tool"). The owner approved this design on 2027-01-02, with flags proposed by the agent for every change that users see. Nothing is built; it follows the lint and type checks. Reviewed by an agent other than the author; its 13 findings are worked in.

## Why

Today a merged change is live for everyone as soon as it is deployed. To take it back, a person reverts code. With a feature flag the code goes live switched off. A person switches the feature on when they want, and off again without a new release, where the flag tool can do that. With values in a file of the repository it still takes a commit and a deploy.

This matters more when agents write the code: more changes arrive, and the person who merges did not write them.

Flags also have a price. Each one leaves two paths in the code, and forgotten flags pile up. So a flag needs an owner and a date from its first day.

## Goals

- A change that users see can go live switched off, whatever flag tool the project has. The name of the flag must follow the call directly (section 1). A project whose call looks different adds one small function of its own.
- Off means the old behaviour, and a test shows it.
- A person decides whether a change gets a flag, and only a person switches one on.
- Each flag has an owner. After a set time zforge asks that person what should happen to it.
- zforge can take a flag out again, as an ordinary change with every gate.
- A project that does not ask for it notices nothing.

## Not in this design

- **A flag service by zforge.** It would need hosting, which zforge avoids.
- **Setting or reading a flag's value.** zforge holds no key to the flag tool.
- **Switching on for a few users first, or switching off by itself on errors.** The flag tools do this better. The alerts read hourly, which is too slow to guard a rollout.
- **Deploys after the merge by zforge.** They need the cloud step P1. This design is useful before that: see "When it helps".
- **Experiments and permissions for paying customers.** Those flags live for years and are a product matter.

## When it helps

| How the project goes live | Does a flag help today? |
|---|---|
| A person merges, and the project's own pipeline deploys main | Yes |
| `/zforge merge`, and the pipeline starts on a push to main | The flag works, but GitHub starts no workflow after such a merge (`docs/guides/merge-line.md`), so the deploy must start another way |
| Nothing deploys main yet | Little: only the later release is safer |

## Approaches

| | What it means | Trade-off |
|---|---|---|
| **A. Rules with any flag tool (recommended, direction chosen)** | The code asks its flags the way the project already does. zforge keeps a list, checks the rules and asks for the clean-up | Works everywhere and needs no account. zforge cannot see whether a flag is on, so it asks a person |
| B. Build on one flag service | Gradual rollout and automatic switch-off come ready made | Costs money and ties every client to one seller |
| C. A flag service of zforge | One way for all | Hosting, sign-in and uptime for something that others already sell or give away |

## What others found

- OpenFeature is an open standard for asking flags, with many tools behind it. A call names a default, and [the call must return that default](https://openfeature.dev/specification/sections/flag-evaluation) when the tool cannot be reached. So "off" can stand in the code itself.
- Martin Fowler's site advises that [off is the old behaviour](https://www.martinfowler.com/articles/feature-toggles.html), that a flag for a release lives a week or two, and that it gets a date. zforge asks after 30 days, so that slower releases are not nagged; a project can set 7.
- DoorDash let agents take out [50 old flags](https://infoq.com/news/2026/09/doordash-feature-flag-cleanup): 45 pull requests were usable and 31 were merged at the first try, at 4.79 USD each. A person confirmed which side stays before the code changed.

## How it works

### 1. Turning it on

```yaml
flags:
  call: "flags.isEnabled("      # the text that stands right before a flag's name in the code
  lookAgainDays: 30             # when zforge asks what should happen; 7 to 180
  values: ["config/flags/**"]   # only when values stand in this repository
```

Without `flags` nothing changes. Only `call` is required. It may be a list, for a project with two languages.

zforge looks for this text, then optional spaces and line breaks, then a name in quotes. Some tools put something else first, such as OpenFeature for Go (`BooleanValue(ctx, "x", false)`) or a page template. There the project writes one function of its own, such as `isOn("x")`, and uses it everywhere. That function is also the one place to change when the project changes its flag tool. The guide shows it, with OpenFeature and a plain file as the smallest example.

The setting counts for changes that start after it. zforge records it when a change starts, as it does for the documentation standard. Changes that are already running keep their rules.

### 2. The spec says whether there is a flag

The Design section of a spec has one line, in one of three forms:

```
**Flag:** `new-checkout`. Off: the old order page. On: the new order page.
**Flag:** none. This repairs an error that users have now.
**Flag:** remove `new-checkout`, keep the feature.
```

The comment "Spec ready" shows this line (new: today it shows goals and questions only). So the person who approves the spec decides it. To change it they write `/zforge revise no flag` or `/zforge revise put it behind a flag`. `evidence write` refuses a spec without the line. Where a person edits the spec by hand and the line is gone, the checks of section 5 stop the change and say so.

The agent proposes a flag for new or changed behaviour that users see (the owner's choice; the other way was a flag only when the ticket asks). It proposes none for:

- an error that is being repaired, and every security repair;
- a database change (the old and the new code must both work with it, flag or not);
- work that users do not see.

A spec with a flag closes the short road for small tickets: with the label `zforge:small` on it, zforge says so and takes the full road.

A name has 3 to 50 characters: small letters, digits and dashes, starting with a letter. It must be new.

### 3. The code

- The default in the code is off.
- The flag is asked in as few places as possible, best in one.
- Acceptance criteria name both sides: one says that with the flag off everything is as before, the others describe the flag on. Each has a test that sets the flag itself.
- Agents never change a value.

### 4. The list

One file for each flag, so that two changes never meet in the same file: `zforge-flags/new-checkout.yaml`.

```yaml
change: issue-231
owner: octocat
```

- The builder adds the file in the same change as the flag. zforge gives it both values. `owner` is the person who started the change, as zforge already works out for GitHub and Jira tickets.
- `permanent: true` is for a switch that stays on purpose, such as an emergency switch. Only a person sets it, on the default branch. People can also change the owner.
- Flags that the project had before are not asked about. `zforge check` counts them. A person who wants the clean-up question for one adds its file.

### 5. What zforge checks itself

Trusted code checks this after the build. It does not ask a model. A flag is new when its name is found in the change and not in the code it started from, both read with today's `call`. Tests and documents are left out.

| Check | Why |
|---|---|
| The new flags in the code are exactly the one the approved spec names, or none | nobody gets a flag that no person approved |
| The change adds only that flag's file, with the owner and change that zforge gave. In a clean-up it removes only that one. Every other file of the list stays as it is | an agent cannot make a flag permanent or lose one |
| In a clean-up no call names the flag any more | the flag is really gone |
| No file of `flags.values` differs from the code the change started from | only a person switches a flag |

When a check fails, the builder gets two tries, then a person decides with `/zforge allow <id> <reason>`. These are the repair round and the command of the lint and type checks (`2027-01-02-lint-and-type-checks-design.md`), so that design is built first.

The AI reviewer gets three more questions: does off really mean the old behaviour, also where the new code is reached another way; is the default off; do the tests cover both sides. "Off is not the old behaviour" is a high finding.

The pull request shows one more row: "Flag: `new-checkout`, off until a person switches it on".

### 6. Asking what should happen

`zforge install` writes a second small workflow, `.github/workflows/zforge-flags.yml`, only when `flags` is set. It runs once a week and by hand, with `contents: read` and `issues: write`. No agent and no model runs.

A flag is due when its file has been on the default branch for `lookAgainDays`. For each one zforge opens one issue, at most 3 a week, the oldest first:

> **Flag `new-checkout`: keep the feature, take it out, or wait?**
>
> This flag has been in the code for 31 days. It came with #231. Owner: @octocat.
>
> Look in your flag tool whether it is on for everyone. Then do one of these:
>
> - **Keep the feature for good:** write "keep" in a comment and add the label `zforge`. zforge removes the flag and the old path.
> - **Take the feature out:** write "take out" and add the label `zforge`. zforge removes the flag and the new path.
> - **Wait:** close this issue. zforge asks again 30 days later.
> - **It stays on purpose:** set `permanent: true` in its file.

The issue is made only from checked fields, never from free text. While it is open, zforge does not ask again. It finds its own issues by a hidden mark, counted only in issues by `github-actions[bot]`.

### 7. The clean-up

It is an ordinary ticket: spec, approval, plan, build, review. Anyone can also start one with a ticket of their own.

- The spec has the third form of the flag line and says which side stays. The approver sees it in "Spec ready" and confirms it.
- zforge offers no approval of such a spec until a person with write access has commented on the ticket or on the spec. The agent never chooses a side by itself, and age alone decides nothing.
- The change removes the flag's question, the dead path, its tests and its file.
- The spec names the tests that go away. The reviewer checks that only tests of the dead side went.
- The pull request says what comes after: delete the value in the flag tool once no old version of the code is in use. With an app on people's phones that can take months. Deleted too early, the old version falls back to off.

## Risks

- **Off is not quite the old behaviour.** The worst one, because people trust the switch. Against it: a criterion, a test and a question to the reviewer. It is not proof. The same holds for a default that is on: only the reviewer looks at it.
- **Two paths cost more to build and review.** So repairs get none, and a person can say no in one comment.
- **A flag does not undo data.** What was written while it was on stays. The spec says so under "Risks and rollback".
- **A person forgets the issue.** It stays open and is the reminder.
- **Flags of two changes meet.** zforge tests each flag's two sides, not every combination.

## Steps

1. **Rules, list and checks** (sections 1 to 5), one pull request, after the lint and type checks.
2. **Weekly question and clean-up** (sections 6 and 7), a second one.
3. Later, with cloud step P1: zforge deploys to the development environment after the merge, with the flag off. Its own design.

## How we know that it works

- Tests first for each check, with calls in at least four languages, a call over two lines, an old flag that moved, a changed `call`, two changes at once, and a change that was running when `flags` was set.
- Without `flags`, every rendered file stays byte for byte as it is.
- Pipeline tests: a change with a flag; a spec without the line; an agent that sets a value, changes another flag's file or adds a flag that nobody approved; a clean-up without a person's word.
- An independent review of each step.
- On real GitHub, in the trial project: one feature behind a flag, switched on, then cleaned up. That is two tickets with an agent, on the licence. The owner is asked before it.

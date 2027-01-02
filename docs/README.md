<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <a href="daily-use.md">Daily use</a> · <a href="best-practices.md">Best practices</a> · <a href="how-it-works.md">How it works</a> · <a href="technical-overview.md">Technical overview</a> · <a href="security.md">Security</a> · <b>All pages</b></p>

# zforge documentation

zforge turns a ticket into a reviewed pull request, with a person at every gate. Pick where to start.

| You are | Start with |
|---|---|
| A new user | [Get started](get-started.md) |
| Using it every day | [Daily use](daily-use.md) |
| A team lead | [Best practices](best-practices.md) |
| An engineer or security reviewer | [Technical overview](technical-overview.md), then [security](security.md) |
| A maintainer of zenith-forge | [Maintain zenith-forge](maintainers.md) |

## Main pages

| Page | The question it answers |
|---|---|
| [Get started](get-started.md) | How do I reach my first merged ticket? |
| [Daily use](daily-use.md) | What do I do each day? |
| [Best practices](best-practices.md) | How do I get good results and stay safe? |
| [How it works](how-it-works.md) | Who does what, from ticket to merge? |
| [Technical overview](technical-overview.md) | How is it built, and what does it trust? |
| [Security](security.md) | What can the agent reach, and what must I set? |
| [Troubleshooting](troubleshooting.md) | Something stopped. What do I do? |
| [Status](status.md) | What is proven, and what is not? |

## Guides

### Work

| Page | The question it answers |
|---|---|
| [Small tickets](guides/small-tickets.md) | How can a small change take a shorter road? |
| [Merge line](guides/merge-line.md) | How do finished changes land without breaking each other? |
| [Numbered files](guides/numbered-files.md) | How do two migrations avoid the same number? |
| [Project notes](guides/project-notes.md) | How do I teach every agent a fact about my project? |

### Quality and safety

| Page | The question it answers |
|---|---|
| [AI review](guides/ai-review.md) | What does the AI reviewer check, and how do I set it? |
| [Security scan](guides/security-scan.md) | A key or package holds my change. What now? |
| [Network limits](guides/network.md) | How do I limit what agent-written code can reach? |
| [Production alerts](guides/alerts.md) | How does an error in production become a ticket? |
| [Your CI](guides/your-ci.md) | How do my own checks become part of the gate? |
| [Services](guides/services.md) | How do tests use a database or other service? |

### Set up

| Page | The question it answers |
|---|---|
| [Set up by hand](guides/set-up-by-hand.md) | How do I set it up without `zforge setup`? |
| [Sign-in](guides/sign-in.md) | Who pays for the agent, and how does it sign in? |
| [Copilot](guides/copilot.md) | How do I use GitHub Copilot instead? |
| [Deploy](guides/deploy.md) | How do I deploy a change before I merge it? |
| [Jira](guides/jira.md) | How does a Jira ticket start a change? |
| [Local runs](guides/local-runs.md) | How do I run agents on my own computer? |
| [Name and logo](guides/identity.md) | How does zforge post under its own name? |
| [Assistant](guides/assistant.md) | Can I ask about my project in plain words? |
| [Updating](guides/updating.md) | How do I update or remove zforge? |

## Reference

| Page | The question it answers |
|---|---|
| [Settings](settings.md) | What can I set in `zforge.yaml`? |
| [Commands](cli.md) | Which `zforge` commands and flags exist? |
| [Workflow](workflow.md) | What are all the rules of the GitHub workflow? |
| [Status app](status-app.md) | How do I see changes as cards in a chat app? |
| [Third-party registry](third-party.md) | Which outside tools are used, and under which licence? |

## For maintainers

| Page | The question it answers |
|---|---|
| [Maintain zenith-forge](maintainers.md) | How do I change, test and release it? |
| [Handoff](handoff.md) | Where does the project stand today? |
| [Decisions](decisions.md) | Why was it built this way? |

Old links to the former single setup page go to [this index](onboarding.md).

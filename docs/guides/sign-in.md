<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Choose how the agent signs in

This page helps you pick who pays for the agent, and set it up.

The agent is the program that writes the code: Claude Code or GitHub Copilot CLI. The sign-in is one line in `zforge.yaml`, plus one repository secret for most choices. zforge calls the agent program the harness.

## Pick one

| Choose | `auth` | Agent | Repository secret |
|---|---|---|---|
| An Anthropic API key (default for Claude Code) | `anthropic-key` | Claude Code | `ANTHROPIC_API_KEY` |
| A Claude subscription | `claude-licence` | Claude Code | `CLAUDE_CODE_OAUTH_TOKEN` |
| OpenRouter, Claude models only | `openrouter-key` | Claude Code | `OPENROUTER_API_KEY` |
| Your Copilot licence (default for Copilot) | `copilot-licence` | Copilot | `COPILOT_GITHUB_TOKEN` |
| Your organisation's Copilot billing | `copilot-org` | Copilot | none |
| OpenRouter | `openrouter-key` | Copilot | `OPENROUTER_API_KEY` |
| Your own OpenAI-compatible endpoint | `openai-compatible` | Copilot | the name you set in `secret` |

zforge has no sign-in for Amazon Bedrock, Google Cloud or Microsoft Foundry.

For a repository that more than one person uses, prefer an API key or `copilot-org`. A subscription or licence token is one person's, and it pays for every run, whoever opened the ticket. Check that its terms allow this.

The API key and the Claude subscription have each run a ticket from start to merge on real GitHub. The other choices have had less testing, and Copilot none: see [Status](../status.md).

## Set it up

1. Put the choice in `zforge.yaml`. `zforge setup` does this for the first two rows. To change it later, see [Change the sign-in](#change-the-sign-in).

   ```yaml
   agents:                  # one entry
     - harness: claude-code
       auth: anthropic-key
   ```

2. Get the credential:
   - `anthropic-key`: create an API key with a low limit in the Anthropic Console.
   - `claude-licence`: run `claude setup-token` on a computer signed in with the subscription.
   - `openrouter-key`: create a key at OpenRouter.
   - `copilot-licence`: create a fine-grained personal access token with the account permission "Copilot Requests". It must have NO repository permissions beyond Copilot Requests, because the agent can read it. Classic `ghp_` tokens do not work.
   - `copilot-org`: nothing. Your organisation's Copilot policy must allow Copilot CLI billed to the organisation.
3. Store it. The command asks for the value, so it stays out of your shell history:

   ```bash
   gh secret set ANTHROPIC_API_KEY --repo <owner>/<repo>
   ```

   Use the secret name from the table. You should see a line that says the secret was set.

The workflow does not start the agent while the secret is empty.

### Extra settings for some choices

- `openrouter-key` needs `model`. With Claude Code it must start with `anthropic/`, and there is no built-in advisor (a second model the agent may ask).
- Copilot needs `version`, the exact CLI version you tested. See [Use GitHub Copilot](copilot.md).
- `openai-compatible` needs all of these:

  ```yaml
  agents:
    - harness: copilot
      auth: openai-compatible
      baseUrl: https://llm.example.com/v1
      secret: LLM_API_KEY
      model: <model id>
      version: "1.2.3"
  ```

  The install cannot write this entry. Run it with `--harness copilot`, replace the entry by hand, then run it again.

## Choose the model

`model:` is the one place for the model every agent uses. Without it, the agent program picks its own.

```bash
zforge settings set model <model id>
```

Merge the pull request it opens. With Claude Code each run reads the model just before it starts, so nothing needs a new install. With Copilot the model is written into the workflow, and the same pull request updates it.

A more specific setting wins: `agents[0].model`, `localModel`, `aiReview.model` and `aiReview.levels.*.model`. Remove it if `model` should apply.

The advisor has its own setting, `advisor.model`. According to Anthropic's documentation, an advisor must rank at or above the main model. If Claude Code cannot use it, the run goes on without an advisor.

With Sonnet 5.6 as the main model:

- If the advisor does not run, check that `advisor.model` is Sonnet 5.6, Opus 5 or later, or Fable 5 or later.
- If the model is refused, check that your Claude plan allows it. On an Enterprise plan, ask your admin whether Sonnet 5.6 is turned on.

## Change the sign-in

Change related settings in one command:

```bash
zforge settings set 'agents[0].auth' claude-licence
```

It opens a pull request with `zforge.yaml` and the new workflow. Set the new secret before you merge. If you edit `zforge.yaml` by hand, run `zforge install --target .` and commit the result. Until then, the jobs that run an agent stop and ask for a new install.

## Keys sent to other providers

With `openrouter-key` or `openai-compatible`, a third party receives your requests. The job's GitHub token is in the agent's environment. It can reach that provider if the agent prints its environment. zforge hides nothing of it for Claude Code, and Copilot CLI does not redact it.

With `openai-compatible`, the secret is sent to `baseUrl`. Its name may not be a GitHub, Actions, runner or shell variable name, or another sign-in's secret. `OPENROUTER_API_KEY` is allowed, so use it only when `baseUrl` is OpenRouter. No agent secret may also be in `deploy.secrets`.

## Claude Code terms

Claude Code is Anthropic's software, used under Anthropic's terms, not an open-source licence (see [third-party](../third-party.md)). zforge installs it unchanged from npm on each run. These rules hold whether the repository belongs to a client, to a project run under another name, or to you:

- **The repository owner pays.** The `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` secret must be the repository owner's own credential, billed to them under their own agreement with Anthropic (or Bedrock, Google Cloud or Microsoft Foundry). Never store your key in someone else's repository, and never pay for their Claude usage and charge them for it: Anthropic does not allow reselling or passing on usage. On your own project your own key is fine.
- **Prefer `anthropic-key` for anyone else's repository.** A subscription token (`claude-licence`) is meant for the plan buyer's ordinary use, and Pro, Max and Ultra limits assume one person. Use it only on your own repository, or with the owner's own Team or Enterprise plan. Never collect another person's Claude login or token.
- **Local runs.** A member who runs a stage on their own machine signs in with their own Claude plan or key, for their own work on the repository. That is ordinary use of their own plan; on paid work, a Team or Enterprise plan (Commercial Terms) fits better than a personal plan.
- **OpenRouter.** Anthropic's terms name only its own API, Bedrock, Google Cloud and Microsoft Foundry. Ask Anthropic before using `openrouter-key` with Claude Code for someone else.
- **Do not change Claude Code.** Install it as published; do not patch it or remove a sign-in method.
- **Names.** You may say zforge "runs Claude Code". Do not put Claude or Anthropic in a product name or logo, or suggest Anthropic endorses zforge.
- **Rules that follow the owner.** The Anthropic Usage Policy applies to every run. For health data, Anthropic's BAA covers only some setups (Enterprise with the HIPAA configuration, or Zero Data Retention); check before installing.

Source: [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance). If anything is unclear for an install, ask Anthropic sales first.

## See also

- [Use GitHub Copilot](copilot.md)
- [Run agents on your own computer](local-runs.md)
- [Settings](../settings.md)
- [Security](../security.md)

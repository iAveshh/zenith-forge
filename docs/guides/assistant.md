<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Ask the assistant

The assistant answers questions about your zforge project in plain words, and can prepare a change to its settings or version.

It is your own Claude Code, started by zforge with strict limits.

## Start it

You need:

- a clone of a project that has zforge on its default branch
- `gh` signed in
- Claude Code 2.1.248 or later, signed in
- a terminal

1. In the clone, type `zforge` without a command. Claude Code may ask whether you trust the folder. "Yes" also holds for plain `claude` in that folder.
2. Ask, for example:
   - "what is missing?"
   - "why is change 31 stuck?"
   - "use Sonnet 5.6 for reviews"
3. When it offers a pull request, read the question before you say yes. It names the change. `CAN LOWER A PROTECTION:` at its start marks a change with a setting that is not known to be harmless. It can appear for a change that makes protection stronger.
4. Merge the pull request yourself, or ask a reviewer to.

## What it can do

- Run the same checks as `zforge check`.
- Show your settings and open changes.
- Preview a settings change or an update, and open that pull request after you agree.

## What it cannot do

- Approve, merge, comment or add a label.
- Enter a secret or change a GitHub setting.
- Use a shell or `gh`, write files or reach the web.
- Run `zforge setup`, `zforge update --open-changes` or `zforge run`. It tells you the command.

## What it can read

It can read your project's files, except common secret files such as `.env`, keys, certificates, credential files, Terraform state and `.git`. That list cannot know every file. A key inside an ordinary source file can be read. What the assistant reads is sent to the model.

## Things to know

- A line that starts with `!` is your own shell command. The limits do not hold for it. Its output, secrets included, goes to the model. Use a separate terminal for commands.
- To continue later, run `zforge` again. Do not use `claude --resume`, which Claude Code prints at the end: it has none of these limits.
- Your own Claude Code settings are not loaded. A sign-in helper (`apiKeyHelper`) there is not used, so you may see "Not logged in". The `zforge` commands still work.
- "Don't ask again" on the pull request question writes a rule to `.claude/settings.local.json`. The assistant still asks next time.
- On Windows, install Claude Code with its own installer. An install with only `claude.cmd` is refused.
- On Windows, a preview that takes too long may leave a temporary clone in your temporary folder.

Everything the assistant does, the commands can do without it: see `zforge --help`.

## Costs

The assistant runs as you, on your own Claude sign-in, so that plan or key pays for it. It is separate from the sign-in your project's runs use. To pick the model, start it with `zforge --model <model>`. Without it, Claude Code's default is used.

The assistant is early: it has run on real GitHub with a subscription sign-in on Linux and Windows, and with an API key on Linux, not on macOS. See [Status](../status.md).

## See also

- [Daily use](../daily-use.md)
- [Command reference](../cli.md)
- [Settings](../settings.md)
- [Security](../security.md)

**zforge stopped: the agent changed protected files or git's own state.**

> [!WARNING]
> **What to do:** comment `/zforge` to try again. If it stops here a second time, open the [run log](#): the ticket may need a person.

zforge put the branch back to how it was before this run. No pushed work was dropped. What the agent did in this run and had not pushed is gone; the next run does it again.

<details>
<summary>What is protected</summary>

Files: `zforge.yaml`, `CODEOWNERS`, the folders `.zforge` and `.claude`, the GitHub workflows, the settings of npm and git, and others.

Git's own state: the folder `.git` with its settings, replace refs, and which branch is checked out.

</details>

@@LOGO@@ **zforge**

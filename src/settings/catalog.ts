/**
 * Every setting of zforge.yaml, once: `zforge settings` shows them in a project and docs/settings.md is generated
 * from this file. test/settings.test.ts keeps it equal to the schema (src/config/schema.ts), and checks each
 * `reinstall` against what the installer writes.
 */

export type SettingGroup =
  | 'Project' | 'Agent and sign-in' | 'Commands' | 'Risk and approvals' | 'Deploy'
  | 'AI review' | 'Your CI' | 'Jira' | 'Alerts' | 'Services' | 'Network' | 'Other';

export const SETTING_GROUPS: readonly SettingGroup[] = [
  'Project', 'Agent and sign-in', 'Commands', 'Risk and approvals', 'Deploy', 'AI review', 'Your CI', 'Jira', 'Alerts', 'Services', 'Network', 'Other',
];

export interface Setting {
  /** `[]` stands for each entry of a list, `<name>` for each key of a map, `<input>` for each further key. */
  path: string;
  group: SettingGroup;
  /** One sentence: what changes when you set it. */
  what: string;
  default: string;
  /** zforge.yaml is invalid without it. */
  required?: true;
  /** Re-running the install is needed for a change to take effect: the installer writes something from it. */
  reinstall: boolean;
  /** Narrows `reinstall`, when only some setups need it. */
  reinstallNote?: string;
  /** `reinstallNote` for code: the install is needed only when the CI agent is this one. */
  reinstallFor?: 'copilot';
  /** A change cannot weaken a protection; every other setting is marked as one that can. */
  safe?: true;
  example?: string;
}

interface Extra {
  required?: true;
  reinstall?: true;
  reinstallNote?: string;
  reinstallFor?: 'copilot';
  safe?: true;
  example?: string;
}

const list = (group: SettingGroup, rows: [path: string, def: string, what: string, extra?: Extra][]): Setting[] =>
  rows.map(([path, def, what, extra]) => ({ path, group, what, default: def, ...extra, reinstall: extra?.reinstall === true }));

const REQUIRED = 'none (required)';
const R = { reinstall: true } as const;
const NEED = { required: true } as const;
const BOTH = { required: true, reinstall: true } as const;

export const SETTINGS: readonly Setting[] = [
  ...list('Project', [
    ['pullRequest.titleStyle', 'not set (plain)', 'How pull request titles look: `conventional` for a project whose check asks for Conventional Commits titles.', { example: 'conventional' }],
    ['client', REQUIRED, 'A name for the project or customer, kept in zforge.yaml; no step of zforge reads it today.', { ...NEED, safe: true, example: 'acme-shop' }],
    ['codeHost.kind', REQUIRED, 'Where the code lives; `github` is the only value.', NEED],
    ['codeHost.defaultBranch', REQUIRED, 'The branch that local runs, the pull request facts, the CI check reader and `validate-config --remote` treat as the default (the workflow takes it from GitHub itself); it must be GitHub\'s default branch.', { ...NEED, example: 'main' }],
    ['github.app.enabled', 'not set (true)', 'Whether zforge posts under the name and logo of your GitHub App, which `zforge identity` sets up and which needs `network.mode` `report` or `enforce`.', R],
    ['github.app.slug', 'not set', 'The short name of your App, which then posts as `<slug>[bot]`.', { ...R, example: 'zforge-acme' }],
    ['github.app.clientId', 'not set', 'The client id of your App, which goes with its private key.', { ...R, example: 'Iv23liAbCdEf' }],
    ['github.app.botId', 'not set', 'The numeric id of the App\'s bot user, by which zforge knows its own comments, also after a rename.', { ...R, example: '123456789' }],
  ]),
  ...list('Agent and sign-in', [
    ['model', 'not set (each agent picks)', 'The model every agent uses, unless a setting below names another.', { ...R, reinstallNote: 'with Copilot only', reinstallFor: 'copilot', safe: true, example: 'claude-sonnet-5-6' }],
    ['effort', 'not set (the model\'s own)', 'How hard every agent but the reviewer thinks, `low`, `medium`, `high`, `xhigh` or `max`, which Claude Code takes and Copilot does not.', { example: 'medium' }],
    ['agents[].harness', 'not set', 'The agent program that runs in CI: `claude-code` or `copilot` (`agents` takes one entry, or none for a team that runs agents on its own machines).', R],
    ['agents[].auth', 'not set', 'How the agent signs in (`anthropic-key`, `claude-licence`, `openrouter-key`, `openai-compatible`, `copilot-licence` or `copilot-org`), which decides the repository secret you need.', R],
    ['agents[].model', 'not set (`model`, else the harness picks)', 'The model the CI agent runs on; `openrouter-key` and `openai-compatible` require it, and with Claude Code each run reads it from the default branch.', { ...R, reinstallNote: 'with Copilot only', reinstallFor: 'copilot', safe: true, example: 'claude-haiku-5-5' }],
    ['agents[].version', 'not set', 'The exact Copilot CLI version CI installs; required for `copilot` and not used to install `claude-code`.', { ...R, example: '1.2.3' }],
    ['agents[].baseUrl', 'not set', 'The https address of your own model endpoint, for `openai-compatible` only.', { ...R, example: 'https://llm.example.com/v1' }],
    ['agents[].secret', 'not set', 'The name of the repository secret that holds your endpoint key, for `openai-compatible` only.', { ...R, example: 'LLM_API_KEY' }],
    ['localHarnesses', '[]', 'The agent programs members may run on their own machine with `zforge run`, whose files the install also writes.', { ...R, example: '["claude-code"]' }],
    ['localModel', 'not set (`model`, else the harness picks)', 'The model local runs use, unless `zforge run --model` names another.', { safe: true, example: 'claude-haiku-5-5' }],
    ['harness', 'not set', 'The older way to name the agent: give this or `agents`, not both.', R],
    ['harnessVersion', 'not set', 'The older way to pin the Copilot CLI version, used together with `harness`.', R],
    ['advisor.enabled', 'true', 'Lets the agent ask a second model for advice at checkpoints, when the sign-in supports it.', R],
    ['advisor.model', 'not set', 'The model of that advisor, written to `.claude/settings.json` (`advisorModel`) by the install, which replaces the value there (after removing it here, delete `advisorModel` there by hand).', R],
  ]),
  ...list('Commands', [
    ['stack.language', REQUIRED, 'The main language of the project, which for now only decides the default package registry of `network`.', { ...BOTH, example: 'python' }],
    ['stack.testCommand', REQUIRED, 'The command that runs your tests, which zforge runs itself after each build.', { ...BOTH, example: 'npm test' }],
    ['stack.installCommand', 'not set', 'The command that installs dependencies before the agent starts, run without any secret; whatever it writes in the repository must be in `.gitignore` or committed, or the deploy refuses.', { ...R, example: 'npm ci' }],
    ['stack.buildCommand', 'not set', 'A build command zforge runs after the tests.', { ...R, example: 'npm run build' }],
    ['stack.formatCommand', 'not set', 'Your formatter, which zforge runs on the files a change touches (the agent never runs it).', { ...R, example: 'npm run format' }],
    ['stack.lintCommand', 'not set', 'Your linter, which zforge runs on every change: a problem the change brings in stops it, and problems the project already had are only counted.', { ...R, example: 'npm run lint' }],
    ['stack.typeCommand', 'not set', 'Your type checker, which zforge runs on every change in the same way as the linter.', { ...R, example: 'npm run typecheck' }],
    ['stack.tools.python', 'not set (the runner image\'s version)', 'The Python version to install, in quotes.', { ...R, example: '"3.12"' }],
    ['stack.tools.java', 'not set (the runner image\'s version)', 'The Java version to install (Temurin), in quotes.', { ...R, example: '"21"' }],
    ['stack.tools.go', 'not set (the runner image\'s version)', 'The Go version to install, in quotes.', { ...R, example: '"1.24"' }],
    ['stack.tools.dotnet', 'not set (the runner image\'s version)', 'The .NET SDK version to install, in quotes.', { ...R, example: '"8.0.x"' }],
    ['stack.tools.node', 'not set (the runner image\'s version)', 'The Node version your commands use, 22 or later, in quotes.', { ...R, example: '"24"' }],
    ['stack.testRetries', '1', 'How often a failing test command is run again (0 or 1).', { safe: true }],
    ['stack.baselineTests', 'true', 'Runs your tests once before the first build, so failures that were already there are not blamed on the change.'],
  ]),
  ...list('Risk and approvals', [
    ['tiers.default', 'medium', 'The risk tier of a change that no rule matches (`low`, `medium` or `high`).'],
    ['tiers.rules[].tier', 'not set', 'The risk tier this rule gives a change that matches it.', { example: 'high' }],
    ['tiers.rules[].paths', 'not set', 'File patterns that make a change match the rule.', { example: '["src/payments/**"]' }],
    ['tiers.rules[].labels', 'not set', 'Issue or pull request labels that make a change match the rule.', { example: '["security"]' }],
    ['gates.low', '["spec"]', 'The approvals a low-risk change waits for, and without `deploy` in the list it is not deployed.'],
    ['gates.medium', '["spec","plan","deploy"]', 'The approvals a medium-risk change waits for, and without `deploy` in the list it is not deployed.'],
    ['gates.high', '["spec","plan","deploy"]', 'The approvals a high-risk change waits for, and without `deploy` in the list it is not deployed.'],
    ['reviewers', '[]', 'The GitHub logins who can approve a high-risk change, which waits for one of them; at least one is needed when anything can be high risk.', { example: '["octocat"]' }],
    ['approvals.reviewersOnly', 'false', 'Only a login in `reviewers` (with write access, not a bot) approves a spec or a plan, instead of any person with write access; it does not change who approves a deploy, and `true` needs at least one reviewer.'],
  ]),
  ...list('Risk and approvals', [
    ['smallTickets.enabled', 'true', 'Lets a person send a small ticket down a shorter road with the label `zforge:small`, added before the spec is approved; `false` gives the label no effect.'],
    ['smallTickets.maxLines', '25', 'The most added and removed lines a small change may have (1 to 500).'],
    ['smallTickets.maxFiles', '3', 'The most files a small change may have (1 to 50).'],
    ['smallTickets.notCounted', 'test folders and test files, `docs/` and `*.md`', 'File patterns whose changes do not count towards these two limits (a deleted file always counts), matched without regard to upper and lower case; your list replaces the whole default.'],
    ['smallTickets.never', 'migrations, package and lock files, Dockerfiles, `.github/` and the files that steer the agents', 'File patterns that make a change not small however few lines it has, also when `notCounted` matches them, matched without regard to upper and lower case; your list replaces the whole default.'],
  ]),
  ...list('Deploy', [
    ['deploy.adapter', REQUIRED, 'How a deploy runs; `command` is the only value.', NEED],
    ['deploy.command', REQUIRED, 'The command that deploys a verified change.', { ...NEED, example: 'node scripts/deploy.mjs' }],
    ['deploy.environment', REQUIRED, 'The GitHub environment the deploy job runs in.', { ...BOTH, example: 'staging' }],
    ['deploy.approval', 'environment', 'Who approves a deploy: the required reviewers of the environment (`environment`), or a person who adds a label (`label`, weaker).', R],
    ['deploy.secrets', '[]', 'Names of environment secrets given to the deploy command and never to the agent.', { ...R, example: '["DEPLOY_TOKEN"]' }],
    ['deploy.timeoutSeconds', '600', 'How long the deploy command may run.'],
  ]),
  ...list('AI review', [
    ['aiReview.enabled', 'true when every agent that would review is claude-code, else false', 'A second agent reviews each change after it is verified, which costs more agent runs.', R],
    ['aiReview.depth', 'balanced', 'The older name of the review level, where `thorough` means `max`.'],
    ['aiReview.level', 'not set (balanced)', 'How hard the reviewer looks: `low`, `balanced` or `max` (`max` runs two passes).'],
    ['aiReview.model', 'not set (the model of the agent, which `model` sets)', 'The model of the reviewer.', { example: 'claude-haiku-5-5' }],
    ['aiReview.effort', 'not set (the model\'s own)', 'How hard the reviewer and its second look think, with the same values as `effort`, which they do not take over.', { example: 'high' }],
    ['aiReview.levels.low.model', 'not set', 'The reviewer model for reviews at level `low`.', { example: 'claude-haiku-5-5' }],
    ['aiReview.levels.balanced.model', 'not set', 'The reviewer model for reviews at level `balanced`.', { example: 'claude-sonnet-5-6' }],
    ['aiReview.levels.max.model', 'not set', 'The reviewer model for reviews at level `max`.', { example: 'claude-opus-5-6' }],
    ['aiReview.levelByTier.low', 'not set', 'The review level of low-risk changes.', { ...R, example: 'low' }],
    ['aiReview.levelByTier.medium', 'not set', 'The review level of medium-risk changes.', { ...R, example: 'balanced' }],
    ['aiReview.levelByTier.high', 'not set', 'The review level of high-risk changes.', { ...R, example: 'max' }],
    ['aiReview.secondLook.enabled', 'not set (false)', 'One more short run checks each new high or medium finding and closes those it does not confirm.', R],
    ['aiReview.secondLook.level', 'not set (the level of the review)', 'The level whose model the second look uses.'],
    ['aiReview.e2e.start', 'not set', 'The command that starts your app, so the reviewer can try it.', { ...R, example: 'npm start' }],
    ['aiReview.e2e.ready', 'not set', 'The localhost address that answers once the app has started.', { example: 'http://localhost:3000/health' }],
    ['aiReview.e2e.readyTimeoutSeconds', 'not set (120)', 'How long to wait for the app to answer.'],
    ['aiReview.e2e.use', 'not set', 'What the reviewer may do with the running app: send requests (`api`), take screenshots (`browser`) or both.', { ...R, example: '["api"]' }],
    ['aiReview.e2e.command', 'not set', 'Your end-to-end test command, run before the review and shown to the reviewer.', { ...R, example: 'npm run e2e' }],
    ['aiReview.rules[].paths', 'not set', 'File patterns an extra review check applies to.', { example: '["src/api/**"]' }],
    ['aiReview.rules[].check', 'not set', 'What the reviewer must check in those files.', { example: 'every route checks the login' }],
  ]),
  ...list('Your CI', [
    ['ci.enabled', 'false', 'zforge waits for your own CI checks after it verifies a change, and tries to fix a failing one.', R],
    ['ci.requiredChecks', "not set (the branch's required checks)", 'The names of the checks that must pass.', { example: '["test"]' }],
    ['ci.waitMinutes', '10', 'How long one run waits for those checks (0 to 30).', { safe: true }],
  ]),
  ...list('Jira', [
    ['jira.projectKey', 'not set', 'Specs, pull requests and tickets must carry a ticket id of this Jira project.', { ...R, example: 'ABC' }],
    ['jira.tickets', 'not set', 'Jira tickets of that project can start changes by their key.', R],
    ['jira.site', 'not set', 'Your Jira Cloud host; with `jira.tickets`, set this or `jira.cloudId`.', { example: 'acme.atlassian.net' }],
    ['jira.cloudId', 'not set', 'Your Jira Cloud id, instead of `jira.site`.'],
    ['jira.email', 'not set (the secret JIRA_EMAIL)', 'The e-mail of the Jira account zforge uses.', { ...R, example: 'zforge-bot@example.com' }],
    ['jira.people.<name>', 'not set', 'Maps a Jira account id to a GitHub login, so that the comments of that person count when the login has write access.'],
    ['jira.blocksLinkType', 'not set (Blocks)', 'The name of the Jira link type that means one ticket blocks another.'],
  ]),
  ...list('Alerts', [
    ['alerts.source', 'not set', 'Where serious production errors that become GitHub issues are read from, `sentry`, `glitchtip` or `command` (your own script); without `alerts` nothing is read.', { ...R, example: 'sentry' }],
    ['alerts.url', 'not set', 'With `sentry` or `glitchtip`: the https address of that tool, the only host its key is sent to.', { example: 'https://sentry.io' }],
    ['alerts.organization', 'not set', 'With `sentry` or `glitchtip`: the short name of your organization in that tool.', { example: 'acme' }],
    ['alerts.project', 'not set', 'With `sentry` or `glitchtip`: the short name of the project in that tool.', { example: 'shop' }],
    ['alerts.command', 'not set', 'With `command`: the command of one line that prints one alert per line as JSON.', { example: 'node scripts/alerts.mjs' }],
    ['alerts.secrets', 'not set', 'With `command`: the names of the only secrets the command gets.', { ...R, example: '["MY_TOOL_TOKEN"]' }],
    ['alerts.environment', 'not set (production)', 'Only errors of this environment count.', { example: 'production' }],
    ['alerts.everyMinutes', 'not set (60)', 'How often the tool is read: 15, 30, 60, 360 or 1440 minutes.', { ...R, example: '30' }],
    ['alerts.minEvents', 'not set (10)', 'How often an error must have happened before it gets a ticket.'],
    ['alerts.maxNewPerDay', 'not set (3)', 'The most new tickets in 24 hours.'],
    ['alerts.maxOpen', 'not set (10)', 'The most open tickets from alerts at one time.'],
    ['alerts.publicTickets', 'not set (false)', 'Writes the tickets also when the repository is public, where everyone can see where production breaks.'],
  ]),
  ...list('Services', [
    ['environments.resources.<name>.local.pack', 'not set', 'Starts a local stand-in for a service your tests need, from this pack.', { ...R, example: 'container@1' }],
    ['environments.resources.<name>.local.<input>', 'not set', 'A setting of that pack, such as its image or port.', { ...R, example: 'port: 5432' }],
    ['environments.needs.<name>.type', 'not set', 'Asks the profile for a service of this type.', { ...R, example: 'postgres' }],
    ['environments.profile', 'not set', 'The profile that decides how each need is provided.', { ...R, example: 'local-only' }],
    ['environments.profileSha256', 'not set', 'The sha256 of the profile file, so a changed profile is noticed.', R],
    ['environments.packs.<name>', 'not set', 'The folder hash of a pack of your own in `zforge-packs/`.', R],
  ]),
  ...list('Network', [
    ['network.mode', 'not set (off)', 'Limits which hosts the zforge workflow lets the code of a change reach (Claude Code only, not in `zforge run`): under `enforce` the install, tests, build and format reach only the hosts of `network.deps` and `network.tests`, the agent only its model provider and GitHub, the app under AI review only its own machine; `report` refuses no host and records what it would refuse, but the agent and these runs are already separate accounts without `sudo` or Docker; `off` is no limit.', R],
    ['network.deps', 'not set (none)', 'Hosts the dependency install may reach under `enforce` (`registry.npmjs.org` is added for TypeScript and JavaScript).', R],
    ['network.tests', 'not set (none)', 'Hosts the tests, build and format runs may reach under `enforce`.', R],
    ['network.deploy', 'not set (none)', 'Hosts a deploy is expected to reach (a note for readers: the deploy is not limited and is not held to this list).', R],
  ]),
  ...list('Other', [
    ['securityScan.secrets', 'stop', 'A key or password in a commit of a change holds the change until a person allows it (`stop`), is only listed (`warn`) or is not looked for (`off`).'],
    ['securityScan.packages', 'stop', 'A package with a serious known problem that a change brings in holds the change until it is repaired or a person allows it (`stop`), is only listed (`warn`) or is not looked for (`off`).'],
    ['branchUpdate.auto', 'true', 'zforge merges the default branch into the branch of a change by itself when it falls behind.'],
    ['mergeLine.enabled', 'true', 'After a person comments `/zforge merge` on a finished change, zforge lands such changes one after another; `false` leaves every merge to a person.', R],
    ['mergeLine.repairLines', '40', 'At a turn of the merge line, zforge also lands its own tested and reviewed repair without a second `/zforge merge`, up to this many added and removed lines (0 to 200, and 100 characters for each); `0` always asks.'],
    ['numberedFiles[].files', 'not set', 'File patterns of files whose name begins with a number, such as migrations, which zforge gives a free number in each folder before a deploy; leave it out when a tool links these files to each other.', { example: '["migrations/*.sql"]' }],
    ['numberedFiles[].afterDeploy', 'not set (ask)', 'What happens when a file that was already deployed needs a new number: `ask` waits for a person, `renumber` renames it, for a test database that is built anew at each deploy.', { example: 'renumber' }],
    ['telemetry.optIn', 'false', 'Reserved: nothing reads it today.'],
    ['thirdParty[].name', 'not set', 'The name of a reviewed third-party component, which `validate-config` checks.', { example: 'image:postgres' }],
    ['thirdParty[].version', 'not set', 'Its exact version.'],
    ['thirdParty[].license', 'not set', 'Its licence.', { example: 'MIT' }],
    ['thirdParty[].reviewedAt', 'not set', 'The day it was reviewed, after which `validate-config` fails once 180 days have passed.', { example: '2026-12-09' }],
    ['thirdParty[].source', 'not set', 'The https address it comes from.'],
  ]),
];

export const STACK_EXAMPLES: readonly { name: string; yaml: string }[] = ([
  ['Node', 'typescript', 'npm ci', 'npm test', 'npm run build'],
  ['Python', 'python', 'python3 -m pip install -r requirements.txt', 'python3 -m pytest', undefined],
  ['Go', 'go', 'go mod download', 'go test ./...', 'go build ./...'],
  ['Rust', 'rust', 'cargo fetch', 'cargo test', 'cargo build'],
  ['Java', 'java', undefined, 'mvn -B test', undefined],
  ['.NET', 'csharp', 'dotnet restore', 'dotnet test', undefined],
] as const).map(([name, language, install, test, build]) => ({
  name,
  yaml: ['stack:', `  language: ${language}`, ...(install === undefined ? [] : [`  installCommand: ${install}`]), `  testCommand: ${test}`, ...(build === undefined ? [] : [`  buildCommand: ${build}`])].join('\n'),
}));

/** Text under the example of a language. */
const STACK_NOTES: Record<string, string> = {
  '.NET': 'The install finds a solution or project file at the root, or else the one solution in `src/`, which the commands then name (`dotnet test src/Shop.sln`). With several solutions or projects at the root it names one solution, the first by name, and warns about the others. With several projects and no solution, or with a name that cannot go into a command as it is, it writes no command and says why. When `global.json` names the Microsoft.Testing.Platform test runner, the test command is `dotnet test --solution src/Shop.sln` (`--project` for a project file).',
};

const cell = (s: string): string => s.replaceAll('|', '\\|');

/** docs/settings.md, whole. `zforge settings --markdown` prints it. */
export function settingsMarkdown(): string {
  const tables = SETTING_GROUPS.flatMap((group) => [
    `## ${group}`,
    '',
    '| Setting | What it does | Default | Install again |',
    '|---|---|---|---|',
    ...SETTINGS.filter((s) => s.group === group).map((s) =>
      `| \`${s.path}\` | ${cell(s.what)}${s.example === undefined ? '' : ` Example: \`${cell(s.example)}\`.`} | ${cell(s.default)} | ${s.reinstall ? `yes${s.reinstallNote === undefined ? '' : `, ${s.reinstallNote}`}` : 'no'} |`),
    '',
  ]);
  return [
    '<!-- Generated from src/settings/catalog.ts. Do not edit: npm run bundle && node dist/zforge.mjs settings --markdown > docs/settings.md -->',
    '<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <a href="daily-use.md">Daily use</a> · <a href="best-practices.md">Best practices</a> · <a href="how-it-works.md">How it works</a> · <a href="technical-overview.md">Technical overview</a> · <a href="security.md">Security</a> · <a href="README.md">All pages</a></p>',
    '',
    '# Settings',
    '',
    'Every setting of zenith-forge, and where it lives. To see the settings of one project, change one, and see what is still missing, run these in the project:',
    '',
    '```',
    'zforge settings',
    'zforge settings set <name> <value>',
    'zforge check',
    '```',
    '',
    'Add `--all` to `zforge settings` to see the settings you did not set too.',
    '',
    '### Without the installed command',
    '',
    '```',
    'node .zforge/zforge.mjs settings --remote --repo <owner>/<repo>',
    '```',
    '',
    'To change a setting by hand, edit `zforge.yaml`, and when the last column of a setting says **yes**, run the zforge install again and commit what it writes.',
    '',
    '## Where settings live',
    '',
    '| Place | What is there | How you change it |',
    '|---|---|---|',
    '| `zforge.yaml` | everything in the tables below | `zforge settings set <name> <value>`, which opens a pull request; or edit it by hand. It applies once it is merged into the default branch, the only copy the workflow reads |',
    '| Repository secrets | the sign-in of the agent, the Jira token | `gh secret set` |',
    '| Environment secrets | the secrets of your deploy command | `gh secret set --env` |',
    '| Labels | how people start and approve changes | `gh label create` |',
    '| GitHub repository settings | the deploy environment, pull request rights, branch protection | the Settings pages of the repository |',
    '',
    '`zforge settings set` opens a pull request, and when the last column of a setting says **yes** that pull request holds the files the install writes too. `zforge settings unset <name>` puts a setting back to its default.',
    '',
    '## Commands for your language',
    '',
    'Each command is a plain command line, without `;`, `|`, `&`, `$` or redirects. Put the `stack:` block of your language in `zforge.yaml`.',
    '',
    ...STACK_EXAMPLES.flatMap((e) => [`### ${e.name}`, '', '```yaml', e.yaml, '```', '', ...(STACK_NOTES[e.name] === undefined ? [] : [STACK_NOTES[e.name]!, ''])]),
    ...tables,
    '## Secrets',
    '',
    'The command asks for the value; never put it on the command line. You only need the sign-in secret of your `auth`.',
    '',
    '| Secret | Needed when | Command |',
    '|---|---|---|',
    ...([
      ['ANTHROPIC_API_KEY', '`auth: anthropic-key`'],
      ['CLAUDE_CODE_OAUTH_TOKEN', '`auth: claude-licence`'],
      ['OPENROUTER_API_KEY', '`auth: openrouter-key`'],
      ['COPILOT_GITHUB_TOKEN', '`auth: copilot-licence`'],
      ['JIRA_API_TOKEN', '`jira.tickets: true`'],
      ['JIRA_EMAIL', '`jira.tickets: true` without `jira.email`'],
    ].map(([name, when]) => `| \`${name}\` | ${when} | \`gh secret set ${name} --repo <owner>/<repo>\` |`)),
    '| `ALERTS_TOKEN` | `alerts.source` is `sentry` or `glitchtip` | `gh secret set ALERTS_TOKEN --env zforge-alerts --repo <owner>/<repo>` |',
    '| each name in `alerts.secrets` | your alerts command needs it | `gh secret set <NAME> --env zforge-alerts --repo <owner>/<repo>` |',
    '| `ZFORGE_GITHUB_APP_KEY` | `github.app` is set and not `enabled: false` (optional: without it zforge posts as `github-actions`) | `zforge identity` |',
    '| the name in `agents[].secret` | `auth: openai-compatible` | `gh secret set <NAME> --repo <owner>/<repo>` |',
    '| each name in `deploy.secrets` | your deploy command needs it | `gh secret set <NAME> --env <environment> --repo <owner>/<repo>` |',
    '',
    '`auth: copilot-org` needs no secret.',
    '',
    '## Labels',
    '',
    '| Label | Needed when | Command |',
    '|---|---|---|',
    ...([
      ['zforge', 'always: it starts a change'],
      ['zforge:spec-approved', 'a gate list has `spec`'],
      ['zforge:plan-approved', 'a gate list has `plan`'],
      ['zforge:deploy-approved', '`deploy.approval: label`'],
      ['zforge:local', '`localHarnesses` is not empty'],
      ['zforge:ai-review-override', 'optional: a person accepts an AI review as it is'],
      ['zforge:small', 'optional: `smallTickets.enabled` and the AI review are on'],
    ].map(([name, when]) => `| \`${name}\` | ${when} | \`gh label create ${name} --repo <owner>/<repo>\` |`)),
    '',
    '## Repository settings',
    '',
    '- **Allow GitHub Actions to create and approve pull requests.** Open `https://github.com/<owner>/<repo>/settings/actions` and turn it on under "Workflow permissions". Without it zforge cannot open its pull request.',
    '- **Deploy environment.** Open `https://github.com/<owner>/<repo>/settings/environments` and create the environment named in `deploy.environment`. With `deploy.approval: environment`, add required reviewers to it, or every deploy is refused.',
    '- **Branch protection.** Open `https://github.com/<owner>/<repo>/settings/branches` and protect the default branch: require a pull request with code-owner review, require status checks, and block direct pushes. See [Protect the default branch](guides/set-up-by-hand.md#protect-the-default-branch).',
    '',
  ].join('\n');
}

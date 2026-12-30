// The help of each command of the member's program, and what is said of an option it does not have.
import { DOCS } from '../docs-url.js';
import { WrongUse } from './project.js';

const HELP: Record<string, string> = {
  setup: `zforge setup sets zforge up in a project, or finishes an unfinished set-up.

Run it in a clone of your project. It asks, and changes nothing before you say yes.

usage: zforge setup [options]

Your project
  --repo <owner>/<name>                    the repository (default: that of origin)
  --client <name>                          client name in zforge.yaml (default: the repository's)
  --test <command>                         the command that runs the tests (default: detected)
  --install <command|none>                 installs dependencies first (default: detected)
  --build <command|none>                   builds the project (default: detected)

Agents
  --agents <key|licence|local>             who runs the agents: GitHub with an API key, GitHub with
                                           a subscription, or each member's computer (default: key)

Deploy
  --deploy <command|none>                  deploys a change before the merge (default: none)
  --environment <name>                     its GitHub environment (default: staging)
  --deploy-approval <environment|label>    who approves it; label is weaker (default: environment)
  --deploy-secret <NAME>                   a secret of the deploy; repeatable (default: none)

People
  --owner <@owner>                         owns zforge's files in CODEOWNERS (default: you)
  --reviewer <login>                       approves high-risk changes and deploys; repeatable,
                                           at most six (default: asked)
  --high-risk <path|none>                  every change there needs a person's approval;
                                           repeatable (default: suggested from your files)
  --numbered-files <yes|none>              give migrations that begin with a number a free one
                                           (default: asked, where zforge finds such folders)

How it runs
  --yes                                    take the suggested answer of each question
  --yes-github                             make the listed GitHub changes without asking
  --dry-run                                show zforge.yaml and the list, and change nothing

Examples:
  zforge setup --dry-run
  zforge setup --agents key --deploy none --high-risk none --yes --yes-github

${DOCS}/get-started.md
`,
  check: `zforge check lists what is missing or wrong in a project, and the fix. It changes nothing.

usage: zforge check [--repo <owner>/<name>]
                    [--json]

  --repo <owner>/<name>    the repository (default: that of origin)
  --json                   print the result as JSON
`,
  settings: `zforge settings shows the settings of zforge.yaml, or changes them with a pull request.

usage: zforge settings [--all] [--markdown] [--remote] [--repo <owner>/<name>] [--config <file>]
       zforge settings set <name> <value> [<name> <value> ...] [--repo <owner>/<name>]
                       [--dry-run] [--replace <file>]
       zforge settings unset <name> ... [--repo <owner>/<name>] [--dry-run] [--replace <file>]

  --all                    also list the settings you have not set, with their defaults
  --markdown               print docs/settings.md, which lists every setting
  --remote                 also check what GitHub holds (reads only)
  --repo <owner>/<name>    the repository (default: that of origin)
  --config <file>          show the settings of this file, not of the project's zforge.yaml
  --dry-run                print the change, and open nothing
  --replace <file>         overwrite a zforge file that was edited by hand
`,
  update: `zforge update moves a project to a newer zforge version, with a pull request.

usage: zforge update [--version <v>] [--yes] [--replace <file>] [--owner <@owner>]
                     [--allow-older] [--dry-run] [--repo <owner>/<name>]
       zforge update --open-changes [--yes] [--repo <owner>/<name>]

  --version <v>            the version to move to (default: the newest release)
  --yes                    say yes: to downloading a version, and with --open-changes to updating
                           the open changes, which starts paid runs
  --replace <file>         overwrite a zforge file that was edited by hand
  --owner <@owner>         who owns zforge's files in CODEOWNERS
  --allow-older            allow an older version; 2.0.0 is the oldest
  --dry-run                show the change, and open nothing
  --repo <owner>/<name>    the repository (default: that of origin)
  --open-changes           bring open zforge changes up to date with the default branch
`,
  run: `zforge run runs the next stage of a change on this computer.

usage: zforge run <change-id> | --issue <n>
                  [--harness <id>] [--model <id>] [--keep] [--timeout <minutes>]
                  [--repo <owner/name>]

  <change-id>              the change to go on with
  --issue <n>              the change of issue <n> (give this or <change-id>)
  --harness <id>           one of localHarnesses (default: the first)
  --model <id>             the model; overrides localModel of zforge.yaml
  --keep                   keep the worktree after a successful run
  --timeout <minutes>      stop the agent after this long (default: 30)
  --repo <owner/name>      the repository (default: that of origin)
`,
  identity: `zforge identity gives zforge its own name and logo on GitHub, with a GitHub App you own.

usage: zforge identity [--name <name>] [--repo <owner>/<name>]
       zforge identity --key-file <file.pem> --client-id <id> [--repo <owner>/<name>]

  --name <name>            the App's name, at most 34 characters (default: zforge-<owner>)
  --key-file <file.pem>    use an App that is there, with a private key from its page
  --client-id <id>         the client ID of that App
  --repo <owner>/<name>    the repository (default: that of origin)
`,
};

export const helpFor = (command: string): string | undefined => (Object.hasOwn(HELP, command) ? HELP[command] : undefined);

/** Options whose next word is their value, so that a `--help` there asks for nothing. */
const TAKES_VALUE = new Set(['--repo', '--client', '--test', '--install', '--build', '--agents', '--deploy', '--environment', '--deploy-approval',
  '--deploy-secret', '--owner', '--reviewer', '--high-risk', '--numbered-files', '--version', '--replace', '--expect', '--model', '--harness', '--issue', '--timeout',
  '--name', '--key-file', '--client-id']);

export function wantsHelp(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') return false;
    if (a === '--help' || a === '-h') return true;
    if (TAKES_VALUE.has(a)) i++;
  }
  return false;
}

/** What `parseArgs` refused, in one line. A word that was typed is not repeated: it may be a secret. */
export function badOption(command: string, e: unknown): WrongUse {
  const { code, message } = e as { code?: string; message?: string };
  const found = /'(?:-\w, )?(--?[A-Za-z][A-Za-z-]{0,30})(?=[ ='])/.exec(message ?? '')?.[1];
  const see = `zforge ${command} --help lists the options`;
  if (code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL') return new WrongUse(`${command} takes only options: zforge ${command} --help lists them`);
  if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') return new WrongUse(`unknown option${found === undefined ? '' : ` ${found}`}: ${see}`);
  if (found === undefined) return new WrongUse(`an option is used wrongly: ${see}`);
  return new WrongUse(`${found} ${/does not take an argument/.test(message ?? '') ? 'takes no value' : 'needs a value'}: ${see}`);
}

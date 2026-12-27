// The `zforge` command on a member's computer. The zforge it runs comes from the default branch, not the checkout.
// That zforge's `run-tests` and `run-format` run the project's own commands, by design.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { main } from '../cli/main.js';
import { fullRunner, spawnRunner, type FullRunner } from '../cli/runner.js';
import { plain } from '../cli/settings.js';
import { SUBCOMMANDS } from '../cli/subcommands.js';
import { ZFORGE_VERSION } from '../version.js';
import { Stopped } from './ask.js';
import { assistant, assistantOptions, ASSISTANT_USAGE, type AssistantDeps } from './assistant.js';
import { CLI_PATH, exitCode, inspect, render } from './check.js';
import { badOption, helpFor, wantsHelp } from './help.js';
import { identity, IDENTITY_USAGE, type IdentityDeps } from './identity.js';
import { updateOpenChanges } from './open-changes.js';
import { start } from './release.js';
import { changeSettings, type Deps } from './set.js';
import { setup, SETUP_USAGE, type SetupDeps } from './setup.js';
import { update, UPDATE_USAGE, type UpdateDeps } from './update.js';
import { checkoutRoot, checkDefaultBranch, findProject, originRepo, ProjectError, trustedFile, validRepo, WrongUse, type Runner } from './project.js';

const COMMANDS: [string, string][] = [
  ['setup', 'set up zforge in a project, or finish an unfinished set-up'],
  ['check', 'list what is missing or wrong in a project, and the fix'],
  ['settings', "show the settings of the project's zforge.yaml, or change one (settings set, settings unset)"],
  ['update', 'move a project to a newer zforge version, with a pull request; --open-changes brings open changes up to date'],
  ['run', 'run the next stage of a change on this computer'],
  ['identity', "give zforge its own name and logo on GitHub, with a GitHub App of the project's owner"],
];

function help(all: boolean): string {
  const lines = ['usage: zforge [<command>] [options]', '', '  zforge    without a command, on a terminal: the assistant, which you ask in plain words (needs Claude Code; --model <model>)', ...COMMANDS.map(([name, what]) => `  ${name.padEnd(10)}${what}`), '', '--version prints the version.'];
  if (all) lines.push('', 'Also, as in .zforge/zforge.mjs:', ...SUBCOMMANDS.map((s) => `  ${s}`));
  else lines.push('--help --all lists every other command.');
  return `${lines.join('\n')}\n`;
}

const isRepo = (a: string): boolean => a === '--repo' || a.startsWith('--repo=');

/** The value of `--repo <v>` or `--repo=<v>`. */
function repoOption(argv: string[]): string | undefined {
  const at = argv.findIndex(isRepo);
  if (at < 0) return undefined;
  return argv[at] === '--repo' ? argv[at + 1] : argv[at]!.slice('--repo='.length);
}

/** `zforge run`: the default branch's zforge, which then checks by itself that the checkout matches it. */
async function runTrusted(argv: string[], cwd: string, run: Runner): Promise<number> {
  const repo = repoOption(argv);
  const project = await findProject({ cwd, run, ...(repo === undefined ? {} : { repo }) });
  if (project.fork === true && repo === undefined) {
    throw new ProjectError(`${project.repo} is a fork, and its default branch is not the project's trusted code: run this in a clone of the project itself, or pass --repo ${project.repo} to trust the fork`);
  }
  const code = await trustedFile(project, CLI_PATH, run);
  if (code === undefined) throw new ProjectError(`${project.repo} has no ${CLI_PATH} on ${project.defaultBranch}: install zforge first`);
  await checkDefaultBranch(project, run);
  // mkdtemp makes a folder that only this user can read (mode 0700).
  const dir = mkdtempSync(join(tmpdir(), 'zforge-member-'));
  try {
    const file = join(dir, 'zforge.mjs');
    writeFileSync(file, code, { mode: 0o600 });
    return await start(file, ['run', ...argv], cwd);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `zforge settings`: the zforge.yaml at the top of the checkout; with --remote, the repository of origin. */
async function settings(argv: string[], cwd: string, run: Runner): Promise<number> {
  if (argv.includes('--markdown')) return main(argv);
  // A file that was named may belong to another project than this folder.
  if (argv.some((a) => a === '--config' || a.startsWith('--config='))) return main(argv);
  const root = await checkoutRoot(cwd, run);
  const config = root === undefined ? undefined : join(root, 'zforge.yaml');
  if (root === undefined || config === undefined || !existsSync(config)) {
    const there = root === undefined ? undefined : await notPulled(argv, root, run);
    throw new ProjectError(there ?? 'this folder has no zforge.yaml: go to your project, or pass --config <file>');
  }
  const extra = ['--config', config];
  if (argv.includes('--remote') && !argv.some(isRepo)) extra.push('--repo', await originRepo(root, run));
  process.env['ZFORGE_HANDED_MEMBER'] = '1';
  try {
    return await main([...argv, ...extra]);
  } finally {
    delete process.env['ZFORGE_HANDED_MEMBER'];
  }
}

/** Says to pull when the default branch on GitHub has a zforge.yaml; undefined otherwise, or when that cannot be read. */
async function notPulled(argv: string[], root: string, run: Runner): Promise<string | undefined> {
  const repo = repoOption(argv);
  try {
    const p = await findProject({ cwd: root, run, ...(repo === undefined ? {} : { repo }) });
    if (await trustedFile(p, 'zforge.yaml', run) === undefined) return undefined;
    return `zforge.yaml is on ${p.defaultBranch} of ${p.repo}, not in this folder yet: run \`git pull\` on ${p.defaultBranch} first`;
  } catch {
    return undefined;
  }
}

const CHECK_USAGE = 'usage: zforge check [--repo <owner>/<name>] [--json]';

/** `zforge check`; undefined for wrong use. */
async function check(argv: string[], cwd: string, run: Runner): Promise<number | undefined> {
  let v: { repo?: string; json?: boolean };
  try {
    v = parseArgs({ args: argv, options: { repo: { type: 'string' }, json: { type: 'boolean' } } }).values;
  } catch (e) {
    throw badOption('check', e);
  }
  if (v.repo !== undefined && !validRepo(v.repo)) return undefined;
  const project = await findProject({ cwd, run, ...(v.repo === undefined ? {} : { repo: v.repo }) });
  const { lines, projectVersion } = await inspect(project, run, new Date(), undefined, v.repo !== undefined);
  process.stdout.write(v.json === true ? `${JSON.stringify({ repo: project.repo, version: ZFORGE_VERSION, projectVersion, lines }, null, 2)}\n` : render(lines, project.repo));
  return exitCode(lines);
}

export async function memberMain(argv: string[], deps: Partial<Omit<Deps, 'run'>> & Pick<UpdateDeps, 'ask'> & SetupDeps & AssistantDeps & IdentityDeps & { run?: Runner; settingsRun?: FullRunner } = {}): Promise<number> {
  const run = deps.run ?? spawnRunner;
  const cwd = deps.cwd ?? process.cwd();
  const [command, ...rest] = argv;
  const usage = (line: string): number => {
    process.stderr.write(`${plain(line)}\n`);
    return 2;
  };
  try {
    // Subcommands that start with the name of a command.
    if (command === 'update' && (SUBCOMMANDS as readonly string[]).includes(`update ${rest[0]}`)) return await main(argv);
    const showHelp = (all: boolean): number => {
      process.stdout.write(help(all));
      return 0;
    };
    if (command === '--help' || command === '-h') return showHelp(rest.includes('--all'));
    if (command === 'help' && [undefined, '--all', '--help', '-h'].includes(rest[0])) return showHelp(rest.includes('--all'));
    // Before anything is started, so that it works anywhere.
    const own = command === 'help' ? helpFor(rest[0]!) : wantsHelp(rest) ? helpFor(command ?? '') : undefined;
    if (own !== undefined) {
      process.stdout.write(own);
      return 0;
    }
    if (command === '--version') {
      process.stdout.write(`${ZFORGE_VERSION}\n`);
      return 0;
    }
    // No command, only the assistant's options: the assistant, for which there has to be someone to talk to.
    const bare = command === undefined || /^--(repo|model)(=|$)/.test(command);
    // Wrong use is wrong use also where there is no terminal.
    if (bare && assistantOptions(argv) === undefined) return usage(ASSISTANT_USAGE);
    if (bare && !(deps.tty ?? (process.stdin.isTTY === true && process.stdout.isTTY === true))) return showHelp(false);
    // zforge and its releases are on github.com, whatever host this member's gh is set to. Every gh call of these
    // commands, and what they start, gets it from here; `run` keeps the member's own.
    if (bare || command === 'setup' || command === 'check' || command === 'settings' || command === 'update' || command === 'identity') process.env['GH_HOST'] = 'github.com';
    if (bare) return await assistant(argv, cwd, run, deps) ?? usage(ASSISTANT_USAGE);
    // zforge would take the last one, not the one checked here.
    if (command === 'run') return rest.filter(isRepo).length > 1 ? usage('give --repo once') : await runTrusted(rest, cwd, run);
    if (command === 'setup') return await setup(rest, cwd, deps.settingsRun ?? fullRunner, deps) ?? usage(SETUP_USAGE);
    if (command === 'identity') return await identity(rest, cwd, deps.settingsRun ?? fullRunner, deps) ?? usage(IDENTITY_USAGE);
    if (command === 'check') return await check(rest, cwd, run) ?? usage(CHECK_USAGE);
    if (command === 'settings' && (rest[0] === 'set' || rest[0] === 'unset')) {
      return await changeSettings(rest.slice(1), rest[0] === 'unset', { ...deps, cwd, run: deps.settingsRun ?? fullRunner });
    }
    if (command === 'settings') return await settings(argv, cwd, run);
    if (command === 'update') {
      const act = rest.includes('--open-changes') ? updateOpenChanges : update;
      return await act(rest, cwd, deps.settingsRun ?? fullRunner, deps) ?? usage(UPDATE_USAGE);
    }
    if (SUBCOMMANDS.some((s) => s.split(' ').every((part, i) => argv[i] === part))) return await main(argv);
    return usage('usage: zforge <command> [options]; zforge --help lists the commands');
  } catch (e) {
    if (e instanceof Stopped) {
      process.stderr.write('Stopped: nothing was changed.\n');
      return 130;
    }
    if (e instanceof WrongUse) return usage(e.message);
    process.stderr.write(`${e instanceof ProjectError ? '' : 'error: '}${plain((e as Error).message)}\n`);
    return 1;
  }
}

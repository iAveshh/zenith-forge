// The questions of `zforge setup`, each with the flag that answers it without a terminal.
import picomatch from 'picomatch';
import { stackCommandPrefixes } from '../../ci/prefixes.js';
import { plain, shownProblem } from '../../cli/settings.js';
import type { ZforgeConfig } from '../../config/schema.js';
import { NO_TEST_WARNING, TEST_COMMAND_UNSET, type DetectedStack } from '../../install/detect.js';
import { numberedSuggestion } from '../../install/github-files.js';
import { highRiskPaths } from '../../install/risk.js';
import { askLine } from '../ask.js';
import { api, WrongUse } from '../project.js';
import { say } from '../rewrite.js';
import { KEY_PAGE, LOGIN, MAX_REVIEWERS, PLANS_WITHOUT_REVIEWERS, type Answers, type Context, type Runs } from './context.js';

// ---------- questions ----------

/** The answer to one question. `flag` says how to answer it without a terminal. */
export async function ask(x: Context, question: string, flag: string): Promise<string> {
  const answer = await (x.deps.line ?? askLine)(question);
  if (answer === undefined) throw new WrongUse(`there is no terminal to ask on: add ${flag}`);
  return answer;
}

/** A dry run with no terminal on both sides: nobody could see the questions, so none is asked. */
export const unattended = (x: Context): boolean => x.flags.yes !== true && x.flags['dry-run'] === true && !x.tty;

/** Why the suggested answer is taken without asking; undefined: it is asked. */
const taken = (x: Context): '--yes' | 'suggested' | undefined => (x.flags.yes === true ? '--yes' : unattended(x) ? 'suggested' : undefined);

/** A question with a suggested answer, which `--yes` and Enter take. */
async function suggested(x: Context, question: string, suggestion: string, flag: string): Promise<string> {
  const by = taken(x);
  if (by !== undefined) {
    say(`${question}${suggestion} (${by})`);
    return suggestion;
  }
  return await ask(x, question, flag.startsWith('--yes') ? flag : `${flag}, or --yes for the suggested answer`) || suggestion;
}

export async function yesNo(x: Context, question: string, suggestion: 'y' | 'n', flag: string): Promise<boolean> {
  for (;;) {
    const answer = await suggested(x, `${question} ${suggestion === 'y' ? '[Y/n]' : '[y/N]'} `, suggestion, flag);
    if (/^y(es)?$/i.test(answer)) return true;
    if (/^n(o)?$/i.test(answer)) return false;
    say('Type y or n.');
  }
}

export const NONE = /^(none|no|n|-)$/i;
const NO_TESTS = 'No tests yet? Type true: every change then counts as tested. Set the real command later with zforge settings set stack.testCommand.';

/** An answer to a question that asks for the command itself. */
export const NOT_A_COMMAND = /^(y|yes|ok|idk|\?)$/i;

/** Whether the command holds what zforge would hide when it shows it. */
export function hasPassword(command: string): boolean {
  // `Authorization: Bearer $TOKEN` names a variable, which is no password.
  const rest = command.replace(/Authorization\s*[:=]\s*(?:(?:Bearer|Basic|token)\s+)?\$\{?\w+\}?/gi, '');
  return shownProblem(rest) !== plain(rest);
}

const passwordIn = (what: string): string => `${what} holds what looks like a password or token. zforge.yaml is kept in git, where everyone with the code can read it`;
export const DEPLOY_PASSWORD = `${passwordIn('the deploy command')}: add --deploy-secret <NAME> and write $NAME in the command in its place`;

type CommandKey = 'testCommand' | 'installCommand' | 'buildCommand' | 'lintCommand' | 'typeCommand';

/** Why a command cannot be used, or undefined. The password check comes first, so that none is printed. */
export function notPlain(name: CommandKey, command: string): string | undefined {
  if (hasPassword(command)) return `${passwordIn(`stack.${name}`)}: leave it out, and have your script read it from the environment`;
  try {
    stackCommandPrefixes({ stack: { testCommand: 'x', [name]: command } } as unknown as ZforgeConfig);
    return /[\u0000-\u001f\u007f-\u009f]/.test(command) ? `stack.${name} must be one line` : undefined;
  } catch {
    return `"${plain(command)}" is not one plain command (it may not hold ; | & $ \` < > ( ) * or a comma). Put the steps in one script of your project and give that`;
  }
}

/** A command typed at a question: empty takes `suggestion`, `-` is none. Asked again until it can be used. */
async function typedCommand(x: Context, label: string, name: CommandKey, suggestion: string | undefined, flag: string): Promise<string | undefined> {
  const optional = name !== 'testCommand';
  for (;;) {
    const hint = suggestion === undefined ? (optional ? ' (press Enter for none)' : '') : ` [${plain(suggestion)}]${optional ? ' (- for none)' : ''}`;
    const answer = await ask(x, `${label}${hint}: `, flag) || suggestion;
    if (optional && (answer === undefined || NONE.test(answer))) return undefined;
    if (answer === undefined || NONE.test(answer)) {
      say(NO_TESTS);
      continue;
    }
    const why = NOT_A_COMMAND.test(answer) ? 'Type the command itself, for example: npm test' : notPlain(name, answer);
    if (why === undefined) return answer;
    say(why);
  }
}

type Stack = NonNullable<Answers['stack']>;

/** What the project lacks, which makes the first run fail. */
export const lacks = (found: DetectedStack | null): string | undefined => found?.warning?.replace(/, so no commands were written$/, '');

const askInstall = (x: Context, suggestion?: string): Promise<string | undefined> => typedCommand(x, 'Command that installs its dependencies first', 'installCommand', suggestion, '--install <command|none>');

function sayAlso(found: DetectedStack | null): void {
  if (found !== null && found.also.length > 0) say(`Also found: ${plain(found.also.join(', '))}. If that part has tests, give one command that runs everything.`);
}

const CHECKS = [['lintCommand', 'Command that checks lint'], ['typeCommand', 'Command that checks types']] as const;

/**
 * The lint and type check commands: each that was found is asked, with it as the default; `none` leaves it out. Nobody
 * is asked with `--yes`, and with `otherInstall` (an install command that is not the found one) the found tools may not
 * be there: they are left out and named.
 */
async function checkCommands(x: Context, found: DetectedStack | null, otherInstall = false): Promise<Pick<Stack, 'lintCommand' | 'typeCommand'>> {
  if (found?.checksNote !== undefined) say(`  ! ${plain(found.checksNote)}`);
  const out: Pick<Stack, 'lintCommand' | 'typeCommand'> = {};
  const by = taken(x);
  if (by !== undefined && otherInstall) {
    const left = CHECKS.flatMap(([key]) => (found?.[key] === undefined ? [] : [`stack.${key} (${plain(found[key])})`]));
    if (left.length > 0) say(`  ! ${left.join(' and ')} ${left.length === 1 ? 'was' : 'were'} not set: found with another install command than yours. Set ${left.length === 1 ? 'it' : 'them'} in zforge.yaml if yours brings the tools.`);
    return out;
  }
  for (const [key, label] of CHECKS) {
    const command = found?.[key];
    if (command === undefined) continue;
    if (by !== undefined) say(`${label} [${plain(command)}] (${by})`);
    const chosen = by !== undefined ? command : await typedCommand(x, label, key, command, '--yes');
    if (chosen !== undefined) out[key] = chosen;
  }
  return out;
}

/** The commands: the flags, else what was detected and the member accepted or typed. undefined: the detected ones as they are. */
export async function commands(x: Context, found: DetectedStack | null): Promise<Stack | undefined> {
  const detected = found === null || found.testCommand === TEST_COMMAND_UNSET ? undefined : found;
  const { test, install, build } = x.flags;
  const flagged = test !== undefined || install !== undefined || build !== undefined;
  const given = (flag: string | undefined, other: string | undefined): string | undefined => (flag === undefined ? other : flag === '' || NONE.test(flag) ? undefined : flag);
  /** `--install` names another command than the one the checks were found with. */
  const otherInstall = install !== undefined && given(install, found?.installCommand) !== found?.installCommand;
  const stack = (testCommand: string, installCommand: string | undefined, buildCommand: string | undefined): Stack => (
    { testCommand, ...(installCommand === undefined ? {} : { installCommand }), ...(buildCommand === undefined ? {} : { buildCommand }) });
  if (detected === undefined) {
    let command = test;
    const why = lacks(found);
    const warned = why === undefined ? '' : `  ! ${plain(why)}`;
    // A given command answers the lack of a test script, and nothing else.
    if (command !== undefined && warned !== '' && found?.warning !== NO_TEST_WARNING) say(warned);
    if (command === undefined) {
      if (taken(x) !== undefined) throw new WrongUse("I could not tell how this project's tests are run: add --test <command>");
      say(`I could not tell how this project's tests are run.${warned === '' ? '' : `\n${warned}`}`);
      sayAlso(found);
      command = (await typedCommand(x, 'Command that runs all its tests', 'testCommand', undefined, '--test <command>'))!;
    } else {
      sayAlso(found);
    }
    const asked = test === undefined && install === undefined && taken(x) === undefined;
    // A project whose test script is missing still has its install and build commands.
    const installCommand = asked ? await askInstall(x, found?.installCommand) : given(install, found?.installCommand);
    return { ...stack(command, installCommand, given(build, found?.buildCommand)), ...await checkCommands(x, found, otherInstall) };
  }
  const rows: [string, string | undefined][] = [['Install', given(install, detected.installCommand)], ['Tests', given(test, detected.testCommand)], ['Build', given(build, detected.buildCommand)]];
  say(`Commands for this project, guessed from ${plain(detected.from)}. Check them:`);
  for (const [name, command] of rows) if (command !== undefined) say(`  ${`${name}:`.padEnd(9)}${plain(command)}`);
  sayAlso(detected);
  const why = lacks(detected);
  if (why !== undefined) say(`  ! ${plain(why)}`);
  if (detected.unrun !== undefined && given(test, detected.testCommand) === detected.testCommand) say(`  ! ${plain(detected.unrun)}`);
  if (flagged) return { ...stack(given(test, detected.testCommand)!, given(install, detected.installCommand), given(build, detected.buildCommand)), ...await checkCommands(x, detected, otherInstall) };
  if (await yesNo(x, 'Use these commands?', 'y', '--test <command>')) {
    const added = detected.installCommand !== undefined || taken(x) !== undefined ? undefined : await askInstall(x);
    const checked = await checkCommands(x, detected);
    // undefined: all of it as detected.
    if (added === undefined && CHECKS.every(([key]) => checked[key] === detected[key])) return undefined;
    return { ...stack(detected.testCommand, added ?? detected.installCommand, detected.buildCommand), ...checked };
  }
  const testCommand = await typedCommand(x, 'Command that runs all the tests', 'testCommand', detected.testCommand, '--test <command>');
  const installCommand = await typedCommand(x, 'Command that installs dependencies first', 'installCommand', detected.installCommand, '--install <command>');
  const buildCommand = await typedCommand(x, 'Command that builds the project', 'buildCommand', detected.buildCommand, '--build <command>');
  return { ...stack(testCommand!, installCommand, buildCommand), ...await checkCommands(x, detected) };
}

export const RUNS: Runs[] = ['key', 'licence', 'local'];

export async function whoRuns(x: Context): Promise<Runs> {
  if (x.flags.agents !== undefined) return x.flags.agents as Runs;
  say(`\nWho runs the AI agents that write the code?
  1  GitHub, paid with an Anthropic API key
  2  GitHub, paid with one person's Claude subscription
  3  Each team member's own computer
For 1 you need an API key (${KEY_PAGE}), for 2 the token of \`claude setup-token\`; no key yet? Ctrl-C when asked for it is fine: run \`zforge setup\` again.`);
  for (;;) {
    const answer = await suggested(x, 'Type 1, 2 or 3 [1]: ', '1', '--agents <key|licence|local>');
    const runs = RUNS[Number(answer) - 1];
    if (runs !== undefined) return runs;
    say('Type 1, 2 or 3.');
  }
}

export async function deployCommand(x: Context): Promise<string | undefined> {
  let answer = x.flags.deploy;
  if (answer === undefined && taken(x) === undefined) {
    say('\nCan zforge deploy a change to a place for trying it out (staging or a sandbox) before you merge it?');
    for (;;) {
      answer = await ask(x, 'Type the command that deploys, or press Enter for no: ', '--deploy <command> or --deploy none');
      if (NOT_A_COMMAND.test(answer)) say('Type the command itself, for example: node scripts/deploy.mjs');
      else if (hasPassword(answer)) say(DEPLOY_PASSWORD);
      else break;
    }
  }
  return answer === undefined || answer === '' || NONE.test(answer) ? undefined : answer;
}

/** As a glob of zforge.yaml: a file or folder of the project by its name, else the pattern that was given. */
function pattern(path: string, files: string[]): string {
  const clean = path.replace(/^(\.?\/)+/, '').replace(/\/+$/, '');
  const literal = clean.replace(/[\\*?[\]{}()!|]/g, '\\$&');
  if (files.some((f) => f.startsWith(`${clean}/`))) return `${literal}/**`;
  return files.includes(clean) ? literal : clean;
}

/** The patterns of the typed paths, and the paths that match no file: zforge would protect nothing there. */
function patterns(paths: string[], files: string[]): { found: string[]; unmatched: string[] } {
  const all = paths.map((path) => ({ path, glob: pattern(path, files) }));
  // As src/risk/tier.ts matches them. A `!` would match everything else.
  const matches = (glob: string): boolean => glob !== '' && !glob.startsWith('!') && files.some((f) => picomatch.isMatch(f, glob, { dot: true }));
  return { found: [...new Set(all.map((a) => a.glob))], unmatched: all.filter((a) => !matches(a.glob)).map((a) => a.path) };
}

export async function highRisk(x: Context, files: string[]): Promise<string[]> {
  const flag = x.flags['high-risk'];
  if (flag !== undefined) {
    const { found, unmatched } = patterns(flag.filter((f) => !NONE.test(f)), files);
    if (unmatched.length > 0) throw new WrongUse(`--high-risk ${unmatched.map(plain).join(', ')} matches no file of the project: give a path from its top folder, such as src/auth`);
    return found;
  }
  const suggestion = highRiskPaths(files);
  if (suggestion.length === 0) return [];
  const what = suggestion.every((s) => s.endsWith('/**')) ? 'folders' : 'files';
  say(`\nA mistake in these ${what} would likely be costly:\n${suggestion.map((f) => `  ${plain(f)}`).join('\n')}`);
  if (await yesNo(x, 'Have a person approve every change in them?', 'y', '--high-risk <path> or --high-risk none')) return suggestion;
  for (;;) {
    const typed = await ask(x, 'Folders that need that approval, separated by spaces (press Enter for none): ', '--high-risk <path>');
    const { found, unmatched } = patterns(typed.split(/\s+/).filter((f) => f !== '' && !NONE.test(f)), files);
    if (unmatched.length === 0) return found;
    say(`No file of the project matches: ${unmatched.map(plain).join(', ')}. Paths start at its top folder, for example src/auth or **/*.sql.`);
  }
}

/** The migration folders whose files zforge should keep free of equal numbers, one question for all of them. */
export async function numberedFiles(x: Context, files: string[], deploys: boolean): Promise<string[]> {
  const flag = x.flags['numbered-files'];
  if (flag !== undefined && NONE.test(flag)) return [];
  const found = numberedSuggestion(files);
  if (flag === 'yes' && found.length === 0) throw new WrongUse('--numbered-files yes: the project has no folder of migrations that begin with short numbers. Leave the flag out, or write numberedFiles in zforge.yaml yourself');
  if (flag === 'yes' || found.length === 0) return found;
  say(`\nThe files here begin with a number, such as migrations:\n${found.map((f) => `  ${plain(f)}`).join('\n')}
zforge can keep two changes from using the same number: it renames a change's file when the number is taken or too low.${deploys
    ? '\nA file that was already deployed is renamed only after you comment /zforge update renumber on the change.' : ''}
Answer n when a tool links these files to each other, or keeps a list of their names.`);
  return await yesNo(x, 'Give each such file a free number?', 'y', '--numbered-files <yes|none>') ? found : [];
}

/** The logins as GitHub takes them, and one plain line when one cannot review. */
async function checkLogins(x: Context, me: string, given: string[]): Promise<{ logins: string[]; why?: string }> {
  const logins = given.map((l) => l.replace(/^@/, '')).filter((l, i, all) => l !== '' && all.findIndex((o) => o.toLowerCase() === l.toLowerCase()) === i);
  if (logins.length > MAX_REVIEWERS) return { logins, why: `name at most six reviewers (you named ${logins.length}): GitHub takes no more` };
  for (const login of logins) {
    if (login.toLowerCase() === me.toLowerCase()) continue;
    const answer = LOGIN.test(login) ? await api(`repos/${x.p.repo}/collaborators/${login}/permission`, x.p.repo, x.run) as { permission?: unknown; user?: { type?: unknown } } | undefined : undefined;
    if (!['admin', 'write'].includes(String(answer?.permission)) || answer?.user?.type === 'Bot') {
      return { logins, why: `${plain(login)} cannot review: GitHub knows no person with that login who can write to ${x.p.repo}` };
    }
  }
  return { logins };
}

/** Who approves. Without anyone else, on the members' own computers nothing can be high risk. */
export async function reviewers(x: Context, me: string, runs: Runs, deploys: boolean, paths: string[]): Promise<{ reviewers: string[]; highRisk: string[] }> {
  if (paths.length === 0 && !deploys && x.flags.reviewer === undefined) return { reviewers: [], highRisk: [] };
  const local = runs === 'local';
  const what = [...(paths.length > 0 ? ['changes in those folders'] : []), ...(deploys ? ['deploys'] : [])].join(' and ');
  const alone = (logins: string[]): boolean => local && !logins.some((l) => l.toLowerCase() !== me.toLowerCase());
  const needed = 'a deploy needs a person who approves it: name at least one login';
  let logins: string[];
  if (x.flags.reviewer !== undefined) {
    const checked = await checkLogins(x, me, x.flags.reviewer);
    if (checked.why !== undefined) throw new WrongUse(checked.why);
    logins = checked.logins;
    // Folders named by flag are not dropped without a word.
    if ((x.flags['high-risk'] ?? []).some((f) => !NONE.test(f)) && (logins.length === 0 || alone(logins))) {
      throw new WrongUse(`--high-risk needs a reviewer who can approve${local ? ', someone else than you' : ''}: name one with --reviewer <login>`);
    }
  } else {
    say(local && paths.length > 0
      ? `\nOn your own computer you open a change's pull request yourself, and GitHub does not let you approve your own.\nSomeone else has to approve ${what}.`
      : `\nWho approves ${what}? GitHub logins, separated by spaces.`);
    const nobody = local && paths.length > 0;
    for (;;) {
      const question = nobody ? 'Their GitHub login (press Enter for nobody): ' : `Their logins [${me}]: `;
      const answer = await suggested(x, question, nobody ? '' : me, '--reviewer <login>');
      const checked = await checkLogins(x, me, NONE.test(answer) ? [] : answer.split(/[\s,]+/));
      const why = checked.why ?? (deploys && !local && checked.logins.length === 0 ? needed : undefined);
      if (why === undefined) {
        logins = checked.logins;
        break;
      }
      // A suggestion that cannot be used would come again for ever.
      if (taken(x) !== undefined) throw new WrongUse(why);
      say(why);
    }
  }
  if (deploys && logins.length === 0) {
    if (!local) throw new WrongUse(needed);
    logins = [me];
  }
  if (paths.length > 0 && alone(logins)) {
    say(`Nobody else can approve such a change, and you cannot approve your own, so no folder is marked for approval.${deploys ? ' You approve the deploys.' : ''}`);
    return { reviewers: deploys ? logins : [], highRisk: deploys ? [] : paths };
  }
  if (paths.length > 0 && logins.length === 0) {
    say('Nobody is named, so no folder is marked for approval.');
  }
  return { reviewers: logins, highRisk: paths };
}

export const LABEL_WARNING = 'This is weaker: anyone who can add labels can approve a deploy.';

/** The weaker approval, asked for or named by flag and never chosen for the member. */
export async function labelApproval(x: Context, assumed = false): Promise<boolean> {
  const flag = x.flags['deploy-approval'];
  if (flag !== undefined) return flag === 'label';
  const question = `zforge can instead wait for a person to add the label zforge:deploy-approved. ${LABEL_WARNING}\nUse the label? [y/N] `;
  // --yes takes the suggested answer, which is no.
  const by = taken(x);
  if (by !== undefined) {
    say(`${question}n (${by})`);
    return false;
  }
  const answer = await (x.deps.line ?? askLine)(question);
  if (answer === undefined) throw new WrongUse(`there is no terminal to ask on: add --deploy-approval label (weaker)${assumed ? ', or --deploy-approval environment if your account can require reviewers' : ''}, run this on a terminal, or use --deploy none`);
  return /^y(es)?$/i.test(answer);
}

/**
 * Whether GitHub refuses required reviewers for this repository: `known` by the plan it named, `assumed` for a personal
 * account whose plan it did not name, else `no`.
 */
export async function noReviewerPlan(x: Context, me: string): Promise<'known' | 'assumed' | 'no'> {
  if (!x.private) return 'no';
  const owner = x.p.repo.split('/')[0]!;
  const organisation = x.ownerType === 'Organization';
  const path = organisation ? `orgs/${owner}` : owner.toLowerCase() === me.toLowerCase() ? 'user' : undefined;
  // Who may not read the plan learns it from GitHub's refusal.
  const answer = path === undefined ? undefined : await api(path, x.p.repo, x.run).catch(() => undefined) as { plan?: { name?: unknown } } | undefined;
  const plan = answer?.plan?.name;
  if (typeof plan === 'string') return PLANS_WITHOUT_REVIEWERS.includes(plan) ? 'known' : 'no';
  // A personal account is Free or Pro, and neither has them, though GitHub often does not name the plan. An account
  // that an enterprise manages may have them: `--deploy-approval environment` still tries.
  return x.ownerType === 'User' && x.flags['deploy-approval'] !== 'environment' ? 'assumed' : 'no';
}

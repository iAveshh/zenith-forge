// `zforge setup`: from a project to a running zforge. It reads the project in a clean clone of the default branch,
// asks a few questions, writes zforge's files there and checks them, lists the GitHub changes, asks once, makes
// them and opens one pull request. A second run does what is still missing. The member's checkout is not touched.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { onTerminal, type FullRunner } from '../cli/runner.js';
import { plain, shownProblem } from '../cli/settings.js';
import { agentSecretName, hasCiAgent, specPlanApprovers } from '../config/schema.js';
import { GhCliClient } from '../github/client.js';
import { detectStack, NO_TEST_WARNING, TEST_COMMAND_UNSET, type DetectedStack } from '../install/detect.js';
import { FORM_WARNING } from '../install/github-files.js';
import { validEnvironment } from '../install/install.js';
import { OWNER_RE } from '../install/remembered.js';
import { Stopped } from './ask.js';
import { inspect, ownCli, ownCliHash, SETUP_BRANCH as BRANCH, WORKFLOW } from './check.js';
import { look, ReviewersRefused } from './github-setup.js';
import { badOption } from './help.js';
import { api, findProject, ProjectError, trustedFile, validRepo, WrongUse } from './project.js';
import { cloneDefault, git, needWorkflowScope, openPull, openRequest, propose } from './propose.js';
import { installedZforge, judge, say } from './rewrite.js';
import { apply, goAhead, nothingDone, sayFailed, type Done } from './setup/apply.js';
import { DOCS, FORM, LOGIN, MAX_REVIEWERS, NOTE, parse, TITLE, writing, type Answers, type Context, type Flags, type SetupDeps } from './setup/context.js';
import { branchHead, installInto, leftCommit, onTop, otherContent, prepare, sameAsBranch, type Left } from './setup/prepare.js';
import { commands, deployCommand, DEPLOY_PASSWORD, hasPassword, highRisk, numberedFiles, LABEL_WARNING, labelApproval, lacks, noReviewerPlan, NONE, NOT_A_COMMAND, notPlain, reviewers, RUNS, unattended, whoRuns } from './setup/questions.js';
import { agentsLine, finish, missingSecrets, notSet, pullText, sayTicket, scheduled, sharedForms, stops, UNTESTED, unreadSecrets, untested } from './setup/text.js';

export { SETUP_USAGE, type SetupDeps } from './setup/context.js';

// ---------- the last lines ----------

async function sayChecks(x: Context): Promise<void> {
  const required = await new GhCliClient(x.run, x.p.repo).requiredChecks(x.p.defaultBranch);
  if (required === null) return;
  say(`\n${plain(x.p.defaultBranch)} requires checks to pass. GitHub does not start them on pull requests zforge opens: close and reopen such a pull request to start them (${DOCS}/guides/set-up-by-hand.md#what-you-need, point 5).`);
}

/** Whether the owner's `.github` repository holds issue forms. Any answer but "not there" counts as yes, so the warning stays. */
async function ownerForms(x: Context): Promise<boolean> {
  const repo = `${x.p.repo.split('/')[0]!}/.github`;
  for (const path of ['.github/ISSUE_TEMPLATE', 'ISSUE_TEMPLATE']) {
    try {
      if (await api(`repos/${repo}/contents/${path}`, repo, x.run) !== undefined) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** After the merge the branch of setup has no use. Only said: setup deletes nothing on GitHub. */
async function sayLeftBranch(x: Context): Promise<void> {
  try {
    if (await openPull(x.p, BRANCH, x.run) !== undefined || await branchHead(x) === undefined) return;
  } catch {
    return; // a hint only: it must not turn a finished run into a failed one
  }
  say(`The branch ${BRANCH} is still on GitHub. zforge does not need it any more: you can delete it at https://github.com/${x.p.repo}/branches`);
}

// ---------- the two runs ----------

/** zforge is not installed: the questions, the files, the GitHub changes, the pull request. */
async function first(x: Context): Promise<number> {
  const { p, flags } = x;
  const dry = flags['dry-run'] === true;
  /** A branch of an earlier run whose pull request was not opened. */
  let branch: Left | undefined;
  if (!dry) {
    const pull = await openPull(p, BRANCH, x.run);
    if (pull !== undefined) {
      say(`Pull request #${pull.number} already sets up zforge: ${pull.url}\nMerge it, then ${finish(x)}.`);
      return 0;
    }
    const sha = await branchHead(x);
    if (sha !== undefined) {
      branch = await leftCommit(x, sha);
      // Said before the questions: with another parent no answer can make it the same.
      if (!onTop(branch, p.sha)) throw otherContent(x, 'nothing was changed');
    }
    await needWorkflowScope(x.run);
  }
  const me = ((await api('user', p.repo, x.run)) as { login?: unknown } | undefined)?.login;
  if (typeof me !== 'string' || !LOGIN.test(me)) throw new ProjectError('could not read your GitHub login with gh');

  // The project as it is on the default branch: what is detected and asked about.
  const look1 = await cloneDefault(p, x.run, x.deps.host);
  let found: DetectedStack | null;
  let files: string[];
  try {
    found = detectStack(look1.dir);
    files = (await git(x.run, look1.dir, ['ls-files', '-z'])).stdout.split('\0').filter((f) => f !== '');
    // A trial with plain answers: what cannot work at all is refused before the questions.
    installInto(x, look1, flags.owner ?? `@${me}`, { stack: { testCommand: 'npm test' }, runs: 'key', deploy: null, reviewers: [], highRisk: [] });
  } finally {
    look1.remove();
  }
  if (unattended(x)) say('There is no terminal to ask on, so I take the suggested answers.');
  say(`Setting up zforge in ${p.repo}, branch ${plain(p.defaultBranch)}.\n`);
  if (branch !== undefined) say(`The branch ${BRANCH} is on GitHub with no pull request. I open its pull request if it holds what your answers give.\n`);
  const stack = await commands(x, found);
  const runs = await whoRuns(x);
  if (runs === 'licence') say("One person's subscription then pays for every run, so use an account kept for this, not a developer's own. Before you go on: run `claude setup-token` in another terminal, signed in with that account. At the end gh asks for the token it prints.");
  const command = await deployCommand(x);
  const environment = flags.environment ?? 'staging';
  const secrets = flags['deploy-secret'] ?? [];
  if (command === undefined && flags['deploy-approval'] !== undefined) throw new WrongUse('--deploy-approval needs a deploy: add --deploy <command>, or leave it out');
  if (command === undefined && flags.environment !== undefined) throw new WrongUse('--environment needs a deploy: add --deploy <command>, or leave it out');
  if (command === undefined && secrets.length > 0) throw new WrongUse('--deploy-secret needs a deploy: add --deploy <command>, or leave it out');
  const paths = await highRisk(x, files);
  const numbered = await numberedFiles(x, files, command !== undefined);
  const who = await reviewers(x, me, runs, command !== undefined, paths);
  const owner = flags.owner ?? `@${me}`;
  const answers: Answers = {
    ...(stack === undefined ? {} : { stack }),
    runs,
    deploy: command === undefined ? null : { command, environment, approval: 'environment', secrets },
    ...who,
    ...(numbered.length === 0 ? {} : { numberedFiles: numbered }),
  };
  if (answers.deploy !== null && flags['deploy-approval'] === 'label') {
    say(`\nDeploys are approved with the label zforge:deploy-approved. ${LABEL_WARNING}`);
    answers.deploy.approval = 'label';
  } else if (answers.deploy !== null) {
    const refusal = await noReviewerPlan(x, me);
    if (refusal !== 'no') {
      // A guess is not told as a fact.
      say(refusal === 'known'
        ? '\nGitHub cannot require a person to approve a deploy in this private repository: its plan has no environment reviewers.'
        : "\nGitHub did not name this account's plan. Personal accounts normally cannot require a person to approve a deploy in a private repository. If yours can, run setup again with --deploy-approval environment.");
      if (!await labelApproval(x, refusal === 'assumed')) {
        say('Nothing was changed. You can set up without a deploy (--deploy none) and add one later.');
        return 1;
      }
      answers.deploy.approval = 'label';
    }
  }

  let prepared = await prepare(x, owner, answers);
  try {
    if (branch !== undefined) await sameAsBranch(x, branch, prepared, 'nothing was changed');
    let settings = await look(p, prepared.cfg, x.run, { rule: false });
    say(`\nI name ${plain(owner)} as the owner of zforge's files: GitHub's CODEOWNERS file then asks for their review when those files change (--owner names someone else).`);
    // Said before the go-ahead: a wrong pick is easy to miss.
    say(agentsLine(answers.runs));
    if (answers.deploy !== null) say(`Deploy command: ${shownProblem(answers.deploy.command)} (GitHub environment ${plain(environment)})`);
    const blockers = prepared.installed.warnings.filter((w) => answers.deploy !== null && /^(add|commit) /.test(w));
    for (const w of blockers) say(`Before the first deploy, ${shownProblem(w)}`);
    const formWarned = prepared.installed.warnings.includes(FORM_WARNING);
    const shared = formWarned && await ownerForms(x);
    if (shared) say(`\n${sharedForms(plain(p.repo.split('/')[0]!))}`);
    if (dry) say(`\nzforge.yaml would be:\n\n${prepared.yaml}`);
    const go = await goAhead(x, settings, 'Send an admin this list: after the merge they run `zforge setup` to make these changes.', true);
    if (dry) {
      say('\n--dry-run: nothing was changed, on GitHub or in the repository.');
      return 0;
    }
    if (go === 'no') {
      say('Nothing was changed.');
      return 1;
    }
    let done: Done = nothingDone();
    if (go === 'make') done = await apply(x, settings.changes);
    // With the label chosen no reviewers are sent, so this is the environment approval.
    if (done.failed?.error instanceof ReviewersRefused && answers.deploy !== null) {
      say(`\n${done.failed.why}`);
      const made = done.made;
      // Ctrl-C from here comes after changes on GitHub, so it is not told as "nothing was changed".
      const orStop = <T>(asked: Promise<T>, no: T): Promise<T> => asked.catch((e: unknown) => {
        if (e instanceof Stopped) return no;
        throw e;
      });
      const stopped = (): number => {
        say('Stopped before the pull request. Nothing was pushed.');
        return 1;
      };
      if (!await orStop(labelApproval(x), false)) return stopped();
      answers.deploy.approval = 'label';
      prepared.clone.remove();
      prepared = await prepare(x, owner, answers);
      // A branch that is there is opened as it is, so it must hold this approval too.
      if (branch !== undefined) await sameAsBranch(x, branch, prepared, 'no pull request was opened');
      settings = await look(p, prepared.cfg, x.run, { rule: false });
      // These are other changes than the ones agreed to, so they are listed and asked about.
      if (await orStop(goAhead(x, settings, '', true), 'no') === 'no') return stopped();
      done = await apply(x, settings.changes);
      done.made = [...made, ...done.made];
    }
    if (done.failed !== undefined) sayFailed(done.failed, done.left);
    // An admin's secret that could not be read when the list was made was not asked for, so it is not known to be there.
    if (x.admin) done.unreadSecret = [...new Set([...settings.unreadSecrets, ...done.unreadSecret])];

    // Secrets that are still not there, as far as this login can tell.
    const needed = hasCiAgent(prepared.cfg) ? agentSecretName(prepared.cfg.agents[0]!) : null;
    const unread = !x.admin && needed !== null && settings.unknown.some((u) => u.startsWith(`secret ${needed}`));
    const missing = x.admin ? done.noSecret : [];
    // A warning about the detected install command is not true of another one.
    // Nor is the lack of a test script, once a test command was given.
    const answered = stack !== undefined && found?.warning === NO_TEST_WARNING;
    const fixed = stack?.installCommand !== undefined && found?.testCommand !== TEST_COMMAND_UNSET && stack.installCommand !== found?.installCommand;
    // The installer cannot see the owner's shared forms: without any, its warning is left out.
    const installed = shared ? prepared.installed : { ...prepared.installed, warnings: prepared.installed.warnings.filter((w) => w !== FORM_WARNING) };
    // What the guessed test command leaves out is not true of another one.
    const unrun = stack === undefined || stack.testCommand === found?.testCommand ? found?.unrun : undefined;
    const body = pullText({ warning: fixed || answered ? undefined : lacks(found), unrun, answers, cfg: prepared.cfg, installed, owner, paths, missing, unread, found: settings, done, admin: x.admin });
    const progress = writing(x);
    // The label may have been chosen after GitHub refused the reviewers, which a next run does not ask. And
    // `environment` keeps a next run from taking a plan GitHub does not name for one without reviewers.
    const approval = answers.deploy?.approval;
    const flag = approval === 'label' || (approval === 'environment' && flags['deploy-approval'] === 'environment') ? ` with --deploy-approval ${approval}` : '';
    const pull = { branch: BRANCH, title: TITLE, body, again: `run \`zforge setup\` again${flag} and give the same answers: it opens it` };
    let url: string;
    if (branch !== undefined) {
      // It may have changed during the questions.
      if (await branchHead(x) !== branch.sha) throw otherContent(x, 'no pull request was opened');
      progress.pushed = true;
      url = await openRequest(p, pull, x.run);
    } else {
      // A signal may come when the push has landed and git has not ended.
      progress.now = `the branch ${BRANCH}`;
      const pushed = (): void => {
        progress.pushed = true;
        delete progress.now;
      };
      url = await propose(p, prepared.clone, { ...pull, note: NOTE, files: prepared.installed.written, pushed }, x.run);
    }
    const number = /\/(\d+)$/.exec(url)?.[1];
    say(`\nOpened pull request${number === undefined ? '' : ` #${number}`}: ${url}`);
    await sayChecks(x);
    say(`\nNext: read zforge.yaml in the pull request (the other files are zforge's own, and lines it adds to yours), merge it and press "Delete branch" there, then ${finish(x)}.`);
    if (done.failed !== undefined || done.refused.length > 0) say('That run also tries again what was not done above.');
    if (untested(prepared.cfg)) say(UNTESTED);
    // Last, as they are why the run did not finish. `missing` is empty for a login that is not an admin.
    const set = settings.changes.filter((c) => c.kind === 'secret' && missing.includes(c.name!));
    // gh cannot set a secret in an environment that was not made, so then no command is given.
    const unmade = done.failed !== undefined && settings.changes.some((c) => c.kind === 'environment'
      && !done.made.some((m) => m.kind === 'environment' && m.name === c.name) && set.some((s) => s.environment === c.name));
    if (missing.length > 0) say(notSet(missing, prepared.cfg, unmade ? [] : set.map((c) => c.line!)));
    if (done.unreadSecret.length > 0) say(`Not finished: ${unreadSecrets(done.unreadSecret).replace(/^W/, 'w')}. Run \`zforge setup\` again after the merge: it looks again.`);
    return done.failed === undefined && done.refused.length === 0 && missing.length === 0 && done.unreadSecret.length === 0 ? 0 : 1;
  } finally {
    prepared.clone.remove();
  }
}

/** The flags that say something about the project, which only a first run writes. */
const PROJECT_FLAGS = ['client', 'test', 'install', 'build', 'agents', 'deploy', 'environment', 'deploy-approval', 'deploy-secret', 'owner', 'reviewer', 'high-risk', 'numbered-files'] as const;

/** zforge is on the default branch: only what GitHub still lacks, then the branch rule. zforge.yaml stays. */
async function again(x: Context): Promise<number> {
  const { p } = x;
  const { yaml, manifest } = await installedZforge(p, x.run);
  const ignored = PROJECT_FLAGS.filter((f) => x.flags[f] !== undefined).map((f) => `--${f}`);
  if (ignored.length > 0) say(`Ignored, because zforge's files are on ${plain(p.defaultBranch)} already: ${ignored.join(', ')}. To change a setting: zforge settings set <setting> <value>.\n`);
  if (await trustedFile(p, WORKFLOW, x.run) === undefined) throw new ProjectError(`${p.repo} has zforge.yaml but no ${WORKFLOW} on ${p.defaultBranch}: run zforge check`);
  const { cfg, problems } = judge(yaml, new Date());
  const broken = cfg === undefined || problems.length > 0 || cfg.codeHost.defaultBranch !== p.defaultBranch;
  if (broken) {
    const wrong = (await inspect(p, x.run, new Date(), ownCliHash(x.deps.cli ?? ownCli()))).lines.filter((l) => l.group === 'Settings' && l.mark !== 'ok');
    say(`zforge.yaml on ${plain(p.defaultBranch)} needs a change, which setup does not make:`);
    for (const l of wrong) say(`  ${l.what}${l.fix === undefined ? '' : `\n    fix: ${l.fix}`}`);
    if (cfg === undefined) {
      await sayLeftBranch(x);
      return 1;
    }
  }
  say(`zforge's files are on ${plain(p.defaultBranch)} of ${p.repo}. Checking what GitHub still needs.`);
  const owner = (manifest as { owner?: string }).owner;
  const settings = await look(p, cfg, x.run, { rule: true, ...(owner === undefined ? {} : { owner }) });
  const go = await goAhead(x, settings, 'Ask an admin to run `zforge setup`.', false, specPlanApprovers(cfg));
  if (x.flags['dry-run'] === true) {
    say('\n--dry-run: nothing was changed.');
    await sayLeftBranch(x);
    return 0;
  }
  if (go === 'no') {
    say('Nothing was changed.');
    await sayLeftBranch(x);
    return 1;
  }
  if (go === 'admin') {
    await sayLeftBranch(x);
    return 0;
  }
  const done = go === 'make' ? await apply(x, settings.changes) : nothingDone();
  done.unreadSecret = [...new Set([...settings.unreadSecrets, ...done.unreadSecret])];
  if (done.failed !== undefined) {
    await sayLeftBranch(x);
    sayFailed(done.failed, done.left);
    if (done.failed.error instanceof ReviewersRefused) say('To approve deploys with a label instead (weaker): zforge settings set deploy.approval label');
    say('\nThe rest is done when you run `zforge setup` again.');
    return 1;
  }
  await sayChecks(x);
  // Before the last lines: the first ticket, or why the run is not finished.
  await sayLeftBranch(x);
  if (done.noSecret.length > 0) {
    say(`\nNot finished: ${missingSecrets(done.noSecret).replace(/^The/, 'the')}, so ${stops(done.noSecret, cfg)} yet. Run \`zforge setup\` again to set it.`);
    return 1;
  }
  if (done.unreadSecret.length > 0) {
    say(`\nNot finished: ${unreadSecrets(done.unreadSecret).replace(/^W/, 'w')}. Run \`zforge setup\` again to check it.`);
    return 1;
  }
  if (done.refused.length > 0) {
    const owner = done.refused.every((r) => r.change.kind === 'actions');
    say(`\nNot finished: ${owner ? 'after an organisation owner has allowed what is named above' : 'see what is named above, then'}${owner ? ',' : ''} run \`zforge setup\` again.`);
    return 1;
  }
  if (broken) {
    say(`\nNot finished: change zforge.yaml as above, merge that, then run \`zforge setup\` again.`);
    return 1;
  }
  const first = settings.differs.find((d) => d.stops !== undefined)?.stops;
  if (first !== undefined) {
    say(`\nNot finished: ${first} as above, then run \`zforge setup\` again.`);
    return 1;
  }
  say(`\nzforge is set up${settings.differs.length + settings.unknown.length > 0 ? ', but look at the points above' : ''}.`);
  say(scheduled(cfg));
  if (untested(cfg)) say(UNTESTED);
  if (!existsSync(join(p.root, 'zforge.yaml'))) say('Run `git pull` in your clone first: zforge.yaml is on GitHub, not in this folder yet.');
  // zforge records only the files it wrote itself.
  sayTicket(x, !hasCiAgent(cfg), (manifest as { files?: Record<string, string> }).files?.[FORM] === undefined && await trustedFile(p, FORM, x.run) !== undefined);
  return 0;
}

function checkFlags(v: Flags): boolean {
  if (v.repo !== undefined && !validRepo(v.repo)) return false;
  if (v.agents !== undefined && !(RUNS as string[]).includes(v.agents)) throw new WrongUse('--agents takes key, licence or local');
  if (v.owner !== undefined && !OWNER_RE.test(v.owner)) throw new WrongUse('--owner takes @user or @org/team');
  if (v['deploy-approval'] !== undefined && !['environment', 'label'].includes(v['deploy-approval'])) throw new WrongUse('--deploy-approval takes environment or label');
  if ((v['deploy-secret'] ?? []).some((s) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(s))) throw new WrongUse('--deploy-secret takes the name of a secret, such as DEPLOY_TOKEN');
  if ((v.reviewer ?? []).length > MAX_REVIEWERS) throw new WrongUse(`name at most six reviewers (you named ${v.reviewer!.length}): GitHub takes no more`);
  for (const [name, value] of [['testCommand', v.test], ['installCommand', v.install], ['buildCommand', v.build]] as const) {
    const flag = `--${name.replace('Command', '')}`;
    if (value !== undefined && NOT_A_COMMAND.test(value)) throw new WrongUse(`${flag} takes the command itself`);
    if (value !== undefined && name === 'testCommand' && (value === '' || NONE.test(value))) throw new WrongUse('--test takes a command: zforge runs your tests on every change');
    const why = value === undefined || value === '' || NONE.test(value) ? undefined : notPlain(name, value);
    if (why !== undefined) throw new WrongUse(why);
  }
  if (/[\r\n]/.test(v.deploy ?? '')) throw new WrongUse('--deploy takes a command of one line');
  if (NOT_A_COMMAND.test(v.deploy ?? '')) throw new WrongUse('--deploy takes the command itself, or none');
  if (hasPassword(v.deploy ?? '')) throw new WrongUse(DEPLOY_PASSWORD);
  if (v.deploy !== undefined && (v.deploy === '' || NONE.test(v.deploy))) {
    for (const f of ['environment', 'deploy-approval', 'deploy-secret'] as const) if (v[f] !== undefined) throw new WrongUse(`--${f} needs a deploy: add --deploy <command>, or leave it out`);
  }
  if (v.client !== undefined && (v.client.trim() === '' || v.client.length > 100 || /[\x00-\x1f\x7f]/.test(v.client))) throw new WrongUse('--client takes a name of 1 to 100 characters');
  if (v.environment !== undefined && !validEnvironment(v.environment)) throw new WrongUse('--environment takes a name of one line, without ${{');
  const risky = v['high-risk'] ?? [];
  if (risky.some((f) => NONE.test(f)) && risky.some((f) => !NONE.test(f))) throw new WrongUse('--high-risk takes none or paths, not both');
  const numberedFlag = v['numbered-files'];
  if (numberedFlag !== undefined && numberedFlag !== 'yes' && !NONE.test(numberedFlag)) throw new WrongUse('--numbered-files takes yes or none');
  return true;
}

/** `zforge setup`; undefined for wrong use. */
export async function setup(argv: string[], cwd: string, run: FullRunner, deps: SetupDeps = {}): Promise<number | undefined> {
  let flags: Flags;
  try {
    flags = parse(argv).values;
  } catch (e) {
    throw badOption('setup', e);
  }
  if (!checkFlags(flags)) return undefined;
  const p = await findProject({ cwd, run, ...(flags.repo === undefined ? {} : { repo: flags.repo }) });
  if (p.fork === true && flags.repo === undefined) {
    throw new ProjectError(`${p.repo} is a fork: run this in a clone of the project it was forked from, or pass --repo ${p.repo} to set up the fork itself`);
  }
  const info = await api(`repos/${p.repo}`, p.repo, run) as { private?: unknown; owner?: { type?: unknown }; permissions?: { admin?: unknown; push?: unknown } } | undefined;
  if (info?.permissions?.push !== true) throw new ProjectError(`your login cannot write to ${p.repo}: ask for write access, or ask someone who has it to run zforge setup`);
  const x: Context = {
    p, flags, run, deps,
    terminal: deps.terminal ?? onTerminal,
    tty: deps.tty ?? (process.stdin.isTTY === true && process.stdout.isTTY === true),
    admin: info.permissions.admin === true,
    private: info.private === true,
    ownerType: String(info.owner?.type),
    progress: { made: [], pushed: false },
  };
  const has = async (path: string): Promise<boolean> => await trustedFile(p, path, run) !== undefined;
  const yaml = await has('zforge.yaml');
  const manifest = await has('.zforge/MANIFEST.json');
  // A file of that name with nothing else of zforge: setup did not write it, and it is not overwritten.
  if (yaml && !manifest && !await has(WORKFLOW) && !await has('.zforge/zforge.mjs')) {
    throw new ProjectError(`${p.repo} has a zforge.yaml on ${p.defaultBranch} that \`zforge setup\` did not write: move it away on ${p.defaultBranch}, then run this again. Nothing was changed`);
  }
  try {
    if (!yaml && !manifest) return await first(x);
    return await again(x);
  } finally {
    x.progress.release?.();
  }
}

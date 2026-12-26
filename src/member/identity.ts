// `zforge identity`: gives zforge its own name and logo on GitHub. It registers a GitHub App of the project's owner
// (or takes a key of one that is there), stores the key as a repository secret, waits until the App is installed, and
// opens a pull request that names the App in zforge.yaml. The key goes from memory to `gh secret set` on standard
// input: it is never written to disk, printed or put on a command line.
import { spawn } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { resolve, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { findOnPath, type FullRunner } from '../cli/runner.js';
import { GhCliClient } from '../github/client.js';
import { plain } from '../cli/settings.js';
import { APP_KEY_SECRET, type ZforgeConfig } from '../config/schema.js';
import { compareVersions } from '../harness/index.js';
import { ZFORGE_VERSION } from '../version.js';
import { appOf, installedOn } from './app-api.js';
import { LOGO_URL } from '../github/signature.js';
import { AppMade, appsPage, defaultAppName, MAX_APP_NAME, registerApp } from './app-registration.js';
import { Stopped } from './ask.js';
import { ownCli, ownCliHash } from './check.js';
import { api, findProject, ProjectError, validRepo, type Project } from './project.js';
import { needWorkflowScope } from './propose.js';
import { installedZforge, judge, say } from './rewrite.js';
import { changeSettings } from './set.js';

export const IDENTITY_USAGE = 'usage: zforge identity [--name <name>] [--repo <owner>/<name>] | --key-file <file.pem> --client-id <id> [--repo <owner>/<name>]';

const LOOK_EVERY_MS = 5_000;
const INSTALL_MS = 15 * 60_000;

export interface IdentityDeps {
  /** For tests only: where the clone comes from, the zforge.mjs and the registry an install takes. */
  host?: string;
  cli?: string;
  registry?: string;
  fetch?: typeof fetch;
  /** Opens an address in the person's browser. */
  open?: (url: string) => void;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
  /** Calls `stop` on Ctrl+C; gives what takes that away again. */
  interrupt?: (stop: () => void) => () => void;
}

/** Best effort: the address is printed too. */
function openBrowser(url: string): void {
  const windows = process.platform === 'win32';
  // By its full path: Windows would else look in the working folder first.
  const file = windows ? win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'rundll32.exe') : findOnPath(process.platform === 'darwin' ? 'open' : 'xdg-open', process.env);
  if (file === undefined) return;
  try {
    const child = spawn(file, windows ? ['url.dll,FileProtocolHandler', url] : [url], { stdio: 'ignore', detached: true, shell: false });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* the person opens it by hand */
  }
}

const onCtrlC = (stop: () => void): (() => void) => {
  process.once('SIGINT', stop);
  return () => void process.off('SIGINT', stop);
};

/** The text of an RSA private key in a file; refused otherwise, without a word of what the file holds. */
function readKey(file: string): string {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 20_000) throw new Error('not a key file');
    const pem = readFileSync(file, 'utf8');
    if (createPrivateKey(pem).asymmetricKeyType === 'rsa') return pem;
  } catch {
    /* said below */
  }
  throw new ProjectError(`${file} is not a readable file with an RSA private key (the .pem file that GitHub downloads): nothing was changed`);
}

interface Options { name?: string; repo?: string; 'key-file'?: string; 'client-id'?: string }

/** For a command the person is to run: --repo when this one was given it. */
const repoOption = (p: Project, o: Options): string => (o.repo === undefined ? '' : ` --repo ${p.repo}`);

function options(argv: string[]): Options | undefined {
  let v: Options;
  try {
    v = parseArgs({ args: argv, options: { name: { type: 'string' }, repo: { type: 'string' }, 'key-file': { type: 'string' }, 'client-id': { type: 'string' } } }).values;
  } catch {
    return undefined;
  }
  if (v.repo !== undefined && !validRepo(v.repo)) return undefined;
  if ((v['key-file'] === undefined) !== (v['client-id'] === undefined)) return undefined;
  if (v['client-id'] !== undefined && !/^[A-Za-z0-9._]{5,64}$/.test(v['client-id'])) return undefined;
  if (v.name !== undefined && (v['key-file'] !== undefined || v.name.trim() === '' || v.name.length > MAX_APP_NAME || /[\x00-\x1f\x7f]/.test(v.name))) return undefined;
  return v;
}

/** The key is used with api.github.com by Node itself, which, unlike gh, does not take a proxy from the environment. */
async function reachable(request: typeof fetch): Promise<void> {
  try {
    await request('https://api.github.com/', { headers: { 'user-agent': 'zforge' }, signal: AbortSignal.timeout(10_000) });
  } catch {
    // Only where this Node has the switch.
    const how = process.allowedNodeEnvironmentFlags.has('--use-env-proxy') ? ' If HTTPS_PROXY names your proxy, you can also set NODE_USE_ENV_PROXY=1 and run this again.' : '';
    throw new ProjectError(`https://api.github.com/ does not answer: this computer reaches GitHub only through gh, perhaps because of a proxy, and zforge identity needs to reach it itself. Run this command on a computer with direct access.${how} Nothing was changed`);
  }
}

/** Everything that would stop the command later is looked at before anything is made. */
async function ready(p: Project, o: Options, run: FullRunner, deps: IdentityDeps): Promise<{ organisation: boolean; app: NonNullable<ZforgeConfig['github']>['app'] }> {
  const info = await api(`repos/${p.repo}`, p.repo, run) as { owner?: { type?: unknown }; permissions?: { admin?: unknown } } | undefined;
  if (info?.permissions?.admin !== true) throw new ProjectError(`your login is no admin of ${p.repo}, which storing the App's key needs: ask an admin to run zforge identity. Nothing was changed`);
  const { yaml, manifest } = await installedZforge(p, run);
  // Another version's settings command writes the change, and an older one does not know github.app.
  if (manifest.cliSha256 !== ownCliHash(deps.cli ?? ownCli()) && compareVersions(manifest.zforgeVersion, ZFORGE_VERSION) <= 0) {
    throw new ProjectError(`${p.repo} has another zforge than yours (${manifest.zforgeVersion}): run \`zforge update\`, merge its pull request, then run this again. Nothing was changed`);
  }
  const { cfg } = judge(yaml, new Date());
  if (cfg === undefined) throw new ProjectError(`zforge.yaml on ${p.defaultBranch} is not valid: run zforge check, correct it, then run this again. Nothing was changed`);
  if (cfg.network === undefined || cfg.network.mode === 'off') {
    throw new ProjectError('zforge needs the network limit on for a name of its own: run `zforge settings set network.mode report`, merge its pull request, then run this again. Nothing was changed');
  }
  if (cfg.github?.app !== undefined && o['key-file'] === undefined) {
    throw new ProjectError(`zforge.yaml names the App ${cfg.github.app.slug} already. To store a key of it: zforge identity --key-file <file.pem> --client-id ${cfg.github.app.clientId}${repoOption(p, o)}. Nothing was changed`);
  }
  if (o['key-file'] === undefined) {
    // A run whose pull request is not merged yet has stored a key: another App would be one too many.
    const names = await new GhCliClient(run, p.repo).repoSecretNames();
    if (names === null) throw new ProjectError(`could not list the secrets of ${p.repo}, so it is not known whether an App's key is stored already: try again. Nothing was changed`);
    if (names.includes(APP_KEY_SECRET)) {
      throw new ProjectError(`${p.repo} has the secret ${APP_KEY_SECRET} already, so an App was made for it. To go on with that App, make a private key on its settings page, then run: zforge identity --key-file <file.pem> --client-id <id>${repoOption(p, o)}. To start afresh, delete the secret (gh secret delete ${APP_KEY_SECRET} --repo ${p.repo}), and the old App. Nothing was changed`);
    }
  }
  // The pull request renders the workflow anew. A new key of the App that is named changes no file.
  if (o['key-file'] === undefined || cfg.github?.app?.clientId !== o['client-id']) await needWorkflowScope(run);
  await reachable(deps.fetch ?? fetch);
  return { organisation: info.owner?.type === 'Organization', app: cfg.github?.app };
}

/** `zforge identity`; undefined for wrong use. */
export async function identity(argv: string[], cwd: string, run: FullRunner, deps: IdentityDeps = {}): Promise<number | undefined> {
  const o = options(argv);
  if (o === undefined) return undefined;
  const keyFile = o['key-file'];
  // Before any call.
  const given = keyFile === undefined ? undefined : readKey(resolve(cwd, keyFile));
  const p = await findProject({ cwd, run, ...(o.repo === undefined ? {} : { repo: o.repo }) });
  if (p.fork === true && o.repo === undefined) throw new ProjectError(`${p.repo} is a fork: run this in a clone of the project it was forked from, or pass --repo ${p.repo}`);
  const { organisation, app } = await ready(p, o, run, deps);
  const owner = p.repo.split('/')[0]!;
  const ours = (account: string): boolean => account.toLowerCase() === owner.toLowerCase();
  const elsewhere = (slug: string, account: string): string => `the App ${slug} is of the account ${account}, but the repository ${p.repo} is of ${owner}`;
  const request = deps.fetch ?? fetch;
  const open = deps.open ?? openBrowser;
  const now = deps.now ?? Date.now;

  const stop = new AbortController();
  const unhook = (deps.interrupt ?? onCtrlC)(() => stop.abort());
  let slug: string;
  let clientId: string;
  let botId: number;
  let settingsUrl: string;
  try {
    let pem: string;
    let appOwner: string;
    if (given === undefined) {
      try {
        ({ slug, clientId, pem, owner: appOwner, settingsUrl } = await registerApp(
          { owner, organisation, name: o.name ?? defaultAppName(owner) },
          { fetch: request, open, say: (line) => void say(line), signal: stop.signal },
        ));
      } catch (e) {
        if (stop.signal.aborted && !(e instanceof AppMade)) throw new Stopped();
        throw e;
      }
      if (!ours(appOwner)) throw new ProjectError(`${elsewhere(slug, appOwner)}, so its key was not stored. Delete it (${appsPage({ owner: appOwner, organisation: false })} for a personal account, ${appsPage({ owner: appOwner, organisation: true })} for an organisation), then run this again signed in on github.com as one who can make Apps for ${owner}`);
      say(`GitHub made the App ${slug} (client id ${clientId}).`);
    } else {
      clientId = o['client-id']!;
      pem = given;
      try {
        ({ slug, owner: appOwner } = await appOf(clientId, pem, request));
      } catch (e) {
        throw new ProjectError(`GitHub does not take this key for the client id ${clientId} (${(e as Error).message}): nothing was changed`);
      }
      if (!ours(appOwner)) throw new ProjectError(`${elsewhere(slug, appOwner)}: zforge takes only an App of ${owner}. If ${slug} was made by mistake, delete it on the GitHub Apps page of ${appOwner}. Nothing was changed`);
      settingsUrl = `${appsPage({ owner, organisation })}/${slug}`;
      // The key of another App takes the place of the one in use: not before that App can work.
      if (app !== undefined && app.clientId !== clientId) {
        const install = `https://github.com/apps/${slug}/installations/new`;
        const installed = await installedOn(p.repo, clientId, pem, request).catch((e: Error) => {
          throw new ProjectError(`could not see whether the App ${slug} is installed on ${p.repo} (${e.message}): nothing was changed`);
        });
        if (!installed) throw new ProjectError(`the App ${slug} is not installed on ${p.repo}: install it at ${install}, then run this again; nothing was changed`);
      }
      if (stop.signal.aborted) throw new Stopped();
    }
    const again = `zforge identity --key-file <file.pem> --client-id ${clientId}${repoOption(p, o)}`;
    const goOn = `To go on, make a private key on ${settingsUrl} (GitHub downloads a .pem file), then run: ${again}`;

    // What gh says is not repeated: it was given the key.
    const stored = await run('gh', ['secret', 'set', APP_KEY_SECRET, '--repo', p.repo], undefined, pem);
    if (stored.exitCode !== 0) throw new ProjectError(`the App ${slug} is there, but gh could not store its key as the secret ${APP_KEY_SECRET} of ${p.repo}. ${goOn}`);
    const kept = `The key is stored as the secret ${APP_KEY_SECRET} of ${p.repo}. ${goOn}`;
    say(`Stored the key as the secret ${APP_KEY_SECRET} of ${p.repo}.`);

    const install = `https://github.com/apps/${slug}/installations/new`;
    say(`\nNow install the App on ${p.repo}: open this page and choose the repository.\n  ${install}\nWaiting until it is installed (at most 15 minutes, Ctrl+C stops)...`);
    open(install);
    const until = now() + INSTALL_MS;
    let why = '';
    const stopped = (): number => {
      process.stderr.write(`${plain(`Stopped. ${kept}`)}\n`);
      return 130;
    };
    for (;;) {
      if (stop.signal.aborted) return stopped();
      try {
        if (await installedOn(p.repo, clientId, pem, request)) break;
        why = '';
      } catch (e) {
        // A new App may not be known everywhere yet, and the network may fail: look again.
        why = ` (${(e as Error).message})`;
      }
      if (now() >= until) throw new ProjectError(`the App ${slug} is not installed on ${p.repo}${why}, so no pull request was opened. Install it at ${install}. ${kept}`);
      await (deps.sleep ?? ((ms) => delay(ms, undefined, { signal: stop.signal }).catch(() => {})))(LOOK_EVERY_MS);
    }
    if (stop.signal.aborted) return stopped();

    const bot = await api(`users/${slug}[bot]`, p.repo, run).catch(() => undefined) as { id?: unknown } | undefined;
    if (typeof bot?.id !== 'number' || !Number.isSafeInteger(bot.id) || bot.id <= 0) throw new ProjectError(`could not read the user ${slug}[bot] on GitHub, so no pull request was opened. ${kept}`);
    botId = bot.id;
  } finally {
    // The pull request has its own handling of Ctrl+C.
    unhook();
  }

  // Switched off stays switched off: a new key is no wish to switch it on.
  const settings = { enabled: String(app?.enabled ?? true), slug, clientId, botId: String(botId) };
  const words = Object.entries(settings).flatMap(([name, value]) => [`github.app.${name}`, value]);
  say('');
  let code: number;
  try {
    code = await changeSettings([...words, '--repo', p.repo], false, { cwd, run, ...(deps.host === undefined ? {} : { host: deps.host }), ...(deps.cli === undefined ? {} : { cli: deps.cli }), ...(deps.registry === undefined ? {} : { registry: deps.registry }) });
  } catch (e) {
    throw new ProjectError(`${(e as Error).message}. The key is stored and the App is installed: after correcting this, run: zforge settings set ${words.join(' ')}${repoOption(p, o)}`);
  }
  if (code !== 0) return code;
  say(`\nOne step is left for you, because GitHub takes a logo only by hand: download ${LOGO_URL} and upload it on ${settingsUrl} under "Display information".`);
  return 0;
}

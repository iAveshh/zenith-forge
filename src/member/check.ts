// `zforge check`: what is missing or wrong in a project, and the fix. Everything is read at the default branch with
// the member's gh, GET only; nothing is written, on GitHub or on disk.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import picomatch from 'picomatch';
import { parse as parseYaml } from 'yaml';
import { ALERTS_WORKFLOW } from '../ci/alerts-workflow.js';
import { commandsFingerprint, signInFingerprint } from '../ci/sign-in.js';
import { PRELUDE_PATH } from '../ci/script.js';
import { deployPlaceholder, needs, plain, shellArg, shownProblem, type Need } from '../cli/settings.js';
import { effortWarnings, validateConfigProblems } from '../cli/stage.js';
import { ConfigError, parseConfig } from '../config/load.js';
import { appLogin, hasCiAgent, type ZforgeConfig } from '../config/schema.js';
import { NOTES_LIMIT, projectNotes } from '../evidence/project-notes.js';
import { GhCliClient, inParallel, isNotFound, type Tri } from '../github/client.js';
import { compareVersions } from '../harness/index.js';
import { CODEOWNERS_PATHS, onlyRefsDiffer, PROTECTED_OWNED_PATHS } from '../install/install.js';
import { unsupported } from '../numbers/names.js';
import { catalogEntry } from '../settings/edit.js';
import { ZFORGE_VERSION } from '../version.js';
import { ownRule, ruleName } from './github-setup.js';
import { trustedFile, type Project, type Runner } from './project.js';

export type Mark = 'ok' | 'missing' | 'warning' | 'unknown';
/** `admin`: not read because the login may not; the footer says who can. */
export interface CheckLine { group: 'Files' | 'Settings' | 'Sign-in' | 'GitHub' | 'Changes'; mark: Mark; what: string; fix?: string; stopsRuns?: true; admin?: true }

const GROUPS: CheckLine['group'][] = ['Files', 'Settings', 'Sign-in', 'GitHub', 'Changes'];
export const MANIFEST = '.zforge/MANIFEST.json';
export const CLI_PATH = '.zforge/zforge.mjs';
export const WORKFLOW = '.github/workflows/zforge.yml';
/**
 * The two commands that install a release, the second only after the first: run together, npm would install whatever
 * file is there when the download failed. `gh` sends the login, which a private repository needs. The folder is inside
 * the current one, because a user may not write beside the home folder. The text is the same in bash, PowerShell and
 * cmd. A file that is already there stops the download.
 */
export const installCommands = (version: string): [string, string] => {
  const folder = `zforge-${version}`;
  const file = `zenith-forge-${version}.tgz`;
  return [`gh release download v${version} --repo iAveshh/zenith-forge --pattern ${file} --dir ${folder}`, `npm install -g ./${folder}/${file}`];
};
/** `installCommands` as a sentence of a message. */
export const installText = (version: string): string => {
  const [download, install] = installCommands(version);
  return `run \`${download}\`; when that worked, run \`${install}\``;
};
/** The first release of this line: `update` goes to none below it. */
export const OLDEST = '2.0.0';
/** The branch of the pull request of `zforge setup`. */
export const SETUP_BRANCH = 'zforge-setup/install';
/** For a project whose install record cannot be read, which `zforge update` refuses. */
const REINSTALL = 'in a clone of the project: zforge install --target . (then commit what it changes)';
const ANOTHER = 'your zforge is another version';
const OTHER_VERSION = `${ANOTHER} than the project's`;

/** Why something was not read: the login may not, the repository's GitHub plan, or anything else. */
type Why = 'admin' | 'plan' | 'other';

/** `run`, noting why a request failed; `take` gives the reason since the last `take`. */
function watched(run: Runner): { run: Runner; take: () => Why } {
  let failed: Why[] = [];
  return {
    run: async (cmd, args) => {
      const r = await run(cmd, args);
      if (r.exitCode !== 0) {
        // The status may stand in one object or in a list of pages; a rate limit is also a 403.
        const refused = /"status":\s*"?(401|403|404)\b/.test(r.stdout) && !/rate limit/i.test(r.stdout);
        failed.push(/upgrade to github/i.test(r.stdout) ? 'plan' : refused ? 'admin' : 'other');
      }
      return r;
    },
    take: () => {
      const why = (['plan', 'other', 'admin'] as const).find((w) => failed.includes(w)) ?? 'other';
      failed = [];
      return why;
    },
  };
}

function unread(group: CheckLine['group'], what: string, why: Why): CheckLine {
  if (why === 'admin') return { group, mark: 'unknown', what, admin: true };
  const said = why === 'plan' ? "the repository's GitHub plan does not offer this for private repositories" : 'could not be read, try again';
  return { group, mark: 'unknown', what: `${what}: ${said}` };
}

const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

/** The zforge.mjs that came with this program: what its install writes into a project. */
export function ownCli(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  // Next to the bundle, or in dist/ from the source.
  return [join(here, 'zforge.mjs'), resolve(here, '..', '..', 'dist', 'zforge.mjs')].find((path) => existsSync(path));
}

export const ownCliHash = (path: string | undefined = ownCli()): string | null => (path === undefined ? null : sha256(readFileSync(path)));

interface Manifest { zforgeVersion: string; cliSha256: string; files: Record<string, string>; workflowActions?: unknown; writtenPins?: Record<string, string> }

export function manifestOf(text: string | undefined): Manifest | undefined {
  try {
    const m = JSON.parse(text ?? '') as Manifest;
    const strings = [m.zforgeVersion, m.cliSha256, ...Object.values(m.files)];
    return strings.every((s) => typeof s === 'string') && /^\d+\.\d+\.\d+$/.test(m.zforgeVersion) ? m : undefined;
  } catch {
    return undefined;
  }
}

/** The text of a file of the default branch, or undefined when it is not there; rejects when it cannot be read. */
type Read = ((path: string) => Promise<string | undefined>) & { workflows: string[]; paths: string[]; cut: boolean };

/** One request for the whole tree, then one for each file asked for. */
async function reader(p: Project, run: Runner): Promise<Read> {
  const api = async (path: string): Promise<unknown> => {
    const r = await run('gh', ['api', `repos/${p.repo}/${path}`]);
    if (r.exitCode !== 0) throw new Error(`could not read ${path}`);
    return JSON.parse(r.stdout) as unknown;
  };
  const listed = await api(`git/trees/${p.sha}?recursive=1`) as { tree?: { path: string; type: string; mode: string; sha: string }[]; truncated?: unknown };
  if (!Array.isArray(listed?.tree)) throw new Error('no tree');
  // A link (mode 120000) is no file.
  const blobs = new Map(listed.tree.filter((e) => e.type === 'blob' && e.mode !== '120000').map((e) => [e.path, e.sha]));
  const read = async (path: string): Promise<string | undefined> => {
    const id = blobs.get(path);
    // A very large repository's list is cut: walk to the file.
    if (id === undefined) return listed.truncated === true ? (await trustedFile(p, path, run))?.toString('utf8') : undefined;
    const blob = await api(`git/blobs/${encodeURIComponent(id)}`) as { content?: unknown; encoding?: unknown } | null;
    if (typeof blob?.content !== 'string' || blob.encoding !== 'base64') throw new Error(`could not read ${path}`);
    return Buffer.from(blob.content, 'base64').toString('utf8');
  };
  // The workflow files the list shows (a very large repository's cut list may miss some).
  return Object.assign(read, { workflows: [...blobs.keys()].filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)), paths: [...blobs.keys()], cut: listed.truncated === true });
}

interface Installed {
  manifest: Manifest | undefined;
  yaml: string;
  /** The managed files and zforge.mjs, by path. */
  files: Map<string, string | undefined>;
  read: Read;
}

/** What the project has on its default branch; 'none' without zforge.yaml. */
async function installed(p: Project, run: Runner): Promise<Installed | 'none'> {
  const read = await reader(p, run);
  const [yaml, manifestText] = await Promise.all([read('zforge.yaml'), read(MANIFEST)]);
  if (yaml === undefined) return 'none';
  const manifest = manifestOf(manifestText);
  const paths = [...new Set([WORKFLOW, CLI_PATH, PRELUDE_PATH, ...Object.keys(manifest?.files ?? {})])];
  const texts = await inParallel(paths, read);
  return { manifest, yaml, read, files: new Map(paths.map((path, i) => [path, texts[i]])) };
}

/** The shortest `zforge` command of this project: with --repo when check was given one. */
type Command = (rest: string) => string;

/** `replace`: `zforge update` with its --replace options, when files were edited. */
function versionLine(version: string, zforge: Command, replace: string | undefined): CheckLine {
  const newer = compareVersions(version, ZFORGE_VERSION);
  if (newer === 0) return { group: 'Files', mark: 'ok', what: `version ${version}` };
  if (newer < 0) return { group: 'Files', mark: 'warning', what: `the project has zforge ${version}, older than yours (${ZFORGE_VERSION})`, fix: replace === undefined ? zforge('update') : `choose one: ${zforge('update')}, or, to also replace every edited zforge file: ${replace}` };
  return { group: 'Files', mark: 'warning', what: `the project has zforge ${version}, newer than yours (${ZFORGE_VERSION}), which may not know a new setting`, fix: installText(version) };
}

function fileLines(p: Project, i: Installed, cfg: ZforgeConfig | undefined, own: string | null, zforge: Command): CheckLine[] {
  const lines: CheckLine[] = [];
  const workflow = i.files.get(WORKFLOW);
  const m = i.manifest;
  const repair = m === undefined ? REINSTALL : zforge('update');
  const gone = (path: string): CheckLine => ({ group: 'Files', mark: 'missing', what: `${path} is not on ${p.defaultBranch}`, fix: repair, stopsRuns: true });
  if (m === undefined) lines.push({ group: 'Files', mark: 'unknown', what: `${MANIFEST} could not be read, so the zforge files were not checked` });
  for (const path of [WORKFLOW, CLI_PATH]) if (i.files.get(path) === undefined) lines.push(gone(path));

  const hash = workflow === undefined ? undefined : /ZFORGE_PRELUDE:\s*["']?([0-9a-f]{64})/.exec(workflow)?.[1];
  const prelude = i.files.get(PRELUDE_PATH);
  // As the workflow compares it: $(cat) drops the ending newlines.
  const preludeOk = hash === undefined || (prelude !== undefined && sha256(prelude.replace(/\n+$/, '')) === hash);

  /** `zforge update` with --replace for each file that is not as installed; undefined when there is none. */
  let replace: string | undefined;
  let edited: string[] = [];
  if (m !== undefined) {
    const expected = Object.entries({ ...m.files, [CLI_PATH]: m.cliSha256 });
    const asInstalled = (path: string, want: string): boolean => {
      const text = i.files.get(path);
      return text !== undefined && (path === WORKFLOW || path === ALERTS_WORKFLOW ? onlyRefsDiffer(text, want, m.workflowActions, m.writtenPins ?? {}) : sha256(text) === want);
    };
    // One command for all of them: a second update would only find the first one's pull request.
    edited = expected.filter(([path, want]) => i.files.get(path) !== undefined && !asInstalled(path, want)).map(([path]) => path);
    if (edited.length > 0) replace = zforge(`update ${edited.map((path) => `--replace ${/^[\w./-]+$/.test(path) ? path : shellArg(path)}`).join(' ')}`);
    lines.unshift(versionLine(m.zforgeVersion, zforge, replace));
    let same = 0;
    for (const [path, want] of expected) {
      const text = i.files.get(path);
      if (asInstalled(path, want)) {
        same += 1;
        continue;
      }
      // A line of its own says these.
      if (text === undefined && (path === WORKFLOW || path === CLI_PATH || (path === PRELUDE_PATH && !preludeOk))) continue;
      lines.push(text === undefined
        ? { group: 'Files', mark: 'warning', what: `${path} is not on ${p.defaultBranch}`, fix: repair }
        : { group: 'Files', mark: 'warning', what: `${path} is not as the install left it`, fix: `to replace every edited zforge file: ${replace!}` });
    }
    if (same === expected.length) lines.push({ group: 'Files', mark: 'ok', what: `${same} zforge files are as the install left them` });
  }

  if (hash !== undefined) {
    lines.push(preludeOk
      ? { group: 'Files', mark: 'ok', what: 'prelude.sh matches the workflow' }
      // An edited one of the two is only overwritten when it is named.
      : { group: 'Files', mark: 'missing', what: `${PRELUDE_PATH} does not match the workflow`, fix: edited.includes(PRELUDE_PATH) || edited.includes(WORKFLOW) ? replace! : repair, stopsRuns: true });
  }

  const written = (name: string): string[] => [...(workflow ?? '').matchAll(new RegExp(`${name}:\\s*["']?([0-9a-f]{64})`, 'g'))].map((x) => x[1]!);
  const [signIn, commands] = [written('ZFORGE_SIGN_IN'), written('ZFORGE_COMMANDS')];
  // A rendered workflow always has both kinds, also with no agent in CI (the fingerprint of "none").
  const all = (found: string[], want: string): boolean => found.length > 0 && found.every((s) => s === want);
  if (workflow !== undefined) {
    const whether = 'whether the workflow matches zforge.yaml';
    // Another build may compute them differently.
    if (m === undefined || own === null || m.cliSha256 !== own) lines.push({ group: 'Files', mark: 'unknown', what: `${whether}: ${OTHER_VERSION}` });
    else if (cfg === undefined) lines.push({ group: 'Files', mark: 'unknown', what: `${whether}: zforge.yaml cannot be read` });
    else if (all(signIn, signInFingerprint(cfg)) && all(commands, commandsFingerprint(cfg))) lines.push({ group: 'Files', mark: 'ok', what: 'the workflow matches zforge.yaml' });
    else lines.push({ group: 'Files', mark: 'missing', what: 'the workflow was rendered for other sign-in or command settings than zforge.yaml has', fix: edited.includes(WORKFLOW) ? replace! : repair, stopsRuns: true });
  }
  return lines;
}

/** Whether `zforge settings set <name>` works for this project: as `set.ts` decides who does the change. */
function settable(name: string, m: Manifest | undefined, own: string | null): boolean {
  if (catalogEntry(name) === undefined || m === undefined) return false;
  // The release of another version does it itself.
  return m.cliSha256 === own || m.zforgeVersion !== ZFORGE_VERSION;
}

/**
 * `other`: the project's zforge is another one than this, so what this one refuses may be no problem.
 * `set`: the command that sets `name`, or `byHand` where that command does not work.
 */
function settingsOf(p: Project, yaml: string, other: boolean, now: Date, set: (name: string, value: string, byHand: string) => string, zforge: Command): { cfg: ZforgeConfig | undefined; lines: CheckLine[] } {
  const byHand = `correct zforge.yaml on ${p.defaultBranch}`;
  /** What repairs a problem of validate-config, which starts with the setting it is about. */
  const fixOf = (what: string): string => {
    if (/^thirdParty: (?!image:).*older than/.test(what)) return `${zforge('update')} (it renews the entries that the installer wrote and nobody changed)`;
    // The schema writes `agents.0.auth`, which a person types as `agents[0].auth`.
    const name = /^([\w.[\]-]+): /.exec(what.replace(/^zforge\.yaml: /, ''))?.[1]?.replace(/\.(\d+)(?=\.|$)/g, '[$1]');
    return name === undefined ? byHand : set(name, '<value>', byHand);
  };
  const problem = (what: string): CheckLine => (other
    ? { group: 'Settings', mark: 'warning', what, fix: `correct zforge.yaml on ${p.defaultBranch}; ${ANOTHER}, so check with the project's own: node ${CLI_PATH} validate-config` }
    : { group: 'Settings', mark: 'missing', what, fix: fixOf(what), stopsRuns: true });
  let cfg: ZforgeConfig;
  try {
    cfg = parseConfig(yaml, 'zforge.yaml');
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    // The parser quotes the file's text, which may hold a secret.
    if (e.message.startsWith('Invalid YAML')) return { cfg: undefined, lines: [problem('zforge.yaml is not valid YAML')] };
    return { cfg: undefined, lines: e.message.split('\n').slice(1).map((l) => problem(`zforge.yaml: ${shownProblem(l.replace(/^\s*-\s*/, ''))}`)) };
  }
  const lines = validateConfigProblems(cfg, now).map((x) => problem(shownProblem(x)));
  if (deployPlaceholder(cfg)) {
    lines.push({ group: 'Settings', mark: 'missing', what: 'deploy.command is still the placeholder, and a gate deploys', fix: set('deploy.command', "'<the command that deploys>'", `write the command that deploys in zforge.yaml on ${p.defaultBranch}`), stopsRuns: true });
  }
  const named = cfg.codeHost.defaultBranch;
  if (named !== p.defaultBranch) {
    lines.push({ group: 'Settings', mark: 'missing', what: `codeHost.defaultBranch is ${shownProblem(named)}, but the default branch on GitHub is ${p.defaultBranch}, so \`zforge run\` stops`, fix: set('codeHost.defaultBranch', shellArg(p.defaultBranch), `set codeHost.defaultBranch to ${p.defaultBranch} in zforge.yaml on ${p.defaultBranch}`), stopsRuns: true });
  }
  if (lines.length === 0) lines.push({ group: 'Settings', mark: 'ok', what: 'zforge.yaml is valid' });
  for (const w of effortWarnings(cfg)) lines.push({ group: 'Settings', mark: 'warning', what: w.what, fix: `correct or remove ${w.setting} in zforge.yaml on ${p.defaultBranch}` });
  return { cfg, lines };
}

/** `numberedFiles`: files zforge cannot renumber, and patterns that match no file. No run stops for either. */
function numberLines(p: Project, cfg: ZforgeConfig, read: Read): CheckLine[] {
  const rules = cfg.numberedFiles;
  if (rules.length === 0) return [];
  const five = (all: string[]): string => `${all.slice(0, 5).join(', ')}${all.length > 5 ? ` and ${all.length - 5} more` : ''}`;
  const line = (what: string, fix: string): CheckLine => ({ group: 'Settings', mark: 'warning', what, fix });
  const lines: CheckLine[] = [];
  const bad = read.paths.filter((path) => unsupported(path, rules));
  if (bad.length > 0) {
    lines.push(line(`zforge cannot give these numbered files a new number (a version or date in parts, or too many digits): ${five(bad)}`,
      'name new files with one number, such as 017_add_tax.sql, or narrow numberedFiles in zforge.yaml'));
  }
  // A cut list may miss the files of a pattern.
  const patterns = read.cut ? [] : rules.flatMap((r) => r.files).filter((pattern) => {
    // As the rules of src/numbers/names.ts match.
    const matches = picomatch(pattern, { dot: true, nocase: true });
    return !read.paths.some((path) => matches(path));
  });
  if (patterns.length > 0) lines.push(line(`numberedFiles matches no file with ${five(patterns)}`, `correct the pattern in zforge.yaml on ${p.defaultBranch}, or leave it when such files are still to come`));
  return lines;
}

/** The project notes in AGENTS.md: too long, or where the next update removes them. An unread file gives no line. */
async function notesLines(p: Project, read: Read): Promise<CheckLine[]> {
  const agents = await read('AGENTS.md').catch(() => undefined);
  const notes = agents === undefined ? undefined : projectNotes(agents);
  if (notes === undefined) return [];
  const line = (what: string, fix: string): CheckLine => ({ group: 'Settings', mark: 'warning', what, fix });
  const lines: CheckLine[] = [];
  if (notes.inBlock) {
    lines.push(line('the project notes in AGENTS.md are inside the zforge block, so the next zforge update removes them',
      `move "## Project notes" below the line <!-- END zforge --> in AGENTS.md on ${p.defaultBranch}`));
  }
  if (notes.text.length > NOTES_LIMIT) {
    lines.push(line(`the project notes in AGENTS.md have ${notes.text.length} characters, more than ${NOTES_LIMIT}; every agent run pays for this text`,
      `shorten "## Project notes" in AGENTS.md on ${p.defaultBranch}`));
  }
  return lines;
}

/** Whether `zforge setup` makes what is missing: it only adds, and makes no environment with nobody to approve. */
async function setupMakes(n: Need, cfg: ZforgeConfig, gh: GhCliClient): Promise<boolean> {
  if (n.alerts === true) return true;
  if (n.kind === 'environment') return n.reviewed === true && cfg.reviewers.length > 0;
  if (n.keepsRunning === true) return false;
  if (n.kind !== 'secret' || n.environment === undefined) return true;
  if (!Object.values(cfg.gates).some((g) => g.includes('deploy'))) return false;
  return cfg.deploy.approval !== 'environment' || cfg.reviewers.length > 0 || (await gh.environmentState(n.environment)).state !== 'missing';
}

/**
 * The agent's secret under Sign-in, everything else `needs` knows under GitHub. `setup`: the command that makes what
 * is missing, for an admin.
 */
async function needLines(p: Project, cfg: ZforgeConfig | undefined, gh: GhCliClient, take: () => Why, repository: Awaited<ReturnType<GhCliClient['repository']>>, setup: string | undefined): Promise<CheckLine[]> {
  if (cfg === undefined) {
    return [
      { group: 'Sign-in', mark: 'unknown', what: "the agent's secret: not checked until zforge.yaml can be read" },
      { group: 'GitHub', mark: 'unknown', what: 'secrets, labels, environment and Actions settings: not checked until zforge.yaml can be read' },
    ];
  }
  const lines: CheckLine[] = hasCiAgent(cfg) ? [] : [{ group: 'Sign-in', mark: 'ok', what: 'no agent runs in CI, so no secret is needed' }];
  // Unknown owner: as for an organisation, whose secrets may come from a list that was not read.
  for (const n of needs(cfg, p.repo, repository?.organisation !== false)) {
    const group = n.signIn === true ? 'Sign-in' : 'GitHub';
    take();
    const { status, note, how } = await n.check(gh).catch(() => ({ status: 'could not check (needs admin access)' as const, note: undefined, how: undefined }));
    const what = `${n.what}${note ?? ''}`;
    if (status === 'ok') lines.push({ group, mark: 'ok', what: n.signIn === true ? `${what} (only its name can be checked)` : what });
    else if (status === 'missing') {
      // A note: it is there, in another case or without reviewers, and setup changes nothing that is there.
      const repaired = repository?.admin === true && setup !== undefined && note === undefined && await setupMakes(n, cfg, gh);
      // The alerts environment is a protection that the reads work without.
      const mark = n.alerts === true && n.kind === 'environment' ? 'warning' : 'missing';
      lines.push({ group, mark, what: n.optional === true ? `${what} (optional)` : what, fix: repaired ? setup : how ?? n.how, ...(n.optional === true || n.keepsRunning === true || n.alerts === true ? {} : { stopsRuns: true }) });
    }
    else lines.push(unread(group, what, take()));
  }
  return lines;
}

const READS_OLD_MS = 2 * 86_400_000;

/** With `alerts`: whether the workflow is on, and when it last read the tool. */
async function alertsLines(p: Project, cfg: ZforgeConfig | undefined, gh: GhCliClient, take: () => Why, now: Date, zforge: Command): Promise<CheckLine[]> {
  if (cfg?.alerts === undefined) return [];
  const file = ALERTS_WORKFLOW.slice(ALERTS_WORKFLOW.lastIndexOf('/') + 1);
  const warn = (what: string, fix: string): CheckLine[] => [{ group: 'GitHub', mark: 'warning', what, fix }];
  take();
  const w = await gh.workflowReads(file);
  if (w === null) return [unread('GitHub', 'when the alerts were last read', take())];
  if (w === 'missing') return warn(`GitHub has no workflow ${file}, so no alert is read`, zforge('update'));
  if (w.state !== 'active') return warn(`the workflow ${file} is switched off (${w.state}), so no alert is read`, `gh workflow enable ${file} --repo ${p.repo}`);
  const run = `gh workflow run ${file} --repo ${p.repo}, and read its log`;
  if (w.lastGood === null) return warn('the alerts were never read: no run of the workflow ended well', run);
  const when = `${w.lastGood.slice(0, 16).replace('T', ' ')} UTC`;
  if (now.getTime() - Date.parse(w.lastGood) > READS_OLD_MS) return warn(`the alerts were last read on ${when}, more than two days ago`, run);
  return [{ group: 'GitHub', mark: 'ok', what: `the alerts were last read on ${when}` }];
}

/** Whether the App of `github.app` still has the user id that zforge knows it by. */
async function appLines(cfg: ZforgeConfig | undefined, run: Runner, take: () => Why): Promise<CheckLine[]> {
  const app = cfg?.github?.app;
  if (cfg === undefined || app?.enabled !== true) return [];
  const login = appLogin(cfg)!;
  const line = (mark: Mark, what: string): CheckLine => ({ group: 'GitHub', mark, what, ...(mark === 'ok' ? {} : { fix: `zforge identity --key-file <file.pem> --client-id ${app.clientId}` }) });
  take();
  const r = await run('gh', ['api', `users/${login}`]);
  if (r.exitCode !== 0 && isNotFound(r.stdout)) return [line('warning', `GitHub has no user ${login} (github.app.botId is ${app.botId}): was the App renamed or deleted?`)];
  let id: unknown;
  try {
    id = (JSON.parse(r.stdout) as { id?: unknown }).id;
  } catch {
    id = undefined;
  }
  if (r.exitCode !== 0 || typeof id !== 'number') return [unread('GitHub', `the user ${login}`, take())];
  return [id === app.botId
    ? line('ok', `the App posts as ${login} (user ${id})`)
    : line('warning', `${login} is user ${id} on GitHub, and github.app.botId is ${app.botId}, so zforge does not know its posts as its own`)];
}

/** Whether a workflow's `on` starts it for a push to the branch, by GitHub's branch filters (the last match wins). */
function startsOnPush(on: unknown, branch: string): boolean {
  if (typeof on === 'string') return on === 'push';
  if (Array.isArray(on)) return on.includes('push');
  if (typeof on !== 'object' || on === null || !('push' in on)) return false;
  const push = ((on as { push?: unknown }).push ?? {}) as Record<string, unknown>;
  const list = (k: string): string[] | undefined => (Array.isArray(push[k]) ? (push[k] as unknown[]).map(String) : typeof push[k] === 'string' ? [push[k] as string] : undefined);
  const only = list('branches');
  if (only !== undefined) return only.reduce((hit, p) => (p.startsWith('!') ? hit && !picomatch.isMatch(branch, p.slice(1)) : hit || picomatch.isMatch(branch, p)), false);
  const ignored = list('branches-ignore');
  if (ignored !== undefined) return !ignored.some((p) => picomatch.isMatch(branch, p));
  // Only tag filters: no push to a branch starts it.
  return list('tags') === undefined && list('tags-ignore') === undefined;
}

/**
 * The merge line merges with the job token, and GitHub starts no workflow for that push: a warning for each workflow of
 * the project that waits for one. A file that cannot be read or parsed gives none.
 */
async function pushLines(p: Project, read: Read): Promise<CheckLine[]> {
  const paths = read.workflows.filter((path) => path !== WORKFLOW);
  const starts = await inParallel(paths, async (path) => {
    try {
      return startsOnPush((parseYaml((await read(path)) ?? '') as { on?: unknown } | null)?.on, p.defaultBranch);
    } catch {
      return false;
    }
  });
  return paths.filter((_, i) => starts[i]).map((path): CheckLine => ({
    group: 'GitHub', mark: 'warning', what: `${path} starts on a push to ${p.defaultBranch}, which a merge by the merge line does not start`,
    fix: 'start it yourself after such a merge (or give it another trigger), or set mergeLine.enabled: false in zforge.yaml',
  }));
}

/** Whether a CODEOWNERS pattern covers the path. */
function covers(pattern: string, path: string): boolean {
  const anchored = pattern.replace(/\/$/, '').includes('/');
  const globs: Record<string, string> = { '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' };
  const body = pattern.replace(/^\//, '').replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (m) => globs[m] ?? `\\${m}`);
  // `dir/*` holds the files of the folder, not those of its folders.
  const under = pattern.endsWith('/') ? '.*' : pattern.endsWith('/*') ? '' : '(?:/.*)?';
  return new RegExp(`${anchored ? '^' : '(?:^|/)'}${body}${under}$`).test(path);
}

/** The zforge paths with one person as only owner, or with none, in the CODEOWNERS that GitHub reads. */
async function zforgeOwners(read: Read): Promise<{ path: string; one: string[]; none: string[] } | undefined> {
  for (const [at, path] of CODEOWNERS_PATHS.entries()) {
    const text = await read(path);
    if (text === undefined) continue;
    const rules = text.split('\n').map((l) => l.replace(/#.*/, '').trim().split(/\s+/)).filter(([pattern]) => pattern !== '');
    // GitHub never reads a CODEOWNERS after this one; one before it would take its place, so that path still counts.
    const ignored = new Set<string>(CODEOWNERS_PATHS.slice(at + 1).map((p) => `/${p}`));
    const one: string[] = [];
    const none: string[] = [];
    for (const zforge of PROTECTED_OWNED_PATHS.filter((p) => !ignored.has(p))) {
      // A folder is judged by a file in it that no rule names.
      const file = zforge.slice(1) + (zforge.endsWith('/') ? '\u0001' : '');
      // The last matching rule wins, also one that names no owner.
      const rule = [...rules].reverse().find(([pattern]) => covers(pattern!, file));
      if (rule === undefined) continue;
      const owners = new Set(rule.slice(1));
      const [first] = owners;
      if (first === undefined) none.push(zforge);
      // A team has a slash.
      else if (owners.size === 1 && !first.includes('/')) one.push(zforge);
    }
    return { path, one, none };
  }
  return undefined;
}

/** At most three, then how many more. */
const named = (paths: string[]): string => `${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` and ${paths.length - 3} more` : ''}`;

async function branchLines(p: Project, run: Runner, gh: GhCliClient, take: () => Why, files: Why, read: Read | undefined, zforge: Command, setup: string | undefined): Promise<CheckLine[]> {
  const b = p.defaultBranch;
  const page = `turn it on at https://github.com/${p.repo}/settings/branches`;
  const line = (state: Tri, why: Why, yes: string, no: string, whether: string, fix = page): CheckLine => {
    if (state === 'yes') return { group: 'GitHub', mark: 'ok', what: yes };
    if (state === 'no') return { group: 'GitHub', mark: 'warning', what: no, fix };
    return unread('GitHub', whether, why);
  };
  const unreadable = 'unreadable' as const;
  take();
  const stale = await gh.staleReviewDismissal(b).then(
    ({ classic, rules }): Tri => (classic === 'yes' || rules === 'yes' ? 'yes' : classic === 'no' && rules === 'no' ? 'no' : unreadable),
    (): Tri => unreadable,
  );
  const staleWhy = take();
  const approval = await gh.approvalRules(b).catch(() => ({ pullRequest: unreadable, required: unreadable, codeOwners: unreadable }));
  const why = take();
  // Where no rule requires a pull request, setup adds one that also dismisses stale approvals. It changes none that is there.
  const off = approval.pullRequest === 'no' && await ownRule(run, p.repo, b) === true;
  const fix = off ? `the rule "${ruleName(b)}" is there but requires no pull request (it may be off): turn it on at https://github.com/${p.repo}/settings/rules`
    : approval.pullRequest === 'no' ? setup : undefined;
  const lines = [line(stale, staleWhy, `${b} dismisses stale pull request approvals`, `approvals stay valid after new commits on ${b}`, `whether ${b} dismisses stale pull request approvals`, fix)];
  const required = line(approval.required, why, `${b} requires a pull request with approval`, `no pull request with approval is required on ${b}`, `whether a pull request with approval is required on ${b}`, fix);
  // 0 approvals: what `zforge setup` makes when one person can write, who could not approve their own pull request.
  if (approval.pullRequest !== 'yes' || approval.required === 'yes') lines.push(required);
  else {
    // With code-owner review somebody else may have to approve: that is said by the code-owner lines.
    const nobody = approval.required === 'no' && approval.codeOwners !== 'yes';
    lines.push({ group: 'GitHub', mark: 'ok', what: `${b} requires a pull request${nobody ? ', with no approval: nobody else has to approve a change' : ''}` });
    if (approval.required !== 'no') lines.push(required);
  }
  if (approval.codeOwners === 'unreadable') lines.push(unread('GitHub', `whether a code owner's approval is required on ${b}`, why));
  if (approval.codeOwners === 'yes') {
    const whose = 'who owns the zforge files in CODEOWNERS';
    if (read === undefined) lines.push(unread('GitHub', whose, files));
    else {
      try {
        const owners = await zforgeOwners(read);
        if (owners !== undefined && owners.none.length > 0) lines.push({ group: 'GitHub', mark: 'warning', what: `${named(owners.none)} ${owners.none.length === 1 ? 'has' : 'have'} no code owner`, fix: `to move the zforge block back to the end of ${owners.path}, ${zforge('update')}` });
        if (owners !== undefined && owners.one.length > 0) lines.push({ group: 'GitHub', mark: 'warning', what: `one code owner cannot approve their own pull request: ${named(owners.one)}`, fix: `add a second owner, or a team, to the zforge lines of ${owners.path}` });
      } catch {
        lines.push(unread('GitHub', whose, take()));
      }
    }
  }
  return lines;
}

async function changeLines(p: Project, gh: GhCliClient, take: () => Why, zforge: Command): Promise<CheckLine[]> {
  take();
  const changes = await gh.openZforgeChanges(p.defaultBranch).catch(() => null);
  if (changes === null) return [unread('Changes', 'open zforge changes', take())];
  const shown = changes.slice(0, 50);
  const count = shown.length === 0 ? 'no open zforge changes' : `${shown.length} open zforge change${shown.length === 1 ? '' : 's'}${changes.length > shown.length ? ' and more' : ''}`;
  return [
    { group: 'Changes', mark: 'ok', what: count },
    ...shown.filter((c) => c.behind).map((c): CheckLine => {
      const what = `#${c.number} (${c.branch}) is behind the workflow or zforge files of ${p.defaultBranch}`;
      if (c.deployed) return { group: 'Changes', mark: 'warning', what: `${what}, and is already deployed`, fix: 'merge it, do not update it: a change deploys once' };
      return { group: 'Changes', mark: 'warning', what, fix: zforge('update --open-changes') };
    }),
    // No update repairs these.
    ...shown.filter((c) => c.edited && !c.deployed).map((c): CheckLine => ({
      group: 'Changes', mark: 'warning', what: `#${c.number} (${c.branch}) changed the workflow or zforge files itself, which stops zforge`,
      fix: `revert its own changes to .github/workflows and .zforge on ${c.branch}, then comment /zforge on its pull request`,
    })),
  ];
}

const clean = (l: CheckLine): CheckLine => ({ ...l, what: plain(l.what), ...(l.fix === undefined ? {} : { fix: plain(l.fix) }) });

/** The open pull request of `zforge setup`; undefined when there is none or it cannot be read. */
async function setupPull(p: Project, run: Runner): Promise<{ number: number; url: string } | undefined> {
  const r = await run('gh', ['api', `repos/${p.repo}/pulls?state=open&head=${p.repo.split('/')[0]}:${SETUP_BRANCH}`]);
  try {
    const [pull] = JSON.parse(r.stdout) as { number?: unknown; html_url?: unknown }[];
    return r.exitCode === 0 && typeof pull?.number === 'number' && typeof pull.html_url === 'string' ? { number: pull.number, url: pull.html_url } : undefined;
  } catch {
    return undefined;
  }
}

/** `repoGiven`: check was given --repo, so the zforge commands it names need it too. */
export async function inspect(p: Project, run: Runner, now: Date, own: string | null = ownCliHash(), repoGiven = false): Promise<{ lines: CheckLine[]; projectVersion: string | null }> {
  const zforge: Command = (rest) => `zforge ${rest}${repoGiven ? ` --repo ${p.repo}` : ''}`;
  const watch = watched(run);
  const gh = new GhCliClient(watch.run, p.repo);
  const i = await installed(p, watch.run).catch(() => undefined);
  if (i === 'none') {
    const open = await setupPull(p, watch.run);
    const line = (what: string, fix: string): CheckLine => ({ group: 'Files', mark: 'missing', what, fix, stopsRuns: true });
    return {
      lines: [open === undefined
        ? line('zforge is not installed', zforge('setup'))
        : line(`zforge is not installed: pull request #${open.number} sets it up and is not merged`, `read zforge.yaml in ${plain(open.url)} and merge it, then run ${zforge('setup')}`)],
      projectVersion: null,
    };
  }
  const files = watch.take();
  const m = i?.manifest;
  const settings = i === undefined
    ? { cfg: undefined, lines: [{ group: 'Settings', mark: 'unknown', what: 'zforge.yaml: not checked, the files could not be read', ...(files === 'admin' ? { admin: true as const } : {}) } as const] }
    : settingsOf(p, i.yaml, m === undefined || m.zforgeVersion !== ZFORGE_VERSION || m.cliSha256 !== own, now,
      (name, value, byHand) => (settable(name, m, own) ? zforge(`settings set ${shellArg(name)} ${value}`) : byHand), zforge);
  // Only an admin changes GitHub with setup, which also refuses a project without its workflow.
  const repository = await gh.repository();
  const setup = i?.files.get(WORKFLOW) === undefined ? undefined : zforge('setup');
  const lines: CheckLine[] = [
    ...(i === undefined ? [unread('Files', files === 'admin' ? `the files of ${p.defaultBranch} could not be read` : `the files of ${p.defaultBranch}`, files)] : fileLines(p, i, settings.cfg, own, zforge)),
    ...settings.lines,
    ...(i !== undefined && settings.cfg !== undefined ? numberLines(p, settings.cfg, i.read) : []),
    ...(i !== undefined ? await notesLines(p, i.read) : []),
    ...await needLines(p, settings.cfg, gh, watch.take, repository, setup),
    ...await alertsLines(p, settings.cfg, gh, watch.take, now, zforge),
    ...await appLines(settings.cfg, watch.run, watch.take),
    ...await branchLines(p, watch.run, gh, watch.take, files, i?.read, zforge, repository?.admin === true ? setup : undefined),
    ...(i !== undefined && settings.cfg?.mergeLine.enabled === true ? await pushLines(p, i.read) : []),
    ...await changeLines(p, gh, watch.take, zforge),
  ];
  lines.sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group));
  return { lines: lines.map(clean), projectVersion: m?.zforgeVersion ?? null };
}

export function render(lines: CheckLine[], repo: string): string {
  const out = [`Checked ${plain(repo)} on GitHub, its default branch.`, ''];
  let group = '';
  for (const l of lines) {
    out.push(`${(l.group === group ? '' : l.group).padEnd(10)}${l.mark.padEnd(9)}${l.what}`);
    group = l.group;
    if (l.mark !== 'ok' && l.fix !== undefined) out.push(`${' '.repeat(19)}fix: ${l.fix}`);
  }
  const count = (mark: Mark): number => lines.filter((l) => l.mark === mark).length;
  out.push('', `${count('ok')} ok, ${count('missing')} missing, ${count('warning')} warning${count('warning') === 1 ? '' : 's'}, ${count('unknown')} unknown.`);
  if (lines.some((l) => l.admin === true)) out.push('Some things could not be read with your login: ask an admin to run zforge check.');
  return `${out.join('\n')}\n`;
}

export function exitCode(lines: CheckLine[]): 0 | 1 {
  return lines.some((l) => l.mark === 'missing' && l.stopsRuns === true) ? 1 : 0;
}

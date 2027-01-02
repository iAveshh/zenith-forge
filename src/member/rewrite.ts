// What `settings set` and `update` share: find the installed zforge, check a zforge.yaml, write the zforge files into
// a clone with the installer, refuse what was edited by hand, and put text into a pull request.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { ALERTS_WORKFLOW } from '../ci/alerts-workflow.js';
import { PRELUDE_PATH } from '../ci/script.js';
import type { FullRunner } from '../cli/runner.js';
import { shownProblem } from '../cli/settings.js';
import { validateConfigProblems } from '../cli/stage.js';
import { ConfigError, parseConfig } from '../config/load.js';
import type { ZforgeConfig } from '../config/schema.js';
import { GhCliClient, type OpenPull } from '../github/client.js';
import type { Suggestion } from '../install/github-files.js';
import { installZforge, type InstallResult } from '../install/install.js';
import { parse as parseYaml } from 'yaml';
import { code, fenceFor } from '../github/safe-text.js';
import { CLI_PATH, MANIFEST, manifestOf, ownCli, WORKFLOW } from './check.js';
import { api, ProjectError, trustedFile, WrongUse, type Project } from './project.js';
import { git, present, signIn, type Clone } from './propose.js';

/** An edited one of these would leave the workflow and the tool not matching, which stops every run. */
export const GUARDED = [WORKFLOW, ALERTS_WORKFLOW, PRELUDE_PATH, CLI_PATH];
/** Where zforge's own files are: what `--replace` may name. */
const ZFORGE_FILES = /^\.(claude|agents|github|zforge)\//;
const MAX_DIFF = 60;
/** Lines that would be lost, when what zforge wrote is not known: these are all shown, up to this many. */
const MAX_LOST = 500;

/** Versions of one file that are read from the history, at most. */
const MAX_VERSIONS = 200;

/** zforge.yaml and the manifest of the default branch. A damaged install is never answered with "install it". */
export async function installedZforge(p: Project, run: FullRunner): Promise<{ yaml: string; manifest: NonNullable<ReturnType<typeof manifestOf>> }> {
  const read = async (path: string): Promise<string | undefined> => (await trustedFile(p, path, run))?.toString('utf8');
  const yaml = await read('zforge.yaml');
  const text = await read(MANIFEST);
  const manifest = manifestOf(text);
  if (yaml !== undefined && manifest !== undefined) return { yaml, manifest };
  const root = await api(`repos/${p.repo}/git/trees/${p.sha}`, p.repo, run) as { tree?: { path?: unknown }[] } | undefined;
  if (text === undefined && root?.tree?.some((e) => e.path === '.zforge') !== true && await read(WORKFLOW) === undefined) {
    throw new ProjectError(`zforge is not installed here: ${p.repo} has no zforge on ${p.defaultBranch}; run \`zforge setup\``);
  }
  const lost = manifest === undefined ? MANIFEST : 'zforge.yaml';
  const link = lost === 'zforge.yaml' ? ' (a link is not followed)' : '';
  throw new ProjectError(`${lost} on ${p.defaultBranch} of ${p.repo} is damaged or missing${link}, so nothing was changed. Restore it from git: in a clone, find the last good commit with \`git log --oneline -- ${lost}\`, run \`git checkout <commit> -- ${lost}\`, and merge that into ${p.defaultBranch}. Do not install zforge again`);
}

export function checkReplace(replace: string[]): void {
  for (const file of replace) {
    if (!GUARDED.includes(file) && (!ZFORGE_FILES.test(file) || file.split('/').includes('..'))) throw new WrongUse(`--replace takes one of ${GUARDED.join(', ')}, or another zforge file that a warning names`);
  }
}

export function yamlOf(text: string): unknown {
  try {
    return parseYaml(text) as unknown;
  } catch {
    // The parser quotes the file's text, which may hold a secret.
    throw new ProjectError('zforge.yaml is not valid YAML: correct it by hand');
  }
}

/** The config, when the schema takes it, and what validate-config says against it. */
export function judge(text: string, now: Date): { cfg?: ZforgeConfig; problems: string[] } {
  try {
    const cfg = parseConfig(text, 'zforge.yaml');
    return { cfg, problems: validateConfigProblems(cfg, now) };
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return { problems: e.message.split('\n').slice(1).map((l) => l.replace(/^\s*-\s*/, '')) };
  }
}

/** The lines of a diff, with no password and no control character. */
export const shownLines = (diff: string): string[] => diff.replace(/\n$/, '').split('\n').map((l) => shownProblem(l));

/** git's diff of what is not committed, of the files given. */
export async function diffOf(c: Clone, files: string[], run: FullRunner): Promise<string> {
  // A file that is new is in the diff only when git knows of it.
  await git(run, c.dir, ['add', '-f', '-N', '--', ...present(c, files)]);
  // Against the commit: a deleted file may be in the index already.
  return (await git(run, c.dir, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', 'HEAD', '--', ...files])).stdout;
}

/** The installer's warnings speak of its own `--force`, which these commands do not have. */
const forThisCommand = (warning: string): string =>
  warning.replace(/^([^:]+)(: .*)re-run with --force to overwrite$/s, '$1$2run this again with --replace $1 to overwrite it');

export interface RenderDeps {
  run: FullRunner;
  /** For tests only: the zforge.mjs and the registry an install takes. */
  cli?: string;
  registry?: string;
}

export interface Rendered {
  /** The files that changed, the deleted ones too. */
  files: string[];
  /** The files that were deleted. */
  removed: string[];
  /** The files that were left alone because they were edited by hand. */
  skipped: string[];
  /** The client's own files at a path where zforge has a file now; left alone too. */
  own: string[];
  /** Files of the last install that this zforge no longer writes. They stay. */
  dropped: string[];
  /** Every warning of the installer. */
  all: string[];
  /** What a rewrite takes away from the workflow, and the files that were left alone. */
  warnings: string[];
  /** Settings the project's files suggest and its zforge.yaml does not have. */
  suggestions: Suggestion[];
}

export interface RenderOptions {
  /** What the message calls this. */
  verb: 'change' | 'update';
  /** Said when this zforge is too old to install. */
  tooOld: string;
  owner?: string;
  /** Run before the diff of a hand-edited file is made. */
  beforeDiff?: () => void;
}

/**
 * The id of the version of `path` that zforge wrote: the one in the default branch's history with this sha256.
 * The clone has one commit, so the commits are fetched first, and then only this file's versions.
 * null when the history could not be read.
 */
async function writtenBlob(c: Clone, path: string, hash: string | undefined, run: FullRunner): Promise<string | null | undefined> {
  if (hash === undefined) return undefined;
  const fetch = (args: string[]): ReturnType<FullRunner> => git(run, c.dir, [...signIn(), 'fetch', '-q', '--no-tags', '--no-write-fetch-head', '--filter=blob:none', ...args]);
  if ((await fetch(['--depth=2147483647', 'origin', c.sha])).exitCode !== 0) return null;
  const log = await git(run, c.dir, ['log', '-m', '--raw', '--no-abbrev', '--no-renames', '--format=', c.sha, '--', path]);
  const ids = [...new Set(log.stdout.split('\n').map((l) => l.split(' ')[3] ?? '').filter((id) => /[1-9a-f]/.test(id)))].slice(0, MAX_VERSIONS);
  if (log.exitCode !== 0 || (ids.length > 0 && (await fetch(['origin', ...ids])).exitCode !== 0)) return null;
  for (const id of ids) {
    const blob = await git(run, c.dir, ['cat-file', 'blob', id]);
    if (blob.exitCode === 0 && createHash('sha256').update(blob.stdout).digest('hex') === hash) return id;
  }
  return undefined;
}

/** What the member would lose of one edited file, on the terminal. The clone holds the new version's file. */
async function showEdits(c: Clone, file: string, hash: string | undefined, run: FullRunner): Promise<void> {
  const wrote = await writtenBlob(c, file, hash, run);
  const diff = !wrote
    ? await diffOf(c, [file], run)
    : (await git(run, c.dir, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', wrote, `${c.sha}:${file}`])).stdout;
  let lines = shownLines(diff);
  lines = lines.slice(Math.max(0, lines.findIndex((l) => l.startsWith('@@'))));
  let max = MAX_DIFF;
  if (!wrote) {
    // Against the new version, its own changes are in the difference too: what would be lost comes first, and whole.
    const lost = lines.filter((l) => l.startsWith('-'));
    lines = [...lost, ...lines.filter((l) => l.startsWith('+'))];
    max = Math.min(Math.max(lost.length, MAX_DIFF), MAX_LOST);
  }
  const head = !wrote
    ? `${file}: the file as zforge wrote it ${wrote === null ? 'could not be read from' : 'is not in'} the history, so every "-" line would be lost, and some may be old lines of the zforge:`
    : `${file}: your edits since zforge wrote it ("+" is yours):`;
  const cutOff = lines.length > max ? [`(${lines.length - max} more lines)`] : [];
  process.stderr.write(`${[head, ...lines.slice(0, max).map((l) => l.slice(0, 200)), ...cutOff].join('\n')}\n`);
}

/** Writes the workflow and the other zforge files of this program into the clone. */
export async function render(c: Clone, replaced: string[], d: RenderDeps, now: Date, o: RenderOptions): Promise<Rendered> {
  const install = (replace: string[]): InstallResult => {
    const cli = d.cli ?? ownCli();
    try {
      return installZforge({ target: c.dir, replace, now, ...(o.owner === undefined ? {} : { owner: o.owner }), ...(cli === undefined ? {} : { cliPath: cli }), ...(d.registry === undefined ? {} : { registryPath: d.registry }) });
    } catch (e) {
      const why = (e as Error).message.split('\n').map((l) => l.trim()).join(' ');
      // A release older than 180 days refuses to install.
      throw new ProjectError(why.startsWith('third-party registry check failed') ? `${o.tooOld} (${why})` : why);
    }
  };
  const manifestNow = async (ref: string): Promise<ReturnType<typeof manifestOf>> => manifestOf((await git(d.run, c.dir, ['show', `${ref}:${MANIFEST}`])).stdout);
  // Read before the install writes the new one.
  const last = await manifestNow(c.sha);
  const first = install(replaced);
  const here = new Set([...first.written, ...first.removed, ...first.unchanged, ...first.skipped]);
  // A file that an update no longer writes is left as it is, and so is its --replace.
  const gone = o.verb === 'update' ? replaced.filter((f) => !here.has(f) && last?.files[f] !== undefined) : [];
  const named = replaced.filter((f) => !gone.includes(f));
  const unknown = named.find((f) => !here.has(f));
  if (unknown !== undefined) throw new WrongUse(`--replace ${shownProblem(unknown)}: zforge writes no such file here, so nothing was changed`);
  const managed = manifestOf(readFileSync(join(c.dir, MANIFEST), 'utf8'))?.files ?? {};
  const always = named.find((f) => f !== CLI_PATH && !(f in managed) && !first.skipped.includes(f) && !first.removed.includes(f));
  if (always !== undefined) throw new WrongUse(`--replace ${shownProblem(always)}: zforge always writes or merges this file, so --replace does nothing for it; leave it out`);
  const edited = first.skipped.filter((f) => GUARDED.includes(f));
  if (edited.length > 0) {
    o.beforeDiff?.();
    install([...replaced, ...edited]);
    process.stderr.write('Reading the history of the default branch, to show your edits (a long history takes a while)...\n');
    for (const f of edited) await showEdits(c, f, f === CLI_PATH ? last?.cliSha256 : last?.files[f], d.run);
    const all = [...new Set([...replaced, ...edited])];
    throw new ProjectError(`${edited.join(', ')}: edited by hand, so this ${o.verb} would leave the workflow and the tool not matching, and nothing was changed. Your edits are above. To overwrite, run again with ${all.map((f) => `--replace ${f}`).join(' ')}`);
  }
  // Where a file of the clone really is: a link of the client can lead to what the install wrote.
  const real = (f: string): string => (existsSync(join(c.dir, f)) ? realpathSync(join(c.dir, f)) : f);
  const written = new Set([...here].map(real));
  const recorded = new Set(Object.keys(last?.files ?? {}).map(real));
  // Not in the last manifest: zforge never wrote it.
  const own = first.skipped.filter((f) => last !== undefined && !recorded.has(real(f)));
  const skipped = first.skipped.filter((f) => !own.includes(f));
  const dropped = Object.keys(last?.files ?? {}).filter((f) => existsSync(join(c.dir, f)) && !written.has(real(f)));
  const warnings = first.warnings.filter((w) => w.startsWith(`${WORKFLOW}: `) || w.startsWith(`${ALERTS_WORKFLOW}: `) || skipped.some((f) => w.startsWith(`${f}: `)));
  return { files: [...first.written, ...first.removed], removed: first.removed, skipped, own, dropped, suggestions: first.suggestions, all: [...first.warnings, ...gone.map((f) => `${f}: zforge no longer writes this file, so --replace does nothing for it`)], warnings: [...warnings.map(forThisCommand), ...own.map((f) => `${f}: your own file; zforge has one of this name, so it was left alone`)] };
}

// ---------- text of a pull request ----------

export { code };

/** The lines of a code block that `s` cannot leave. */
export function fenced(s: string, language = ''): string[] {
  const fence = fenceFor(s, 3);
  return [`${fence}${language}`, s, fence];
}

/** The lines of the section that lists the installer's suggestions. */
export const suggestionLines = (suggestions: Suggestion[]): string[] =>
  suggestions.flatMap((s) => {
    // `why` is safe as it is: its names were cleaned before they were put in code.
    // Line by line: shownProblem would join the YAML into one.
    const yaml = s.yaml?.replace(/\n$/, '').split('\n').map((l) => shownProblem(l)).join('\n');
    return [`- ${code(s.setting)}: ${s.why}`, ...(yaml === undefined ? [] : fenced(yaml, 'yaml').join('\n').split('\n').map((l) => `  ${l}`))];
  });

export const say = (line: string): boolean => process.stdout.write(`${line}\n`);

/** The open pull requests of this repository's branches (never of a fork); undefined when GitHub does not say. */
export async function openPulls(p: Project, run: FullRunner): Promise<OpenPull[] | undefined> {
  return new GhCliClient(run, p.repo).openPullRequests().then((all) => all.filter((x) => x.here), () => undefined);
}

/** How many zforge changes are being built; undefined when GitHub does not say. */
export async function openChanges(p: Project, run: FullRunner): Promise<number | undefined> {
  return (await openPulls(p, run))?.filter((x) => x.branch.startsWith('zforge/')).length;
}

// `zforge update`: move a project to another zforge version with one pull request. The release of that version does
// it (it alone can write its files); this program gets it when it is not that version itself. Everything is read at the
// default branch and checked before anything is pushed; the member's checkout is not touched.
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { isMap, isScalar, parseDocument } from 'yaml';
import type { FullRunner } from '../cli/runner.js';
import { cut, plain, shellArg, shownProblem } from '../cli/settings.js';
import type { ThirdPartyEntry } from '../config/schema.js';
import { compareVersions } from '../harness/index.js';
import { shippedEntries } from '../install/install.js';
import { EditError, setSetting } from '../settings/edit.js';
import { ZFORGE_VERSION } from '../version.js';
import { askTerminal } from './ask.js';
import { OLDEST, WORKFLOW } from './check.js';
import { checkExpected, checkPreviewOptions, previewDigest, previewLine, treeOf } from './preview.js';
import { findProject, ProjectError, validRepo, WrongUse, type Project } from './project.js';
import { cloneDefault, needWorkflowScope, openPull, propose, type Clone } from './propose.js';
import { ZFORGE_REPO, newestRelease, NoRelease, releasesBetween, runRelease, VERSION, type Release } from './release.js';
import { checkReplace, code, fenced, installedZforge, judge, openPulls, render, say, suggestionLines, yamlOf, type Rendered } from './rewrite.js';

export const UPDATE_USAGE = 'usage: zforge update [--version <v>] [--yes] [--replace <file>] [--owner <@owner>] [--allow-older] [--dry-run] [--repo <owner>/<name>] | --open-changes [--yes] [--repo <owner>/<name>]';

export interface UpdateDeps {
  /** For tests only: where the clone comes from, the zforge.mjs and the registry an install takes. */
  host?: string;
  cli?: string;
  registry?: string;
  /** Asks a yes/no question; undefined when there is no terminal to ask on. */
  ask?: (question: string) => Promise<boolean | undefined>;
}

/** The release notes are cut here, so GitHub takes the text of the pull request (and Windows the command line). */
const MAX_NOTES = 8000;

const warn = (line: string): boolean => process.stderr.write(`warning: ${line}\n`);

/**
 * The release notes (each release's section of CHANGELOG.md) as two texts: what is new, and what needs your attention,
 * each under its version. The notes are GitHub's text: control characters are removed.
 */
export function whatIsNew(releases: { version: string; notes: string }[]): { news: string; attention: string } {
  const parts = releases.map((r) => {
    const lines = r.notes.split(/\r?\n/).map(plain);
    const at = lines.findIndex((l) => /^#+\s*needs your attention\s*$/i.test(l));
    const under = (some: string[]): string => {
      const text = some.join('\n').trim();
      return text === '' ? '' : `${r.version}:\n${text}`;
    };
    return { news: under(at < 0 ? lines : lines.slice(0, at)), attention: under(at < 0 ? [] : lines.slice(at + 1)) };
  });
  const joined = (key: 'news' | 'attention'): string => parts.map((p) => p[key]).filter((t) => t !== '').join('\n\n');
  return { news: joined('news'), attention: joined('attention') };
}

interface Notes { news: string; attention: string; unread?: string }

/** What is new between the two versions; `unread` says why it could not be read. */
async function notesBetween(from: string, to: string, run: FullRunner): Promise<Notes> {
  if (compareVersions(to, from) <= 0) return { news: '', attention: '' };
  let found: Release[];
  try {
    found = await releasesBetween(from, to, run);
  } catch (e) {
    if (!(e instanceof ProjectError)) throw e;
    return { news: '', attention: '', unread: e.message };
  }
  return found.length === 0 ? { news: '', attention: '', unread: `there is no release between ${from} and ${to}` } : whatIsNew(found);
}

/** The first lines on the terminal: the two versions and the change list. */
function announce(repo: string, from: string, to: string, notes: Notes): void {
  say(`${repo}: zforge ${from} -> ${to}${compareVersions(to, from) < 0 ? ' (an older version)' : ''}`);
  const indented = (text: string): string => text.split('\n').map((l) => (l === '' ? '' : `  ${l}`)).join('\n');
  if (notes.news !== '') say(`\nWhat is new:\n${indented(notes.news)}`);
  if (notes.attention !== '') say(`\nNeeds your attention:\n${indented(notes.attention)}`);
  if (notes.unread !== undefined) say(`\nWhat is new could not be read (${notes.unread}): see CHANGELOG.md of zforge.`);
  say('');
}

/** Without any release, yours is used when it is newer than the project's `from`. */
async function newest(from: string, run: FullRunner): Promise<string> {
  try {
    return (await newestRelease(run)).version;
  } catch (e) {
    if (!(e instanceof NoRelease)) throw e;
    if (compareVersions(ZFORGE_VERSION, from) > 0) {
      say(`${ZFORGE_REPO} has no release yet: yours (${ZFORGE_VERSION}) is newer than the project's, so it is used.`);
      return ZFORGE_VERSION;
    }
    const todo = from === ZFORGE_VERSION
      ? `to write the files of yours again, add \`--version ${ZFORGE_VERSION}\` to this command`
      : 'update your checkout of zforge, run `npm run bundle` there, then run `node <zforge folder>/dist/zforge-member.mjs update` here';
    throw new ProjectError(`${e.message}, and yours (${ZFORGE_VERSION}) is not newer than the project's (${from}): ${todo}`);
  }
}

async function targetVersion(given: string | undefined, from: string, run: FullRunner): Promise<string> {
  const target = given ?? await newest(from, run);
  if (compareVersions(target, OLDEST) >= 0) return target;
  if (given !== undefined) throw new ProjectError(`there is no zforge ${target}: the oldest you can update to is ${OLDEST}`);
  throw new ProjectError(`the newest release is ${target}, and the oldest you can update to is ${OLDEST}: to use yours, run \`zforge update --version ${ZFORGE_VERSION}\``);
}

const openAlready = (pull: { number: number; url: string }, version: string): void => {
  say(`Pull request #${pull.number} is already open for zforge ${version}: ${pull.url}`);
  say('Merge it, or close it and delete its branch to start again.');
};

/** The installer names its own options: these say them as a member can use them. */
function forUpdate(warning: string): string {
  return warning
    .replace(/no --owner given:/, 'no owner is known (--owner <@you> gives one):')
    .replace(/re-run the install with --owner/g, 'run zforge update with --owner')
    .replace(/re-run the install/g, 'run zforge update again')
    .replace('supply --pins', 'run zforge install --target . --pins')
    .replace(/(?<!target \. )--pins/, 'in a clone: zforge install --target . --pins');
}

/** The clone's zforge.yaml, which must be a file of its own: a link is never read or written. */
function configFile(c: Clone): { file: string; text: string } {
  const file = join(c.dir, 'zforge.yaml');
  if (!lstatSync(file).isFile()) throw new ProjectError('zforge.yaml is a link, which is not followed');
  return { file, text: readFileSync(file, 'utf8') };
}

const ENTRY_KEYS = ['license', 'name', 'reviewedAt', 'source', 'version'].join();
/** Without the version in it: a release's address names its version. */
const address = (e: ThirdPartyEntry): string => e.source.replaceAll(e.version, '{version}');

/** A comment on the date of entry `i`, or directly above it: a sign that a person set it. True also when in doubt. */
function dateNoted(text: string, i: number): boolean {
  const entry = parseDocument(text).getIn(['thirdParty', i], true);
  const pair = isMap(entry) ? entry.items.find((p) => isScalar(p.key) && p.key.value === 'reviewedAt') : undefined;
  if (pair === undefined || !isScalar(pair.key) || !isScalar(pair.value)) return true;
  const line = (at: number): number => text.slice(0, at).split('\n').length - 1;
  const lines = text.split('\n');
  const from = line(pair.key.range![0]);
  return lines[from - 1]?.trim().startsWith('#') === true || lines.slice(from, line(pair.value.range![1]) + 1).some((l) => l.includes('#'));
}

/**
 * Gives this release's version and review date to the entries that are still as the last install recorded them (`wrote`,
 * the manifest's `thirdParty`), with no comment at the date: a date goes old after 180 days. The shipped entry must have
 * the same source and licence. A date is never moved back. Returns the entries that changed, as `name@version`.
 */
function refreshDependencies(c: Clone, shipped: ThirdPartyEntry[], wrote: unknown): string[] {
  const { file, text } = configFile(c);
  const list = (yamlOf(text) as { thirdParty?: unknown } | null)?.thirdParty;
  let out = text;
  const refreshed: string[] = [];
  for (const [i, e] of (Array.isArray(list) ? (list as ThirdPartyEntry[]) : []).entries()) {
    if (!Array.isArray(wrote) || !wrote.some((w) => isDeepStrictEqual(e, w))) continue;
    if (typeof e !== 'object' || e === null || Object.keys(e).sort().join() !== ENTRY_KEYS || !Object.values(e).every((v) => typeof v === 'string')) continue;
    const now = shipped.find((s) => s.name === e.name && address(s) === address(e) && s.license === e.license);
    if (now === undefined || now.reviewedAt < e.reviewedAt || dateNoted(text, i)) continue;
    const keys = (['version', 'source', 'reviewedAt'] as const).filter((k) => now[k] !== e[k]);
    try {
      out = keys.reduce((t, k) => setSetting(t, `thirdParty[${i}].${k}`, now[k]), out);
    } catch (error) {
      // Written so that only a person can change it: the check of the file then names it.
      if (error instanceof EditError) continue;
      throw error;
    }
    if (keys.length > 0) refreshed.push(`${now.name}@${now.version}`);
  }
  if (out !== text) writeFileSync(file, out);
  return refreshed;
}

/** Why the new zforge.yaml cannot be used: the version in the clone judges its own project. */
function checkConfig(p: Project, c: Clone, now: Date): void {
  const { text } = configFile(c);
  yamlOf(text);
  const { cfg, problems } = judge(text, now);
  const named = cfg?.codeHost.defaultBranch;
  if (named !== undefined && named !== p.defaultBranch) problems.push(`codeHost.defaultBranch is ${named}, but the default branch on GitHub is ${p.defaultBranch}`);
  if (problems.length === 0) return;
  const unknown = problems.some((x) => x.includes('Unrecognized key')) ? ' (remove the line of a setting that this version does not know)' : '';
  const stale = problems.some((x) => x.startsWith('thirdParty: ') && x.includes('older than'))
    ? ' (`zforge update` refreshes an entry only when it is still as the last install recorded it, with no comment at its date: review these again and set their reviewedAt)' : '';
  throw new ProjectError(`zforge.yaml on ${p.defaultBranch} is not ready for zforge ${ZFORGE_VERSION}, so nothing was changed: ${problems.map(shownProblem).join('; ')}. Correct it on ${p.defaultBranch}${unknown}${stale}, then run \`zforge update\` again`);
}

const DELETE_BRANCH = (repo: string, branch: string): string => `gh api -X DELETE repos/${repo}/git/refs/heads/${branch}`;

interface Text { from: string; notes: Notes; written: string[]; rendered: Rendered; refreshed: string[]; warnings: string[]; open: number | undefined }

const openText = (open: number | undefined): string => (open === undefined ? 'If zforge changes are open' : `${open} zforge change${open === 1 ? ' is' : 's are'} open`);

function pullText(t: Text): string {
  const older = compareVersions(ZFORGE_VERSION, t.from) < 0;
  const lines: string[] = [];
  if (older) lines.push('**This goes back to an older version of zforge.**', '');
  if (t.notes.attention !== '') lines.push('**Read "Needs your attention" below before you merge.**', '');
  const what = t.from === ZFORGE_VERSION ? `This writes the files of zforge \`${ZFORGE_VERSION}\` again.` : `This moves the project from zforge \`${t.from}\` to zforge \`${ZFORGE_VERSION}\`.`;
  lines.push(`${what} \`zforge update\` wrote it. Nothing changes until you merge it.`);
  const section = (title: string, ...body: string[]): void => void lines.push('', `## ${title}`, '', ...body);
  const block = (text: string): string[] => fenced(text.length > MAX_NOTES ? `${cut(text, MAX_NOTES)}\nThe rest is in CHANGELOG.md of zforge.` : text, 'text');
  if (t.notes.attention !== '') section('Needs your attention', ...block(t.notes.attention));
  if (t.notes.news !== '') section('What is new', ...block(t.notes.news));
  if (t.notes.unread !== undefined) section('What is new', 'The change list could not be read: read `CHANGELOG.md` of zforge before you merge.');
  section('Files in this pull request', ...t.written.map((f) => `- ${code(f)}${t.rendered.removed.includes(f) ? ' (deleted)' : ''}`));
  const { skipped, own, dropped } = t.rendered;
  const listed = (files: string[]): string[] => files.map((f) => `- ${code(f)}`);
  if (t.refreshed.length > 0) lines.push('', `\`zforge.yaml\` had these dependency entries as the last install recorded them, with no comment at the date. They now have this release's version and review date: ${t.refreshed.map(code).join(', ')}.`);
  if (skipped.length > 0) {
    section('Left as they are', 'These were edited by hand, so this pull request does not change them:', '', ...listed(skipped), '',
      'To take the new text of one instead: close this pull request, delete its branch and run `zforge update --replace <file>`.');
  }
  if (own.length > 0) section('Your own files', 'zforge now has files of these names. Yours are left alone:', '', ...listed(own));
  if (dropped.length > 0) section('Files zforge no longer writes', 'They are still in your project. Delete them if you do not need them:', '', ...listed(dropped));
  if (t.warnings.length > 0) section('Warnings', ...block(t.warnings.join('\n')));
  const { suggestions } = t.rendered;
  if (suggestions.length > 0) section('Settings your project suggests', ...suggestionLines(suggestions));
  const after = t.open === 0 ? [] : [`- Run \`zforge update --open-changes\`: ${openText(t.open)}${t.open === undefined ? '' : ', and each needs the new files on its branch'}.`];
  section('After the merge', ...after, '- Run `zforge check`: it lists anything that is still missing.');
  return lines.join('\n');
}

/** How many zforge runs are not over, in words; undefined when there are none. */
export async function zforgeRuns(p: Project, run: FullRunner): Promise<string | undefined> {
  const count = async (status: string): Promise<number> => {
    const r = await run('gh', ['api', `repos/${p.repo}/actions/runs?status=${status}&per_page=100`]);
    try {
      const { workflow_runs } = JSON.parse(r.stdout) as { workflow_runs: { path?: unknown }[] };
      return r.exitCode === 0 ? workflow_runs.filter((x) => String(x.path).split('@')[0] === WORKFLOW).length : 0;
    } catch {
      return 0;
    }
  };
  const going = await count('in_progress') + await count('queued');
  const waiting = await count('waiting');
  const parts = [
    ...(going === 0 ? [] : [`${going} zforge run${going === 1 ? ' is' : 's are'} going`]),
    ...(waiting === 0 ? [] : [`${waiting} ${going === 0 ? `zforge run${waiting === 1 ? '' : 's'} ` : ''}${waiting === 1 ? 'waits' : 'wait'} for an approval`]),
  ];
  return parts.length > 0 ? parts.join(' and ') : undefined;
}

interface Options { replace: string[]; wrote?: unknown; owner?: string; dryRun: boolean; preview: boolean; expect?: string; handedOver: boolean; announced?: boolean }

/** Writes this version's files into a clone of the default branch and opens the pull request; 'moved' when that branch moved. */
async function write(p: Project, from: string, o: Options, run: FullRunner, deps: UpdateDeps, now: Date): Promise<number | 'moved'> {
  const branch = `zforge-update/${ZFORGE_VERSION}`;
  const notes = await notesBetween(from, ZFORGE_VERSION, run);
  // Said before the files are written, so a refusal comes under it. A project of this version may have nothing to write.
  if (!o.handedOver && !o.announced && from !== ZFORGE_VERSION) announce(p.repo, from, ZFORGE_VERSION, notes);
  o.announced = true;
  const c = await cloneDefault(p, run, deps.host);
  try {
    if (c.sha !== p.sha) return 'moved';
    const refreshed = refreshDependencies(c, shippedEntries(deps.registry), o.wrote);
    checkConfig(p, c, now);
    const r: Rendered = await render(c, o.replace, { run, ...(deps.cli === undefined ? {} : { cli: deps.cli }), ...(deps.registry === undefined ? {} : { registry: deps.registry }) }, now, {
      verb: 'update',
      tooOld: `zforge ${ZFORGE_VERSION} is too old to write the files, a newer release is needed`,
      ...(o.owner === undefined ? {} : { owner: o.owner }),
    });
    const written = [...(refreshed.length > 0 ? ['zforge.yaml'] : []), ...r.files];
    if (written.length === 0) {
      say(`${p.repo} already has zforge ${ZFORGE_VERSION}: there is nothing to update`);
      return 0;
    }
    if (!o.handedOver && from === ZFORGE_VERSION) say(`${p.repo} has zforge ${ZFORGE_VERSION}, but its files are not the ones yours writes: they are written again.\n`);
    // A file that was left alone has a warning of its own, which names the installer's --force: the list says it.
    const warnings = r.all.filter((w) => ![...r.skipped, ...r.own].some((f) => w.startsWith(`${f}: local edits`))).map(forUpdate);
    for (const w of warnings) warn(shownProblem(w));
    if (r.skipped.length > 0) {
      say('Left as they are, because they were edited by hand:');
      for (const f of r.skipped) say(`  ${plain(f)}`);
      say(`The pull request does not have the new text of these. To take it: close the pull request, delete its branch (\`${DELETE_BRANCH(p.repo, branch)}\`), then run \`zforge update --replace <file>\`.\n`);
    }
    if (r.own.length > 0) {
      say('Your own files, left alone; zforge has files of these names:');
      for (const f of r.own) say(`  ${plain(f)}`);
      say('');
    }
    const pulls = await openPulls(p, run);
    const open = pulls?.filter((x) => x.branch.startsWith('zforge/')).length;
    for (const other of pulls?.filter((x) => x.branch.startsWith('zforge-update/') && x.branch !== branch) ?? []) {
      const note = `pull request #${other.number} (${plain(other.branch)}) is also an open update of the same files: merge only one, and close the other`;
      warn(note);
      warnings.push(note);
    }
    const body = pullText({ from, notes, written, rendered: r, refreshed, warnings: warnings.map(shownProblem), open });
    const runs = await zforgeRuns(p, run);
    if (runs !== undefined) warn(`${runs}: let them finish, and approve or cancel what waits, before you merge the update`);
    const title = `zforge: update to ${ZFORGE_VERSION}`;
    const digestOf = async (): Promise<string> => previewDigest({ repo: p.repo, sha: c.sha, branch, title, tree: await treeOf(c, written, run) });
    if (o.dryRun) {
      say(body);
      say('\n--dry-run: nothing was pushed, and no pull request was opened');
      if (o.preview) {
        say(previewLine({
          digest: await digestOf(),
          repo: shownProblem(p.repo),
          title,
          changes: [{ name: 'zforge', old: shownProblem(from), new: ZFORGE_VERSION }],
          lowers: [],
          reach: [],
        }));
      }
      return 0;
    }
    if (o.expect !== undefined) checkExpected(o.expect, await digestOf());
    if ((await run('gh', ['api', `repos/${p.repo}/branches/${encodeURIComponent(branch)}`])).exitCode === 0) {
      throw new ProjectError(`the branch ${branch} is already on GitHub, with no open pull request, so nothing was pushed. It is left from an earlier try: delete it with \`${DELETE_BRANCH(p.repo, branch)}\`, then run this again`);
    }
    const note = `\`zforge update\` wrote this. Before you merge, read "Needs your attention" for ${ZFORGE_VERSION} in CHANGELOG.md of zforge.`;
    const url = await propose(p, c, { branch, title, note, body, files: written }, run);
    const number = /\/(\d+)$/.exec(url)?.[1];
    say(`Opened pull request${number === undefined ? '' : ` #${number}`}: ${url}`);
    say(`Nothing changes until you merge it into ${shellArg(plain(p.defaultBranch))}. Read it first.`);
    if (open !== 0) say(`Then run \`zforge update --open-changes\`: ${openText(open)}.`);
    return 0;
  } finally {
    c.remove();
  }
}

/** `zforge update`; undefined for wrong use. */
export async function update(argv: string[], cwd: string, run: FullRunner, deps: UpdateDeps = {}, now: Date = new Date()): Promise<number | undefined> {
  const options = {
    version: { type: 'string' }, repo: { type: 'string' }, owner: { type: 'string' }, replace: { type: 'string', multiple: true },
    yes: { type: 'boolean' }, 'allow-older': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, preview: { type: 'boolean' }, expect: { type: 'string' },
  } as const;
  const parse = () => parseArgs({ args: argv, options, tokens: true });
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse();
  } catch {
    return undefined;
  }
  const v = parsed.values;
  if (v.repo !== undefined && !validRepo(v.repo)) return undefined;
  if (v.version !== undefined && !VERSION.test(v.version)) throw new WrongUse(`--version takes a version such as ${ZFORGE_VERSION}`);
  checkReplace(v.replace ?? []);
  const preview = v.preview === true;
  checkPreviewOptions(preview, v.expect);
  const o: Options = { replace: v.replace ?? [], dryRun: v['dry-run'] === true || preview, preview, ...(v.expect === undefined ? {} : { expect: v.expect }), handedOver: process.env['ZFORGE_HANDED_OVER'] === '1', ...(v.owner === undefined ? {} : { owner: v.owner }) };
  const find = (): Promise<Project> => findProject({ cwd, run, ...(v.repo === undefined ? {} : { repo: v.repo }) });

  // The default branch may move between reading it and cloning it: then once more.
  for (let attempt = 0; attempt < 2; attempt++) {
    const p = await find();
    const { manifest } = await installedZforge(p, run);
    const from = manifest.zforgeVersion;
    o.wrote = (manifest as { thirdParty?: unknown }).thirdParty;
    const target = await targetVersion(v.version, from, run);
    if (compareVersions(from, target) > 0 && v['allow-older'] !== true) {
      // Without --version, say where the target is from: a model took it for the version of the member's `zforge`.
      const is = v.version === undefined ? `the newest release is ${target}, and ${p.repo} already has the newer ${from}` : `${p.repo} has zforge ${from}, which is newer than ${target}`;
      throw new ProjectError(`${is}, so nothing was changed: add --allow-older to go back to ${target}`);
    }
    // Only that version can compare the files, so yours asks for no download to say so. --replace and --owner ask it to write.
    if (from === target && target !== ZFORGE_VERSION && o.replace.length === 0 && o.owner === undefined) {
      say(`${p.repo} already has zforge ${target}: there is nothing to update`);
      return 0;
    }
    // Before any download: a program that shows previews could not answer the question below.
    if (target !== ZFORGE_VERSION && (o.preview || o.expect !== undefined)) throw new ProjectError(`zforge ${target} does this update: run \`zforge update\` yourself`);
    // A preview too: with the pull request open there is nothing to ask the member for.
    if (!o.dryRun || o.preview) {
      const pull = await openPull(p, `zforge-update/${target}`, run);
      if (pull !== undefined) {
        openAlready(pull, target);
        return 0;
      }
      if (!o.dryRun) await needWorkflowScope(run);
    }
    if (target !== ZFORGE_VERSION) {
      announce(p.repo, from, target, await notesBetween(from, target, run));
      say(`Zforge ${target} does this update itself (yours is ${ZFORGE_VERSION}). It is downloaded, checked, and then runs on this computer with your GitHub login.`);
      if (v.yes !== true) {
        const yes = await (deps.ask ?? askTerminal)(`Download and use zforge ${target}? [y/N] `);
        if (yes === undefined) throw new WrongUse(`there is no terminal to ask on: add --yes to download and use zforge ${target}`);
        if (!yes) {
          say('Nothing was downloaded or changed.');
          return 1;
        }
      }
      // Everything the member gave, with the version that was settled here in place of theirs.
      const skip = new Set(parsed.tokens.flatMap((t) => (t.kind === 'option' && t.name === 'version' ? (t.inlineValue === true ? [t.index] : [t.index, t.index + 1]) : [])));
      return runRelease(target, ['update', ...argv.filter((_, i) => !skip.has(i)), '--version', target], cwd, run);
    }
    const done = await write(p, from, o, run, deps, now);
    if (done !== 'moved') return done;
  }
  throw new ProjectError('the default branch changed while this ran, twice: run it again');
}

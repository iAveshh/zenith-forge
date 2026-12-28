// `zforge settings set` and `unset`: change settings of zforge.yaml with a pull request. Everything is read at the
// default branch and checked before anything is pushed; the member's checkout is not touched.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseYaml } from 'yaml';
import type { FullRunner } from '../cli/runner.js';
import { cut, plain, shellArg, shownProblem, shownWritten } from '../cli/settings.js';
import { effortWarnings, modelWarnings } from '../cli/stage.js';
import { zforgeConfigSchema, REVIEWER_HARNESSES, type ZforgeConfig, type Harness, type Tier } from '../config/schema.js';
import { getAdapter } from '../harness/index.js';
import { localRunModel, runModel } from '../review/level.js';
import type { Setting } from '../settings/catalog.js';
import { SETTINGS } from '../settings/catalog.js';
import { catalogEntry, EditError, getSetting, listOfStrings, readValue, segmentsOf, setSetting, unsetSetting, type Segment } from '../settings/edit.js';
import { ZFORGE_VERSION } from '../version.js';
import { ownCli, ownCliHash } from './check.js';
import { checkExpected, checkPreviewOptions, previewDigest, previewLine, treeOf } from './preview.js';
import { findProject, ProjectError, validRepo, WrongUse, type Project } from './project.js';
import { cloneDefault, needWorkflowScope, openPull, propose } from './propose.js';
import { runRelease } from './release.js';
import { checkReplace, code, diffOf, fenced, installedZforge, judge, openChanges, render, say, shownLines, yamlOf } from './rewrite.js';

const MAX_TITLE = 200;
/** A value on the terminal and in the pull request: whole, unless it is huge. */
const MAX_SHOWN = 4000;
/** GitHub takes at most 65536 characters in the text of a pull request. */
const MAX_BODY = 65_000;

export const SET_USAGE = 'usage: zforge settings set <name> <value> [<name> <value> ...] | unset <name> ... [--repo <owner>/<name>] [--dry-run] [--replace <file>]';

export interface Deps {
  cwd: string;
  run: FullRunner;
  /** For tests only: where the clone comes from, the zforge.mjs and the registry an install takes. */
  host?: string;
  cli?: string;
  registry?: string;
}

/** A name and, for `set`, the text of its value, as they were typed. */
interface Word { name: string; typed: string | undefined }
interface Change extends Word { entry: Setting; value: unknown }

/** The setting names, as a person types one. */
const NAMES = SETTINGS.map((s) => s.path.replaceAll('[]', '[0]'));

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

/** The names that are closest, by the whole name or by its last part (`tests` to `stack.testCommand`). */
const nearest = (name: string): string => {
  const typed = name.toLowerCase();
  const stem = typed.replace(/s$/, '');
  const scored = NAMES.map((n) => {
    const whole = distance(typed, n.toLowerCase());
    const last = n.toLowerCase().split('.').at(-1)!.replace(/\[0\]$/, '');
    // One more than a match of the whole name, so that `modle` stays `model` and is not `network.mode`.
    const part = stem.length >= 3 && last.startsWith(stem) ? 1 : distance(typed, last) + 1;
    return { n, score: Math.min(whole, part), byPart: whole > part };
  });
  const [a, b, c] = scored.sort((x, y) => x.score - y.score || Number(x.byPart) - Number(y.byPart)).map((x) => x.n);
  return `${a}, ${b} or ${c}`;
};

/** One value of a list as a person types it: no list, no quotes, nothing that separates two. */
const ONE = /^(?![-[{"'])(?:[^\s,{}[\]]|\{[^\s{}]*\})+$/;

/** How to type several values, in a way that can be copied for this shell. */
function takesList(name: string, values: string[]): WrongUse {
  const windows = process.platform === 'win32';
  const quoted = (v: string): string => (/^[A-Za-z0-9_][\w./@-]*$/.test(v) ? v : windows ? `'${v.replaceAll("'", "''")}'` : JSON.stringify(v));
  const list = `[${values.map(quoted).join(', ')}]`;
  return new WrongUse(`${name} takes a list: zforge settings set ${shellArg(name)} ${windows ? `"${list}"` : shellArg(list)}`);
}

/** As `readValue`; for a list, one plain word is a list with that entry. */
function valueFor(name: string, typed: string): unknown {
  if (!listOfStrings(name)) return readValue(name, typed);
  if (ONE.test(typed) && typed !== 'null' && typed !== '~') return [typed];
  const parts = typed.split(/[\s,]+/).filter((p) => p !== '');
  if (parts.length > 1 && parts.every((p) => ONE.test(p))) throw takesList(name, parts);
  const value = readValue(name, typed);
  return typeof value === 'string' ? [value] : value;
}

interface Args { repo?: string; replace: string[]; dryRun: boolean; preview: boolean; expect?: string; words: Word[] }

const isSecret = (s: string): boolean => shownProblem(s) !== plain(s);
/** A secret in any string of a parsed value, keys too. */
const holdsSecret = (v: unknown): boolean =>
  typeof v === 'string' ? isSecret(v) : typeof v === 'object' && v !== null && Object.entries(v).some(([k, x]) => isSecret(k) || holdsSecret(x));

const secretValue = (name: string): ProjectError => new ProjectError(`the value of ${plain(name)} looks like a secret, and secrets do not belong in zforge.yaml: set it with gh secret set`);

/** A secret in the value as YAML reads it, where escapes may hide what the text does not show. */
function hidesSecret(typed: string): boolean {
  try {
    return holdsSecret(parseYaml(typed));
  } catch {
    return false;
  }
}

/**
 * The options and the words, and no secret among them. What the names and values mean is not judged here: a newer
 * project may have settings that yours does not know. Only the options named here are options: a value may start with a
 * dash. `--preview` is a dry run.
 */
function parseArgs(argv: string[], unset: boolean): Args {
  const out: Args = { replace: [], dryRun: false, preview: false, words: [] };
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const option = /^--(repo|replace|expect)(?:=(.*))?$/s.exec(a);
    if (a === '--') {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--preview') out.dryRun = out.preview = true;
    else if (option !== null) {
      const value = option[2] ?? argv[++i];
      if (value === undefined) throw new WrongUse(SET_USAGE);
      // Before any call, as for a value: it is passed on to the release that does the change.
      if (option[1] === 'replace' && isSecret(value)) throw secretValue('--replace');
      if (option[1] === 'replace') out.replace.push(value);
      else if (option[1] === 'expect') {
        if (out.expect !== undefined) throw new WrongUse(SET_USAGE);
        out.expect = value;
      } else if (out.repo !== undefined || !validRepo(value)) throw new WrongUse(SET_USAGE);
      else out.repo = value;
    } else words.push(a);
  }
  if (words.length === 0) throw new WrongUse(SET_USAGE);
  checkPreviewOptions(out.preview, out.expect);
  for (let i = 0; i < words.length; i += unset ? 1 : 2) {
    const name = words[i]!;
    const typed = unset ? undefined : words[i + 1];
    // First of all, and never repeated: a name or a value may be a secret.
    if (isSecret(name) || (segmentsOf(name) ?? []).some((s) => isSecret(String(s)))) {
      throw new ProjectError('a setting name looks like a secret, and secrets do not belong in zforge.yaml: set it with gh secret set');
    }
    if (typed !== undefined && (isSecret(typed) || hidesSecret(typed))) throw secretValue(name);
    if (name === '--help' || name === '-h') throw new WrongUse(SET_USAGE);
    out.words.push({ name, typed });
  }
  return out;
}

/** The changes, by what this version knows of names and values. */
function changesOf(words: Word[], unset: boolean): Change[] {
  const changes: Change[] = [];
  for (const [i, { name, typed }] of words.entries()) {
    const entry = catalogEntry(name);
    const last = changes.at(-1);
    // `reviewers alice bob`: the values after the first one read as names.
    if (entry === undefined && last?.typed !== undefined && listOfStrings(last.name) && ONE.test(last.typed)) {
      const rest = words.slice(i).flatMap((w) => (w.typed === undefined ? [w.name] : [w.name, w.typed]));
      if (rest.every((v) => ONE.test(v))) throw takesList(last.name, [last.typed, ...rest]);
    }
    if (entry === undefined) throw new WrongUse(`there is no setting \`${shownProblem(name.slice(0, 100))}\`; did you mean ${nearest(name.slice(0, 100))}?`);
    if (changes.some((c) => c.name === name)) throw new WrongUse(`name ${name} once`);
    if (!unset && typed === undefined) throw new WrongUse(`${name} has no value: ${SET_USAGE}`);
    let value: unknown;
    try {
      value = typed === undefined ? undefined : valueFor(name, typed);
    } catch (e) {
      if (e instanceof WrongUse) throw e;
      throw new WrongUse((e as Error).message);
    }
    // As the setting's own type reads it.
    if (holdsSecret(value)) throw secretValue(name);
    changes.push({ name, entry, typed, value });
  }
  return changes;
}

/** The new zforge.yaml. */
function apply(text: string, changes: Change[]): string {
  try {
    return changes.reduce((t, c) => (c.typed === undefined ? unsetSetting(t, c.name) : setSetting(t, c.name, c.value)), text);
  } catch (e) {
    if (e instanceof EditError) throw new ProjectError(e.message);
    throw e;
  }
}

/**
 * Who does the change: yours (`own`), or the release of the project's version. Throws when none may.
 */
function doer(repo: string, manifest: { zforgeVersion: string; cliSha256: string }, own: string | null): 'own' | { release: string } {
  // The same file, whatever its number.
  if (manifest.cliSha256 === own) return 'own';
  const v = manifest.zforgeVersion;
  if (v !== ZFORGE_VERSION) return { release: v };
  throw new ProjectError(`${repo} has another build of zforge ${v} than yours: run \`zforge update\` first`);
}

/** Whether a change of this setting needs files written again, given the CI agent before and after. */
function needsRender(entry: Setting, configs: unknown[]): boolean {
  const harness = (c: unknown): unknown => (c as { agents?: { harness?: unknown }[]; harness?: unknown } | null)?.agents?.[0]?.harness ?? (c as { harness?: unknown } | null)?.harness;
  return entry.reinstall && (entry.reinstallFor === undefined || configs.some((c) => harness(c) === entry.reinstallFor));
}

interface Plan {
  changes: Change[];
  render: boolean;
  /** Undefined when nothing changes. */
  text: string | undefined;
  before: unknown;
  after: unknown;
  warnings: string[];
  /** What else a change of a model setting reaches. */
  reach: string[];
}

/** The settings that give an agent its model. */
const MODEL_SETTINGS = ['model', 'agents[].model', 'localModel'];
const REVIEWER = 'the AI reviewer';
const ADVISOR = 'the advisor';

/** The model one run of the reviewer or the advisor gets; `own` when it does not come from the agent's run. */
interface Use { role: string; key: string; model: string | undefined; own: boolean; used: boolean }

/**
 * Every model the reviewer and the advisor resolve to, in CI and in local runs. The reviewer takes the model of its
 * review level, else `aiReview.model`, else the model of the run. The advisor takes `advisor.model` where the agent has
 * an advisor of its own; else its fallback is the `reviewer` subagent, which runs on the model of the run.
 */
function uses(cfg: ZforgeConfig): Use[] {
  const out: Use[] = [];
  const tiers: Tier[] = ['low', 'medium', 'high'];
  const places: [local: boolean, harness: Harness][] = [...cfg.agents.map((a): [boolean, Harness] => [false, a.harness]), ...cfg.localHarnesses.map((h): [boolean, Harness] => [true, h])];
  for (const [local, h] of places) {
    const run = local ? localRunModel : runModel;
    const adapter = getAdapter(h);
    const advisor = adapter.advisor === 'native' && (local || adapter.ciAuth(cfg.agents[0]!).advisor) ? cfg.advisor.model : undefined;
    out.push({ role: ADVISOR, key: `${ADVISOR} ${local} ${h}`, model: advisor ?? run(cfg, h, 'build'), own: advisor !== undefined, used: cfg.advisor.enabled });
    if (!(REVIEWER_HARNESSES as readonly Harness[]).includes(h)) continue;
    for (const tier of tiers) {
      for (const stage of ['ai-review', 'second-look']) {
        const model = run(cfg, h, stage, tier);
        // Its own when it stays without any model of the run.
        const own = run({ ...cfg, localModel: undefined, agents: [] }, h, stage, tier) !== undefined;
        out.push({ role: REVIEWER, key: `${REVIEWER} ${local} ${h} ${tier} ${stage}`, model, own, used: cfg.aiReview.enabled && (stage === 'ai-review' || cfg.aiReview.secondLook?.enabled === true) });
      }
    }
  }
  return out;
}

/** The reviewer and the advisor in use whose model the change moves through the model of their run. */
function alsoReached(before: ZforgeConfig | undefined, after: ZforgeConfig | undefined): string[] {
  // A file that cannot be read in full: no way to tell, so both.
  if (before === undefined || after === undefined) return [REVIEWER, ADVISOR];
  const was = new Map(uses(before).map((u) => [u.key, u]));
  const moved = uses(after).filter((u) => u.used && !u.own && was.has(u.key) && was.get(u.key)!.model !== u.model);
  return [REVIEWER, ADVISOR].filter((role) => moved.some((u) => u.role === role));
}

const sentence = (reach: string[]): string => `This also changes the model of ${reach.join(' and ')}.`;

/** `['tiers', 'rules', 1, 'tier']` as a person types it. */
const nameOf = (segments: Segment[]): string =>
  segments.map((s, i) => (typeof s === 'number' ? `[${s}]` : /^[A-Za-z_][A-Za-z0-9_-]*$/.test(s) ? `${i === 0 ? '' : '.'}${s}` : `[${JSON.stringify(s)}]`)).join('');

/** The settings that the schema needs and the file does not hold. */
function missingIn(data: unknown): Segment[][] {
  const r = zforgeConfigSchema.safeParse(data);
  if (r.success) return [];
  return r.error.issues
    .filter((i) => ['invalid_type', 'invalid_value', 'invalid_union'].includes(i.code))
    .map((i) => i.path as Segment[])
    .filter((path) => path.length > 0 && getSetting(data, path) === undefined);
}

const listed = (names: string[]): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`);

/** Why the new file is not valid: a setting that is missing beside another says so in plain words. */
function notValid(changes: Change[], before: unknown, after: unknown, added: string[]): string {
  const had = missingIn(before).map(nameOf);
  const missing = missingIn(after).filter((m) => !had.includes(nameOf(m)));
  if (missing.length === 0) return `zforge.yaml would not be valid, so nothing was changed: ${added.map(shownProblem).join('; ')}`;
  const names = missing.map(nameOf);
  const parent = missing[0]!.slice(0, -1);
  const sets = changes.filter((c) => c.typed !== undefined);
  // What was removed is needed by what stays.
  const removed = changes.some((c) => c.typed === undefined && names.some((n) => n === c.name || n.startsWith(`${c.name}.`)));
  if (removed || sets.length === 0) {
    const where = parent.length === 0 ? '' : ` while ${plain(nameOf(parent))} has other settings`;
    return `zforge.yaml would not be valid, so nothing was changed: ${listed(names.map(plain))} ${names.length > 1 ? 'are' : 'is'} needed${where}`;
  }
  const near = sets.filter((c) => isDeepStrictEqual(segmentsOf(c.name)!.slice(0, parent.length), parent));
  const given = (near.length > 0 ? near : sets).map((c) => c.name);
  const together = [...names, ...given].map((n) => `${shellArg(plain(n))} <value>`).join(' ');
  const rest = added.filter((x) => !names.some((n) => x.startsWith(`${n.replace(/\[(\d+)\]/g, '.$1')}: `)));
  const them = names.length > 1 ? 'them' : 'it';
  return [
    `${listed(names.map(plain))} ${names.length > 1 ? 'are' : 'is'} not set, and ${listed(given.map(plain))} ${given.length > 1 ? 'need' : 'needs'} ${them}, so nothing was changed. Give them together: zforge settings set ${together}`,
    ...rest.map(shownProblem),
  ].join('; ');
}

/** Reads the default branch and checks the change. */
async function plan(p: Project, a: Args, unset: boolean, d: Deps, now: Date): Promise<Plan | { release: string }> {
  const { yaml, manifest } = await installedZforge(p, d.run);
  const by = doer(p.repo, manifest, ownCliHash(d.cli ?? ownCli()));
  if (typeof by === 'object') return by;
  checkReplace(a.replace);
  const changes = changesOf(a.words, unset);
  // First the edit: it says best what is wrong with a file it cannot read.
  const text = apply(yaml, changes);
  const before = yamlOf(yaml);
  const after = yamlOf(text);
  if (isDeepStrictEqual(before, after)) return { changes, render: false, text: undefined, before, after, warnings: [], reach: [] };
  const had = judge(yaml, now);
  const next = judge(text, now);
  const added = next.problems.filter((x) => !had.problems.includes(x));
  if (added.length > 0) throw new ProjectError(notValid(changes, before, after, added));
  const render = changes.some((c) => needsRender(c.entry, [before, after]));
  if (!render && a.replace.length > 0) throw new WrongUse('--replace has no use here: this change does not write the workflow again');
  const reach = changes.some((c) => MODEL_SETTINGS.includes(c.entry.path)) ? alsoReached(had.cfg, next.cfg) : [];
  return { changes, render, text, before, after, warnings: next.cfg === undefined ? [] : [...modelWarnings(next.cfg), ...effortWarnings(next.cfg).map((w) => w.what)], reach };
}

// ---------- the pull request ----------

const valueOf = (data: unknown, name: string, max = MAX_SHOWN): string => {
  const v = getSetting(data, segmentsOf(name)!);
  return v === undefined ? 'not set' : shownWritten(v, max);
};

const LOWERS = 'This can lower a protection:';
const unsafeOf = (pl: Plan): Change[] => pl.changes.filter((c) => c.entry.safe !== true);

/** The text of the pull request: names, values and warnings are cut further until GitHub takes it. */
function body(pl: Plan, files: string[], warnings: string[], open: number | undefined): string {
  for (let max = MAX_SHOWN; max >= 100; max = Math.floor(max / 2)) {
    const text = bodyOf(pl, files, warnings, open, max);
    if (text.length <= MAX_BODY) return text;
  }
  throw new ProjectError('too many settings for one pull request: change fewer at once');
}

function bodyOf(pl: Plan, files: string[], warnings: string[], open: number | undefined, max: number): string {
  const named = (c: Change): string => code(cut(plain(c.name), max));
  const unsafe = unsafeOf(pl);
  const lines = unsafe.length === 0 ? [] : [`**${LOWERS}** ${unsafe.map(named).join(', ')}`, ''];
  if (pl.reach.length > 0) lines.push(`**${sentence(pl.reach)}**`, '');
  lines.push(`\`zforge settings ${pl.changes[0]!.typed === undefined ? 'unset' : 'set'}\` changes \`zforge.yaml\`.`, '');
  for (const c of pl.changes) {
    lines.push(`- ${named(c)}: ${c.entry.what}`, `  - Old: ${code(valueOf(pl.before, c.name, max))}`, `  - New: ${code(valueOf(pl.after, c.name, max))}`);
  }
  lines.push('', pl.render
    ? `The workflow and the zforge files were written again with zforge ${ZFORGE_VERSION}. Files in this pull request: ${files.map(code).join(', ')}.`
    : 'The workflow was not written again: this change needs only `zforge.yaml`.');
  // Then each open change is behind the default branch.
  const behind = files.some((f) => f.startsWith('.github/workflows/') || f.startsWith('.zforge/'));
  if (behind && open !== 0) lines.push('', `${open === undefined ? 'If zforge changes are open' : 'Zforge changes are open'}: after you merge this, run \`zforge update --open-changes\` to bring them up to date.`);
  if (warnings.length > 0) {
    const text = cut(warnings.map(shownProblem).join('\n'), max * 4);
    lines.push('', 'Warnings:', '', ...fenced(text));
  }
  return lines.join('\n');
}

const slug = (names: string[]): string => names.join('-').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60).replace(/^-+|-+$/g, '');

/** `zforge: set <first name> and N more`, at most MAX_TITLE characters. */
function titleOf(verb: string, names: string[]): string {
  const head = `zforge: ${verb} `;
  const more = names.length > 1 ? ` and ${names.length - 1} more` : '';
  const first = plain(names[0]!);
  const room = MAX_TITLE - head.length - more.length;
  return `${head}${first.length > room ? `${first.slice(0, room - 3)}...` : first}${more}`;
}

/**
 * A name for a title and a commit, which GitHub reads as they are: a key that a person chose (`jira.people["..."]`)
 * gives way to the setting's own name when it holds anything but a plain path.
 */
const safeName = (c: Change): string => (/^(?:[A-Za-z0-9_-]|\.|\[\d+\])+$/.test(c.name) ? c.name : c.entry.path);


export async function changeSettings(argv: string[], unset: boolean, d: Deps, now: Date = new Date()): Promise<number> {
  const a = parseArgs(argv, unset);
  const find = (): Promise<Project> => findProject({ cwd: d.cwd, run: d.run, ...(a.repo === undefined ? {} : { repo: a.repo }) });
  // The default branch may move between reading it and cloning it: then once more.
  for (let attempt = 0; attempt < 2; attempt++) {
    const p = await find();
    const pl = await plan(p, a, unset, d, now);
    // Another version renders only its own files, so it does the whole command.
    if ('release' in pl) {
      // It would start without a question, and a program that shows previews could not answer one.
      if (a.preview || a.expect !== undefined) throw new ProjectError(`this project has zforge ${plain(pl.release)}, yours is ${ZFORGE_VERSION}: run zforge update first`);
      return runRelease(pl.release, ['settings', unset ? 'unset' : 'set', ...argv], d.cwd, d.run);
    }
    if (pl.text === undefined) {
      say(`nothing to change: ${pl.changes.map((c) => `${plain(c.name)} is ${valueOf(pl.before, c.name)}`).join(', ')}`);
      return 0;
    }
    const names = pl.changes.map((c) => c.name);
    const verb = unset ? 'unset' : 'set';
    const shownNames = pl.changes.map(safeName);
    const id = createHash('sha256').update(JSON.stringify([p.sha, pl.changes.map((c) => [c.name, c.typed ?? null])])).digest('hex').slice(0, 8);
    const branch = `zforge-settings/${slug(names)}-${id}`;
    // A preview too: with the pull request open there is nothing to ask the member for.
    if (!a.dryRun || a.preview) {
      const pull = await openPull(p, branch, d.run);
      if (pull !== undefined) {
        say(`Pull request #${pull.number} is already open for this change: ${pull.url}`);
        return 0;
      }
      if (pl.render && !a.dryRun) await needWorkflowScope(d.run);
    }
    const c = await cloneDefault(p, d.run, d.host);
    try {
      if (c.sha !== p.sha) continue;
      const config = join(c.dir, 'zforge.yaml');
      if (!lstatSync(config).isFile()) throw new ProjectError('zforge.yaml is a link, which is not followed');
      const old = readFileSync(config, 'utf8');
      writeFileSync(config, apply(old, pl.changes));
      // The diff of a hand-edited file is made with the old zforge.yaml: it holds the edits, not what the setting changes.
      const rendered = pl.render
        ? await render(c, a.replace, d, now, { verb: 'change', tooOld: `your zforge ${ZFORGE_VERSION} is too old to write the workflow: run \`zforge update\``, beforeDiff: () => writeFileSync(config, old) })
        : { files: [], warnings: [] };
      const files = [...new Set(['zforge.yaml', ...rendered.files])];
      const warnings = [...pl.warnings, ...rendered.warnings];
      for (const x of pl.changes) say(`${plain(x.name)}: ${valueOf(pl.before, x.name)} -> ${valueOf(pl.after, x.name)}`);
      if (unsafeOf(pl).length > 0) say(`${LOWERS} ${unsafeOf(pl).map((c) => plain(c.name)).join(', ')}`);
      if (pl.reach.length > 0) say(sentence(pl.reach));
      for (const w of warnings) process.stderr.write(`warning: ${shownProblem(w)}\n`);
      const title = titleOf(verb, shownNames);
      // It adds the files to git's index, so it comes after the diff.
      const digestOf = async (): Promise<string> => previewDigest({ repo: p.repo, sha: c.sha, branch, title, tree: await treeOf(c, files, d.run) });
      if (a.dryRun) {
        say(shownLines(await diffOf(c, files, d.run)).join('\n'));
        say('--dry-run: nothing was pushed, and no pull request was opened');
        if (a.preview) {
          say(previewLine({
            digest: await digestOf(),
            repo: shownProblem(p.repo),
            title: shownProblem(title),
            changes: pl.changes.map((x) => ({ name: shownProblem(x.name), old: valueOf(pl.before, x.name, Infinity), new: valueOf(pl.after, x.name, Infinity) })),
            lowers: unsafeOf(pl).map((x) => shownProblem(x.name)),
            reach: pl.reach,
          }));
        }
        return 0;
      }
      if (a.expect !== undefined) checkExpected(a.expect, await digestOf());
      const text = body(pl, files, warnings, pl.render ? await openChanges(p, d.run) : undefined);
      const note = `Settings: ${cut(shownNames.join(', '), MAX_SHOWN)}\n\n\`zforge settings ${verb}\` wrote this. The diff of zforge.yaml has the old and new values.`;
      const url = await propose(p, c, { branch, title, note, body: text, files }, d.run);
      const number = /\/(\d+)$/.exec(url)?.[1];
      say(`Opened pull request${number === undefined ? '' : ` #${number}`}: ${url}`);
      say(`The change applies after you merge it into ${shellArg(plain(p.defaultBranch))}.`);
      return 0;
    } finally {
      c.remove();
    }
  }
  throw new ProjectError('the default branch changed while this ran, twice: run it again');
}

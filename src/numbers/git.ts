/**
 * The git side of numbered files (part 1 of docs/superpowers/specs/2026-12-27-changes-that-meet-design.md): what a
 * change added, what of it was deployed, zforge's renaming commit and its records. An agent can write the branches that
 * are read here. A record of a deploy is only ever used for caution; a record of a renaming allows something only with a
 * person's yes. Paths are read with -z; a failed read rejects.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunGit } from '../git/branch-update.js';
import type { GhCliClient } from '../github/client.js';
import { HANDLED_RE } from '../github/command.js';
import { planNumbers, readNumbered, replaceNames, type AskedBy, type NumberPlan, type NumberRule, type Numbered, type Rename } from './names.js';

/** `now`: its name after the recorded renamings; null: recorded as gone. */
export interface DeployedFile { path: string; now: string | null; at: string }
export interface OtherChange { change: string; files: Numbered[]; deployed: { file: Numbered; at: string }[] }
export interface NumberFacts {
  rules: readonly NumberRule[];
  tip: string;
  base: string;
  own: Numbered[];
  main: Numbered[];
  others: OtherChange[];
  deployed: DeployedFile[];
  /** Deployed files that are no longer there under `now`: gone, or the default branch's other text is in their place. */
  lost: DeployedFile[];
  /** Numbered files of the default branch that the change had added itself, and has with another text. */
  replaced: string[];
  taken: string[];
  /** The comments whose yes renamed a deployed file on this branch: what was asked before one of them is answered. */
  yeses: number[];
}

const SHA = /^[0-9a-f]{40}$/;
const CHANGE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BLOB_MODES = new Set(['100644', '100755', '120000']);
const TEXT_MODES = new Set(['100644', '100755']);
const DEPLOY_BEGAN = /^Zforge-Deploy-Began: [0-9a-f]{40}$/;
const RENUMBERED = 'Zforge-Renumbered: ';
const evidence = (path: string): boolean => path === 'zforge-evidence' || path.startsWith('zforge-evidence/');

const out = async (git: RunGit, args: string[]): Promise<string> => {
  const r = await git(args);
  if (r.code !== 0) throw new Error(`git ${args.find((a) => !a.startsWith('-')) ?? ''} failed (exit ${r.code})`);
  return r.stdout;
};

const mergeBaseOf = async (git: RunGit, one: string, two: string): Promise<string> => {
  const b = (await out(git, ['merge-base', one, two])).trim();
  if (!SHA.test(b)) throw new Error('no merge base');
  return b;
};

interface Entry { mode: string; sha: string; path: string }

async function tree(git: RunGit, commit: string): Promise<Entry[]> {
  return (await out(git, ['ls-tree', '-r', '-z', commit])).split('\0').filter(Boolean).map((e) => {
    const [mode = '', , sha = ''] = e.slice(0, e.indexOf('\t')).split(' ');
    return { mode, sha, path: e.slice(e.indexOf('\t') + 1) };
  });
}

/** What differs between two commits, with no renames: each path with its new mode and blob and git's letter. */
async function diff(git: RunGit, from: string, to: string, paths: readonly string[] = []): Promise<(Entry & { status: string })[]> {
  const fields = (await out(git, ['diff-tree', '-r', '-z', '--no-renames', '--ignore-submodules=none', from, to, ...(paths.length === 0 ? [] : ['--', ...paths])])).split('\0');
  const found: (Entry & { status: string })[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const raw = /^:\d{6} (\d{6}) [0-9a-f]+ ([0-9a-f]+) ([A-Z])/.exec(fields[i]!);
    if (raw === null) throw new Error('the diff could not be read');
    found.push({ mode: raw[1]!, sha: raw[2]!, status: raw[3]!, path: fields[i + 1]! });
  }
  return found;
}

const numberedOf = (entries: readonly Entry[], rules: readonly NumberRule[]): { entry: Entry; file: Numbered }[] =>
  entries.flatMap((entry) => {
    const file = BLOB_MODES.has(entry.mode) && !evidence(entry.path) ? readNumbered(entry.path, rules) : null;
    return file === null ? [] : [{ entry, file }];
  });

const PAIR = /^(.*)\.(up|down)\./s;

/**
 * The numbered files that `commit` added since its common start with `base`; not the other half of a pair from there.
 * `unrelated`: where the two have no common history (merge-base exit 1), what `base` does not have counts as added.
 */
async function added(git: RunGit, commit: string, base: string, rules: readonly NumberRule[], unrelated = false): Promise<{ entry: Entry; file: Numbered }[]> {
  const start = unrelated && (await git(['merge-base', commit, base])).code === 1 ? base : await mergeBaseOf(git, commit, base);
  const found = numberedOf((await diff(git, start, commit)).filter((e) => e.status === 'A'), rules);
  const folders = new Map<string, string[]>();
  const inStart = async (folder: string): Promise<string[]> => {
    let names = folders.get(folder);
    if (names === undefined) {
      names = (await out(git, ['--literal-pathspecs', 'ls-tree', '-z', '--name-only', start, ...(folder === '' ? [] : ['--', `${folder}/`])])).split('\0').filter(Boolean);
      folders.set(folder, names);
    }
    return names;
  };
  const kept: { entry: Entry; file: Numbered }[] = [];
  for (const f of found) {
    const half = PAIR.exec(f.file.rest);
    const completes = half !== null && (await inStart(f.file.folder)).some((path) => {
      const other = readNumbered(path, rules);
      const theirs = other === null ? null : PAIR.exec(other.rest);
      return theirs !== null && other!.prefix === f.file.prefix && other!.number === f.file.number && theirs[1] === half[1] && theirs[2] !== half[2];
    });
    if (!completes) kept.push(f);
  }
  return kept;
}

interface Commit { sha: string; parents: string[]; at: string; subject: string; lines: string[] }

/** The commits of `tip` that `base` does not have, oldest first. */
async function history(git: RunGit, tip: string, base: string): Promise<Commit[]> {
  const fields = (await out(git, ['log', '--topo-order', '--reverse', '-z', '--format=%H%x00%P%x00%ct%x00%B', tip, '--not', base])).split('\0');
  const commits: Commit[] = [];
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const lines = fields[i + 3]!.split('\n');
    commits.push({ sha: fields[i]!, parents: fields[i + 1]!.split(' ').filter(Boolean), at: new Date(Number(fields[i + 2]) * 1000).toISOString(), subject: lines[0]!, lines });
  }
  return commits;
}

/** The commits whose deploy began, each with the time of the oldest record of it. */
async function deploys(git: RunGit, commits: readonly Commit[], tip: string, base: string, changeId: string): Promise<Map<string, string>> {
  const record = `zforge-evidence/${changeId}/deploy.json`;
  // An older zforge wrote no record of the beginning: each commit that changed deploy.json counts.
  const old = new Set((await out(git, ['--literal-pathspecs', 'log', '--full-history', '--format=%H', tip, '--not', base, '--', record])).split('\n').filter(Boolean));
  const found = new Map<string, string>();
  for (const c of commits) {
    const parent = c.parents[0];
    if (parent === undefined) continue;
    const add = (commit: string): void => {
      if (!found.has(commit)) found.set(commit, c.at);
    };
    // The commit the record speaks of is its real parent, whatever it names.
    if (c.lines.some((l) => DEPLOY_BEGAN.test(l))) add(parent);
    if (!old.has(c.sha)) continue;
    let named: unknown;
    const file = await git(['cat-file', 'blob', `${c.sha}:${record}`]);
    try {
      named = file.code === 0 ? (JSON.parse(file.stdout) as { commit?: unknown } | null)?.commit : undefined;
    } catch {
      named = undefined;
    }
    const ancestor = typeof named === 'string' && SHA.test(named) && (await git(['merge-base', '--is-ancestor', named, c.sha])).code === 0;
    add(ancestor ? (named as string) : parent);
  }
  return found;
}

interface Line { from: string; to: string | null; by?: number }

/** The renaming records of one of zforge's renaming commits. */
function records(c: Commit, changeId: string): Line[] {
  if (c.subject !== `zforge: renumber for ${changeId}`) return [];
  return c.lines.flatMap((l): Line[] => {
    if (!l.startsWith(RENUMBERED)) return [];
    let r: { from?: unknown; to?: unknown; by?: unknown } | null;
    try {
      r = JSON.parse(l.slice(RENUMBERED.length)) as typeof r;
    } catch {
      return [];
    }
    if (r === null || typeof r.from !== 'string' || !(typeof r.to === 'string' || r.to === null)) return [];
    const by = Number.isSafeInteger(r.by) && (r.by as number) > 0 ? (r.by as number) : undefined;
    return [{ from: r.from, to: r.to, ...(by === undefined ? {} : { by }) }];
  });
}

/**
 * Whether a commit that answered comment `id` could be older than `c`: one that is neither `c` nor after it. A yes that
 * zforge answered without renaming is claimed by such a commit, so a later line that names it allows nothing.
 */
function answeredBefore(commits: readonly Commit[], c: Commit, id: number): boolean {
  const after = new Set([c.sha]);
  for (const other of commits) if (other.parents.some((p) => after.has(p))) after.add(other.sha);
  return commits.some((other) => !after.has(other.sha) && other.lines.some((l) => HANDLED_RE.exec(l)?.[2] === String(id)));
}

/**
 * The files whose deploy began, followed through the renamings recorded after it. `askedBy` undefined: every record
 * counts (another change, of which only caution follows). Else a record counts where the rule renumbers deployed files,
 * or with a person's yes in the oldest commit that carries it, which no earlier commit answered. `yeses`: those that
 * counted.
 */
async function deployedFiles(
  git: RunGit, o: { tip: string; base: string; changeId: string; rules: readonly NumberRule[]; askedBy?: AskedBy; unrelated?: boolean },
): Promise<{ files: DeployedFile[]; blobs: Map<string, string>; renamed: Map<string, string>; yeses: number[] }> {
  const commits = await history(git, o.tip, o.base);
  const oldest = new Map<number, string>();
  for (const c of commits) {
    for (const r of records(c, o.changeId)) if (r.by !== undefined && !oldest.has(r.by)) oldest.set(r.by, c.sha);
  }
  const asked = new Map<number, boolean>();
  const yeses = new Set<number>();
  const allowed = async (r: Line, c: Commit): Promise<boolean> => {
    if (r.by === undefined || oldest.get(r.by) !== c.sha || answeredBefore(commits, c, r.by)) return false;
    let yes = asked.get(r.by);
    if (yes === undefined) asked.set(r.by, (yes = await o.askedBy!(r.by)));
    if (yes) yeses.add(r.by);
    return yes;
  };
  const counts = async (r: Line, c: Commit): Promise<boolean> => {
    if (o.askedBy === undefined) return true;
    const yes = await allowed(r, c);
    return yes || readNumbered(r.from, o.rules)?.afterDeploy === 'renumber';
  };
  const found = new Map<string, DeployedFile>();
  /** By the present name: the text that was deployed, and when a renaming that counts gave the name. */
  const blobs = new Map<string, string>();
  const renamed = new Map<string, string>();
  const blobAt = async (commit: string, path: string): Promise<string | undefined> =>
    /^\d{6} blob ([0-9a-f]{40})\t/.exec(await out(git, ['--literal-pathspecs', 'ls-tree', '-z', commit, '--', path]))?.[1];
  for (const [deployed, at] of await deploys(git, commits, o.tip, o.base, o.changeId)) {
    const after = new Set([deployed]);
    const later = commits.filter((c) => c.parents.some((p) => after.has(p)) && after.add(c.sha) !== undefined);
    for (const { entry, file } of await added(git, deployed, o.base, o.rules, o.unrelated)) {
      let now: string | null = file.path;
      let sha: string | undefined = entry.sha;
      let since: string | undefined;
      for (const c of later) {
        // One commit renames all its files at once.
        for (const r of records(c, o.changeId)) {
          if (r.from !== now || !(await counts(r, c))) continue;
          now = r.to;
          if (now !== null) {
            sha = await blobAt(c.sha, now);
            since = c.at;
          }
          break;
        }
      }
      if (now !== null && sha !== undefined && !blobs.has(now)) blobs.set(now, sha);
      if (now !== null && since !== undefined && since > (renamed.get(now) ?? '')) renamed.set(now, since);
      const key = now ?? `\0${file.path}`;
      const known = found.get(key);
      if (known === undefined || at < known.at) found.set(key, { path: file.path, now, at });
    }
  }
  return { files: [...found.values()], blobs, renamed, yeses: [...yeses] };
}

const BATCH = 50;
const PREFIX = 'refs/heads/zforge/';

/** The branches of `ids`, fetched into refs/zforge-numbers/; resolves to those that are there. */
async function fetchChanges(git: RunGit, ids: readonly string[]): Promise<readonly string[]> {
  const fetch = async (some: readonly string[]): Promise<boolean> =>
    some.length === 0 || (await git(['fetch', '-q', '--no-tags', 'origin', ...some.map((id) => `+${PREFIX}${id}:refs/zforge-numbers/${id}`)])).code === 0;
  if (await fetch(ids)) return ids;
  // A branch that is gone refuses the whole fetch.
  const there = new Set((await out(git, ['ls-remote', 'origin', ...ids.map((id) => `${PREFIX}${id}`)])).split('\n').map((l) => l.split('\t')[1]));
  const present = ids.filter((id) => there.has(`${PREFIX}${id}`));
  if (present.length === ids.length || !(await fetch(present))) throw new Error('the branches of the other changes could not be fetched');
  return present;
}

/** Reads the other open changes. Rejects when one of them cannot be read. */
export async function otherChanges(git: RunGit, gh: Pick<GhCliClient, 'openPullRequests'>, o: { self: string; base: string; rules: readonly NumberRule[] }): Promise<OtherChange[]> {
  // A fork never counts.
  const ids = [...new Set((await gh.openPullRequests()).flatMap((p) => {
    const id = p.here && p.branch.startsWith('zforge/') ? p.branch.slice('zforge/'.length) : '';
    return CHANGE_ID.test(id) && id !== o.self ? [id] : [];
  }))];
  const changes: OtherChange[] = [];
  for (let i = 0; i < ids.length; i += BATCH) {
    for (const change of await fetchChanges(git, ids.slice(i, i + BATCH))) {
      const tip = (await out(git, ['rev-parse', `refs/zforge-numbers/${change}^{commit}`])).trim();
      const files = (await added(git, tip, o.base, o.rules, true)).map((f) => f.file);
      const found = await deployedFiles(git, { tip, base: o.base, changeId: change, rules: o.rules, unrelated: true });
      // `at`: when the number became this file's, by its deploy or by a renaming after it.
      const deployed = found.files.flatMap((d) => {
        const file = d.now === null ? null : readNumbered(d.now, o.rules);
        const since = d.now === null ? undefined : found.renamed.get(d.now);
        return file === null ? [] : [{ file, at: since !== undefined && since > d.at ? since : d.at }];
      });
      changes.push({ change, files, deployed });
    }
  }
  return changes;
}

/**
 * The numbered paths of `paths` that a commit of the change itself added (a merge adds what the default branch has).
 */
async function addedByChange(git: RunGit, tip: string, base: string, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const log = await out(git, ['--literal-pathspecs', 'log', '--full-history', '--no-merges', '--no-renames', '--diff-filter=A', '--name-only', '-z', '--format=', tip, '--not', base, '--', ...paths]);
  const added = new Set(log.split('\0').map((p) => p.replace(/^\n+/, '')));
  return paths.filter((p) => added.has(p));
}

export async function numberFacts(git: RunGit, o: { tip: string; base: string; changeId: string; rules: readonly NumberRule[]; others: OtherChange[]; askedBy: AskedBy }): Promise<NumberFacts> {
  if (!SHA.test(o.tip) || !SHA.test(o.base)) throw new Error('tip and base must be full commit ids');
  const atTip = await tree(git, o.tip);
  const atBase = await tree(git, o.base);
  const main = new Map(atBase.map((e) => [e.path, `${e.mode} ${e.sha}`]));
  // A file that the default branch has as it is, is its own: there is nothing to renumber.
  const own = (await added(git, o.tip, o.base, o.rules)).filter((f) => main.get(f.entry.path) !== `${f.entry.mode} ${f.entry.sha}`).map((f) => f.file);
  const found = await deployedFiles(git, o);
  const deployed = found.files;
  const there = new Map(atTip.map((e) => [e.path, e.sha]));
  const start = await mergeBaseOf(git, o.tip, o.base);
  // A deployed file in whose place the tip only has what the default branch brought: the file that ran is not there.
  const atStart = new Map((await tree(git, start)).map((e) => [e.path, e.sha]));
  const lost = deployed.filter((d) => {
    if (d.now === null) return false;
    const sha = there.get(d.now);
    return sha === undefined || (atStart.get(d.now) === sha && found.blobs.has(d.now) && found.blobs.get(d.now) !== sha);
  });
  // A file the change added itself and has changed since the default branch has one there: the default branch's is replaced.
  const changed = numberedOf((await diff(git, start, o.tip)).filter((e) => e.status === 'M' || e.status === 'T'), o.rules)
    .filter((f) => main.has(f.entry.path) && main.get(f.entry.path) !== `${f.entry.mode} ${f.entry.sha}`);
  const replaced = await addedByChange(git, o.tip, o.base, changed.map((f) => f.entry.path));
  return {
    rules: o.rules, tip: o.tip, base: o.base, own, main: numberedOf(atBase, o.rules).map((f) => f.file), others: o.others, deployed,
    lost, replaced, yeses: found.yeses,
    taken: [...new Set([...atTip, ...atBase].map((e) => e.path))],
  };
}

/** The numbered files of the default branch. */
export async function mainNumbers(git: RunGit, base: string, rules: readonly NumberRule[]): Promise<Numbered[]> {
  return numberedOf(await tree(git, base), rules).map((f) => f.file);
}

/** Whether the change has nothing whose number zforge looks at. */
export const noNumbers = (f: NumberFacts): boolean => f.own.length === 0 && f.deployed.length === 0 && f.replaced.length === 0;

/**
 * A lost file is one that was deployed and is no longer there under its name. With a person's yes, the record says
 * where it is now: the file of the change with the same folder, prefix and rest, when there is exactly one.
 */
export function presentFiles(f: NumberFacts): { from: string; to: string | null }[] {
  const deployed = new Set(f.deployed.map((d) => d.now));
  const used = new Set<string>();
  return f.lost.map((d) => {
    const old = readNumbered(d.now!, f.rules);
    const same = old === null ? [] : f.own.filter((x) => x.folder === old.folder && x.prefix === old.prefix && x.rest === old.rest && !deployed.has(x.path) && !used.has(x.path));
    const to = same.length === 1 ? same[0]!.path : null;
    if (to !== null) used.add(to);
    return { from: d.now!, to };
  });
}

/** A deployed file that a yes changes: renamed, or (`lost`) recorded under its present name or as gone. */
export interface DeployedChange { from: string; to: string | null; lost?: true }

/** What a person's yes does to the deployed files; `asks`: one of them needs that yes by its rule. */
export function yesChanges(f: NumberFacts): { changes: DeployedChange[]; asks: boolean } | { problem: string } {
  const plan = planOf(f, { yes: true });
  if (plan.kind === 'problem') return { problem: plan.why };
  const renames = plan.kind === 'rename' ? plan.renames : [];
  const next = new Map(renames.map((r) => [r.from, r.to]));
  const present = presentFiles(f);
  // The present file of a lost one may get a new name too: one line from the deployed name to the newest one.
  const moved = new Set(present.map((r) => r.to));
  const deployed = planInput(f, true).deployed;
  const changes: DeployedChange[] = [
    ...present.map((r) => ({ from: r.from, to: r.to === null ? null : (next.get(r.to) ?? r.to), lost: true as const })),
    ...renames.filter((r) => deployed.has(r.from) && !moved.has(r.from)),
  ];
  return { changes, asks: changes.some((c) => readNumbered(c.from, f.rules)?.afterDeploy !== 'renumber') };
}

/** What planNumbers and highestStart take, from the facts. */
export function planInput(f: NumberFacts, yes: boolean): Parameters<typeof planNumbers>[0] {
  return {
    own: f.own, main: f.main, others: f.others.flatMap((c) => c.deployed.map((d) => d.file)),
    deployed: new Set(f.deployed.flatMap((d) => (d.now === null ? [] : [d.now]))), yes, taken: f.taken,
  };
}

/**
 * planNumbers on facts. A replaced file of the default branch is a problem. Without a yes, a lost file whose rule asks
 * gives `ask`; `ask` names all that the yes changes (yesChanges).
 */
export function planOf(f: NumberFacts, o: { yes: boolean; starts?: Record<string, number> }): NumberPlan {
  if (f.replaced.length > 0) {
    return { kind: 'problem', why: `the branch replaced a numbered file of the default branch with another text: ${f.replaced.join(', ')}. Give it the default branch's text again, and add yours under a new number` };
  }
  const plan = planNumbers({ ...planInput(f, o.yes), ...(o.starts === undefined ? {} : { starts: o.starts }) });
  const gone = o.yes ? [] : f.lost.filter((d) => readNumbered(d.now!, f.rules)?.afterDeploy !== 'renumber');
  if (gone.length > 0 || plan.kind === 'ask') {
    const yes = yesChanges(f);
    return 'problem' in yes ? { kind: 'problem', why: yes.problem } : { kind: 'ask', files: yes.changes.map(({ from, ...c }) => ({ path: from, ...c })) };
  }
  if (plan.kind !== 'rename') return plan;
  // A file that no rule reads any more would not be seen by any later check.
  const unseen = plan.renames.find((r) => readNumbered(r.to, f.rules) === null);
  return unseen === undefined ? plan : { kind: 'problem', why: `the new name ${unseen.to} would not be read as a numbered file (numberedFiles in zforge.yaml)` };
}

/** Text files above these limits keep the old names; the tests show it. */
const MAX_TEXT = 1024 * 1024;
const MAX_TEXTS = 500;
const MAX_ALL_TEXTS = 20 * 1024 * 1024;

export async function writeBlob(git: RunGit, content: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'zforge-numbers-'));
  try {
    writeFileSync(join(dir, 'blob'), content);
    return (await out(git, ['hash-object', '-w', '--no-filters', join(dir, 'blob')])).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Takes paths out of the index. git wants a work tree for this also in a bare repository; an empty one is enough. */
export async function remove(git: RunGit, paths: readonly string[]): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'zforge-numbers-'));
  try {
    await out(git, [`--work-tree=${dir}`, 'update-index', '--force-remove', '--', ...paths]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The new blob of each text file of the change that names a renamed file; by its present path. */
async function replaced(git: RunGit, changed: readonly (Entry & { status: string })[], guarded: ReadonlySet<string>, renames: readonly Rename[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (renames.length === 0) return found;
  let files = 0;
  let bytes = 0;
  for (const e of changed) {
    if ((e.status !== 'A' && e.status !== 'M') || !TEXT_MODES.has(e.mode) || guarded.has(e.path) || evidence(e.path)) continue;
    const size = Number((await out(git, ['cat-file', '-s', e.sha])).trim());
    if (!(size <= MAX_TEXT) || files >= MAX_TEXTS || bytes + size > MAX_ALL_TEXTS) continue;
    files++;
    bytes += size;
    const text = await out(git, ['cat-file', 'blob', e.sha]);
    // Binary, or not UTF-8: writing it again would change bytes that name nothing.
    if (text.includes('\0') || text.includes('\uFFFD') || Buffer.byteLength(text, 'utf8') !== size) continue;
    const next = replaceNames(text, renames);
    if (next !== text) found.set(e.path, await writeBlob(git, next));
  }
  return found;
}

/**
 * zforge's renaming commit on top of `tip`. `records`: renamings that happened already (a deployed file that a person
 * moved, or that is gone); `by`: the comment that allowed it, written on the lines of deployed files only.
 */
export async function renumberCommit(git: RunGit, o: {
  tip: string; base: string; changeId: string; renames: Rename[]; records?: { from: string; to: string | null }[]; by?: number;
  deployed: ReadonlySet<string>; handled?: number; localRun?: boolean; protectedPaths: readonly string[];
}): Promise<{ commit: string } | { problem: string }> {
  if (!SHA.test(o.tip) || !SHA.test(o.base)) throw new Error('tip and base must be full commit ids');
  if (!CHANGE_ID.test(o.changeId)) throw new Error('not a change id');
  const start = await mergeBaseOf(git, o.tip, o.base);
  const changed = await diff(git, start, o.tip);
  const guarded = new Set(o.protectedPaths.length === 0 ? [] : (await diff(git, start, o.tip, o.protectedPaths)).map((e) => e.path));

  const froms = new Set(o.renames.map((r) => r.from));
  const moving: (Entry & { to: string })[] = [];
  const at = async (path: string): Promise<string> => out(git, ['--literal-pathspecs', 'ls-tree', '-z', o.tip, '--', path]);
  for (const r of o.renames) {
    if (`${r.from}${r.to}`.includes('\uFFFD')) return { problem: 'a file name is not UTF-8' };
    if (evidence(r.from) || evidence(r.to)) return { problem: "a renaming would touch zforge's records" };
    const e = /^(\d{6}) blob ([0-9a-f]{40})\t([^\0]*)\0$/.exec(await at(r.from));
    if (e === null || e[3] !== r.from || !BLOB_MODES.has(e[1]!)) return { problem: `the file ${r.from} is not in the branch` };
    if (!froms.has(r.to) && (await at(r.to)) !== '') return { problem: `there is already a file ${r.to}` };
    moving.push({ path: r.from, mode: e[1]!, sha: e[2]!, to: r.to });
  }

  const texts = await replaced(git, changed, guarded, o.renames);
  await out(git, ['read-tree', o.tip]);
  // All old names first: one file may take the old name of another.
  if (moving.length > 0) await remove(git, moving.map((f) => f.path));
  for (const f of moving) {
    await out(git, ['update-index', '--add', '--cacheinfo', `${f.mode},${texts.get(f.path) ?? f.sha},${f.to}`]);
  }
  for (const e of changed) {
    const sha = froms.has(e.path) ? undefined : texts.get(e.path);
    if (sha !== undefined) await out(git, ['update-index', '--add', '--cacheinfo', `${e.mode},${sha},${e.path}`]);
  }
  const written = (await out(git, ['write-tree'])).trim();
  if (o.protectedPaths.length > 0 && (await diff(git, o.tip, written, o.protectedPaths)).length > 0) return { problem: 'a renaming would change a protected file' };

  const line = (from: string, to: string | null, deployed: boolean): string =>
    `${RENUMBERED}${JSON.stringify({ from, to, ...(deployed && o.by !== undefined ? { by: o.by } : {}) })}`;
  const message = [
    `zforge: renumber for ${o.changeId}`,
    '',
    'Numbered files get free numbers. The code is verified again before it can deploy.',
    '',
    ...o.renames.map((r) => line(r.from, r.to, o.deployed.has(r.from))),
    ...(o.records ?? []).map((r) => line(r.from, r.to, true)),
    'Zforge-Verified-Code: none',
    ...(o.handled === undefined ? [] : [`Zforge-Command-Handled: update ${o.handled}`]),
    ...(o.localRun ? ['Zforge-Local-Run: zforge run'] : []),
  ];
  const commit = (await out(git, ['commit-tree', written, '-p', o.tip, '-m', message.join('\n')])).trim();
  if (!SHA.test(commit)) throw new Error('commit-tree gave no commit');
  return { commit };
}

/**
 * Every renaming zforge made on the change, from the name a file had first (for the notes to verify and review). Also
 * those before a verification: the AI review runs after it, and an approved spec keeps the first name.
 */
export async function renamedOf(git: RunGit, o: { tip: string; base: string; changeId: string }): Promise<Rename[]> {
  /** By the present name: the first name. */
  let names = new Map<string, string>();
  for (const c of await history(git, o.tip, o.base)) {
    const moved = records(c, o.changeId);
    const next = new Map(names);
    for (const r of moved) next.delete(r.from);
    for (const r of moved) if (r.to !== null) next.set(r.to, names.get(r.from) ?? r.from);
    names = next;
  }
  return [...names].flatMap(([to, from]) => (from === to ? [] : [{ from, to }])).sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
}

/** The record that a deploy of `tip` begins: the same code, and no word about its verification. */
export async function deployCommit(git: RunGit, o: { tip: string; changeId: string }): Promise<string> {
  if (!SHA.test(o.tip)) throw new Error('tip must be a full commit id');
  if (!CHANGE_ID.test(o.changeId)) throw new Error('not a change id');
  const message = `zforge: deploy for ${o.changeId}\n\nA deploy of ${o.tip} begins.\n\nZforge-Deploy-Began: ${o.tip}`;
  const commit = (await out(git, ['commit-tree', `${o.tip}^{tree}`, '-p', o.tip, '-m', message])).trim();
  if (!SHA.test(commit)) throw new Error('commit-tree gave no commit');
  return commit;
}

/**
 * The keys in a change: in every commit and commit message of it, or in what is about to be committed. git runs on the
 * trusted side of a repository the agent can write, so it obeys nothing of it that could hide content.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { toolPath } from '../cli/runner.js';
import { runBetterleaks, type Confidence, type RawFinding } from './betterleaks.js';

export interface KeyFinding { id: string; kind: string; title: string; confidence: Confidence; commit: string; file: string | null; line: number | null; inTip: boolean }
export type KeyScan = { ok: true; commits: number; findings: KeyFinding[] } | { ok: false; detail: string };
type TextFinding = Pick<KeyFinding, 'kind' | 'title' | 'confidence' | 'file' | 'line'>;

const SHA = /^[0-9a-f]{40}$/;
/** zforge's own text records that are masked when they are written. */
const LEFT_OUT = /^zforge-evidence\/[^/]+\/(test-output\.txt|security-scan\.json)$/;
/** The program skips larger files too. */
const MAX_BLOB = 64 << 20;

/** An error whose message holds nothing of the repository. */
class Failed extends Error {}

const reason = (e: unknown): string => {
  if (e instanceof Failed) return e.message;
  const { code } = e as { code?: unknown };
  return `the scan could not run (${typeof code === 'string' ? code : 'unknown'})`;
};

type Git = (args: string[]) => Promise<Buffer>;

/** No configuration, hooks, attributes, replace refs, grafts or commit graph of anyone. */
function hardenedGit(gitDir: string): Git {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  Object.assign(env, {
    GIT_DIR: gitDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null', XDG_CONFIG_HOME: '/nonexistent',
  });
  const options = [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null', '-c', 'diff.external=',
    '-c', 'core.commitGraph=false', '-c', 'core.bigFileThreshold=512m', '-c', 'protocol.allow=never', '--literal-pathspecs',
  ];
  return async (args) => {
    try {
      const { stdout } = await promisify(execFile)(toolPath('git', env), [...options, ...args], { env, encoding: 'buffer', maxBuffer: 4 * MAX_BLOB });
      return stdout;
    } catch {
      throw new Failed(`git ${args[0]} failed`);
    }
  };
}

async function inTempFolder<T>(work: (dir: string) => Promise<T>): Promise<T> {
  // mkdtemp makes it with mode 700.
  const dir = mkdtempSync(join(tmpdir(), 'zforge-keys-'));
  try {
    return await work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A path of the repository as a file that every system can write, below the folder of its own number. */
const safeName = (file: string): string[] =>
  file.split('/').map((p) => (p === '' || p === '.' || p === '..' ? '_' : p.replace(/[\u0000-\u001f\u007f<>:"|?*\\]/g, '_')));

/** Scans the contents as files; `index` says which of them a finding is in. */
async function scanContents(program: string, contents: { file: string; bytes: Buffer | string }[]): Promise<(RawFinding & { index: number })[]> {
  return inTempFolder(async (dir) => {
    mkdirSync(join(dir, 'files'));
    contents.forEach((c, i) => {
      const path = join(dir, 'files', String(i), ...safeName(c.file));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, c.bytes);
    });
    const r = await runBetterleaks({ program, mode: ['filesystem', 'files'], cwd: dir });
    if (!r.ok) throw new Failed(r.detail);
    return r.findings.map((f) => {
      const index = Number(f.file?.split(/[\\/]/)[1]);
      if (contents[index] === undefined) throw new Failed('the program named a file it was not given');
      return { ...f, index };
    });
  });
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** `leak-` and the start of the hash of where a finding is; six characters, more where two would be equal. */
export function findingIds(places: string[][], hash: (s: string) => string = sha256): string[] {
  const hashes = places.map((p) => hash(JSON.stringify(p)));
  return hashes.map((h) => {
    let n = 6;
    while (n < h.length && hashes.some((other) => other !== h && other.startsWith(h.slice(0, n)))) n++;
    return `leak-${h.slice(0, n)}`;
  });
}

const unique = <T>(list: T[], key: (v: T) => unknown[]): T[] => [...new Map(list.map((v) => [JSON.stringify(key(v)), v])).values()];

/** The lines of a merge's file that none of its parents has; null when the file cannot be looked up by this name. */
async function ownLines(git: Git, commit: string, file: string): Promise<Set<number> | null> {
  if ((await git(['ls-tree', '-z', commit, '--', file])).length === 0) return null;
  const diff = (await git(['diff-tree', '-r', '-c', '-p', '-U0', '--no-commit-id', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--diff-algorithm=myers', commit, '--', file])).toString('utf8');
  const own = new Set<number>();
  let parents = 0;
  let line = 0;
  for (const text of diff.split('\n')) {
    // "@@@ -a -b +c,d @@@": one "@" and one prefix column for each parent.
    const hunk = /^(@{3,}) .*?\+(\d+)/.exec(text);
    if (hunk) {
      parents = hunk[1]!.length - 1;
      line = Number(hunk[2]);
      continue;
    }
    if (parents === 0 || text.startsWith('\\')) continue;
    const columns = text.slice(0, parents);
    if (columns.includes('-')) continue;
    if (columns === '+'.repeat(parents)) own.add(line);
    line++;
  }
  return own;
}

/** Drops what a merge only took over from one of its parents. */
async function withoutInherited(git: Git, findings: RawFinding[], merges: Set<string>): Promise<RawFinding[]> {
  const seen = new Map<string, Set<number> | null>();
  const out: RawFinding[] = [];
  for (const f of findings) {
    if (f.file === null || !merges.has(f.commit!)) {
      out.push(f);
      continue;
    }
    const key = JSON.stringify([f.commit, f.file]);
    if (!seen.has(key)) seen.set(key, await ownLines(git, f.commit!, f.file));
    const own = seen.get(key)!;
    let keep = own === null;
    for (let line = f.line; !keep && line <= f.endLine; line++) keep = own!.has(line);
    if (keep) out.push(f);
  }
  return out;
}

/** For each finding, whether the file at the tip still gives one of its kind. */
async function stillThere(git: Git, program: string, tip: string, findings: RawFinding[]): Promise<boolean[]> {
  const contents: { file: string; bytes: Buffer }[] = [];
  for (const file of new Set(findings.flatMap((f) => (f.file === null ? [] : [f.file])))) {
    // "<mode> <type> <id> <size>\t<path>"
    const entry = (await git(['ls-tree', '-z', '-l', tip, '--', file])).toString('utf8').split('\t')[0]!.split(/ +/);
    const [, type, id, size] = entry;
    if (type === 'blob' && Number(size) <= MAX_BLOB) contents.push({ file, bytes: await git(['cat-file', 'blob', id!]) });
  }
  if (contents.length === 0) return findings.map(() => false);
  const now = new Set((await scanContents(program, contents)).map((f) => JSON.stringify([contents[f.index]!.file, f.kind])));
  return findings.map((f) => f.file !== null && now.has(JSON.stringify([f.file, f.kind])));
}

/** Commits of base..tip, or only those not reachable from `since` either. `git` runs in the repository `gitDir`. */
export async function scanKeys(o: { program: string; gitDir: string; base: string; tip: string; since?: string }): Promise<KeyScan> {
  try {
    const gitDir = resolve(o.gitDir);
    // Full ids only: the program read a branch with a short name as a commit id and reported clean.
    const ids = [o.tip, o.base, ...(o.since === undefined ? [] : [o.since])];
    if (!ids.every((id) => SHA.test(id))) throw new Failed('a commit was not given as a full id');
    const git = hardenedGit(gitDir);
    const [tip, ...not] = ids;
    const rows = (await git(['rev-list', '--parents', tip!, ...not.map((id) => `^${id}`)])).toString('utf8').split('\n').filter((l) => l !== '').map((l) => l.split(' '));
    if (rows.length === 0) return { ok: true, commits: 0, findings: [] };
    const commits = new Set(rows.map((r) => r[0]!));
    const merges = new Set(rows.filter((r) => r.length > 2).map((r) => r[0]!));

    const raw = await inTempFolder(async (dir) => {
      const list = join(dir, 'commits');
      writeFileSync(list, [...commits].join('\n') + '\n');
      // External objects: a linked worktree or a shared clone keeps them elsewhere.
      const mode = ['git', gitDir, '--commit-list-file', list, '--include', 'commit-messages', '--include', 'merges', '--allow-external-objects'];
      const r = await runBetterleaks({ program: o.program, mode, cwd: dir });
      if (!r.ok) throw new Failed(r.detail);
      return r.findings;
    });
    if (!raw.every((f) => f.commit !== null && commits.has(f.commit))) throw new Failed('the program named a commit it was not given');

    const wanted = unique(raw.filter((f) => f.file === null || !LEFT_OUT.test(f.file)), (f) => [f.kind, f.commit, f.file, f.line, f.column]);
    const own = await withoutInherited(git, wanted, merges);
    const inTip = await stillThere(git, o.program, tip!, own);
    const names = findingIds(own.map((f) => [f.kind, f.commit!, f.file ?? '', String(f.line), String(f.column)]));
    const findings = own.map((f, i) => ({
      id: names[i]!, kind: f.kind, title: f.title, confidence: f.confidence, commit: f.commit!, file: f.file, line: f.line, inTip: inTip[i]!,
    }));
    return { ok: true, commits: commits.size, findings };
  } catch (e) {
    return { ok: false, detail: reason(e) };
  }
}

/** What is about to be committed: text of added lines per file, and the message. Lines count within each text. */
export async function scanText(o: { program: string; files: { file: string; text: string }[]; message: string }): Promise<{ ok: true; findings: TextFinding[] } | { ok: false; detail: string }> {
  try {
    const texts = o.files.filter((f) => !LEFT_OUT.test(f.file)).map((f) => ({ name: f.file as string | null, file: f.file, bytes: f.text }));
    if (o.message !== '') texts.push({ name: null, file: 'commit-message.txt', bytes: o.message });
    if (texts.length === 0) return { ok: true, findings: [] };
    const found = unique(await scanContents(o.program, texts), (f) => [f.index, f.kind, f.line, f.column]);
    return { ok: true, findings: found.map((f) => ({ kind: f.kind, title: f.title, confidence: f.confidence, file: texts[f.index]!.name, line: f.line })) };
  } catch (e) {
    return { ok: false, detail: reason(e) };
  }
}

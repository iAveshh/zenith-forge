/**
 * What of an alert may pass (spec section 3). Words pass only when they already stand in the repository or the
 * settings; numbers and dates when their form is right. What fails is left out, never shortened, cleaned or quoted.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  FILE_MAX, ID_RE, IDENTIFIER_RE, NAME_MAX, NO_CONTROL_RE, PLACES_MAX, RELEASE_RE,
  type AlertRecord, type LightRecord, type Place, type RawAlert,
} from './record.js';

export interface RepoView {
  files: readonly string[]; // tracked files of the default branch
  text(file: string, commit?: string): string | null;
  commitOf(ref: string): { commit: string; name: string } | null; // commit id or tag
  declaresClass(name: string): boolean;
  /** Whether an answer above is missing because git ran out of time. */
  late?(): boolean;
}

const words = (s: string): string[] => s.split(' ');

/** The built-in errors of a language, and the files that say a repository uses it. */
const LANGUAGES: readonly { files: RegExp; errors: readonly string[] }[] = [
  {
    files: /\.(?:[cm]?[jt]sx?|vue|svelte)$/i,
    errors: words('Error EvalError RangeError ReferenceError SyntaxError TypeError URIError AggregateError InternalError AbortError TimeoutError DOMException'),
  },
  {
    files: /\.py$/i,
    errors: words('ArithmeticError AssertionError AttributeError BaseException BlockingIOError BrokenPipeError BufferError ChildProcessError ConnectionAbortedError ConnectionError ConnectionRefusedError ConnectionResetError EOFError Exception ExceptionGroup FileExistsError FileNotFoundError FloatingPointError GeneratorExit ImportError IndentationError IndexError InterruptedError IsADirectoryError KeyError KeyboardInterrupt LookupError MemoryError ModuleNotFoundError NameError NotADirectoryError NotImplementedError OSError OverflowError PermissionError ProcessLookupError RecursionError ReferenceError RuntimeError StopAsyncIteration StopIteration SyntaxError SystemError SystemExit TabError TimeoutError TypeError UnboundLocalError UnicodeDecodeError UnicodeEncodeError UnicodeError UnicodeTranslateError ValueError ZeroDivisionError'),
  },
  {
    files: /\.(?:java|kt)$/i,
    errors: words('ArithmeticException ArrayIndexOutOfBoundsException ArrayStoreException AssertionError ClassCastException ClassNotFoundException CloneNotSupportedException ConcurrentModificationException Error Exception ExceptionInInitializerError FileNotFoundException IOException IllegalAccessException IllegalArgumentException IllegalMonitorStateException IllegalStateException IndexOutOfBoundsException InstantiationException InterruptedException NegativeArraySizeException NoClassDefFoundError NoSuchElementException NoSuchFieldException NoSuchMethodException NullPointerException NumberFormatException OutOfMemoryError RuntimeException SQLException SecurityException StackOverflowError StringIndexOutOfBoundsException Throwable TimeoutException UncheckedIOException UnsupportedOperationException'),
  },
  {
    files: /\.cs$/i,
    errors: words('AggregateException ApplicationException ArgumentException ArgumentNullException ArgumentOutOfRangeException ArithmeticException ArrayTypeMismatchException DivideByZeroException Exception FileNotFoundException FormatException IOException IndexOutOfRangeException InvalidCastException InvalidOperationException KeyNotFoundException NotImplementedException NotSupportedException NullReferenceException ObjectDisposedException OperationCanceledException OutOfMemoryException OverflowException StackOverflowException SystemException TaskCanceledException TimeoutException UnauthorizedAccessException'),
  },
  { files: /\.go$/i, errors: words('Error PathError SyntaxError TypeAssertionError UnmarshalTypeError NumError OpError') },
  { files: /\.rs$/i, errors: words('Error IoError ParseIntError ParseFloatError Utf8Error FromUtf8Error TryFromIntError BorrowError BorrowMutError') },
];

/** What is worked out from a list of files, once per list: a large repository has tens of thousands. */
function once<K extends object, V>(make: (key: K) => V): (key: K) => V {
  const made = new WeakMap<K, V>();
  return (key) => {
    if (!made.has(key)) made.set(key, make(key));
    return made.get(key)!;
  };
}

const errorsOf = once((files: readonly string[]) => new Set(LANGUAGES.filter((l) => files.some((f) => l.files.test(f))).flatMap((l) => l.errors)));

const indexOf = once((files: readonly string[]) => {
  const byName = new Map<string, string[]>();
  const byTwo = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, key: string, file: string): void => void (map.get(key)?.push(file) ?? map.set(key, [file]));
  for (const file of files) {
    const parts = file.split('/');
    add(byName, parts.at(-1)!, file);
    if (parts.length > 1) add(byTwo, parts.slice(-2).join('/'), file);
  }
  return { byName, byTwo, tracked: new Set(files) };
});

/** Places of other people's code: a file there is never one of the repository's, whatever its name. */
const FOREIGN_RE = /\/(?:node_modules|site-packages|dist-packages|gems|pkg\/mod|usr\/local\/go|usr\/lib(?:64)?|lib(?:64)?\/python3(?:\.\d+)?|\.cargo\/registry)\//;
/** Where a deployed program's top folder usually is: a file right under one is a file at the top of the repository. */
const DEPLOY = new Set(['app', 'srv/app', 'workspace', 'var/task', 'usr/src/app']);

/** The path of a running program: of a URL only its path, and the schemes of packed code count from the project. */
function pathOf(value: string): string {
  const s = value.replace(/\\/g, '/');
  const url = /^([A-Za-z][A-Za-z0-9+.-]+):\/\/[^/]*(.*)$/.exec(s);
  if (url === null) return s;
  const own = url[2]!.replace(/[?#].*$/, '');
  return /^(?:app|webpack)$/i.test(url[1]!) ? own.replace(/^\/+/, '') : own;
}

/** The one tracked file that a path of the running program means, matched from the end. */
function fileOf(value: unknown, files: readonly string[]): string | null {
  if (typeof value !== 'string' || value === '' || value.length > FILE_MAX || !NO_CONTROL_RE.test(value)) return null;
  if (value.startsWith('node:')) return null;
  const where = pathOf(value);
  const parts = where.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.length === 0 || parts.includes('..') || FOREIGN_RE.test(`/${parts.join('/')}/`)) return null;
  const { byName, byTwo, tracked } = indexOf(files);
  const name = parts.at(-1)!;
  const vendor = parts.lastIndexOf('vendor');
  /** Below a vendor folder, only a path that is tracked with that folder. */
  const vendored = (same: number): boolean => vendor < 0 || same >= parts.length - vendor;

  let best = 0;
  let found: string[] = [];
  for (const file of parts.length > 1 ? (byTwo.get(parts.slice(-2).join('/')) ?? []) : []) {
    const own = file.split('/');
    let same = 2;
    while (same < own.length && same < parts.length && own[own.length - 1 - same] === parts[parts.length - 1 - same]) same++;
    if (same > best) [best, found] = [same, [file]];
    else if (same === best) found.push(file);
  }
  if (best > 0) return found.length === 1 && vendored(best) ? found[0]! : null;

  // A file name alone says little: only a bare name, or a file at the top of a deployed program.
  if (!vendored(1)) return null;
  if (parts.length === 1) {
    const all = byName.get(name);
    return !where.startsWith('/') && all?.length === 1 ? all[0]! : null;
  }
  return where.startsWith('/') && DEPLOY.has(parts.slice(0, -1).join('/')) && tracked.has(name) ? name : null;
}

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const identifier = (s: string): string | null => (s.length <= NAME_MAX && IDENTIFIER_RE.test(s) ? s : null);

/** The last part of a dotted name (`java.lang.X`, `Cart.total`); anything with a space or a sign is none. */
function lastName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 200) return null;
  const parts = value.split('.');
  return parts.every((p) => identifier(p) !== null) ? parts.at(-1)! : null;
}

const lineCounts = once((_: RepoView) => new Map<string, number>());

function linesOf(repo: RepoView, file: string, commit: string | undefined, text: string): number {
  const counts = lineCounts(repo);
  const key = `${commit ?? ''}:${file}`;
  if (!counts.has(key)) counts.set(key, text.split('\n').length - (text.endsWith('\n') ? 1 : 0));
  return counts.get(key)!;
}

/** What of a line and a function name stands in this tracked file. */
function placeIn(file: string, line: unknown, fn: string | null, repo: RepoView, commit: string | undefined): Place {
  const text = repo.text(file, commit);
  const place: Place = { file };
  if (text === null) return place;
  const lines = linesOf(repo, file, commit, text);
  if (typeof line === 'number' && Number.isInteger(line) && line >= 1 && line <= lines) {
    place.line = line;
    if (commit === undefined) place.moved = true;
  }
  if (fn !== null && new RegExp(`(?<![\\p{L}\\p{N}_$])${escaped(fn)}(?![\\p{L}\\p{N}_$])`, 'u').test(text)) place.fn = fn;
  return place;
}

function placeOf(frame: RawAlert['frames'][number], repo: RepoView, commit: string | undefined): Place | null {
  const file = fileOf(frame.file, repo.files);
  return file === null ? null : placeIn(file, frame.line, lastName(frame.fn), repo, commit);
}

function kindOf(value: unknown, repo: RepoView): string | null {
  const name = lastName(value);
  if (name === null) return null;
  return errorsOf(repo.files).has(name) || repo.declaresClass(name) ? name : null;
}

/** The name a link shows: the project of the settings, a hyphen and a short number. */
const isShortName = (name: unknown, project: string | undefined): name is string =>
  project !== undefined && typeof name === 'string' && new RegExp(`^${escaped(project.toUpperCase())}-[A-Z0-9]{1,8}$`).test(name);

/** `shop@1.2.3` names the release `1.2.3`. */
function releaseOf(value: unknown, repo: RepoView): { release: string; releaseCommit: string } | null {
  if (typeof value !== 'string' || value.length > 200) return null;
  const ref = value.slice(value.lastIndexOf('@') + 1);
  if (!RELEASE_RE.test(ref)) return null;
  const found = repo.commitOf(ref);
  return found !== null && RELEASE_RE.test(found.name) ? { release: found.name, releaseCommit: found.commit } : null;
}

function wholeNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : Number.NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

const ISO_RE = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:?\d\d)$/;
const AHEAD_MS = 10 * 60_000;

function instant(value: unknown, now: Date): number | null {
  const m = typeof value === 'string' ? ISO_RE.exec(value) : null;
  if (m === null) return null;
  const day = Date.parse(`${m[1]}T00:00:00Z`);
  // Date.parse rolls 30 February over into March.
  if (Number.isNaN(day) || !new Date(day).toISOString().startsWith(m[1]!)) return null;
  const at = Date.parse(m[0]);
  return Number.isNaN(at) || at > now.getTime() + AHEAD_MS ? null : at;
}

const toMinute = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16)}Z`;

function idOf(value: unknown, source: AlertRecord['source']): string | null {
  if (source === 'command') {
    return typeof value === 'string' && value.length >= 1 && value.length <= 500 ? createHash('sha256').update(value).digest('hex') : null;
  }
  const s = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof s === 'string' && ID_RE.test(s) ? s : null;
}

/** The part that needs no newest event: id, count, users and times. */
export function checkLight(raw: RawAlert, o: { source: AlertRecord['source']; now: Date }): LightRecord | null {
  const id = idOf(raw.id, o.source);
  const count = wholeNumber(raw.count);
  const first = instant(raw.firstSeen, o.now);
  const last = instant(raw.lastSeen, o.now);
  if (id === null || count === null || first === null || last === null || first > last) return null;
  const users = wholeNumber(raw.users);
  // 0 users means "not known" (seen on GlitchTip).
  return { source: o.source, id, count, ...(users ? { users } : {}), firstSeen: toMinute(first), lastSeen: toMinute(last), light: true };
}

export function checkAlert(raw: RawAlert, o: { source: AlertRecord['source']; environment: string; project?: string; now: Date; repo: RepoView }): AlertRecord | null {
  const light = checkLight(raw, o);
  if (light === null || raw.environment !== o.environment) return null;
  const { light: _, ...counts } = light;
  const release = releaseOf(raw.release, o.repo);
  const kind = kindOf(raw.kind, o.repo);
  const places: Place[] = [];
  const seen = new Set<string>();
  for (const frame of raw.frames.slice(0, 100)) {
    if (places.length === PLACES_MAX) break;
    const place = placeOf(frame, o.repo, release?.releaseCommit);
    const key = JSON.stringify(place);
    if (place !== null && !seen.has(key)) places.push(place);
    seen.add(key);
  }
  return {
    ...counts,
    ...(kind === null ? {} : { kind }),
    ...release,
    places,
    ...(isShortName(raw.shortName, o.project) ? { shortName: raw.shortName } : {}),
  };
}

/**
 * Whether every word of a record stands in this repository or the settings, by the checks of the read. `alerts write`
 * asks it again: code of the project may have run on the machine that made the record.
 */
export function recordMatches(record: AlertRecord, o: { project?: string; repo: RepoView }): boolean {
  const { kind, release, releaseCommit, places, shortName } = record;
  if (kind !== undefined && kindOf(kind, o.repo) !== kind) return false;
  if (release !== undefined || releaseCommit !== undefined) {
    const found = releaseOf(release, o.repo);
    if (found === null || found.release !== release || found.releaseCommit !== releaseCommit) return false;
  }
  if (shortName !== undefined && !isShortName(shortName, o.project)) return false;
  const { tracked } = indexOf(o.repo.files);
  return places.every((p) => {
    if (!tracked.has(p.file)) return false;
    const found = placeIn(p.file, p.line, p.fn ?? null, o.repo, releaseCommit);
    return found.line === p.line && found.fn === p.fn;
  });
}

const GIT_TIMEOUT_MS = 20_000;
const GIT_MAX_BYTES = 20 * 1024 * 1024;
/** All git work of one view together, the listing of the files aside. */
const GIT_BUDGET_MS = 60_000;

/** Where a class can be declared: prose and data files name classes without declaring them. */
const CODE_FILES = 'ts tsx mts cts js jsx mjs cjs vue svelte py java kt kts cs go rs rb php swift scala c cc cpp cxx h hpp dart groovy'
  .split(' ').map((ext) => `:(icase)*.${ext}`);
const MODIFIERS = 'export|default|declare|public|private|protected|internal|abstract|final|sealed|non-sealed|data|pub(?:\\([^)]*\\))?|static|partial|open|inner|value|readonly|ref|const|record|unsafe|new|strictfp|case|enum';

/** The repository as its default branch has it. zforge's own folder is no code of the project. */
export function gitRepoView(root: string, defaultRef: string, budgetMs = GIT_BUDGET_MS): RepoView {
  const run = (args: string[], timeout: number): string | null => {
    try {
      return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout, maxBuffer: GIT_MAX_BYTES, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return null;
    }
  };
  let left = budgetMs;
  let late = false;
  /** null also once the time is used up: the field that needed git is then left out. */
  const git = (args: string[]): string | null => {
    if (left <= 0) {
      late = true;
      return null;
    }
    const from = Date.now();
    const limit = Math.ceil(Math.min(left, GIT_TIMEOUT_MS));
    const out = run(args, limit);
    const took = Date.now() - from;
    left -= took;
    if (out === null && took >= limit) late = true;
    return out;
  };
  const listed = run(['ls-tree', '-r', '-z', '--name-only', defaultRef, '--'], GIT_TIMEOUT_MS);
  if (listed === null) throw new Error(`cannot list the files of ${defaultRef}`);
  const files = listed.split('\0').filter((f) => f !== '' && !f.startsWith('.zforge/') && f.length <= FILE_MAX && NO_CONTROL_RE.test(f));
  const tracked = new Set(files);
  let tags: Set<string> | undefined;
  const texts = new Map<string, string | null>();
  const classes = new Map<string, boolean>();
  const resolve = (ref: string): string | null => git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.trim() ?? null;

  return {
    files,
    late: () => late,
    text(file, commit) {
      if (!tracked.has(file) || (commit !== undefined && !/^[0-9a-f]{40}$/.test(commit))) return null;
      const spec = `${commit ?? defaultRef}:${file}`;
      if (!texts.has(spec)) texts.set(spec, git(['cat-file', 'blob', spec]));
      return texts.get(spec)!;
    },
    commitOf(ref) {
      tags ??= new Set((git(['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/tags']) ?? '').split('\n').filter((t) => t !== ''));
      const tag = [ref, `v${ref}`].find((t) => tags!.has(t));
      if (tag !== undefined) {
        const commit = resolve(`refs/tags/${tag}`);
        return commit === null ? null : { commit, name: tag };
      }
      if (!/^[0-9a-f]{7,40}$/.test(ref)) return null;
      const commit = resolve(ref);
      // A branch can be named like a commit id; only the id itself counts.
      return commit?.startsWith(ref) ? { commit, name: ref } : null;
    },
    declaresClass(name) {
      if (identifier(name) === null) return false;
      if (!classes.has(name)) {
        const found = git(['grep', '-h', '-I', '-w', '-F', '-e', name, defaultRef, '--', ...CODE_FILES, ':(exclude).zforge']);
        const declaration = new RegExp(
          `^\\s*(?:@[\\w.]+(?:\\([^)]*\\))?\\s+)*(?:(?:${MODIFIERS})\\s+)*(?:class|struct|interface|enum|type)\\s+${escaped(name)}(?![\\p{L}\\p{N}_$])`, 'u');
        classes.set(name, found !== null && found.split('\n').some((line) => declaration.test(line)));
      }
      return classes.get(name)!;
    },
  };
}

/**
 * Test-integrity facts, measured by trusted code from a unified diff: test files deleted or renamed away, and skip or
 * focus markers added in test files, and test files changed as binary (git shows no lines for them, so a marker there
 * would be hidden). The pull-request body and the AI reviewer's facts show them. Not detected: bracket access such as
 * `it["skip"]`, test cases or assertions removed from a file that stays, and edits to a test script or test config.
 */

export interface TestIntegrity {
  deleted: string[];
  renamed: { from: string; to: string }[];
  skips: { file: string; line: number; marker: string }[];
  /** Test files (not deleted) that the diff shows as `Binary files ... differ`: their lines cannot be checked. */
  binary: string[];
}

const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'e2e']);
/** Folders that hold tests only for a code file: `spec/README.md` or `cypress/fixtures/a.json` is not a test. */
const CODE_TEST_DIRS = new Set(['spec', 'cypress']);
const NOT_CODE = /\.(?:md|txt|json|ya?ml)$/i;
/** The folder of a .NET or Swift test project (`Tests`, `Shop.UnitTests`, `Shop.Test`), not `Contests` or `Latest`. */
const PROJECT_TEST_DIR = /(?:Tests|\.Test)$/;
const PROJECT_CODE = /\.(?:cs|fs|vb|swift)$/;

/** True for a path in a test folder, or with a test file name of a common stack. */
export function isTestPath(path: string): boolean {
  const parts = path.split('/');
  const name = parts.pop() ?? '';
  if (parts.some((p) => TEST_DIRS.has(p))) return true;
  if (PROJECT_CODE.test(name) && parts.some((p) => PROJECT_TEST_DIR.test(p))) return true;
  if (parts.some((p) => CODE_TEST_DIRS.has(p)) && /\.[A-Za-z0-9]+$/.test(name) && !NOT_CODE.test(name)) return true;
  return /\.(?:test|spec|cy)\.[A-Za-z0-9]+$/.test(name)
    || /_test\.(?:go|py|rb|ex|exs)$/.test(name)
    || /^test_.*\.py$/.test(name)
    || /(?:Test|Tests|IT|Spec)\.(?:java|kt|cs|scala|groovy|swift)$/.test(name);
}

/**
 * Skip and focus markers. Each needs a word boundary (or line start) before it: no letter, digit, `_` or `$`. Dots are
 * literal. Case matters, so `test.Skip(` is not `t.Skip(` and not `test.skip`.
 */
const MARKER = new RegExp(
  '(?<![\\w$])(?:'
  + [
    '(?:it|test|describe|suite)\\.concurrent\\.(?:skip|only)(?![\\w$])',
    '(?:it|test|describe|context|suite)\\.(?:skipIf|skip|todo|fixme|fails|failing|only)(?![\\w$])',
    'x(?:it|describe|test|context)\\(',
    'f(?:it|describe)\\(',
    '@pytest\\.mark\\.(?:skipif|skip|xfail)',
    'pytestmark = pytest\\.mark\\.(?:skipif|skip|xfail)',
    'this\\.skip\\(\\)',
    '@Test\\([^)]*?\\benabled\\s*=\\s*false\\b\\)?',
    'pytest\\.skip\\(',
    '@unittest\\.skip',
    'self\\.skipTest\\(',
    'raise SkipTest',
    '@(?:Ignore|Disabled)(?![A-Za-z])',
    '[tb]\\.(?:Skipf|SkipNow|Skip)\\(',
    '#\\[ignore(?:\\]| =)',
    '\\[Ignore(?:\\]|\\()',
    '\\[(?:Fact|Theory)\\(Skip',
    'Assert\\.Ignore\\(',
  ].join('|')
  + ')',
);

/** What may stand before a test's start on its line: modifiers, annotations and attributes. A comment or a string may not. */
const BEFORE_START = '^\\s*(?:(?:export|default|async|await|pub(?:\\([a-z]{1,10}\\))?|public|private|protected|internal|override|void|static|final|open|suspend|abstract)\\s+'
  + '|@[\\w.]{1,100}(?![\\w.])(?:\\([^()]{0,200}\\))?\\s*'
  + '|#?\\[[^\\[\\]]{0,200}\\]\\s*'
  + '|#(?=\\[)){0,10}';
const GROUP = '(?:RSpec\\.)?(?:it|test|describe|context|specify|scenario|suite)';

/**
 * A line that starts a test case or group, in the usual stacks. Only at the start of the line's code, and every part is
 * bounded: the lines can come from an agent. A block comment or a string over several lines is not seen.
 */
export const TEST_START = new RegExp(
  `${BEFORE_START}(?:${[
    `(?:Deno\\.)?${GROUP}(?:\\.(?:each|only|concurrent|describe|serial|parallel|for|sequential|shuffle|fails|runIf|skipIf)){0,5}(?:<|\\s{0,10}[(\`])`,
    `${GROUP}\\s{1,10}(?:"[^"]{0,300}"|'[^']{0,300}').{0,200}?\\bdo\\b`,
    '[tb]\\.Run\\(',
    '(?:def|function)\\s{1,10}test',
    'func\\s{1,10}[Tt]est',
    'fn\\s{1,10}test_',
    '@(?:\\w{1,60}\\.){0,10}(?:Test|ParameterizedTest|RepeatedTest)(?![\\w.])',
    '\\[(?:Fact|Theory|Test|TestMethod|TestCase|TestCaseSource)(?![\\w$])',
    '#\\[(?:tokio::)?test(?=[\\](])',
  ].join('|')})`,
);

/** A path as git wrote it: the double quotes around an unusual path are stripped, its escapes kept. */
function unquote(s: string): string {
  const t = s.endsWith('\t') ? s.slice(0, -1) : s;
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
}

const strip = (p: string, prefix: string): string => (p.startsWith(prefix) ? p.slice(prefix.length) : p);

/** The old path of a `diff --git` header (both sides are the same path, unless the file was renamed). */
function headerPath(rest: string): string | null {
  if (rest.startsWith('"')) {
    let i = 1;
    while (i < rest.length && rest[i] !== '"') i += rest[i] === '\\' ? 2 : 1;
    return i < rest.length ? strip(rest.slice(1, i), 'a/') : null;
  }
  if ((rest.length - 5) % 2 !== 0) return null;
  const p = rest.slice(2, 2 + (rest.length - 5) / 2);
  return rest === `a/${p} b/${p}` ? p : null;
}

/** One file of a unified diff. `new` is null for a deleted file; `binary` is the path of a file shown without lines. */
export interface DiffFile { old: string | null; new: string | null; deleted: boolean; from: string | null; to: string | null; binary: string | null }

/**
 * Reads a unified diff (`git diff`, any context size, with or without rename detection). Hunk lines are read by their
 * counts, so an added line that starts with `++` is content. `line` gets each removed and added line with the number of
 * its hunk (counted over the whole diff) and, for an added one, its line in the new file; `end` gets each file once,
 * after its lines.
 */
export function readDiff(patch: string, on: {
  line: (file: DiffFile, sign: '+' | '-', text: string, line: number, hunk: number) => void;
  end: (file: DiffFile) => void;
}): void {
  let file: DiffFile | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  let line = 0;
  let hunk = 0;
  for (const l of patch.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      const c = l[0];
      if (c === '+') {
        if (file !== null) on.line(file, '+', l.slice(1), line, hunk);
        line++;
        newLeft--;
      } else if (c === '-') {
        if (file !== null) on.line(file, '-', l.slice(1), line, hunk);
        oldLeft--;
      } else if (c === ' ' || l === '') {
        line++;
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    if (l.startsWith('diff --git ')) {
      if (file !== null) on.end(file);
      const p = headerPath(l.slice('diff --git '.length));
      file = { old: p, new: p, deleted: false, from: null, to: null, binary: null };
    } else if (file === null) continue;
    else if (l.startsWith('Binary files ') && l.endsWith(' differ')) {
      // The new path; from the line itself only when the header gave none.
      const m = / and "?b\/(.*?)"? differ$/.exec(l);
      file.binary = file.to ?? file.new ?? (m === null ? '' : m[1]!);
    }
    else if (l.startsWith('deleted file mode ')) file.deleted = true;
    else if (l.startsWith('rename from ')) file.from = unquote(l.slice('rename from '.length));
    else if (l.startsWith('rename to ')) file.to = unquote(l.slice('rename to '.length));
    else if (l.startsWith('--- ')) {
      const p = unquote(l.slice(4));
      if (p !== '/dev/null') file.old = strip(p, 'a/');
    } else if (l.startsWith('+++ ')) {
      const p = unquote(l.slice(4));
      file.new = p === '/dev/null' ? null : strip(p, 'b/');
    } else {
      const h = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
      if (h !== null) {
        oldLeft = h[1] === undefined ? 1 : Number(h[1]);
        line = Number(h[2]);
        newLeft = h[3] === undefined ? 1 : Number(h[3]);
        hunk++;
      }
    }
  }
  if (file !== null) on.end(file);
}

/**
 * The facts of a unified diff (see readDiff). `null` in (the diff could not be read): `null` out.
 * `isTest`: which paths are test files; the pull-request body judges by the path alone (isTestPath).
 */
export function testIntegrity(patch: string | null, isTest: (path: string) => boolean = isTestPath): TestIntegrity | null {
  if (patch === null) return null;
  const out: TestIntegrity = { deleted: [], renamed: [], skips: [], binary: [] };
  readDiff(patch, {
    line: (file, sign, text, line) => {
      if (sign !== '+' || file.new === null || !isTest(file.new)) return;
      const m = MARKER.exec(text);
      if (m !== null) out.skips.push({ file: file.new, line, marker: m[0] });
    },
    end: (file) => {
      if (file.deleted && file.old !== null && isTest(file.old)) out.deleted.push(file.old);
      if (file.from !== null && file.to !== null && isTest(file.from)) out.renamed.push({ from: file.from, to: file.to });
      if (file.binary !== null && !file.deleted && isTest(file.binary)) out.binary.push(file.binary);
    },
  });
  return out;
}

/** The counts of the facts, for the AI reviewer's facts (a path never goes there). */
export interface IntegrityCounts { deleted: number; renamed: number; skips: number; binary: number }

/** The counts of `t`, or null (unknown) for null. */
export function integrityCounts(t: TestIntegrity | null): IntegrityCounts | null {
  return t === null ? null : { deleted: t.deleted.length, renamed: t.renamed.length, skips: t.skips.length, binary: t.binary.length };
}

/** The counts as `review integrity` prints them and `review facts --integrity` takes them: `d,r,s,b` or `unknown`. */
export function countsText(c: IntegrityCounts | null): string {
  return c === null ? 'unknown' : `${c.deleted},${c.renamed},${c.skips},${c.binary}`;
}

/** The inverse of countsText; undefined for any other text (four integers of at most 9 digits, no leading zero). */
export function parseCounts(s: string): IntegrityCounts | null | undefined {
  if (s === 'unknown') return null;
  const m = /^(0|[1-9]\d{0,8}),(0|[1-9]\d{0,8}),(0|[1-9]\d{0,8}),(0|[1-9]\d{0,8})$/.exec(s);
  return m === null ? undefined : { deleted: Number(m[1]), renamed: Number(m[2]), skips: Number(m[3]), binary: Number(m[4]) };
}

/** The longest line integrityLines gives (the pull-request body cuts the cleaned line to it again). */
export const INTEGRITY_LINE_MAX = 2000;
const LINE_MAX = INTEGRITY_LINE_MAX;
const SHOWN = 10;

/** At most `n` UTF-16 units of `s`, never ending on half a surrogate pair. */
const cut = (s: string, n: number): string => {
  const t = s.slice(0, n);
  return /[\ud800-\udbff]$/.test(t) ? t.slice(0, -1) : t;
};

function list(items: string[]): string {
  const shown = items.slice(0, SHOWN).join(', ');
  return items.length > SHOWN ? `${shown}, and ${items.length - SHOWN} more` : shown;
}

/**
 * The facts as lines for the pull-request body. `path` formats each path (the caller makes it safe for its place). The
 * no-hit line does not say the tests are intact: removed assertions and test config edits are not seen.
 */
export function integrityLines(t: TestIntegrity | null, path: (p: string) => string = (p) => p): string[] {
  if (t === null) return ['Warning: test integrity: unknown (the diff could not be read or is too large). Check the test files yourself.'];
  const parts: string[] = [];
  const n = (k: number, one: string, many: string): string => `${k} ${k === 1 ? one : many}`;
  if (t.deleted.length > 0) parts.push(`${n(t.deleted.length, 'test file', 'test files')} deleted (${list(t.deleted.map(path))})`);
  if (t.renamed.length > 0) parts.push(`${n(t.renamed.length, 'test file', 'test files')} renamed (${list(t.renamed.map((r) => `${path(r.from)} to ${path(r.to)}`))})`);
  if (t.skips.length > 0) parts.push(`${n(t.skips.length, 'skip or focus marker', 'skip or focus markers')} added (${list(t.skips.map((s) => `${path(s.file)}:${s.line}`))})`);
  if (t.binary.length > 0) parts.push(`${n(t.binary.length, 'test file', 'test files')} changed as binary (${list(t.binary.map(path))})`);
  if (parts.length === 0) return ['Test integrity: no test file deleted or renamed, no skip marker added'];
  const tail = '. Check each before approving.';
  const head = `Warning: test integrity: ${parts.join('; ')}`;
  return [head.length + tail.length <= LINE_MAX ? head + tail : `${cut(head, LINE_MAX - tail.length - 1)}…${tail}`];
}

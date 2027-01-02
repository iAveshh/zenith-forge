/**
 * Lint and type rules that a change switches off, measured by trusted code from a unified diff: new ignore comments, new
 * `any` types in TypeScript, and changed files or scripts that set the rules. A person and the AI reviewer see them; they
 * stop nothing. This is a help, not a protection: a marker inside a block comment or a string over several lines can be
 * misread, and settings inside other files (`Cargo.toml`, `package.json` keys other than scripts) are not seen. Lines
 * come from an agent: only their start is read, and every step takes linear time.
 *
 * What a file had before is not new. First a removed line pairs with the same added line anywhere in the file (a move).
 * Then, in one hunk, a removed comment pairs with an added one of the same text, and a removed `any` with an added one on
 * a line that is alike: without its `any`s and leading modifiers, it starts with the same two words or signs.
 */
import { readDiff } from '../evidence/test-integrity.js';
import { sliceSafe } from '../github/safe-text.js';

export interface Switched { comments: { file: string; line: number; text: string }[]; more: number; rules: string[] }

const SHOWN = 50;
const TEXT_MAX = 150;
const LINE_MAX = 10_000;

interface Language {
  files: RegExp;
  /** The characters that open a string; their content is blanked, so a marker in a string does not count. */
  quotes: string;
  /** What starts a comment that runs to the end of the line. */
  comment: '//' | '#';
  /** Each match, or its first group, starts the text to show. */
  markers: RegExp[];
  /** The marker is code (Rust, Java, C#): one inside a comment does not count, and it ends at its closing bracket. */
  inCode?: true;
}

const LANGUAGES: Language[] = [
  {
    files: /\.(?:[cm]?[jt]sx?|vue|svelte)$/,
    quotes: '"\'`',
    comment: '//',
    markers: [
      // Forward, not a lookbehind: that takes quadratic time on a long run of spaces.
      /(?:\/\/|\/\*)[/*]{0,5}\s*((?:eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck)(?![\w$]))/,
      // The last line of a block comment: tsc obeys a directive there.
      /^\s*\*+\s*(@ts-(?:ignore|expect-error))(?![\w$])(?=.*\*\/)/,
    ],
  },
  { files: /\.pyi?$/, quotes: '"\'', comment: '#', markers: [/#\s*(?:(?:ruff|flake8):\s*)?noqa(?![\w])/i, /#\s*(?:type|pyright):\s*ignore(?![\w])/] },
  { files: /\.go$/, quotes: '"`', comment: '//', markers: [/\/\/\s*nolint(?![\w])/] },
  // Only `"`: a Rust lifetime (`'a`) is not a string.
  { files: /\.rs$/, quotes: '"', comment: '//', markers: [/#!?\[allow\(/], inCode: true },
  { files: /\.(?:java|scala|groovy)$/, quotes: '"', comment: '//', markers: [/@SuppressWarnings(?![\w])/], inCode: true },
  { files: /\.cs$/, quotes: '"', comment: '//', markers: [/#pragma\s+warning\s+disable(?![\w])/], inCode: true },
];

const TYPESCRIPT = /\.(?:[cm]?ts|tsx)$/;
const ANY = /(?<![\w$.])any(?![\w$])/g;
const MODIFIERS = /^\s*(?:(?:export|default|declare|public|private|protected|static|readonly|abstract|async)\s+)*/;

/**
 * The `any`s of a line of code that are used as a type, each as the piece to show. The neighbours are found by walking
 * over the spaces, which each `any` does only once.
 */
function anys(code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(ANY)) {
    let i = m.index - 1;
    while (i >= 0 && /\s/.test(code[i]!)) i--;
    let j = m.index + 3;
    while (j < code.length && /\s/.test(code[j]!)) j++;
    const before = code[i] ?? '';
    const next = code[j] ?? '';
    const asWord = i < m.index - 1 && before === 's' && code[i - 1] === 'a' && !/[\w$.]/.test(code[i - 2] ?? '');
    const type = before === ':' || asWord
      // Not `==`, `>=`, `+=` and the like, and not `||`.
      || (before === '=' && !/[=!<>+\-*/%&|^?]/.test(code[i - 1] ?? ''))
      || (before === '|' && code[i - 1] !== '|')
      || (before === '<' && /[>,|[=]/.test(next))
      || (before === ',' && next === '>')
      || code.startsWith('[]', m.index + 3);
    if (type) out.push(code.slice(asWord ? i - 1 : Math.max(i, 0), code.startsWith('[]', m.index + 3) ? m.index + 5 : m.index + 3).trim());
  }
  return out;
}

/** How a line starts, its `any`s and modifiers left out: two lines with the same start are alike. */
function shape(code: string): string {
  return (code.replace(ANY, '').replace(MODIFIERS, '').match(/[\w$]+|[^\s\w$]/g) ?? []).slice(0, 2).join(' ');
}

/**
 * `line` with the content of strings blanked (same length, so positions hold), and the same without its comments. A quote
 * that is not closed on the line is an ordinary character (an apostrophe in JSX text).
 */
function mask(line: string, lang: Language): { text: string; code: string } {
  const text = line.split('');
  const code = line.split('');
  // A line that continues a block comment.
  if (lang.comment === '//' && /^\s*\*(?:\s|\/|$)/.test(line)) return { text: line, code: '' };
  // Quotes with no closing one further on: looking again from a later place would take quadratic time.
  const open = new Set<string>();
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (line.startsWith(lang.comment, i)) {
      code.fill(' ', i);
      break;
    }
    if (lang.comment === '//' && line.startsWith('/*', i)) {
      const end = line.indexOf('*/', i + 2);
      const stop = end < 0 ? line.length : end + 2;
      code.fill(' ', i, stop);
      i = stop - 1;
    } else if (lang.quotes.includes(c) && !open.has(c)) {
      let j = i + 1;
      while (j < line.length && line[j] !== c) j += line[j] === '\\' ? 2 : 1;
      if (j >= line.length) {
        open.add(c);
        continue;
      }
      text.fill(' ', i + 1, j);
      code.fill(' ', i + 1, j);
      i = j;
    }
  }
  return { text: text.join(''), code: code.join('') };
}

/** Where a marker in code ends: after its closing bracket, before a trailing comment, or with the line. */
function end(text: string, code: string, from: number): number {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    if (text.startsWith('//', i)) return i;
    const c = text[i]!;
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return text[i + 1] === ']' ? i + 2 : i + 1;
  }
  return code.length;
}

/** What one line switches off. `key` tells two of them apart: the comment with its rules, or an `any` on a line alike. */
function hits(path: string, line: string): { key: string; text: string }[] {
  const lang = LANGUAGES.find((l) => l.files.test(path));
  if (lang === undefined) return [];
  const { text, code } = mask(line, lang);
  const out: { key: string; text: string }[] = [];
  for (const marker of lang.markers) {
    const m = marker.exec(lang.inCode ? code : text);
    if (m === null) continue;
    const at = m.index + m[0].length - (m[1] ?? m[0]).length;
    const rest = lang.inCode ? line.slice(at, end(text, code, at)) : line.slice(at).split('*/')[0]!;
    const shown = sliceSafe(rest.trim(), TEXT_MAX);
    out.push({ key: shown, text: shown });
  }
  const types = TYPESCRIPT.test(path) ? anys(code) : [];
  if (types.length > 0) {
    const key = `any ${shape(code)}`;
    for (const t of types) out.push({ key, text: t });
  }
  return out;
}

/** The config files of the linters and type checkers that setup knows, by file name in any folder. */
const CONFIG = /^(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.(?:c?js|json|ya?ml))?|\.eslintignore|tsconfig(?:\..+)?\.json|\.?ruff\.toml|pyproject\.toml|\.flake8|setup\.cfg|tox\.ini|\.?mypy\.ini|pyrightconfig\.json|\.golangci\.(?:ya?ml|toml|json)|\.?clippy\.toml)$/;

const isEvidence = (path: string): boolean => path.startsWith('zforge-evidence/');
const isConfig = (path: string): boolean => !path.startsWith('.github/') && !isEvidence(path) && CONFIG.test(path.slice(path.lastIndexOf('/') + 1));

/** Flags of npm, pnpm and yarn whose value is the next word. */
const VALUE_FLAGS = new Set(['--prefix', '--filter', '-F', '--cwd', '-C', '--dir', '--workspace', '--loglevel']);

/** The script names a command line runs through npm, pnpm, yarn or bun. */
function scriptsRun(command: string): string[] {
  const out: string[] = [];
  for (const part of command.split(/&&|\|\||[;|&]/)) {
    const words = part.trim().split(/\s+/);
    const at = words.findIndex((w) => /^(?:npm|pnpm|yarn|bun)$/.test(w));
    if (at < 0) continue;
    const manager = words[at]!;
    // After `run`, whatever flags and words stand before it (`yarn workspaces run`, `npm --loglevel error run`).
    const run = words.findIndex((w, i) => i > at && (w === 'run' || w === 'run-script'));
    for (let i = (run < 0 ? at : run) + 1; i < words.length; i++) {
      const w = words[i]!.replace(/^["']|["']$/g, '');
      // `-w` takes a value in npm; in pnpm it is a switch.
      if (VALUE_FLAGS.has(w) || (w === '-w' && manager === 'npm') || (w === 'workspace' && manager === 'yarn')) i++;
      else if (!w.startsWith('-')) {
        out.push(manager === 'npm' && (w === 't' || w === 'tst') ? 'test' : w);
        break;
      }
    }
  }
  return out;
}

/** The changed scripts that a command runs, directly, as `pre` or `post` script, or through another script. */
function changedScripts(commands: readonly string[], before: Record<string, string>, after: Record<string, string>): string[] {
  const own = (o: Record<string, string>, name: string): string | undefined => (Object.hasOwn(o, name) ? o[name] : undefined);
  const seen = new Set<string>();
  const queue = commands.flatMap(scriptsRun);
  // The queue grows while it is read; `seen` ends a loop of scripts.
  for (const name of queue) {
    for (const n of [`pre${name}`, name, `post${name}`]) {
      if (seen.has(n)) continue;
      seen.add(n);
      for (const body of [own(before, n), own(after, n)]) if (body !== undefined) queue.push(...scriptsRun(body));
    }
  }
  return [...seen].filter((n) => own(before, n) !== own(after, n));
}

/** `whole`, `key`: the numbers of the trimmed line and of what was found, so that a long line is not copied once for each hit. */
interface Found { hunk: number; whole: number; key: number; line: number; text: string; used?: true }

/** The added hits that no removed one pairs with (see the file header). Both passes count in maps, never search. */
function unpaired(added: Found[], removed: Found[]): Found[] {
  const moved = new Map<string, Found[]>();
  for (const r of removed) {
    const k = `${r.whole} ${r.key}`;
    const same = moved.get(k);
    if (same === undefined) moved.set(k, [r]);
    else same.push(r);
  }
  // Whole lines first, so that an edited line cannot use up the partner of a moved one.
  const left = added.filter((a) => {
    const r = moved.get(`${a.whole} ${a.key}`)?.pop();
    if (r !== undefined) r.used = true;
    return r === undefined;
  });
  const edited = new Map<string, number>();
  const inHunk = (f: Found): string => `${f.hunk} ${f.key}`;
  for (const r of removed) if (!r.used) edited.set(inHunk(r), (edited.get(inHunk(r)) ?? 0) + 1);
  return left.filter((a) => {
    const n = edited.get(inHunk(a)) ?? 0;
    if (n > 0) edited.set(inHunk(a), n - 1);
    return n === 0;
  });
}

/**
 * From a unified diff (added lines only; see the file header for what is not new). `commands`: the lint and type command lines that are set; `scripts`: the
 * scripts of package.json before and after the change.
 */
export function switchedOff(diff: string, o: { commands: readonly string[]; scripts: { before: Record<string, string>; after: Record<string, string> } }): Switched {
  const out: Switched = { comments: [], more: 0, rules: [] };
  const rules = new Set<string>();
  let added: Found[] = [];
  let removed: Found[] = [];
  const numbers = new Map<string, number>();
  const numberOf = (s: string): number => {
    let n = numbers.get(s);
    if (n === undefined) numbers.set(s, (n = numbers.size));
    return n;
  };
  readDiff(diff, {
    line: (file, sign, text, line, hunk) => {
      const path = file.new ?? file.old;
      if (path === null || isEvidence(path)) return;
      const read = text.slice(0, LINE_MAX);
      const found = hits(path, read);
      if (found.length === 0) return;
      const whole = numberOf(read.trim());
      // The hits of one line share few keys: the same text is looked up once.
      let last = { text: '', n: -1 };
      for (const h of found) {
        if (last.n < 0 || h.key !== last.text) last = { text: h.key, n: numberOf(h.key) };
        (sign === '+' ? added : removed).push({ text: h.text, key: last.n, hunk, line, whole });
      }
    },
    end: (file) => {
      for (const p of [file.from, file.old, file.to, file.new]) if (p !== null && isConfig(p)) rules.add(p);
      for (const a of unpaired(added, removed)) {
        if (out.comments.length < SHOWN) out.comments.push({ file: file.new ?? file.old ?? '', line: a.line, text: a.text });
        else out.more++;
      }
      added = [];
      removed = [];
    },
  });
  out.rules = [...rules, ...changedScripts(o.commands, o.scripts.before, o.scripts.after).map((n) => `package.json (script ${n})`)];
  return out;
}

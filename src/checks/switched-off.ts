/**
 * Lint and type rules that a change switches off, measured by trusted code from a unified diff: new ignore comments, new
 * `any` types in TypeScript, and changed files or scripts that set the rules. A person and the AI reviewer see them; they
 * stop nothing. This is a help, not a protection: a marker inside a block comment or a string over several lines can be
 * misread, and settings inside other files (`Cargo.toml`, `package.json` keys other than scripts) are not seen.
 */
import { readDiff } from '../evidence/test-integrity.js';
import { sliceSafe } from '../github/safe-text.js';

export interface Switched { comments: { file: string; line: number; text: string }[]; more: number; rules: string[] }

const SHOWN = 50;
const TEXT_MAX = 150;

interface Language {
  files: RegExp;
  /** The characters that open a string; their content is blanked, so a marker in a string does not count. */
  quotes: string;
  /** What starts a comment that runs to the end of the line. */
  comment: '//' | '#';
  /** Each match starts the text to show. */
  markers: RegExp[];
}

const LANGUAGES: Language[] = [
  {
    files: /\.(?:[cm]?[jt]sx?|vue|svelte)$/,
    quotes: '"\'`',
    comment: '//',
    markers: [/(?<=(?:\/\/|\/\*)\s*)(?:eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck)(?![\w$])/],
  },
  { files: /\.pyi?$/, quotes: '"\'', comment: '#', markers: [/#\s*(?:(?:ruff|flake8):\s*)?noqa(?![\w])/i, /#\s*(?:type|pyright):\s*ignore(?![\w])/] },
  { files: /\.go$/, quotes: '"`', comment: '//', markers: [/\/\/\s*nolint(?![\w])/] },
  // Only `"`: a Rust lifetime (`'a`) is not a string.
  { files: /\.rs$/, quotes: '"', comment: '//', markers: [/#!?\[allow\(/] },
  { files: /\.(?:java|scala|groovy)$/, quotes: '"', comment: '//', markers: [/@SuppressWarnings(?![\w])/] },
  { files: /\.cs$/, quotes: '"', comment: '//', markers: [/#pragma\s+warning\s+disable(?![\w])/] },
];

const TYPESCRIPT = /\.(?:[cm]?ts|tsx)$/;
const ANY = /:\s*any(?![\w$])|(?<![\w$])as\s+any(?![\w$])|<\s*any\s*[>,]|,\s*any\s*>|(?<![\w$.])any\[\]/;

/**
 * `line` with the content of strings blanked (same length, so positions hold), and the same without its comments. A quote
 * that is not closed on the line is an ordinary character (an apostrophe in JSX text).
 */
function mask(line: string, lang: Language): { text: string; code: string } {
  const text = line.split('');
  const code = line.split('');
  // A line that continues a block comment.
  if (lang.comment === '//' && /^\s*\*(?:\s|\/|$)/.test(line)) return { text: line, code: '' };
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
    } else if (lang.quotes.includes(c)) {
      let j = i + 1;
      while (j < line.length && line[j] !== c) j += line[j] === '\\' ? 2 : 1;
      if (j >= line.length) continue;
      text.fill(' ', i + 1, j);
      code.fill(' ', i + 1, j);
      i = j;
    }
  }
  return { text: text.join(''), code: code.join('') };
}

/** What one line switches off. `key` tells two of them apart: the comment with its rules, or any `any`. */
function hits(path: string, line: string): { key: string; text: string }[] {
  const lang = LANGUAGES.find((l) => l.files.test(path));
  if (lang === undefined) return [];
  const { text, code } = mask(line, lang);
  const out: { key: string; text: string }[] = [];
  for (const marker of lang.markers) {
    const m = marker.exec(text);
    if (m === null) continue;
    const shown = sliceSafe(line.slice(m.index).split('*/')[0]!.trim(), TEXT_MAX);
    out.push({ key: shown, text: shown });
  }
  const any = TYPESCRIPT.test(path) ? ANY.exec(code) : null;
  if (any !== null) out.push({ key: 'any', text: any[0] });
  return out;
}

/** The config files of the linters and type checkers that setup knows, by file name in any folder. */
const CONFIG = /^(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.(?:c?js|json|ya?ml))?|\.eslintignore|tsconfig(?:\..+)?\.json|\.?ruff\.toml|pyproject\.toml|\.flake8|setup\.cfg|tox\.ini|\.?mypy\.ini|pyrightconfig\.json|\.golangci\.(?:ya?ml|toml|json)|\.?clippy\.toml)$/;

const isEvidence = (path: string): boolean => path.startsWith('zforge-evidence/');
const isConfig = (path: string): boolean => !path.startsWith('.github/') && !isEvidence(path) && CONFIG.test(path.slice(path.lastIndexOf('/') + 1));

/** Flags of npm, pnpm and yarn whose value is the next word. */
const VALUE_FLAGS = new Set(['--prefix', '--filter', '-F', '--cwd', '-C', '--dir', '--workspace']);

/** The script names a command line runs through npm, pnpm, yarn or bun. */
function scriptsRun(command: string): string[] {
  const out: string[] = [];
  for (const part of command.split(/&&|\|\||[;|&]/)) {
    const words = part.trim().split(/\s+/);
    const at = words.findIndex((w) => /^(?:npm|pnpm|yarn|bun)$/.test(w));
    if (at < 0) continue;
    const manager = words[at]!;
    for (let i = at + 1; i < words.length; i++) {
      const w = words[i]!;
      // `-w` takes a value in npm; in pnpm it is a switch.
      if (VALUE_FLAGS.has(w) || (w === '-w' && manager === 'npm') || (w === 'workspace' && manager === 'yarn')) i++;
      else if (!w.startsWith('-') && w !== 'run' && w !== 'run-script') {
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

interface Found { hunk: number; whole: string; key: string; line: number; text: string }

/** Takes out of `from` the first entry that `same` accepts; false when there is none. */
function take(from: Found[], same: (f: Found) => boolean): boolean {
  const i = from.findIndex(same);
  if (i < 0) return false;
  from.splice(i, 1);
  return true;
}

/**
 * From a unified diff (added lines only). A comment or `any` that the file had before is not counted: on a line that was
 * only moved, or on a line edited in place. `commands`: the lint and type command lines that are set; `scripts`: the
 * scripts of package.json before and after the change.
 */
export function switchedOff(diff: string, o: { commands: readonly string[]; scripts: { before: Record<string, string>; after: Record<string, string> } }): Switched {
  const out: Switched = { comments: [], more: 0, rules: [] };
  const rules = new Set<string>();
  let added: Found[] = [];
  let removed: Found[] = [];
  readDiff(diff, {
    line: (file, sign, text, line, hunk) => {
      const path = file.new ?? file.old;
      if (path === null || isEvidence(path)) return;
      for (const h of hits(path, text)) (sign === '+' ? added : removed).push({ ...h, hunk, line, whole: text.trim() });
    },
    end: (file) => {
      for (const p of [file.from, file.old, file.to, file.new]) if (p !== null && isConfig(p)) rules.add(p);
      // Whole lines first, so that an edited line cannot use up the partner of a moved one.
      const left = added.filter((a) => !take(removed, (r) => r.whole === a.whole && r.key === a.key));
      for (const a of left) {
        if (take(removed, (r) => r.hunk === a.hunk && r.key === a.key)) continue;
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

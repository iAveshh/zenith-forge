import { createHash } from 'node:crypto';
import { sliceSafe } from '../github/safe-text.js';

/**
 * Reads the text output of a linter or a type checker. Text, not a format option: the command is usually a script of
 * the project. A line that may be a problem and is not understood gives `readable: false`: never silently fewer.
 */
export type Level = 'error' | 'warning';
export interface Problem { file: string; line: number | null; level: Level; message: string; rule: string | null }
export type Parsed = { readable: true; problems: Problem[] } | { readable: false; why: string };

export const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g;
/** A longer line is no message of a tool. It is not read, so no pattern below ever sees one. */
const LINE_MAX = 20_000;
const QUOTE_MAX = 80;
/** golangci-lint's own limits: equal texts, and problems of one linter. */
const GOLANGCI_SAME = 3;
const GOLANGCI_PER_LINTER = 50;

// Every pattern here is linear on a line of LINE_MAX characters: a hostile line must not hold the run.

/** `path(line,col): error CODE: message` (tsc, MSBuild). */
const CODED = /^\s*(\S.*?)\((\d+)(?:,\d+)*\)\s*:\s*(error|warning)\s+([A-Za-z]+\d+)\s*:\s*(.*)$/;
/** MSBuild without a place: `CSC : error CS5001: ...`, `App.csproj : error NU1101: ...`. */
const NO_PLACE = /^\s*(\S.*?) : (error|warning) ([A-Za-z]+\d+)\s*:\s*(.*)$/;
/** tsc about the run itself. */
const NO_FILE = /^(error|warning) (TS\d+): (.*)$/;
/** `path(line,col): message`, without a level. */
const PAREN = /^([^\s|].*?\.\w+)\((\d+),\d+\): (.+)$/;
const TSC_PRETTY = /^(\S.*?):(\d+):\d+ - (error|warning) (TS\d+): (.*)$/;
const PYRIGHT = /^\s+(\S.*?):(\d+):\d+ - (error|warning|information): (.*)$/;
const ESLINT = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.*)$/;
/** `path:line:col: message`. The path has no colon (but a drive letter), so no address matches. */
const COLON = /^(?=\S)((?:[A-Za-z]:)?[^:|"]+?):(\d+)(?::\d+){0,3}: +(\S.*)$/;
const FLAKE8_CODE = /^[A-Z]{1,4}\d+ /;
/** ruff and clippy name the place below the message. */
const ARROW = /^\s*--> (.+?):(\d+):\d+\s*$/;
const RUFF_HEAD = /^(?:([A-Z]+\d+)(?: \[\*\])?|(invalid-syntax|unformatted):) (.*)$/;
const CLIPPY_HEAD = /^(error|warning)(?:\[(\w+)\])?: (.*)$/;
const NOTE_HEAD = /^(note|help)\b/;
/** Files that `prettier --check`, `ruff format --check` and black would write anew. */
const PRETTIER = /^\[warn\] (?!Code style issues)([^:]*\.\w+)$/;
const WOULD_REFORMAT = /^[Ww]ould reformat:? (\S.*)$/;

/**
 * A line of `prettier -l` or `gofmt -l`: nothing but a file name. No dot stands before its last one, or it starts with a
 * dot and has two letters: RuboCop's progress line `..C` is no name.
 */
const BARE_FILE = /^(?:[A-Za-z]:)?(?:[^\s:]*[^\s:./\\]\.[A-Za-z]\w*|(?:[^\s:]*[/\\])?\.[A-Za-z]{2}\w*)$/;
/**
 * The same name with a space in it. A sentence can look alike ("Loaded config from config/x.js"), so such a line counts
 * only in one run of lines with a bare name, as in a real list. Alone it is dropped, also beside other tools' findings.
 */
const SPACED_FILE = /^(?:[A-Za-z]:)?(?=\S)[^:]*\.[A-Za-z]\w*$/;

const CLIPPY_WARNINGS = /^warning: .+ generated (\d+) warnings?(?: \((\d+) duplicates?\))?/;
const CLIPPY_ERRORS = /^error: could not compile .+ due to (\d+) previous errors?/;
const ESLINT_TOTAL = /^✖ (\d+) problems? \((\d+) errors?, (\d+) warnings?\)/;
const FOUND_TOTAL = /^Found (\d+) errors?(?: \((?:\d+ fixed, )?(\d+) remaining\))?(?:\.| in |$)/;
const GOLANGCI_TOTAL = /^(\d+) issues?[.:]/;
const PYRIGHT_TOTAL = /^(\d+) errors?, (\d+) warnings?, \d+ informations?/;
const MSBUILD_TOTAL = /^\s*(\d+) (Warning|Error)\(s\)\s*$/;

/** A line of source that ruff or clippy quotes. */
const QUOTED = /^\s*(?:\d+\s*)?\|/;
/** A crash, never the explanation of a problem. */
const STACK_FRAME = /^\s+at .*:\d+:\d+\)?$/;
const CARET = /^\s*\^[\s^~-]*$|^\s*~+\s*$/;

/** What a failing script ends with, and other lines that only look like a finding. */
const HARMLESS = [
  /^(?:> |\$ )/,
  /^npm (?:error|ERR!)/,
  /^Error: ERR_PNPM_/,
  /^ERROR: ".{0,200}" exited with \d+\.$/,
  /^error: (?:script |Recipe |aborting due to)/,
  /^make(?:\[\d+\])?: \*\*\*/,
  /^\s+\d+ errors? and \d+ warnings? potentially fixable/,
  /^\[warn\] Code style issues/,
];

/** A line that may name a problem or a failure. One that no rule above understands makes the output not readable. */
const SUSPECT = [
  /(?:\.[A-Za-z]\w{0,9}|[/\\][\w-]{1,100})(?::\d+|\(\d+(?:,\d+)?\))/,
  /^[^\s:]+:\d+: /,
  /[A-Za-z_]:\d+:\d+/,
  /\b\d+:\d+\s+(?:error|warning)\b/,
  /\b(?:error|warning) [A-Za-z]+\d+:/,
  /\b[1-9]\d*\s+(?:errors?|warnings?)\b/i,
  /\b(?:errors?|warnings?)\s*:\s*[1-9]/i,
  /^\s*\[(?:warn|warning|error)\]/i,
  /^\s*(?:\w*error|error\[\w+\]|fatal(?: error)?|panic):/i,
  /would reformat|Traceback|Something went wrong/i,
  // A crash or a wrong call, often the only thing a tool prints then.
  /^\s*(?:Killed|Segmentation fault|Aborted|Invalid option|Unknown option|out of memory)\b|JavaScript heap out of memory/i,
];
const suspect = (line: string): boolean => {
  const bare = line.replace(/\b\w+:\/\/\S+/g, '');
  return !HARMLESS.some((h) => h.test(line)) && SUSPECT.some((s) => s.test(bare));
};

/** The copy's folder differs between the two sides, so it may stand in no path and no message. */
function withoutRoot(text: string, root: string): string {
  const bare = root.replace(/[/\\]+$/, '');
  if (bare === '') return text;
  const parts = bare.split(/[/\\]/).map((s) => s.replace(/[.*+?^${}()|[\]]/g, '\\$&'));
  const folder = `(?:/private)?${parts.join('[/\\\\]')}`;
  // Windows writes a drive letter either way.
  const flags = /^[A-Za-z]:/.test(bare) ? 'gi' : 'g';
  return text.replace(new RegExp(`${folder}[/\\\\]`, flags), '').replace(new RegExp(`${folder}(?![\\w.-])`, flags), '.');
}

const path = (file: string): string => file.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
const problem = (file: string, line: string | null, level: string, message: string, rule: string | null): Problem => ({
  file: path(file),
  line: line === null || line === '0' ? null : Number(line),
  level: level === 'warning' ? 'warning' : 'error',
  message: message.trim(),
  rule,
});

/** The text before a last `[...]` or `(...)`, and what stands in it; null when the text does not end with one. */
function lastPart(text: string, open: '[' | '(', inside: RegExp): [string, string] | null {
  const at = text.lastIndexOf(` ${open}`);
  if (at < 0 || !text.endsWith(open === '[' ? ']' : ')')) return null;
  const part = text.slice(at + 2, -1);
  return inside.test(part) ? [text.slice(0, at).trimEnd(), part] : null;
}

/** MSBuild ends a line with the project it built. */
function withoutProject(message: string): { message: string; project: boolean } {
  const tail = lastPart(message, '[', /^[^\]]*proj[^\]]*$/);
  return tail ? { message: tail[0], project: true } : { message, project: false };
}

/** An ESLint file name: after a blank line, before its first problem. */
const eslintHeader = (lines: string[], i: number): boolean =>
  /^\S/.test(lines[i]!) && (lines[i - 1] ?? '').trim() === '' && ESLINT.test(lines[i + 1] ?? '');

/** The rule that ends an ESLint message of more than one line, and where; null when no such end is certain. */
function eslintRuleBelow(lines: string[], from: number): { rule: string; at: number } | null {
  let last = -1;
  for (let i = from; i < lines.length; i++) {
    const l = lines[i]!;
    if (ESLINT.test(l) || ESLINT_TOTAL.test(l) || eslintHeader(lines, i)) {
      const rule = last < 0 ? undefined : /\S\s{2,}([@\w][\w@/.-]*)$/.exec(lines[last]!)?.[1];
      return rule ? { rule, at: last } : null;
    }
    if (l.trim() !== '') last = i;
  }
  return null;
}

const MYPY_CODE = /^[\w-]+$/;

/** mypy --pretty wraps a long message by the width of the line, so the parts are joined up to the code that ends it. */
function mypyWrapped(lines: string[], from: number, message: string): { message: string; to: number } {
  let joined = message.trimEnd();
  let i = from;
  for (; i < from + 10 && i < lines.length && lastPart(joined, '[', MYPY_CODE) === null; i++) {
    const l = lines[i]!;
    if (!/^\S/.test(l) || COLON.test(l) || FOUND_TOTAL.test(l)) break;
    joined = `${joined} ${l.trim()}`;
  }
  return lastPart(joined, '[', MYPY_CODE) ? { message: joined, to: i - 1 } : { message, to: from - 1 };
}

/** Which tool printed a problem: a total counts only the problems of its own tool. */
type Tool = 'eslint' | 'tsc' | 'pyright' | 'mypy' | 'py' | 'golangci' | 'other';

/** The rule as ruff, flake8 and pylint write it in front of or behind the message. */
function pythonRule(message: string): [string, string | null] {
  const parseable = /^\[[CRWEFI]\d{4}\(([\w-]+)\), [^\]]*\] (.*)$/.exec(message);
  if (parseable) return [parseable[2]!, parseable[1]!];
  const pylint = /^([CRWEFI]\d{4}): (.*)$/.exec(message);
  if (pylint) return lastPart(pylint[2]!, '(', /^[a-z0-9-]+$/) ?? [pylint[2]!, pylint[1]!];
  const coded = RUFF_HEAD.exec(message);
  return coded ? [coded[3]!, coded[1] ?? coded[2]!] : [message, null];
}

/** Whether a `path:line:` match names a file. Without an extension only a code or a level tells it from other text. */
const namesFile = (m: RegExpExecArray): boolean =>
  /\.[A-Za-z][A-Za-z0-9]*$/.test(m[1]!) || (!/\s/.test(m[1]!) && (FLAKE8_CODE.test(m[3]!) || /^(error|warning|note): /.test(m[3]!)));

/** A `path:line:col: message` line. `p` null: a note, or only a wrapper. `to`: the last line it used. */
function colonProblem(lines: string[], i: number, m: RegExpExecArray): { p: Problem | null; tool: Tool; to: number } {
  const [, file, line, rest] = m as unknown as [string, string, string, string];
  // golangci-lint's compile error: the real place follows on the next line.
  if (rest.startsWith(': # ')) return { p: null, tool: 'golangci', to: i };
  const leveled = /^(?:fatal )?(error|warning|note): (.*)$/.exec(rest);
  if (leveled?.[1] === 'note') return { p: null, tool: 'mypy', to: i };
  let message = leveled?.[2] ?? rest;
  let rule: string | null = null;
  let tool: Tool = 'other';
  let to = i;
  if (file.endsWith('.go')) {
    const named = lastPart(message, '(', /^[a-z][\w-]*$/);
    if (named) [message, rule, tool] = [named[0], named[1], 'golangci'];
  } else if (leveled && /\.pyi?$/.test(file)) {
    const whole = mypyWrapped(lines, i + 1, message);
    const coded = lastPart(whole.message, '[', MYPY_CODE);
    [message, rule] = coded ?? [whole.message, null];
    [tool, to] = ['mypy', whole.to];
  } else if (!leveled && (/\.(pyi?|ipynb)$/.test(file) || FLAKE8_CODE.test(rest))) {
    [message, rule] = pythonRule(message);
    tool = 'py';
  }
  return { p: problem(file, line, leveled?.[1] ?? 'error', message, rule), tool, to };
}

/** What stands below a problem and is only its source or its explanation. */
type Quoting = null | 'snippet' | 'indented' | 'tsc' | 'table' | 'golangci';

/** The lines that are a file of a list: a run of names next to each other, at least one of them without a space. */
function listedFiles(lines: string[]): Set<number> {
  const listed = new Set<number>();
  let run: number[] = [];
  let bare = false;
  for (let i = 0; i <= lines.length; i++) {
    const l = lines[i] ?? '';
    const next = lines[i + 1] ?? '';
    const plain = BARE_FILE.test(l);
    const spaced = !plain && l.includes('/') && SPACED_FILE.test(l) && !suspect(l) && !HARMLESS.some((h) => h.test(l));
    if ((plain || spaced) && !ESLINT.test(next) && !PYRIGHT.test(next)) {
      run.push(i);
      bare ||= plain;
      continue;
    }
    if (bare) for (const at of run) listed.add(at);
    [run, bare] = [[], false];
  }
  return listed;
}

/** The problems of one block of output, or why it can't be read. */
function readBlock(lines: string[]): { problems: Problem[]; wrong: string | null } {
  const found: Problem[] = [];
  /** Problems of each tool since its last total. */
  const open = new Map<Tool, Problem[]>();
  /** MSBuild prints each problem again in its summary. */
  const msbuild = new Map<string, Level>();
  const msbuildSaid: Partial<Record<Level, number>> = {};
  // cargo counts per crate, and crates compile side by side, so its totals are added up over the whole output.
  const clippy = { error: 0, warning: 0 };
  const clippySaid: Partial<Record<Level, number>> = {};
  const lastGolangciTotal = lines.reduce((at, l, i) => (GOLANGCI_TOTAL.test(l) ? i : at), -1);
  const listed = listedFiles(lines);
  let eslintFile = '';
  let quoting: Quoting = null;
  let used = -1;
  let wrong: string | null = null;

  const add = (p: Problem, tool: Tool): void => {
    found.push(p);
    const mine = open.get(tool);
    if (mine) mine.push(p);
    else open.set(tool, [p]);
  };
  const total = (tool: Tool, said: number, level?: Level): void => {
    const read = (open.get(tool) ?? []).filter((p) => level === undefined || p.level === level).length;
    if (said !== read) wrong ??= `the total in the output says ${said} problems, ${read} were read`;
  };
  /** golangci-lint drops repeats by default and totals only what it shows. A count past a limit shows it is off. */
  const hidden = (): void => {
    const most = (key: (p: Problem) => string | null): number => {
      const counts = new Map<string | null, number>();
      for (const p of open.get('golangci') ?? []) counts.set(key(p), (counts.get(key(p)) ?? 0) + 1);
      return [...counts.values()].reduce((a, b) => Math.max(a, b), 0);
    };
    if (most((p) => p.message) === GOLANGCI_SAME || most((p) => p.rule) === GOLANGCI_PER_LINTER) {
      wrong ??= 'golangci-lint hides repeated problems; add `--max-same-issues 0 --max-issues-per-linter 0` to the command';
    }
  };

  for (let i = 0; i < lines.length && wrong === null; i++) {
    const l = lines[i]!;
    if (i <= used || l.trim() === '' || QUOTED.test(l)) continue;
    let m: RegExpExecArray | null;
    // flake8 and golangci-lint show the source line with a caret below it.
    if (CARET.test(l) || (CARET.test(lines[i + 1] ?? '') && ![COLON, CODED, TSC_PRETTY, ESLINT, PYRIGHT].some((s) => s.test(l)))) continue;
    if (quoting === 'snippet' && !ARROW.test(l) && (/^\s|^\d+ |^\.\.\./.test(l) || NOTE_HEAD.test(l))) continue;

    if ((m = CLIPPY_WARNINGS.exec(l))) {
      clippySaid.warning = (clippySaid.warning ?? 0) + Number(m[1]) - Number(m[2] ?? 0);
      quoting = null;
    } else if ((m = CLIPPY_ERRORS.exec(l))) {
      clippySaid.error = (clippySaid.error ?? 0) + Number(m[1]);
      quoting = null;
    } else if ((m = ESLINT_TOTAL.exec(l))) {
      total('eslint', Number(m[1]));
      total('eslint', Number(m[2]), 'error');
      total('eslint', Number(m[3]), 'warning');
      open.delete('eslint');
      quoting = null;
    } else if ((m = PYRIGHT_TOTAL.exec(l))) {
      total('pyright', Number(m[1]), 'error');
      total('pyright', Number(m[2]), 'warning');
      open.delete('pyright');
      quoting = null;
    } else if ((m = FOUND_TOTAL.exec(l))) {
      // mypy, tsc and ruff all write "Found N errors".
      const tool = /\((checked|errors prevented)/.test(l) ? 'mypy' : / in /.test(l) || !open.has('py') ? 'tsc' : 'py';
      total(tool, Number(m[2] ?? m[1]));
      open.delete(tool);
      quoting = null;
    } else if ((m = GOLANGCI_TOTAL.exec(l))) {
      total('golangci', Number(m[1]));
      hidden();
      open.delete('golangci');
      quoting = null;
    } else if ((m = MSBUILD_TOTAL.exec(l))) {
      msbuildSaid[m[2] === 'Error' ? 'error' : 'warning'] = Number(m[1]);
      quoting = null;
    } else if ((m = ARROW.exec(l))) {
      const head = lines[i - 1] ?? '';
      const ruff = RUFF_HEAD.exec(head);
      const rust = CLIPPY_HEAD.exec(head);
      if (ruff) add(problem(m[1]!, m[2]!, 'error', ruff[3]!, ruff[1] ?? ruff[2]!), 'py');
      else if (rust) {
        // The link stands under every use of a lint; the `#[warn(...)]` note only under the first, so it is no rule.
        let rule = rust[2] ?? null;
        for (let j = i + 1; rule === null && j < lines.length && !CLIPPY_HEAD.test(lines[j]!); j++) {
          const lint = lines[j]!.includes('rust-clippy/') ? /#(\w+)\s*$/.exec(lines[j]!) : null;
          if (lint) rule = `clippy::${lint[1]}`;
        }
        add(problem(m[1]!, m[2]!, rust[1]!, rust[3]!, rule), 'other');
        clippy[rust[1] as Level]++;
      } else if (!NOTE_HEAD.test(head) && quoting !== 'snippet') {
        wrong = notUnderstood(head);
      }
      quoting = 'snippet';
    } else if ((m = ESLINT.exec(l))) {
      const named = /^(.*?\S)\s{2,}(\S+)$/.exec(m[4]!);
      const below = named ? null : eslintRuleBelow(lines, i + 1);
      add(problem(eslintFile, m[1]!, m[3]!, named?.[1] ?? m[4]!, named?.[2] ?? below?.rule ?? null), 'eslint');
      used = below?.at ?? used;
      quoting = null;
    } else if ((m = PYRIGHT.exec(l))) {
      quoting = 'indented';
      if (m[3] === 'information') continue;
      let last = m[4]!;
      for (let j = i + 1; /^\s{4}/.test(lines[j] ?? '') && !PYRIGHT.test(lines[j]!); j++) last = lines[j]!;
      const rule = lastPart(last, '(', /^report\w+$/)?.[1] ?? null;
      add(problem(m[1]!, m[2]!, m[3]!, lastPart(m[4]!, '(', /^report\w+$/)?.[0] ?? m[4]!, rule), 'pyright');
    } else if ((m = TSC_PRETTY.exec(l))) {
      add(problem(m[1]!, m[2]!, m[3]!, m[5]!, m[4]!), 'tsc');
      quoting = 'tsc';
    } else if ((m = CODED.exec(l))) {
      const { message, project } = withoutProject(m[5]!);
      const p = problem(m[1]!, m[2]!, m[3]!, message, m[4]!);
      quoting = 'indented';
      if (project) {
        if (msbuild.has(l.trim())) continue;
        msbuild.set(l.trim(), p.level);
      }
      add(p, 'tsc');
    } else if ((m = NO_FILE.exec(l))) {
      add(problem('', null, m[1]!, m[3]!, m[2]!), 'tsc');
      quoting = 'indented';
    } else if ((m = NO_PLACE.exec(l))) {
      const p = problem(/proj$/.test(m[1]!) ? m[1]! : '', null, m[2]!, withoutProject(m[4]!).message, m[3]!);
      if (msbuild.has(l.trim())) continue;
      msbuild.set(l.trim(), p.level);
      add(p, 'other');
    } else if ((m = COLON.exec(l.replace(/^vet: /, ''))) && namesFile(m)) {
      const read = colonProblem(lines, i, m);
      if (read.p) add(read.p, read.tool);
      used = read.to;
      quoting = read.tool === 'golangci' ? 'golangci' : read.tool === 'mypy' ? 'indented' : null;
    } else if ((m = PAREN.exec(l))) {
      add(problem(m[1]!, m[2]!, 'error', m[3]!, null), 'other');
    } else if ((m = PRETTIER.exec(l) ?? WOULD_REFORMAT.exec(l))) {
      add(problem(m[1]!, null, 'error', 'not formatted', null), 'other');
    } else if (eslintHeader(lines, i)) {
      eslintFile = l.trim();
      quoting = null;
    } else if (l === 'Errors  Files') {
      quoting = 'table';
    } else {
      const continued = !STACK_FRAME.test(l) && (
        (quoting === 'golangci' && i < lastGolangciTotal) ||
        ((quoting === 'indented' || quoting === 'tsc' || quoting === 'table') && /^\s/.test(l)) ||
        // tsc shows its source with the line number in front.
        (quoting === 'tsc' && /^\d+(\s|$)/.test(l)));
      if (continued) continue;
      quoting = null;
      // The message above a place that ruff or clippy names below it.
      if (ARROW.test(lines[i + 1] ?? '') && (RUFF_HEAD.test(l) || CLIPPY_HEAD.test(l) || NOTE_HEAD.test(l))) continue;
      const next = lines[i + 1] ?? '';
      if (listed.has(i)) add(problem(l, null, 'error', 'not formatted', null), 'other');
      else if (ARROW.test(next) || suspect(l)) wrong = notUnderstood(l);
    }
  }

  for (const level of ['error', 'warning'] as const) {
    const said = clippySaid[level];
    if (said !== undefined && said !== clippy[level]) wrong ??= `cargo's total says ${said} ${level}s, ${clippy[level]} were read`;
    const built = msbuildSaid[level];
    const read = [...msbuild.values()].filter((v) => v === level).length;
    if (built !== undefined && built !== read) wrong ??= `the total of the build says ${built} ${level}s, ${read} were read`;
  }
  return { problems: found, wrong };
}

const notUnderstood = (line: string): string => `a line of the output was not understood: "${sliceSafe(line.trim(), QUOTE_MAX)}"`;

/** `pnpm -r` starts each line of a package with its folder and the script: each package is read on its own. */
function byPackage(lines: string[]): { folder: string; lines: string[] }[] {
  const rest = { folder: '', lines: [] as string[] };
  const blocks = [rest];
  /** The block each prefix adds to now: a script that runs again gets a new one, and the old one stays. */
  const now = new Map<string, typeof rest>();
  for (const l of lines) {
    // A folder has no colon, so `src/n.js:1:2: foo$ is unused` stays a finding.
    const header = /^([^\s:]+) (\S+)\$ /.exec(l);
    if (header) {
      const block = { folder: header[1]!, lines: [] };
      blocks.push(block);
      now.set(`${header[1]} ${header[2]}: `, block);
      continue;
    }
    const colon = l.indexOf(': ');
    const own = colon < 0 ? undefined : now.get(l.slice(0, colon + 2));
    if (own) own.lines.push(l.slice(colon + 2));
    else rest.lines.push(l);
  }
  return blocks;
}

/** A tool run inside a package names its files from there; ESLint names them in full, so the folder is there already. */
function inFolder(p: Problem, folder: string): Problem {
  if (folder === '' || folder === '.' || p.file === '' || p.file.startsWith(`${folder}/`) || /^([A-Za-z]:|\/|\.\.\/)/.test(p.file)) return p;
  return { ...p, file: `${folder}/${p.file}` };
}

/** `root`: the copy's folder, taken out of paths and messages. `cut`: the output was cut. Problems: all that were read, errors and warnings. */
export function parseLint(output: string, o: { root: string; cut: boolean }): Parsed {
  if (o.cut) return { readable: false, why: 'the output was cut' };
  const lines = withoutRoot(output.replace(ANSI, ''), o.root).split(/\r\n?|\n/);
  if (lines.some((l) => l.length > LINE_MAX)) return { readable: false, why: 'a line of the output is longer than 20,000 characters' };
  // go, mypy and others stop listing and say so.
  if (lines.some((l) => l.includes('too many errors'))) return { readable: false, why: 'the output was cut: the tool says "too many errors"' };
  const found: Problem[] = [];
  for (const block of byPackage(lines)) {
    const read = readBlock(block.lines);
    if (read.wrong !== null) return { readable: false, why: read.wrong };
    for (const p of read.problems) found.push(inFolder(p, block.folder));
  }
  if (found.length === 0) return { readable: false, why: 'no problem could be read in the output' };
  return { readable: true, problems: found };
}

/** Hash of file, level, message and rule, never line or column: 16 hex digits. */
export function problemKey(p: Problem, file: string = p.file): string {
  // Some messages name a line or a length, which moves with the code too. Other numbers say what is wrong.
  const message = p.message
    .replace(/\bline \d+/g, 'line N')
    .replace(/too many lines \(\d+\)/g, 'too many lines (N)')
    .replace(/\b\d+-\d+ lines\b/g, 'N-M lines')
    .replace(/(\.[A-Za-z]\w{0,9}|[/\\][\w-]{1,100}):\d+(?:-\d+)?(?::\d+)?/g, '$1:N');
  return createHash('sha256').update(JSON.stringify([file, p.level, message, p.rule])).digest('hex').slice(0, 16);
}
